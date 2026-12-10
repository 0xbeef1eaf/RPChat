import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppSettings, BrowserPolicyReport, DaemonEvent, DaemonRequest, DaemonResponse, GuardInfo, InstallInfo } from '@rp/shared';
import { defaultSettings } from '@rp/core';
import { DEFAULT_APP_RESTRICTIONS, RpError } from '@rp/shared';
import { APPLY_UPDATE_TIMEOUT_MS, DaemonClient, DaemonError, rpErrorCodeFor } from './daemon-client.js';
import { GuardAttemptLog, SystemIntegration, autostartDesktopEntry, guardStatusOf, isSystemInstallExec, policyTemplate, systemInstallStatus } from './integration.js';
import { KeepaliveLink, reconnectDelay } from './keepalive-link.js';
import { PolicyWatcher, appPolicy, applyPolicy, guardMode, loadPolicy, managedPaths, parsePolicy, stripManagedPatch } from './policy.js';

/**
 * Keep a watcher inside the test's temp directory: with the default sources it would read the
 * machine's own `/run/rpchat/policy/policy.json` and `/etc/rpchat/policy.sealed`, so the test
 * would pass or fail depending on whether the developer's machine is under a policy.
 */
function sandboxedSources(tmp: string): { runtime: string; marker: string } {
  return { runtime: path.join(tmp, 'runtime-policy.json'), marker: path.join(tmp, 'policy.sealed') };
}

/** Fake rpchatd: answers the protocol from an in-memory lock state. */
function fakeDaemon(socketPath: string, opts: { hang?: boolean; policyPath?: string; install?: InstallInfo; applyDelayMs?: number; restartDaemon?: boolean; guard?: GuardInfo; noSubscribe?: boolean; browserPolicy?: boolean } = {}) {
  let locked: { until: string; reason?: string; devices: 'keyboard' | 'mouse' | 'both' } | null = null;
  const seen: DaemonRequest[] = [];
  const conns = new Set<net.Socket>();
  /** Like rpchatd: subscriptions live on their connection. */
  const subscriptions = new Map<net.Socket, string[]>();
  let guardApplies = 0;
  /** Like rpchatd: a registration lives on its connection; `unregister` clears it, a drop without it counts as a crash. */
  const registrations = new Map<net.Socket, Extract<DaemonRequest, { op: 'register' }>>();
  const crashed: Array<Extract<DaemonRequest, { op: 'register' }>> = [];
  const server = net.createServer((conn) => {
    conns.add(conn);
    conn.on('close', () => {
      conns.delete(conn);
      subscriptions.delete(conn);
      const reg = registrations.get(conn);
      if (reg) crashed.push(reg);
      registrations.delete(conn);
    });
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString();
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
        const req = JSON.parse(line) as DaemonRequest;
        seen.push(req);
        if (opts.hang) continue;
        let res: DaemonResponse;
        switch (req.op) {
          case 'hello':
            res = { ok: true, op: 'hello', version: '0.1.0', protocol: 1, devices: { keyboards: 1, pointers: 2, uinput: true } };
            break;
          case 'status':
            res = { ok: true, op: 'status', locked, ...(opts.install ? { install: opts.install } : {}), ...(opts.guard ? { guard: opts.guard } : {}) };
            break;
          case 'guard-apply':
            guardApplies += 1;
            res = opts.guard ? { ok: true, op: 'guard-apply', guard: { ...opts.guard, loaded: opts.guard.mode === 'off' ? [] : opts.guard.loaded } } : { ok: false, error: 'invalid request: unknown variant `guard-apply`', code: 'INVALID' };
            break;
          case 'guard-status':
            res = opts.guard ? { ok: true, op: 'guard-status', guard: opts.guard } : { ok: false, error: 'invalid request: unknown variant `guard-status`', code: 'INVALID' };
            break;
          case 'subscribe': {
            if (opts.noSubscribe) {
              res = { ok: false, error: 'invalid request: unknown variant `subscribe`', code: 'INVALID' };
              break;
            }
            const events = [...new Set(req.events.filter((e) => e === 'guard-attempt'))];
            if (events.length > 0) subscriptions.set(conn, events);
            else subscriptions.delete(conn);
            res = { ok: true, op: 'subscribe', events };
            break;
          }
          case 'apply-update': {
            // Like rpchatd: a bad checksum is INVALID, root/foreign files REFUSED; success may take a while.
            const answer = (): DaemonResponse =>
              req.sha512 === 'bad'
                ? { ok: false, error: 'sha512 mismatch for ' + req.file, code: 'INVALID' }
                : !req.file.startsWith('/home/')
                  ? { ok: false, error: 'file must be an absolute path under /home/alice', code: 'REFUSED' }
                  : { ok: true, op: 'apply-update', version: req.version, restartDaemon: opts.restartDaemon ?? false };
            if (opts.applyDelayMs) {
              setTimeout(() => conn.write(`${JSON.stringify(answer())}\n`), opts.applyDelayMs);
              continue;
            }
            res = answer();
            break;
          }
          case 'lock': {
            const durationMs = Math.min(req.durationMs, 60_000);
            locked = { until: new Date(Date.now() + durationMs).toISOString(), devices: req.devices ?? 'both', ...(req.reason ? { reason: req.reason } : {}) };
            res = { ok: true, op: 'lock', until: locked.until, durationMs, devices: locked.devices };
            break;
          }
          case 'unlock':
            locked = null;
            res = { ok: true, op: 'unlock' };
            break;
          case 'key':
            res = req.combo === 'bad' ? { ok: false, error: 'unknown key', code: 'INVALID' } : { ok: true, op: 'key' };
            break;
          case 'register':
            if (!req.exec.startsWith('/') || Object.keys(req.env).some((k) => k === 'LD_PRELOAD')) res = { ok: false, error: 'bad registration', code: 'INVALID' };
            else {
              registrations.set(conn, req);
              res = { ok: true, op: 'register' };
            }
            break;
          case 'unregister':
            registrations.delete(conn);
            res = { ok: true, op: 'unregister' };
            break;
          case 'set-policy': {
            // Like rpchatd: strict validation (unknown keys), write once, 0644 pretty JSON.
            const file = opts.policyPath ?? '/nonexistent/policy.json';
            const unknown = Object.keys((req.policy as { settings?: object }).settings ?? {}).find((k) => k === 'theme');
            if (unknown) res = { ok: false, error: `policy invalid: settings.${unknown} is not a managed setting`, code: 'INVALID' };
            else if (fs.existsSync(file)) res = { ok: false, error: `a policy already exists at ${file}; only root can change it`, code: 'EXISTS' };
            else {
              fs.writeFileSync(file, `${JSON.stringify(req.policy, null, 2)}\n`, { mode: 0o644 });
              res = { ok: true, op: 'set-policy', path: file };
            }
            break;
          }
          case 'browser-policy-install':
          case 'browser-policy-remove': {
            // Like rpchatd: the file is named after the peer; an older daemon has never heard of the op.
            if (!opts.browserPolicy) {
              res = { ok: false, error: `invalid request: unknown variant \`${req.op}\``, code: 'INVALID' };
              break;
            }
            const dirs = ['/etc/chromium/policies/managed', ...(req.extraPolicyDirs ?? [])];
            const action = req.op === 'browser-policy-install' ? 'written' : 'removed';
            res = { ok: true, op: req.op, file: 'rpchat-alice.json', entries: dirs.map((d) => ({ path: `${d}/rpchat-alice.json`, action })), complete: true };
            break;
          }
          default:
            res = { ok: true, op: req.op as 'type' };
        }
        conn.write(`${JSON.stringify(res)}\n`);
      }
    });
  });
  return {
    server,
    seen,
    crashed,
    registered: () => [...registrations.values()],
    subscribed: () => [...subscriptions.values()],
    guardApplies: () => guardApplies,
    /** Push an event to every subscribed connection (what the daemon's audit tail does). */
    push: (event: DaemonEvent) => {
      for (const [conn, events] of subscriptions) if (events.includes(event.ev)) conn.write(`${JSON.stringify(event)}\n`);
    },
    /** Write raw bytes to every connection (framing tests). */
    raw: (text: string) => {
      for (const conn of conns) conn.write(text);
    },
    listen: () => new Promise<void>((r) => server.listen(socketPath, r)),
    close: () =>
      new Promise<void>((r) => {
        for (const c of conns) c.destroy();
        server.close(() => r());
      }),
  };
}

describe('DaemonClient', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rpd-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('connects on demand, handshakes, serialises requests and reports status', async () => {
    const sock = path.join(tmp, 'd.sock');
    const daemon = fakeDaemon(sock);
    await daemon.listen();
    const client = new DaemonClient({ socketPath: sock, timeoutMs: 2000 });
    expect(client.connected).toBe(false);
    expect(await client.isAvailable()).toBe(true);
    expect(client.connected).toBe(true);
    const [lock, status] = await Promise.all([client.request({ op: 'lock', durationMs: 120_000, reason: 'tea', devices: 'mouse' }), client.request({ op: 'status' })]);
    expect(lock).toMatchObject({ op: 'lock', durationMs: 60_000, devices: 'mouse' });
    expect(status).toMatchObject({ op: 'status', locked: { reason: 'tea', devices: 'mouse' } });
    expect(daemon.seen.map((r) => r.op)).toEqual(['hello', 'lock', 'status']);
    await expect(client.request({ op: 'key', combo: 'bad' })).rejects.toBeInstanceOf(DaemonError);
    expect(await client.status()).toMatchObject({ connected: true, version: '0.1.0', devices: { keyboards: 1 }, locked: { reason: 'tea' } });
    await client.request({ op: 'unlock' });
    // Reconnect after the server goes away and comes back.
    await daemon.close();
    await expect(client.request({ op: 'status' })).rejects.toThrow();
    expect(client.connected).toBe(false);
    const again = fakeDaemon(sock);
    await again.listen();
    expect((await client.status()).connected).toBe(true);
    expect(again.seen.map((r) => r.op)).toEqual(['hello', 'status']);
    client.close();
    await again.close();
  });

  it('reports not connected without a daemon, remembers the failure, and times out on a silent daemon', async () => {
    const client = new DaemonClient({ socketPath: path.join(tmp, 'missing.sock'), timeoutMs: 500, retryDelayMs: 60_000 });
    const status = await client.status();
    expect(status.connected).toBe(false);
    expect(status.error).toMatch(/not reachable/);
    expect(await client.isAvailable()).toBe(false);
    const sock = path.join(tmp, 'hang.sock');
    const daemon = fakeDaemon(sock, { hang: true });
    await daemon.listen();
    const silent = new DaemonClient({ socketPath: sock, timeoutMs: 300 });
    await expect(silent.request({ op: 'status' })).rejects.toThrow(/within 300 ms/);
    await daemon.close();
  });

  it('asks for the browser policy and reports a daemon that predates it as outdated', async () => {
    const sock = path.join(tmp, 'browser.sock');
    const daemon = fakeDaemon(sock, { browserPolicy: true });
    await daemon.listen();
    const client = new DaemonClient({ socketPath: sock, timeoutMs: 1000 });
    const report = await client.browserPolicyInstall({ extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821, extraPolicyDirs: ['/etc/helium/policies/managed'] });
    expect(report).toEqual({
      file: 'rpchat-alice.json',
      entries: [
        { path: '/etc/chromium/policies/managed/rpchat-alice.json', action: 'written' },
        { path: '/etc/helium/policies/managed/rpchat-alice.json', action: 'written' },
      ],
      complete: true,
    });
    expect((await client.browserPolicyRemove()).entries).toEqual([{ path: '/etc/chromium/policies/managed/rpchat-alice.json', action: 'removed' }]);
    // No user on the wire, and no empty extra-directory list either.
    expect(daemon.seen.filter((r) => r.op.startsWith('browser-policy'))).toEqual([
      { op: 'browser-policy-install', extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821, extraPolicyDirs: ['/etc/helium/policies/managed'] },
      { op: 'browser-policy-remove' },
    ]);
    client.close();
    await daemon.close();

    const older = fakeDaemon(sock);
    await older.listen();
    const outdated = new DaemonClient({ socketPath: sock, timeoutMs: 1000 });
    await expect(outdated.browserPolicyRemove()).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { op: 'browser-policy-remove' } });
    outdated.close();
    await older.close();
  });

  it('applies updates with the long timeout, maps daemon refusals, reports install info and waits for a restarted daemon', async () => {
    const sock = path.join(tmp, 'apply.sock');
    const install: InstallInfo = { systemInstall: true, current: '0.1.9', previous: '0.1.8', daemonVersion: '0.2.0' };
    const daemon = fakeDaemon(sock, { install, applyDelayMs: 400, restartDaemon: true });
    await daemon.listen();
    expect(APPLY_UPDATE_TIMEOUT_MS).toBe(5 * 60_000);
    // A 150 ms request timeout would kill the 400 ms apply; the apply timeout is what counts.
    const client = new DaemonClient({ socketPath: sock, timeoutMs: 150, applyTimeoutMs: 3000 });
    expect(await client.status()).toMatchObject({ connected: true, install });
    const update = { file: '/home/alice/.cache/rpchat-updater/pending/rpchat-0.2.0.AppImage', version: '0.2.0', sha512: 'ok' };
    expect(await client.applyUpdate(update)).toEqual({ version: '0.2.0', restartDaemon: true });
    expect(daemon.seen.at(-1)).toEqual({ op: 'apply-update', ...update });
    await expect(client.applyUpdate({ ...update, sha512: 'bad' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: /sha512 mismatch/, details: { daemonCode: 'INVALID' } });
    await expect(client.applyUpdate({ ...update, file: '/tmp/x.AppImage' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { daemonCode: 'REFUSED' } });
    // An apply that outlives even the long timeout fails like any other request.
    const impatient = new DaemonClient({ socketPath: sock, timeoutMs: 150, applyTimeoutMs: 100 });
    await expect(impatient.applyUpdate(update)).rejects.toThrow(/apply-update.*within 100 ms/);
    impatient.close();
    // The daemon restarts: waitForHello keeps trying until it is back.
    await daemon.close();
    expect(await client.waitForHello(300, 50)).toBe(false);
    const again = fakeDaemon(sock, { install });
    const back = client.waitForHello(5000, 50);
    setTimeout(() => void again.listen(), 200);
    expect(await back).toBe(true);
    expect(client.connected).toBe(true);
    expect((await client.status()).install).toEqual(install);
    client.close();
    await again.close();
  });
});

describe('system install detection', () => {
  it('decides from the real executable path and what the daemon reports', () => {
    expect(isSystemInstallExec('/opt/rpchat/current/rpchat')).toBe(true);
    expect(isSystemInstallExec('/opt/rpchat/current/rpchat', '/opt/rpchat/current/')).toBe(true);
    expect(isSystemInstallExec('/opt/rpchat/rpchat')).toBe(false);
    expect(isSystemInstallExec('/opt/rpchat/previous/rpchat')).toBe(false);
    expect(isSystemInstallExec('/opt/rpchat/currently/rpchat')).toBe(false);
    expect(isSystemInstallExec('/tmp/.mount_rpXYZ/rpchat')).toBe(false);
    expect(isSystemInstallExec('/x', '')).toBe(false);
    const connected = { connected: true, install: { systemInstall: true, current: '0.1.9', previous: '0.1.8', daemonVersion: '0.2.0' } };
    expect(systemInstallStatus({ execPath: '/opt/rpchat/current/rpchat', dir: '/opt/rpchat/current', appImage: false, daemon: connected })).toEqual({
      systemInstall: true, dir: '/opt/rpchat/current', execInDir: true, daemonSupportsUpdates: true, canSystemInstall: false, current: '0.1.9', previous: '0.1.8', daemonVersion: '0.2.0',
    });
    // Running from the directory without the daemon: not a system install (nothing can apply updates).
    expect(systemInstallStatus({ execPath: '/opt/rpchat/current/rpchat', dir: '/opt/rpchat/current', appImage: false, daemon: { connected: false } })).toEqual({
      systemInstall: false, dir: '/opt/rpchat/current', execInDir: true, daemonSupportsUpdates: false, canSystemInstall: false,
    });
    // An old daemon (no `install` in status) is connected but cannot apply updates.
    expect(systemInstallStatus({ execPath: '/opt/rpchat/current/rpchat', dir: '/opt/rpchat/current', appImage: false, daemon: { connected: true } })).toMatchObject({ systemInstall: true, daemonSupportsUpdates: false });
    // An AppImage launch can become a system install through the installer.
    expect(systemInstallStatus({ execPath: '/tmp/.mount_rp/rpchat', dir: '/opt/rpchat/current', appImage: true, daemon: connected })).toMatchObject({ systemInstall: false, execInDir: false, canSystemInstall: true, current: '0.1.9' });
    expect(systemInstallStatus({ execPath: undefined, dir: '/opt/rpchat/current', appImage: false, daemon: { connected: false } }).execInDir).toBe(false);
  });
});

describe('KeepaliveLink', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rpk-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const registration = { exec: '/usr/bin/rpchat', args: ['--hidden'], cwd: '/home/alice', env: { HOME: '/home/alice', DISPLAY: ':0' } };
  const until = async (cond: () => boolean, ms = 3000): Promise<void> => {
    const t0 = Date.now();
    while (!cond()) {
      if (Date.now() - t0 > ms) throw new Error('condition not met in time');
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it('backoff doubles from the initial delay up to the cap', () => {
    const b = { initial: 1000, max: 30_000 };
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => reconnectDelay(n, b))).toEqual([1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
    expect(reconnectDelay(0, b)).toBe(1000);
    expect(reconnectDelay(200, b)).toBe(30_000);
  });

  it('registers after hello, re-registers after the daemon restarts, and unregisters on an intended exit', async () => {
    const sock = path.join(tmp, 'k.sock');
    const daemon = fakeDaemon(sock);
    await daemon.listen();
    const link = new KeepaliveLink({ socketPath: sock, registration, backoffMs: { initial: 20, max: 100 }, timeoutMs: 1000 });
    expect(link.state).toBe('idle');
    link.start();
    await until(() => link.subscribed);
    expect(daemon.seen.map((r) => r.op)).toEqual(['hello', 'register', 'subscribe']);
    expect(daemon.registered()).toEqual([{ op: 'register', ...registration }]);
    expect(link.registrationCount).toBe(1);
    expect(link.attempts).toBe(0);
    // The daemon goes away: the link drops (the daemon sees a "crash") and reconnects with backoff.
    await daemon.close();
    await until(() => !link.registered);
    expect(daemon.crashed).toHaveLength(1);
    await until(() => link.attempts >= 2 && link.state === 'waiting');
    expect(link.state).toBe('waiting');
    expect(link.attempts).toBeGreaterThanOrEqual(2);
    const again = fakeDaemon(sock);
    await again.listen();
    await until(() => link.subscribed);
    expect(again.seen.map((r) => r.op)).toEqual(['hello', 'register', 'subscribe']);
    expect(link.registrationCount).toBe(2);
    expect(link.attempts).toBe(0);
    // An intended exit unregisters first; the daemon then has nothing to relaunch.
    await link.unregister();
    expect(link.state).toBe('stopped');
    expect(again.seen.map((r) => r.op)).toEqual(['hello', 'register', 'subscribe', 'unregister']);
    await until(() => again.registered().length === 0);
    expect(again.crashed).toHaveLength(0);
    await again.close();
    // Once stopped it stays stopped.
    link.start();
    expect(link.state).toBe('stopped');
  });

  it('subscribes after registering, dispatches pushed events between responses, and copes with a daemon without event push', async () => {
    const sock = path.join(tmp, 'ev.sock');
    const daemon = fakeDaemon(sock);
    await daemon.listen();
    const events: DaemonEvent[] = [];
    const link = new KeepaliveLink({ socketPath: sock, registration, backoffMs: { initial: 20, max: 100 }, timeoutMs: 1000 });
    const off = link.onEvent((e) => events.push(e));
    link.start();
    await until(() => link.subscribed);
    expect(daemon.seen.map((r) => r.op)).toEqual(['hello', 'register', 'subscribe']);
    expect(daemon.subscribed()).toEqual([['guard-attempt']]);
    const attempt: DaemonEvent = { ev: 'guard-attempt', at: '2026-09-14T12:00:00.000Z', kind: 'ipc', target: '/run/user/1000/hypr/x/.socket.sock', command: 'hyprctl', pid: 42, blocked: false, profile: 'rpchat-session', operation: 'connect', requested: 'wr' };
    daemon.push(attempt);
    await until(() => events.length === 1);
    expect(events[0]).toEqual(attempt);
    // An event arriving while a request is pending goes to the listeners; the response still answers the request.
    daemon.raw(`${JSON.stringify({ ...attempt, target: '/other' })}\n`);
    await until(() => events.length === 2);
    expect(events[1]!.target).toBe('/other');
    // Unknown `ev` names and junk lines are ignored without breaking the link.
    daemon.raw('{"ev":"weather","temp":3}\nnot json\n');
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(2);
    expect(link.registered).toBe(true);
    off();
    daemon.push(attempt);
    await new Promise((r) => setTimeout(r, 50));
    expect(events).toHaveLength(2);
    // After a reconnect the subscription is renewed.
    await daemon.close();
    await until(() => !link.registered);
    const again = fakeDaemon(sock);
    await again.listen();
    await until(() => link.subscribed);
    expect(again.seen.map((r) => r.op)).toEqual(['hello', 'register', 'subscribe']);
    await link.unregister();
    await again.close();
    // A daemon that predates `subscribe` refuses it: the link stays registered, just without events.
    const sock2 = path.join(tmp, 'old.sock');
    const old = fakeDaemon(sock2, { noSubscribe: true });
    await old.listen();
    const link2 = new KeepaliveLink({ socketPath: sock2, registration, backoffMs: { initial: 20, max: 100 }, timeoutMs: 1000 });
    link2.start();
    await until(() => old.seen.filter((r) => r.op === 'subscribe').length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(link2.registered).toBe(true);
    expect(link2.subscribed).toBe(false);
    // `events: []` skips the subscribe request entirely.
    const link3 = new KeepaliveLink({ socketPath: sock2, registration, backoffMs: { initial: 20, max: 100 }, timeoutMs: 1000, events: [] });
    link3.start();
    await until(() => old.registered().length === 2);
    expect(old.seen.filter((r) => r.op === 'subscribe')).toHaveLength(1);
    await link2.unregister();
    await link3.unregister();
    await old.close();
  });

  it('keeps retrying while no daemon is listening and resolves unregister immediately', async () => {
    const sock = path.join(tmp, 'none.sock');
    const link = new KeepaliveLink({ socketPath: sock, registration, backoffMs: { initial: 10, max: 40 }, timeoutMs: 500 });
    link.start();
    await until(() => link.attempts >= 3, 2000);
    expect(link.registered).toBe(false);
    await link.unregister();
    expect(link.state).toBe('stopped');
    // A refused registration is retried too (bad exec → INVALID), and close() drops without unregistering.
    const sock2 = path.join(tmp, 'refuse.sock');
    const daemon = fakeDaemon(sock2);
    await daemon.listen();
    const refused = new KeepaliveLink({ socketPath: sock2, registration: { ...registration, exec: 'relative' }, backoffMs: { initial: 10, max: 20 }, timeoutMs: 500 });
    refused.start();
    await until(() => daemon.seen.filter((r) => r.op === 'register').length >= 2, 2000);
    expect(refused.registered).toBe(false);
    refused.close();
    expect(daemon.registered()).toEqual([]);
    await daemon.close();
  });
});

describe('policy', () => {
  const base: AppSettings = defaultSettings();

  it('parses app.allowQuit and app.users, ignores unknown app keys, rejects wrong types', () => {
    expect(parsePolicy({ version: 1 }).app).toBeUndefined();
    expect(appPolicy(parsePolicy({ version: 1 }))).toEqual({ allowQuit: true, users: [] });
    expect(appPolicy(null)).toEqual({ allowQuit: true, users: [] });
    const p = parsePolicy({ version: 1, app: { allowQuit: false, users: ['alice', ' bob '], theme: 'x' } });
    expect(p.app).toEqual({ allowQuit: false, users: ['alice', 'bob'] });
    expect(appPolicy(p)).toEqual({ allowQuit: false, users: ['alice', 'bob'] });
    expect(parsePolicy({ version: 1, app: {} }).app).toEqual({});
    expect(appPolicy(parsePolicy({ version: 1, app: { allowQuit: true } }))).toEqual({ allowQuit: true, users: [] });
    // app.allowQuit is not a settings key: it never shows up as a managed path.
    expect(managedPaths(p)).toEqual([]);
    expect(applyPolicy(base, p).settings).toEqual(base);
    expect(() => parsePolicy({ version: 1, app: { allowQuit: 'no' } })).toThrow(/app.allowQuit must be a boolean/);
    expect(() => parsePolicy({ version: 1, app: { allowQuit: 0 } })).toThrow(/app.allowQuit must be a boolean/);
    expect(() => parsePolicy({ version: 1, app: { users: [] } })).toThrow(/app.users must be a non-empty array/);
    expect(() => parsePolicy({ version: 1, app: { users: 'alice' } })).toThrow(/app.users/);
    expect(() => parsePolicy({ version: 1, app: { users: ['alice', 3] } })).toThrow(/app.users/);
    expect(() => parsePolicy({ version: 1, app: { users: [''] } })).toThrow(/app.users/);
    expect(() => parsePolicy({ version: 1, app: 'no' })).toThrow(/app must be an object/);
    expect(() => parsePolicy({ version: 1, app: [] })).toThrow(/app must be an object/);
  });

  it('parses the dev block, leaves it absent by default and rejects wrong types', () => {
    expect(parsePolicy({ version: 1 }).dev).toBeUndefined();
    expect(parsePolicy({ version: 1, dev: {} }).dev).toEqual({});
    expect(parsePolicy({ version: 1, dev: { allow: false } }).dev).toEqual({ allow: false });
    expect(parsePolicy({ version: 1, dev: { allow: false, devTools: true } }).dev).toEqual({ allow: false, devTools: true });
    // Unknown keys are ignored here, as everywhere else; the daemon is the one that refuses them.
    expect(parsePolicy({ version: 1, dev: { allow: true, nonsense: 1 } }).dev).toEqual({ allow: true });
    // Not a settings key, so it never shows up as managed.
    expect(managedPaths(parsePolicy({ version: 1, dev: { allow: false } }))).toEqual([]);
    expect(() => parsePolicy({ version: 1, dev: { allow: 'no' } })).toThrow(/dev.allow must be a boolean/);
    expect(() => parsePolicy({ version: 1, dev: { devTools: 0 } })).toThrow(/dev.devTools must be a boolean/);
    expect(() => parsePolicy({ version: 1, dev: 'off' })).toThrow(/dev must be an object/);
    expect(() => parsePolicy({ version: 1, dev: [] })).toThrow(/dev must be an object/);
  });

  it('parses the guard block like the daemon and rejects what it rejects', () => {
    const full = parsePolicy({
      version: 1,
      app: { users: ['work'] },
      guard: { mode: 'enforce', protectApp: false, protectAppData: false, wallpaper: true, compositorIpc: 'deny', ipcGuard: 'off', ipcAllowCompositor: true, shell: 'noctalia', loginHelpers: ['/usr/lib/sddm/sddm-helper'], extraDenyPaths: ['~/.config/hypr/hyprpaper.conf', '@{HOME}/x'], extraDenySockets: ['/run/user/1000/foo.sock'], allowBinaries: ['/usr/bin/hyprctl'] },
    });
    // A bar and a wallpaper daemon can both be named, so neither can drive the other.
    const twoShells = parsePolicy({ version: 1, app: { users: ['a'] }, guard: { shell: ['noctalia', 'hyprpaper'] } });
    expect(twoShells.guard?.shell).toEqual(['noctalia', 'hyprpaper']);
    expect(full.guard).toEqual({ mode: 'enforce', protectApp: false, protectAppData: false, wallpaper: true, compositorIpc: 'deny', ipcGuard: 'off', ipcAllowCompositor: true, shell: 'noctalia', loginHelpers: ['/usr/lib/sddm/sddm-helper'], extraDenyPaths: ['~/.config/hypr/hyprpaper.conf', '@{HOME}/x'], extraDenySockets: ['/run/user/1000/foo.sock'], allowBinaries: ['/usr/bin/hyprctl'] });
    // `auto` is the default and the only other value; a `require` that refuses to engage the
    // guard on an unsupported kernel is deliberately not offered.
    expect(parsePolicy({ version: 1, app: { users: ['a'] }, guard: { mode: 'audit', ipcGuard: 'auto' } }).guard?.ipcGuard).toBe('auto');
    // Opt-in, two values, absent unless written — exactly as the daemon parses it.
    expect(parsePolicy({ version: 1, app: { users: ['a'] }, guard: { mode: 'audit', noctaliaPluginSources: 'allow' } }).guard?.noctaliaPluginSources).toBe('allow');
    expect(parsePolicy({ version: 1, guard: { noctaliaPluginSources: 'deny' } }).guard).toEqual({ noctaliaPluginSources: 'deny' });
    expect(parsePolicy({ version: 1, guard: { mode: 'off' } }).guard?.noctaliaPluginSources).toBeUndefined();
    expect(guardMode(full)).toBe('enforce');
    expect(guardMode(parsePolicy({ version: 1 }))).toBe('off');
    expect(guardMode(parsePolicy({ version: 1, guard: {} }))).toBe('off');
    expect(guardMode(null)).toBe('off');
    expect(parsePolicy({ version: 1, guard: { mode: 'off' } }).guard).toEqual({ mode: 'off' });
    const bad: unknown[] = [
      { version: 1, guard: 'on' },
      { version: 1, guard: { mode: 'on' } },
      { version: 1, guard: { mode: 'audit' } },
      { version: 1, app: { users: ['a'] }, guard: { compositorIpc: 'maybe' } },
      { version: 1, app: { users: ['a'] }, guard: { ipcGuard: 'require' } },
      { version: 1, app: { users: ['a'] }, guard: { ipcGuard: true } },
      { version: 1, app: { users: ['a'] }, guard: { noctaliaPluginSources: 'yes' } },
      { version: 1, app: { users: ['a'] }, guard: { noctaliaPluginSources: true } },
      { version: 1, app: { users: ['a'] }, guard: { noctaliaPluginSources: 'Allow' } },
      { version: 1, app: { users: ['a'] }, guard: { shell: 'waybar' } },
      { version: 1, app: { users: ['a'] }, guard: { shell: ['noctalia', 'waybar'] } },
      { version: 1, app: { users: ['a'] }, guard: { shell: [] } },
      { version: 1, app: { users: ['a'] }, guard: { protectApp: 'yes' } },
      { version: 1, app: { users: ['a'] }, guard: { loginHelpers: [] } },
      { version: 1, app: { users: ['a'] }, guard: { loginHelpers: ['sddm-helper'] } },
      { version: 1, app: { users: ['a'] }, guard: { extraDenyPaths: ['/a b'] } },
      { version: 1, app: { users: ['a'] }, guard: { allowBinaries: ['~/bin/x'] } },
      { version: 1, app: { users: ['a'] }, guard: { extraDenySockets: [''] } },
    ];
    for (const v of bad) expect(() => parsePolicy(v), JSON.stringify(v)).toThrow(/Invalid policy file/);
    expect(() => parsePolicy({ version: 1, guard: { mode: 'audit' } })).toThrow(/guard.mode needs app.users/);
    // Unknown guard keys are ignored here (the daemon rejects them on write).
    expect(parsePolicy({ version: 1, app: { users: ['a'] }, guard: { mode: 'audit', reassert: true } }).guard).toEqual({ mode: 'audit' });
  });

  it('parses and validates the policy file', () => {
    const policy = parsePolicy({ version: 1, managedBy: 'IT', settings: { autonomy: { maxSelfWakesPerHour: 5 }, maxInputLockMs: 20_000, permissions: { functionAllow: { system: false, 'media.playVideo': false } }, web: { allowlist: ['a.example'] } }, inputLock: { maxDurationMs: 10_000, enabled: true } });
    expect(managedPaths(policy)).toEqual(['autonomy.maxSelfWakesPerHour', 'maxInputLockMs', 'permissions.functionAllow.media.playVideo', 'permissions.functionAllow.system', 'web.allowlist']);
    expect(() => parsePolicy({ version: 1, settings: { permissions: { functionAllow: { system: 'off' } } } })).toThrow(/permissions.functionAllow/);
    // `moduleAllow` is what the map was called before permissions went per function; its module
    // keys still mean the same thing, so an older policy file keeps working.
    const legacy = parsePolicy({ version: 1, settings: { permissions: { moduleAllow: { system: false } } } });
    expect(legacy.settings?.permissions?.functionAllow).toEqual({ system: false });
    expect(managedPaths(legacy)).toEqual(['permissions.functionAllow.system']);
    expect(() => parsePolicy({ version: 2 })).toThrow(/version must be 1/);
    expect(() => parsePolicy({ version: 1, settings: { maxInputLockMs: 'x' } })).toThrow(/maxInputLockMs/);
    expect(() => parsePolicy({ version: 1, settings: { displayBackend: 'kde' } })).toThrow(/displayBackend/);
    expect(managedPaths(null)).toEqual([]);
    const updates = parsePolicy({ version: 1, settings: { updates: { enabled: false, automatic: true } } });
    expect(updates.settings?.updates).toEqual({ enabled: false, automatic: true });
    expect(managedPaths(updates)).toEqual(['updates.automatic', 'updates.enabled']);
    // allowDowngrade is a daemon rule: accepted, kept, never a managed path.
    const downgrade = parsePolicy({ version: 1, settings: { updates: { allowDowngrade: true } } });
    expect(downgrade.settings?.updates).toEqual({ allowDowngrade: true });
    expect(managedPaths(downgrade)).toEqual([]);
    expect(() => parsePolicy({ version: 1, settings: { updates: { allowDowngrade: 'yes' } } })).toThrow(/allowDowngrade must be a boolean/);
    expect(managedPaths(parsePolicy({ version: 1, settings: { updates: {} } }))).toEqual([]);
    expect(() => parsePolicy({ version: 1, settings: { updates: { enabled: 'no' } } })).toThrow(/updates.enabled must be a boolean/);
  });

  it('parses and applies the browser block', () => {
    const policy = parsePolicy({ version: 1, settings: { browser: { allowBlocking: false, allowEval: false, allowHistory: true } } });
    expect(policy.settings?.browser).toEqual({ allowBlocking: false, allowEval: false, allowHistory: true });
    expect(managedPaths(policy)).toEqual(['browser.allowBlocking', 'browser.allowEval', 'browser.allowHistory']);
    expect(managedPaths(parsePolicy({ version: 1, settings: { browser: {} } }))).toEqual([]);
    expect(() => parsePolicy({ version: 1, settings: { browser: { allowEval: 'no' } } })).toThrow(/browser.allowEval must be a boolean/);
    expect(() => parsePolicy({ version: 1, settings: { browser: { allowEval: 'yes' } } })).toThrow(/browser.allowEval/);
    // Unknown keys inside the block are ignored (the daemon rejects them; the app applies what it knows).
    // The home page is one of them since it became a character's to set: sdk.browser.setHomePage.
    expect(parsePolicy({ version: 1, settings: { browser: { bridgePort: 1, homePage: 'https://home.test/' } } }).settings?.browser).toEqual({});
    const applied = applyPolicy(base, parsePolicy({ version: 1, settings: { browser: { allowEval: false } } }));
    expect(applied.settings.browser).toEqual({ ...base.browser, allowEval: false });
    expect(applied.managed).toEqual(['browser.allowEval']);
    const { allowEval: _managed, ...rest } = base.browser;
    void _managed;
    expect(stripManagedPatch({ browser: { ...base.browser, allowEval: true, homePage: 'https://x.test/' } }, ['browser.allowEval'])).toEqual({ browser: { ...rest, homePage: 'https://x.test/' } });
  });

  it('pins the allowed extensions and the sites read with the user sign-in as whole lists', () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const policy = parsePolicy({
      version: 1,
      settings: { browser: { autoLaunch: false, trustedExtensionIds: [id, id], fetchOrigins: [{ packId: '*', origin: 'Example.com' }, { packId: 'my-pack', origin: 'https://*.example.org', approvedAt: '2026-12-10T00:00:00Z' }, { packId: '*', origin: 'example.com/' }] } },
    });
    // Deduplicated, and the sites normalised as Settings → Browser stores them.
    expect(policy.settings?.browser).toEqual({
      autoLaunch: false,
      trustedExtensionIds: [id],
      fetchOrigins: [
        { packId: '*', origin: 'https://example.com' },
        { packId: 'my-pack', origin: 'https://*.example.org', approvedAt: '2026-12-10T00:00:00Z' },
      ],
    });
    expect(managedPaths(policy)).toEqual(['browser.autoLaunch', 'browser.fetchOrigins', 'browser.trustedExtensionIds']);
    const user = { ...base, browser: { ...base.browser, trustedExtensionIds: ['ppppppppppppppppaaaaaaaaaaaaaaaa'], fetchOrigins: [{ packId: 'x', origin: 'https://x.test', approvedAt: 'then' }] } };
    const applied = applyPolicy(user, policy).settings.browser;
    // The policy's lists replace the user's outright; nothing of theirs is merged in.
    expect(applied.trustedExtensionIds).toEqual([id]);
    expect(applied.fetchOrigins).toEqual([
      { packId: '*', origin: 'https://example.com', approvedAt: '' },
      { packId: 'my-pack', origin: 'https://*.example.org', approvedAt: '2026-12-10T00:00:00Z' },
    ]);
    expect(applied.autoLaunch).toBe(false);
    expect(applied.allowEval).toBe(base.browser.allowEval);
    // An empty list is a real pin: nothing allowed.
    expect(applyPolicy(user, parsePolicy({ version: 1, settings: { browser: { fetchOrigins: [] } } })).settings.browser.fetchOrigins).toEqual([]);
    expect(stripManagedPatch({ browser: { ...user.browser, trustedExtensionIds: [] } }, ['browser.trustedExtensionIds']).browser).not.toHaveProperty('trustedExtensionIds');

    expect(() => parsePolicy({ version: 1, settings: { browser: { trustedExtensionIds: ['nope'] } } })).toThrow(/"nope" is not an extension id/);
    expect(() => parsePolicy({ version: 1, settings: { browser: { trustedExtensionIds: id } } })).toThrow(/trustedExtensionIds must be an array of strings/);
    expect(() => parsePolicy({ version: 1, settings: { browser: { fetchOrigins: 'example.com' } } })).toThrow(/fetchOrigins must be an array/);
    expect(() => parsePolicy({ version: 1, settings: { browser: { fetchOrigins: [{ packId: 'My Pack', origin: 'example.com' }] } } })).toThrow(/fetchOrigins\[0\]\.packId/);
    for (const origin of ['https://example.com/path', 'localhost', '*.com', '', 7]) {
      expect(() => parsePolicy({ version: 1, settings: { browser: { fetchOrigins: [{ packId: '*', origin }] } } }), String(origin)).toThrow(/fetchOrigins\[0\]\.origin/);
    }
  });

  it('parses and applies the media block one number at a time', () => {
    const policy = parsePolicy({ version: 1, settings: { media: { maxConcurrent: { video: 1 }, maxQueued: { video: 2, audio: 0 } } } });
    expect(policy.settings?.media).toEqual({ maxConcurrent: { video: 1 }, maxQueued: { video: 2, audio: 0 } });
    expect(managedPaths(policy)).toEqual(['media.maxConcurrent.video', 'media.maxQueued.audio', 'media.maxQueued.video']);
    expect(managedPaths(parsePolicy({ version: 1, settings: { media: {} } }))).toEqual([]);
    // Unknown kinds inside a side are ignored, the way unknown keys are everywhere else.
    expect(parsePolicy({ version: 1, settings: { media: { maxConcurrent: { gif: 2 } } } }).settings?.media).toEqual({ maxConcurrent: {} });
    expect(() => parsePolicy({ version: 1, settings: { media: { maxConcurrent: { image: -2 } } } })).toThrow(/media.maxConcurrent.image must be a non-negative number, or -1 for unlimited/);
    expect(() => parsePolicy({ version: 1, settings: { media: { maxQueued: 4 } } })).toThrow(/media.maxQueued must be an object/);
    // A pinned number replaces only itself: the other five stay the user's.
    const applied = applyPolicy(base, policy);
    expect(applied.settings.media).toEqual({
      maxConcurrent: { ...base.media.maxConcurrent, video: 1 },
      maxQueued: { ...base.media.maxQueued, video: 2, audio: 0 },
    });
    expect(stripManagedPatch({ media: { maxConcurrent: { image: 5, video: 9, audio: 1 }, maxQueued: base.media.maxQueued } }, ['media.maxConcurrent.video'])).toEqual({
      media: { maxConcurrent: { image: 5, audio: 1 }, maxQueued: base.media.maxQueued },
    });
  });

  it('pins the sandbox limits, debug, window, senses-timing and update-interval settings', () => {
    const policy = parsePolicy({
      version: 1,
      settings: {
        runLimits: { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024 },
        debug: { showModelTraffic: false },
        closeToTray: false,
        mediaAlwaysOnTop: false,
        senses: { pollMs: 2000, idleThresholdMs: 60_000, appIdleThresholdMs: 600_000 },
        updates: { checkIntervalHours: 24 },
      },
    });
    expect(managedPaths(policy)).toEqual([
      'closeToTray',
      'debug.showModelTraffic',
      'mediaAlwaysOnTop',
      'runLimits.memoryBytes',
      'runLimits.timeoutMs',
      'senses.appIdleThresholdMs',
      'senses.idleThresholdMs',
      'senses.pollMs',
      'updates.checkIntervalHours',
    ]);
    const user: AppSettings = { ...base, closeToTray: true, mediaAlwaysOnTop: true, debug: { showModelTraffic: true }, updates: { automatic: true, checkIntervalHours: 1 } };
    const applied = applyPolicy(user, policy).settings;
    // Each limit is pinned on its own: the four the policy leaves out stay the user's.
    expect(applied.runLimits).toEqual({ ...base.runLimits, timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024 });
    expect(applied.debug.showModelTraffic).toBe(false);
    expect(applied.closeToTray).toBe(false);
    expect(applied.mediaAlwaysOnTop).toBe(false);
    expect(applied.senses).toEqual({ ...base.senses, pollMs: 2000, idleThresholdMs: 60_000, appIdleThresholdMs: 600_000 });
    expect(applied.updates).toEqual({ automatic: true, checkIntervalHours: 24 });
    // A settings patch cannot move any of them.
    expect(
      stripManagedPatch({ closeToTray: true, theme: 'dark', runLimits: { ...base.runLimits, timeoutMs: 1, cpuMs: 9 }, updates: { automatic: false, checkIntervalHours: 1 } }, managedPaths(policy)),
    ).toEqual({ theme: 'dark', runLimits: { ...base.runLimits, cpuMs: 9, memoryBytes: undefined, timeoutMs: undefined }, updates: { automatic: false } });
    // Floors, not caps: below one, or -1, is refused.
    expect(() => parsePolicy({ version: 1, settings: { runLimits: { timeoutMs: 99 } } })).toThrow(/runLimits\.timeoutMs must be a number ≥ 100/);
    expect(() => parsePolicy({ version: 1, settings: { runLimits: { maxHostCalls: -1 } } })).toThrow(/runLimits\.maxHostCalls must be a number ≥ 1/);
    expect(() => parsePolicy({ version: 1, settings: { runLimits: 5 } })).toThrow(/runLimits must be an object/);
    expect(() => parsePolicy({ version: 1, settings: { senses: { pollMs: 10 } } })).toThrow(/senses\.pollMs must be a number ≥ 1000/);
    expect(() => parsePolicy({ version: 1, settings: { updates: { checkIntervalHours: 0 } } })).toThrow(/checkIntervalHours must be a number ≥ 1/);
    expect(() => parsePolicy({ version: 1, settings: { updates: { forceRestart: 'yes' } } })).toThrow(/updates\.forceRestart must be a boolean/);
    expect(() => parsePolicy({ version: 1, settings: { updates: { restartCountdownSeconds: 5 } } })).toThrow(/restartCountdownSeconds must be a number from 10 to 3600/);
    expect(() => parsePolicy({ version: 1, settings: { updates: { restartCountdownSeconds: 7200 } } })).toThrow(/restartCountdownSeconds must be a number from 10 to 3600/);
    expect(() => parsePolicy({ version: 1, settings: { debug: { showModelTraffic: 'yes' } } })).toThrow(/debug\.showModelTraffic must be a boolean/);
    expect(() => parsePolicy({ version: 1, settings: { closeToTray: 'no' } })).toThrow(/closeToTray must be a boolean/);
  });

  it('pins the forced restart and its countdown', () => {
    const policy = parsePolicy({ version: 1, settings: { updates: { forceRestart: true, restartCountdownSeconds: 120.4 } } });
    expect(managedPaths(policy)).toEqual(['updates.forceRestart', 'updates.restartCountdownSeconds']);
    const applied = applyPolicy({ ...base, updates: { automatic: true, checkIntervalHours: 6, forceRestart: false, restartCountdownSeconds: 30 } }, policy).settings;
    expect(applied.updates).toEqual({ automatic: true, checkIntervalHours: 6, forceRestart: true, restartCountdownSeconds: 120 });
    expect(stripManagedPatch({ updates: { automatic: false, checkIntervalHours: 6, forceRestart: false, restartCountdownSeconds: 10 } }, managedPaths(policy))).toEqual({ updates: { automatic: false, checkIntervalHours: 6 } });
  });

  it('takes -1 as unlimited on every cap, and as no floor on the autonomy floors', () => {
    const policy = parsePolicy({
      version: 1,
      settings: {
        autonomy: { maxSelfWakesPerHour: -1, maxConsecutiveSelfWakes: -1, maxTimersPerSession: -1, minRepeatIntervalMs: -1, minDelayMs: -1 },
        maxInputLockMs: -1,
        memory: { maxEntriesPerCharacter: -1, promptBudgetTokens: -1 },
        media: { maxConcurrent: { image: -1 }, maxQueued: { video: -1 } },
      },
      inputLock: { maxDurationMs: -1 },
    });
    expect(policy.settings?.autonomy).toEqual({ maxSelfWakesPerHour: -1, maxConsecutiveSelfWakes: -1, maxTimersPerSession: -1, minRepeatIntervalMs: 0, minDelayMs: 0 });
    expect(policy.settings?.memory).toEqual({ maxEntriesPerCharacter: -1, promptBudgetTokens: -1 });
    expect(policy.settings?.media).toEqual({ maxConcurrent: { image: -1 }, maxQueued: { video: -1 } });
    expect(policy.inputLock?.maxDurationMs).toBe(-1);
    // Neither side caps the other when both are unlimited.
    expect(applyPolicy(base, policy).settings.maxInputLockMs).toBe(-1);
    // An unlimited app-side cap still yields to a finite daemon one, and a disabled lock pins it to 1 s.
    const capped = parsePolicy({ version: 1, settings: { maxInputLockMs: -1 }, inputLock: { maxDurationMs: 10_000 } });
    expect(applyPolicy(base, capped).settings.maxInputLockMs).toBe(10_000);
    expect(applyPolicy({ ...base, maxInputLockMs: -1 }, parsePolicy({ version: 1, inputLock: { enabled: false } })).settings.maxInputLockMs).toBe(1000);
    expect(applyPolicy({ ...base, maxInputLockMs: 60_000 }, parsePolicy({ version: 1, inputLock: { maxDurationMs: -1 } })).settings.maxInputLockMs).toBe(60_000);
    // Only -1: other negatives, and -1 on numbers that are not caps, are still refused.
    expect(() => parsePolicy({ version: 1, settings: { autonomy: { maxSelfWakesPerHour: -2 } } })).toThrow(/maxSelfWakesPerHour must be a non-negative number, or -1/);
    expect(() => parsePolicy({ version: 1, settings: { maxInputLockMs: -2 } })).toThrow(/maxInputLockMs must be a number ≥ 1000, or -1/);
    expect(() => parsePolicy({ version: 1, settings: { memory: { consolidateEveryTurns: -1 } } })).toThrow(/consolidateEveryTurns must be a non-negative number$/);
    expect(() => parsePolicy({ version: 1, inputLock: { emergencyHoldMs: -1 } })).toThrow(/emergencyHoldMs/);
  });

  it('applyPolicy pins updates.automatic and switches it off when updates are disabled', () => {
    const pinned = applyPolicy({ ...base, updates: { automatic: true, checkIntervalHours: 6 } }, parsePolicy({ version: 1, settings: { updates: { automatic: false } } }));
    expect(pinned.settings.updates).toEqual({ automatic: false, checkIntervalHours: 6 });
    expect(pinned.managed).toEqual(['updates.automatic']);
    const disabled = applyPolicy({ ...base, updates: { automatic: true, checkIntervalHours: 6 } }, parsePolicy({ version: 1, settings: { updates: { enabled: false } } }));
    expect(disabled.settings.updates.automatic).toBe(false);
    expect(disabled.managed).toEqual(['updates.enabled']);
    expect(stripManagedPatch({ updates: { automatic: true, checkIntervalHours: 1 } }, ['updates.automatic'])).toEqual({ updates: { checkIntervalHours: 1 } });
  });

  it('applyPolicy forces keys and caps the lock; stripManagedPatch drops managed paths', () => {
    const policy = parsePolicy({ version: 1, settings: { autonomy: { maxSelfWakesPerHour: 5 }, maxInputLockMs: 20_000, permissions: { functionAllow: { system: false, 'ui.notify': false } }, memory: { enabled: false } }, inputLock: { maxDurationMs: 10_000 } });
    const { settings, managed } = applyPolicy({ ...base, permissions: { functionAllow: { web: true } } }, policy);
    expect(settings.autonomy).toEqual({ ...base.autonomy, maxSelfWakesPerHour: 5 });
    expect(settings.maxInputLockMs).toBe(10_000); // policy 20 000 capped by the daemon hard max
    expect(settings.permissions.functionAllow).toEqual({ web: true, system: false, 'ui.notify': false });
    // A function entry beats its module's, so a pinned module has to drop the stored ones under it.
    const pinnedModule = applyPolicy({ ...base, permissions: { functionAllow: { 'system.openUrl': true, 'ui.notify': true } } }, policy);
    expect(pinnedModule.settings.permissions.functionAllow).toEqual({ system: false, 'ui.notify': false });
    expect(settings.memory.enabled).toBe(false);
    expect(managed).toEqual(['autonomy.maxSelfWakesPerHour', 'maxInputLockMs', 'memory.enabled', 'permissions.functionAllow.system', 'permissions.functionAllow.ui.notify']);
    expect(applyPolicy(base, null)).toEqual({ settings: base, managed: [] });
    const patch = stripManagedPatch(
      { maxInputLockMs: 1, theme: 'dark', autonomy: { maxSelfWakesPerHour: 99, maxTimersPerSession: 3 } as AppSettings['autonomy'], permissions: { functionAllow: { system: true, 'ui.notify': true, web: false } } },
      managed,
    );
    expect(patch).toEqual({ theme: 'dark', autonomy: { maxTimersPerSession: 3 }, permissions: { functionAllow: { web: false } } });
  });

  it('loads from disk and re-reads when the mtime changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-policy-'));
    const file = path.join(tmp, 'policy.json');
    const watcher = new PolicyWatcher(file, undefined, sandboxedSources(tmp));
    expect(await watcher.current()).toMatchObject({ present: false, policy: null, managed: [], app: { allowQuit: true, users: [] } });
    expect((await loadPolicy(file, sandboxedSources(tmp))).present).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ version: 1, managedBy: 'IT', settings: { maxInputLockMs: 5000 } }));
    fs.utimesSync(file, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    expect(await watcher.current()).toMatchObject({ present: true, managedBy: 'IT', managed: ['maxInputLockMs'] });
    fs.writeFileSync(file, JSON.stringify({ version: 1, settings: { displayBackend: 'electron' } }));
    expect((await watcher.current()).managed).toEqual(['displayBackend']);
    fs.writeFileSync(file, JSON.stringify({ version: 1, app: { allowQuit: false, users: ['alice'] } }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
    expect((await watcher.current()).app).toEqual({ allowQuit: false, users: ['alice'] });
    fs.writeFileSync(file, '{bad');
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const broken = await watcher.current();
    expect(broken.present).toBe(true);
    expect(broken.error).toMatch(/JSON|policy/);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('guard status and attempt log', () => {
  const engaged: GuardInfo = { available: true, mode: 'audit', loaded: ['rpchat-session', 'rpchat-app'], users: ['work'], residual: ['audit mode: nothing is blocked'], pamConfigured: true, shell: 'noctalia', compositor: 'hyprland', appliedAt: '2026-09-14T12:00:00.000Z' };
  const policy = parsePolicy({ version: 1, app: { users: ['work'] }, guard: { mode: 'audit' } });

  it('guardStatusOf combines the policy with what the daemon reports', () => {
    expect(guardStatusOf({ policy, daemon: { connected: true, guard: engaged } })).toEqual({ ...engaged, configured: true, daemonSupportsGuard: true });
    // Off in the policy but still loaded: reported as-is (the daemon unloads on its next apply).
    expect(guardStatusOf({ policy: parsePolicy({ version: 1 }), daemon: { connected: true, guard: engaged } })).toMatchObject({ configured: false, mode: 'audit', loaded: engaged.loaded });
    // No daemon: only the policy side is known.
    expect(guardStatusOf({ policy, daemon: { connected: false } })).toEqual({ configured: true, daemonSupportsGuard: false, available: false, mode: 'audit', loaded: [], users: ['work'], residual: ['the daemon is not connected; nothing is engaged'] });
    expect(guardStatusOf({ policy: null, daemon: { connected: false } })).toEqual({ configured: false, daemonSupportsGuard: false, available: false, mode: 'off', loaded: [], users: [], residual: [] });
    // An old daemon answers status without `guard`.
    expect(guardStatusOf({ policy, daemon: { connected: true } }).residual[0]).toContain('predates the session guard');
  });

  it('GuardAttemptLog keeps the newest 50 without the ev tag', () => {
    const log = new GuardAttemptLog(3);
    const ev = (n: number): DaemonEvent => ({ ev: 'guard-attempt', at: `t${n}`, kind: 'config', target: `/f${n}`, command: 'vim', pid: n, blocked: false, profile: 'rpchat-session', operation: 'open' });
    expect(log.push(ev(1))).toEqual({ at: 't1', kind: 'config', target: '/f1', command: 'vim', pid: 1, blocked: false, profile: 'rpchat-session', operation: 'open' });
    for (const n of [2, 3, 4]) log.push(ev(n));
    expect(log.list().map((r) => r.pid)).toEqual([4, 3, 2]);
    expect(new GuardAttemptLog().list()).toEqual([]);
  });

  it('DaemonClient reports guard in status and maps guard-apply/guard-status', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-guard-'));
    const sock = path.join(tmp, 'g.sock');
    const daemon = fakeDaemon(sock, { guard: engaged });
    await daemon.listen();
    const client = new DaemonClient({ socketPath: sock, timeoutMs: 1000 });
    expect((await client.status()).guard).toEqual(engaged);
    expect(await client.guardStatus()).toEqual(engaged);
    expect(await client.guardApply()).toEqual(engaged);
    expect(daemon.guardApplies()).toBe(1);
    client.close();
    await daemon.close();
    // An old daemon: INVALID → INVALID_ARGUMENT, and no guard in status.
    const old = fakeDaemon(sock);
    await old.listen();
    const client2 = new DaemonClient({ socketPath: sock, timeoutMs: 1000 });
    expect((await client2.status()).guard).toBeUndefined();
    await expect(client2.guardApply()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { daemonCode: 'INVALID' } });
    client2.close();
    await old.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('SystemIntegration exposes guard status, guardApply, the attempt log and passes --guard to the installer', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-guard-int-'));
    const sock = path.join(tmp, 'g.sock');
    const daemon = fakeDaemon(sock, { guard: engaged });
    await daemon.listen();
    const resources = path.join(tmp, 'resources');
    fs.mkdirSync(path.join(resources, 'system'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'system', 'install.sh'), '#!/bin/sh\necho ok\n');
    const policyPath = path.join(tmp, 'policy.json');
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, app: { users: ['work'] }, guard: { mode: 'audit' } }));
    const commands: string[][] = [];
    const log = new GuardAttemptLog();
    const integration = new SystemIntegration({
      platform: 'linux',
      daemon: new DaemonClient({ socketPath: sock, timeoutMs: 1000 }),
      policy: new PolicyWatcher(policyPath, undefined, sandboxedSources(tmp)),
      resourcesDirs: [resources],
      homeDir: path.join(tmp, 'home'),
      appBin: '/opt/rpchat/current/rpchat',
      userName: 'work',
      guardLog: log,
      run: async (file, args) => {
        commands.push([file, ...args]);
        return { code: 0, stdout: file === 'id' ? 'work rpchat\n' : '[ok]\n', stderr: '' };
      },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    });
    const status = await integration.status();
    expect(status.guard).toEqual({ ...engaged, configured: true, daemonSupportsGuard: true });
    expect((await integration.guardApply()).guard.loaded).toEqual(engaged.loaded);
    expect(daemon.guardApplies()).toBe(1);
    log.push({ ev: 'guard-attempt', at: 't', kind: 'signal', target: 'rpchat-app', command: 'kill', pid: 9, blocked: false, profile: 'rpchat-session', operation: 'signal' });
    expect(await integration.guardAttempts()).toEqual([{ at: 't', kind: 'signal', target: 'rpchat-app', command: 'kill', pid: 9, blocked: false, profile: 'rpchat-session', operation: 'signal' }]);
    await integration.install({ autostart: false });
    expect(commands.at(-1)!.slice(-1)).toEqual(['--guard']);
    // Without the guard in the policy the flag stays off.
    fs.writeFileSync(policyPath, JSON.stringify({ version: 1, app: { users: ['work'] } }));
    await new Promise((r) => setTimeout(r, 20));
    await integration.install({ autostart: false });
    expect(commands.at(-1)).not.toContain('--guard');
    await daemon.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('SystemIntegration.createPolicy', () => {
  const base: AppSettings = defaultSettings();

  it('policyTemplate seeds a valid policy from the current settings', () => {
    const settings: AppSettings = { ...base, maxInputLockMs: 42_000, displayBackend: 'electron', web: { ...base.web, allowlist: ['a.example'] }, permissions: { functionAllow: { desktop: false } }, updates: { automatic: false, checkIntervalHours: 6 } };
    const text = policyTemplate(settings, 'alice');
    expect(text.endsWith('}\n')).toBe(true);
    const json = JSON.parse(text) as Record<string, unknown>;
    expect(json).toMatchObject({ version: 1, managedBy: '', inputLock: { enabled: true, maxDurationMs: 42_000, emergencyKey: 'esc', emergencyHoldMs: 5000 } });
    // The quit/relaunch and session-guard sections are present but off, with the user pre-filled.
    expect(json.app).toEqual({ allowQuit: true, users: ['alice'], ...DEFAULT_APP_RESTRICTIONS });
    expect(json.guard).toMatchObject({ mode: 'off', protectApp: true, wallpaper: true, compositorIpc: 'shell-only', shell: 'auto' });
    // Every restriction is present at its permissive default, so a new policy changes nothing until edited.
    expect(JSON.parse(policyTemplate(settings)).app).toEqual({ allowQuit: true, ...DEFAULT_APP_RESTRICTIONS });
    expect(json.settings).toMatchObject({ maxInputLockMs: 42_000, autonomy: base.autonomy, permissions: { functionAllow: { desktop: false } }, web: { allowlist: ['a.example'] }, desktop: { launchAllowlist: [] }, memory: base.memory, displayBackend: 'electron', updates: { enabled: true, automatic: false } });
    expect((json.settings as { senses: object }).senses).toEqual({
      includeInPrompt: base.senses.includeInPrompt,
      watchDirs: base.senses.watchDirs,
      calendarSources: base.senses.calendarSources,
      pollMs: base.senses.pollMs,
      idleThresholdMs: base.senses.idleThresholdMs,
      appIdleThresholdMs: base.senses.appIdleThresholdMs,
    });
    expect(json.settings).toMatchObject({ runLimits: base.runLimits, debug: base.debug, closeToTray: base.closeToTray, mediaAlwaysOnTop: base.mediaAlwaysOnTop, updates: { checkIntervalHours: 6 } });
    // Round-trips through the app's parser without problems, with every key managed.
    const parsed = parsePolicy(json);
    expect(managedPaths(parsed)).toEqual(expect.arrayContaining(['maxInputLockMs', 'autonomy.maxSelfWakesPerHour', 'permissions.functionAllow.desktop', 'web.allowlist', 'desktop.launchAllowlist', 'memory.enabled', 'senses.watchDirs', 'displayBackend', 'updates.automatic', 'updates.enabled', 'updates.checkIntervalHours', 'runLimits.timeoutMs', 'debug.showModelTraffic', 'closeToTray', 'mediaAlwaysOnTop', 'senses.pollMs']));
  });

  it('parses, calls the daemon, refreshes the watcher and maps daemon errors', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-pol-'));
    const sock = path.join(tmp, 'd.sock');
    const policyPath = path.join(tmp, 'policy.json');
    const daemon = fakeDaemon(sock, { policyPath });
    await daemon.listen();
    const client = new DaemonClient({ socketPath: sock, timeoutMs: 2000 });
    const integration = new SystemIntegration({
      platform: 'linux',
      daemon: client,
      policy: new PolicyWatcher(policyPath, undefined, sandboxedSources(tmp)),
      resourcesDirs: [],
      homeDir: path.join(tmp, 'home'),
      appBin: '/opt/rpchat',
      userName: 'alice',
      udevRulePath: path.join(tmp, 'rules'),
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    });
    const before = await integration.status();
    expect(before.daemon.connected).toBe(true);
    expect(before.policy).toMatchObject({ present: false, canCreate: true });

    // Invalid JSON and invalid policies are rejected before the daemon is involved.
    await expect(integration.createPolicy('{oops')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { problems: [expect.stringMatching(/not valid JSON/)] } });
    await expect(integration.createPolicy(JSON.stringify({ version: 2, settings: { maxInputLockMs: 'x' } }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { problems: ['version must be 1', 'settings.maxInputLockMs must be a number ≥ 1000, or -1 for unlimited'] } });
    expect(daemon.seen.filter((r) => r.op === 'set-policy')).toHaveLength(0);
    // The daemon's stricter validation (unknown keys) is surfaced as INVALID_ARGUMENT too.
    await expect(integration.createPolicy(JSON.stringify({ version: 1, settings: { theme: 'dark' } }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: /settings.theme/, details: { daemonCode: 'INVALID' } });
    expect(fs.existsSync(policyPath)).toBe(false);

    const text = (await integration.policyTemplate({ ...base, maxInputLockMs: 15_000 })).replace('"managedBy": ""', '"managedBy": "alice"');
    const after = await integration.createPolicy(text);
    expect(daemon.seen.filter((r) => r.op === 'set-policy')).toHaveLength(2);
    expect(after.policy).toMatchObject({ present: true, canCreate: false, path: policyPath, managedBy: 'alice' });
    expect(after.policy.managed).toContain('maxInputLockMs');
    expect(JSON.parse(fs.readFileSync(policyPath, 'utf8'))).toMatchObject({ version: 1, managedBy: 'alice', inputLock: { maxDurationMs: 15_000 } });

    // Second creation: the daemon's EXISTS → INVALID_ARGUMENT with the daemon message.
    const err = await integration.createPolicy(text).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpError);
    expect(err).toMatchObject({ code: 'INVALID_ARGUMENT', message: /already exists .* only root can change it/, details: { daemonCode: 'EXISTS' } });
    expect(rpErrorCodeFor('EXISTS')).toBe('INVALID_ARGUMENT');
    expect(rpErrorCodeFor('POLICY')).toBe('PERMISSION_DENIED');
    expect(rpErrorCodeFor('BUSY')).toBe('CAPABILITY_FAILED');
    // Without a daemon nothing can be created.
    client.close();
    await daemon.close();
    const offline = await integration.status();
    expect(offline.daemon.connected).toBe(false);
    expect(offline.policy.canCreate).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('SystemIntegration', () => {
  it('assembles the status and toggles the XDG autostart entry', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-sys-'));
    const resources = path.join(tmp, 'resources');
    fs.mkdirSync(path.join(resources, 'system'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'system', 'install.sh'), '#!/bin/sh\necho ok\n');
    fs.writeFileSync(path.join(resources, 'system', 'rpchatd.service'), '[Unit]\n');
    fs.mkdirSync(path.join(resources, 'bin'));
    fs.writeFileSync(path.join(resources, 'bin', 'rpchatd'), 'ELF');
    const commands: string[][] = [];
    const integration = new SystemIntegration({
      platform: 'linux',
      daemon: new DaemonClient({ socketPath: path.join(tmp, 'none.sock'), timeoutMs: 300 }),
      policy: new PolicyWatcher(path.join(tmp, 'policy.json'), undefined, sandboxedSources(tmp)),
      resourcesDirs: [path.join(tmp, 'nope'), resources],
      homeDir: path.join(tmp, 'home'),
      appBin: '/opt/rp chat/rpchat',
      appImage: true,
      execPath: '/tmp/.mount_rp/rpchat',
      userName: 'alice',
      udevRulePath: path.join(tmp, '70-rpchat.rules'),
      run: async (file, args, onOutput) => {
        commands.push([file, ...args]);
        if (file === 'id') return { code: 0, stdout: 'alice wheel rpchat\n', stderr: '' };
        onOutput?.('[ok] group\n');
        return { code: 0, stdout: '[ok] group\n', stderr: '' };
      },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    });
    const status = await integration.status();
    expect(status).toMatchObject({ platform: 'linux', daemon: { connected: false }, policy: { present: false, canCreate: false, managed: [], allowQuit: true, users: [] }, udev: { rulePresent: false, inGroup: true, groupName: 'rpchat' }, autostart: { enabled: false, method: 'none' }, installerAvailable: true });
    expect(status.install).toEqual({ systemInstall: false, dir: '/opt/rpchat/current', execInDir: false, daemonSupportsUpdates: false, canSystemInstall: true });
    expect(status.guard).toEqual({ configured: false, daemonSupportsGuard: false, available: false, mode: 'off', loaded: [], users: [], residual: [] });
    expect(await integration.installerPath()).toBe(path.join(resources, 'system', 'install.sh'));
    const enabled = await integration.setAutostart(true);
    expect(enabled.autostart).toEqual({ enabled: true, method: 'xdg', path: path.join(tmp, 'home', '.config', 'autostart', 'rpchat.desktop') });
    const entry = fs.readFileSync(enabled.autostart.path!, 'utf8');
    expect(entry).toContain('Exec="/opt/rp chat/rpchat" --hidden');
    expect(autostartDesktopEntry('/usr/bin/rpchat')).toContain('Exec=/usr/bin/rpchat --hidden');
    expect((await integration.setAutostart(false)).autostart.enabled).toBe(false);
    const result = await integration.install({ autostart: false });
    expect(result).toEqual({ ok: true, output: '[ok] group\n' });
    // The installer runs from a staged copy (an AppImage's FUSE mount is unreadable to root).
    const stage = path.join(tmp, 'home', '.cache', 'rpchat', 'system-install');
    expect(commands.at(-1)).toEqual(['pkexec', path.join(stage, 'install.sh'), '--app-bin', '/opt/rp chat/rpchat', '--user', 'alice', '--autostart', 'none']);
    await integration.install({ autostart: true, systemInstall: false });
    expect(commands.at(-1)).toEqual(['pkexec', path.join(stage, 'install.sh'), '--app-bin', '/opt/rp chat/rpchat', '--user', 'alice', '--autostart', 'xdg', '--no-system-install']);
    expect(fs.readdirSync(stage).sort()).toEqual(['install.sh', 'rpchatd', 'rpchatd.service']);
    expect(fs.statSync(path.join(stage, 'install.sh')).mode & 0o111).toBe(0o111);
    expect(fs.statSync(path.join(stage, 'rpchatd')).mode & 0o111).toBe(0o111);
    expect(fs.readFileSync(path.join(stage, 'rpchatd.service'), 'utf8')).toBe('[Unit]\n');
    // Browser policy: the staged installer with the browser-only flags, then the removal flag.
    const policy = await integration.installBrowserPolicy({ extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821 });
    expect(policy).toEqual({ ok: true, output: '[ok] group\n' });
    expect(commands.at(-1)).toEqual([
      'pkexec', path.join(stage, 'install.sh'), '--browser-only', '--browser-extension', 'abcdefghijklmnopabcdefghijklmnop',
      '--browser-update-url', 'http://127.0.0.1:47821/extension/update.xml', '--browser-port', '47821', '--user', 'alice',
    ]);
    await integration.installBrowserPolicy({ extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821, extraPolicyDirs: ['/etc/helium/policies/managed/', ' ', '/etc/helium/policies/managed'] });
    expect(commands.at(-1)!.slice(-4)).toEqual(['--browser-policy-dir', '/etc/helium/policies/managed', '--user', 'alice']);
    await expect(integration.installBrowserPolicy({ extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821, extraPolicyDirs: ['/etc/helium'] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await integration.removeBrowserPolicy();
    expect(commands.at(-1)).toEqual(['pkexec', path.join(stage, 'install.sh'), '--remove-browser-policy', '--user', 'alice']);
    await integration.removeBrowserPolicy(['/etc/helium/policies/managed']);
    expect(commands.at(-1)).toEqual(['pkexec', path.join(stage, 'install.sh'), '--remove-browser-policy', '--browser-policy-dir', '/etc/helium/policies/managed', '--user', 'alice']);
    await expect(integration.installBrowserPolicy({ extensionId: 'nope', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(integration.installBrowserPolicy({ extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://evil.test/update.xml', port: 47821 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('writes the browser policy through rpchatd and falls back to the installer only when it must', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-sys-'));
    const resources = path.join(tmp, 'resources');
    fs.mkdirSync(path.join(resources, 'system'), { recursive: true });
    fs.writeFileSync(path.join(resources, 'system', 'install.sh'), '#!/bin/sh\necho ok\n');
    const commands: string[][] = [];
    const calls: unknown[] = [];
    let next: () => Promise<BrowserPolicyReport>;
    const daemon = {
      isAvailable: async () => true,
      browserPolicyInstall: async (input: unknown) => {
        calls.push(['install', input]);
        return next();
      },
      browserPolicyRemove: async (dirs: unknown) => {
        calls.push(['remove', dirs]);
        return next();
      },
    } as unknown as DaemonClient;
    const integration = new SystemIntegration({
      platform: 'linux',
      daemon,
      policy: new PolicyWatcher(path.join(tmp, 'policy.json'), undefined, sandboxedSources(tmp)),
      resourcesDirs: [resources],
      homeDir: path.join(tmp, 'home'),
      appBin: '/usr/bin/rpchat',
      userName: 'alice',
      run: async (file, args, onOutput) => {
        commands.push([file, ...args]);
        onOutput?.('[ok]   installer\n');
        return { code: 0, stdout: '[ok]   installer\n', stderr: '' };
      },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    });
    const input = { extensionId: 'abcdefghijklmnopabcdefghijklmnop', updateUrl: 'http://127.0.0.1:47821/extension/update.xml', port: 47821 };
    const file = '/etc/chromium/policies/managed/rpchat-alice.json';

    // Every directory handled: no pkexec at all.
    next = async () => ({ file: 'rpchat-alice.json', entries: [{ path: file, action: 'written' }, { path: '/etc/opt/chrome/policies/managed/rpchat-alice.json', action: 'unchanged' }], complete: true });
    const streamed: string[] = [];
    const done = await integration.installBrowserPolicy({ ...input, extraPolicyDirs: ['/etc/helium/policies/managed/', ' '] }, (c) => streamed.push(c));
    expect(commands).toEqual([]);
    expect(calls.at(-1)).toEqual(['install', { ...input, extraPolicyDirs: ['/etc/helium/policies/managed'] }]);
    expect(done.ok).toBe(true);
    expect(done.output).toContain(`[ok]   wrote ${file}`);
    expect(done.output).toContain('/etc/opt/chrome/policies/managed/rpchat-alice.json is up to date');
    expect(done.output).toContain('[ok]   browser policy installed');
    expect(streamed.join('')).toBe(done.output);

    // A directory the daemon may not write: its report, then the installer for the rest.
    next = async () => ({ file: 'rpchat-alice.json', entries: [{ path: file, action: 'written' }, { path: '/etc/helium/policies/managed/rpchat-alice.json', action: 'skipped', reason: 'Read-only file system (os error 30)' }], complete: false });
    const partial = await integration.installBrowserPolicy({ ...input, extraPolicyDirs: ['/etc/helium/policies/managed'] });
    expect(commands.at(-1)).toContain('--browser-only');
    expect(commands.at(-1)!.slice(-4)).toEqual(['--browser-policy-dir', '/etc/helium/policies/managed', '--user', 'alice']);
    expect(partial.output).toMatch(/Read-only file system[\s\S]*installer finishes the job[\s\S]*\[ok\] {3}installer/);

    // A daemon older than the op: straight to the installer, with a word about why.
    next = async () => {
      throw new RpError('CAPABILITY_FAILED', 'the installed rpchatd is older than this app', { daemonCode: 'INVALID', op: 'browser-policy-install' });
    };
    const old = await integration.installBrowserPolicy(input);
    expect(commands).toHaveLength(2);
    expect(old.output).toMatch(/^\[skip\] rpchatd is older than this app/);

    // A managed machine's daemon refuses removal: the installer (an administrator) is the way.
    next = async () => {
      throw new RpError('PERMISSION_DENIED', 'rpchatd refused browser-policy-remove: this machine is managed', { daemonCode: 'POLICY' });
    };
    const removed = await integration.removeBrowserPolicy();
    expect(calls.at(-1)).toEqual(['remove', []]);
    expect(commands.at(-1)).toEqual(['pkexec', path.join(tmp, 'home', '.cache', 'rpchat', 'system-install', 'install.sh'), '--remove-browser-policy', '--user', 'alice']);
    expect(removed.output).toContain('this machine is managed');

    // Removal the daemon finishes needs no prompt either.
    next = async () => ({ file: 'rpchat-alice.json', entries: [{ path: file, action: 'removed' }, { path: '/etc/brave/policies/managed/rpchat-alice.json', action: 'absent' }], complete: true });
    const quiet = await integration.removeBrowserPolicy();
    expect(commands).toHaveLength(3);
    expect(quiet.output).toContain(`[ok]   removed ${file}`);
    expect(quiet.output).toContain('[ok]   browser policy removed');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('refreshInstalledBrowserPolicy quietly updates only an outdated installed policy for the same extension and port', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-browser-refresh-'));
    const root = path.join(tmp, 'root');
    const chromiumDir = path.join(root, 'etc', 'chromium', 'policies', 'managed');
    fs.mkdirSync(chromiumDir, { recursive: true });
    const commands: string[][] = [];
    const daemonCalls: unknown[] = [];
    let daemonUp = true;
    const daemon = {
      isAvailable: async () => daemonUp,
      browserPolicyInstall: async (input: unknown) => {
        daemonCalls.push(input);
        return { file: 'rpchat-alice.json', entries: [{ path: '/etc/chromium/policies/managed/rpchat-alice.json', action: 'written' as const }], complete: true };
      },
    } as unknown as DaemonClient;
    const integration = new SystemIntegration({
      platform: 'linux',
      daemon,
      policy: new PolicyWatcher(path.join(tmp, 'policy.json'), undefined, sandboxedSources(tmp)),
      resourcesDirs: [],
      homeDir: path.join(tmp, 'home'),
      appBin: '/usr/bin/rpchat',
      userName: 'alice',
      uid: 1000,
      browserPolicyRoot: root,
      run: async (file, args) => {
        commands.push([file, ...args]);
        return { code: 0, stdout: '', stderr: '' };
      },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined },
    });
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    const otherId = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    const updateUrl = 'http://127.0.0.1:47821/extension/update.xml';
    const input = { extensionId: id, updateUrl, port: 47821 };
    const policyFile = path.join(chromiumDir, 'rpchat-alice.json');

    // No policy file on disk: nothing is installed or asked of the daemon.
    expect(await integration.refreshInstalledBrowserPolicy(input)).toBe('skipped');
    expect(daemonCalls).toEqual([]);

    // A policy for another extension id (e.g. dev vs installed profile): untouched.
    fs.writeFileSync(policyFile, JSON.stringify({
      ExtensionInstallForcelist: [`${otherId};${updateUrl}`],
      ExtensionInstallSources: ['http://127.0.0.1:47821/*'],
      LoopbackNetworkAllowedForUrls: ['*'],
      LocalNetworkAccessAllowedForUrls: ['*'],
      '3rdparty': { extensions: { [otherId]: { policy: { port: 47821 } } } },
    }));
    expect(await integration.refreshInstalledBrowserPolicy(input)).toBe('skipped');
    expect(daemonCalls).toEqual([]);

    // Legacy policy for this extension id and port (missing ExtensionSettings): refreshed via rpchatd, never pkexec.
    fs.writeFileSync(policyFile, JSON.stringify({
      ExtensionInstallForcelist: [`${id};${updateUrl}`],
      ExtensionInstallSources: ['http://127.0.0.1:47821/*'],
      LoopbackNetworkAllowedForUrls: ['*'],
      LocalNetworkAccessAllowedForUrls: ['*'],
      '3rdparty': { extensions: { [id]: { policy: { port: 47821 } } } },
    }));
    daemonUp = false;
    expect(await integration.refreshInstalledBrowserPolicy(input)).toBe('unavailable');
    expect(commands).toEqual([]);
    expect(daemonCalls).toEqual([]);

    daemonUp = true;
    expect(await integration.refreshInstalledBrowserPolicy(input)).toBe('updated');
    expect(commands).toEqual([]);
    expect(daemonCalls).toEqual([{ ...input, extraPolicyDirs: [] }]);

    // Once up to date (with ExtensionSettings.override_update_url): no daemon call.
    fs.writeFileSync(policyFile, JSON.stringify({
      ExtensionInstallForcelist: [`${id};${updateUrl}`],
      ExtensionSettings: { [id]: { installation_mode: 'force_installed', update_url: updateUrl, override_update_url: true } },
      ExtensionInstallSources: ['http://127.0.0.1:47821/*'],
      LoopbackNetworkAllowedForUrls: ['*'],
      LocalNetworkAccessAllowedForUrls: ['*'],
      '3rdparty': { extensions: { [id]: { policy: { port: 47821 } } } },
    }));
    expect(await integration.refreshInstalledBrowserPolicy(input)).toBe('current');
    expect(daemonCalls).toHaveLength(1);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
