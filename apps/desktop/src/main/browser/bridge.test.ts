import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as http from 'node:http';
import * as path from 'node:path';
import * as url from 'node:url';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { RpError } from '@rp/shared';
import type { BrowserBridgeEvent, BrowserBridgeStatus } from '@rp/shared';
import { BrowserBridge, CLOSE_CODES, NOT_CONNECTED_MESSAGE, compareVersions, extensionIdFromOrigin, rpChatFor } from './bridge.js';
import type { BridgeSocket, BrowserBridgeDeps } from './bridge.js';
import { extensionIdFromPublicKey, parseCrxHeader } from './crx.js';
import { ExtensionService, START_PAGE_HTML } from './extension.js';
import { BROWSER_POLICY_DIRS, LEGACY_BROWSER_POLICY_FILENAME, browserPolicy, browserPolicyFilename, browserPolicyText, classifyInstalledBrowserPolicy, startUrlFor, updateXml } from './policy.js';

const ID_A = 'abcdefghijklmnopabcdefghijklmnop';
const ID_B = 'ppppppppppppppppaaaaaaaaaaaaaaaa';
const logger = { info: () => undefined, warn: () => undefined, debug: () => undefined };

/** A fake extension socket: what the bridge sends is collected; `receive` injects frames. */
class FakeSocket implements BridgeSocket {
  readonly sent: Array<Record<string, unknown>> = [];
  closed: { code?: number; reason?: string } | undefined;
  private listeners: Record<string, Array<(arg?: unknown) => void>> = { message: [], close: [], error: [] };
  send(data: string): void {
    if (this.closed) throw new Error('socket closed');
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    for (const l of this.listeners.close!) l();
  }
  on(event: 'message' | 'close' | 'error', listener: (arg?: never) => void): void {
    this.listeners[event]!.push(listener as (arg?: unknown) => void);
  }
  receive(frame: unknown): void {
    for (const l of this.listeners.message!) l(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }
  /** The last request frame the bridge sent, so a test can answer it. */
  lastRequest(): { id: string; op: string; args: Record<string, unknown> } {
    const frame = [...this.sent].reverse().find((f) => typeof f['op'] === 'string');
    if (!frame) throw new Error('no request sent');
    return frame as { id: string; op: string; args: Record<string, unknown> };
  }
}

/** The app supplies ID_A (its key-derived id); ID_B is some other extension. */
function setup(overrides: Partial<BrowserBridgeDeps> = {}) {
  const statuses: BrowserBridgeStatus[] = [];
  const deps: BrowserBridgeDeps = {
    ports: () => ({ port: 47821, requested: 47821 }),
    extension: { id: async () => ID_A, version: async () => '0.1.0', dir: async () => '/data/extension-unpacked', updateUrl: () => 'http://127.0.0.1:47821/extension/update.xml' },
    logger,
    requestTimeoutMs: 60,
    helloTimeoutMs: 40,
    ...overrides,
  };
  const bridge = new BrowserBridge(deps);
  bridge.onStatus((s) => statuses.push(s));
  const connect = async (id = ID_A, hello: Record<string, unknown> = { version: '0.1.0', browser: 'Chromium 141', extensionId: id }): Promise<FakeSocket> => {
    const socket = new FakeSocket();
    expect(bridge.handleConnection(socket, `chrome-extension://${id}`)).toBe(true);
    socket.receive({ hello });
    await tick();
    return socket;
  };
  return { bridge, deps, statuses, connect };
}

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('extensionIdFromOrigin / rpChatFor', () => {
  it('accepts only chrome-extension origins with a valid id', () => {
    expect(extensionIdFromOrigin(`chrome-extension://${ID_A}`)).toBe(ID_A);
    expect(extensionIdFromOrigin(`chrome-extension://${ID_A}/`)).toBe(ID_A);
    expect(extensionIdFromOrigin('http://127.0.0.1:47821')).toBeUndefined();
    expect(extensionIdFromOrigin('chrome-extension://short')).toBeUndefined();
    expect(extensionIdFromOrigin('chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP')).toBeUndefined();
    expect(extensionIdFromOrigin(undefined)).toBeUndefined();
    expect(extensionIdFromOrigin(`moz-extension://${ID_A}`)).toBeUndefined();
  });
  it('maps extension error codes', () => {
    expect(rpChatFor('NOT_FOUND')).toBe('NOT_FOUND');
    expect(rpChatFor('INVALID_URL')).toBe('INVALID_ARGUMENT');
    expect(rpChatFor('INJECT_FAILED')).toBe('CAPABILITY_FAILED');
  });
});

describe('extension updates', () => {
  it('compares versions numerically', () => {
    expect(compareVersions('0.10.0', '0.9.3')).toBe(1);
    expect(compareVersions('0.4', '0.4.0')).toBe(0);
    expect(compareVersions('0.3.9', '0.4.0')).toBe(-1);
  });

  it('asks an older extension to update as soon as it connects, and leaves a current one alone', async () => {
    const { bridge, connect } = setup({ extension: { id: async () => ID_A, version: async () => '0.4.0', dir: async () => undefined, updateUrl: () => 'u' } });
    const current = await connect(ID_A, { version: '0.4.0', browser: 'Chromium', extensionId: ID_A });
    expect(current.sent.some((f) => f['op'] === 'extension.update')).toBe(false);
    expect(await bridge.updateExtension({ onlyIfOlder: true })).toEqual({ status: 'current', from: '0.4.0', to: '0.4.0' });

    const old = await connect(ID_A, { version: '0.3.2', browser: 'Chromium', extensionId: ID_A });
    const request = old.lastRequest();
    expect(request.op).toBe('extension.update');
    old.receive({ id: request.id, ok: true, value: { status: 'update_available', version: '0.4.0' } });
    expect((await bridge.status()).connectedVersion).toBe('0.3.2');

    // By hand (Settings → Browser → Update now), and an extension too old to know the op.
    const asking = bridge.updateExtension();
    await tick();
    const manual = old.lastRequest();
    old.receive({ id: manual.id, ok: false, error: { code: 'UNKNOWN_OP', message: 'Unknown op "extension.update"' } });
    expect(await asking).toMatchObject({ status: 'unsupported', from: '0.3.2', to: '0.4.0' });
  });

  it('says so when no extension is connected', async () => {
    const { bridge } = setup();
    expect(await bridge.updateExtension()).toMatchObject({ status: 'not-connected' });
  });
});

describe('BrowserBridge', () => {
  it('rejects sockets from non-extension origins', () => {
    const { bridge } = setup();
    const socket = new FakeSocket();
    expect(bridge.handleConnection(socket, 'http://evil.test')).toBe(false);
    expect(socket.closed?.code).toBe(CLOSE_CODES.badOrigin);
    expect(bridge.connected).toBe(false);
  });

  it('drops a connection that never says hello, or lies about its id', async () => {
    const { bridge } = setup();
    const silent = new FakeSocket();
    bridge.handleConnection(silent, `chrome-extension://${ID_A}`);
    await tick(60);
    expect(silent.closed?.code).toBe(CLOSE_CODES.noHello);
    const liar = new FakeSocket();
    bridge.handleConnection(liar, `chrome-extension://${ID_A}`);
    liar.receive({ hello: { version: '1', browser: 'x', extensionId: ID_B } });
    expect(liar.closed?.code).toBe(CLOSE_CODES.badHello);
    const garbage = new FakeSocket();
    bridge.handleConnection(garbage, `chrome-extension://${ID_A}`);
    garbage.receive('not json');
    garbage.receive({ event: 'tab-updated', data: {} });
    expect(garbage.closed?.code).toBe(CLOSE_CODES.badHello);
  });

  it('lets only the extension the app supplies connect, without asking', async () => {
    const { bridge, connect, statuses } = setup();
    const socket = await connect(ID_A);
    expect(bridge.connected).toBe(true);
    expect(socket.closed).toBeUndefined();
    const status = await bridge.status();
    expect(status).toMatchObject({ connected: true, extensionId: ID_A, browser: 'Chromium 141', port: 47821, installedExtensionId: ID_A, extensionVersion: '0.1.0', extensionDir: '/data/extension-unpacked', refused: [] });
    expect(status).not.toHaveProperty('trusted');
    expect(status.updateUrl).toBe('http://127.0.0.1:47821/extension/update.xml');
    expect(statuses.length).toBeGreaterThan(0);
    // A second connection of the same extension replaces the first: newest wins.
    const again = await connect(ID_A);
    expect(socket.closed?.code).toBe(CLOSE_CODES.replaced);
    expect(again.closed).toBeUndefined();
    // Any other extension is turned away, every time, and listed as refused.
    const other = await connect(ID_B);
    expect(other.closed?.code).toBe(CLOSE_CODES.refused);
    const retry = await connect(ID_B);
    expect(retry.closed?.code).toBe(CLOSE_CODES.refused);
    expect((await bridge.status())).toMatchObject({ extensionId: ID_A, refused: [ID_B] });
    expect(again.closed).toBeUndefined();
  });

  it('turns everything away when the supplied id cannot be worked out', async () => {
    const { bridge, connect } = setup({ extension: { id: async () => { throw new Error('no key'); }, version: async () => undefined, dir: async () => undefined, updateUrl: () => 'u' } });
    const socket = await connect(ID_A);
    expect(socket.closed?.code).toBe(CLOSE_CODES.refused);
    expect(bridge.connected).toBe(false);
  });

  it('lets any extension connect in smoke mode', async () => {
    const { bridge, connect } = setup({ autoTrust: true });
    await connect(ID_B);
    expect(bridge.connected).toBe(true);
    expect((await bridge.status()).extensionId).toBe(ID_B);
  });

  it('request/response, error mapping, timeout and disconnect', async () => {
    const { bridge, connect } = setup();
    await expect(bridge.request('tabs.list')).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: NOT_CONNECTED_MESSAGE });
    const socket = await connect();
    const p = bridge.request('tabs.open', { url: 'https://a.test' });
    const req = socket.lastRequest();
    expect(req.op).toBe('tabs.open');
    expect(req.args).toEqual({ url: 'https://a.test' });
    socket.receive({ id: req.id, ok: true, value: { id: 7 } });
    expect(await p).toEqual({ id: 7 });
    // Frames for unknown ids are ignored; an error frame maps its code.
    socket.receive({ id: 'nope', ok: true, value: 1 });
    const failing = bridge.request('page.click', { tabId: 7, selector: 'a' });
    socket.receive({ id: socket.lastRequest().id, ok: false, error: { code: 'NOT_FOUND', message: 'no match' } });
    await expect(failing).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'page.click: no match', details: { extensionCode: 'NOT_FOUND' } });
    const bad = bridge.request('tabs.navigate', { tabId: 7, url: 'x' });
    socket.receive({ id: socket.lastRequest().id, ok: false, error: { code: 'INVALID_URL', message: 'nope' } });
    await expect(bad).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    // No answer within the timeout.
    const slow = bridge.request('page.read', { tabId: 7 });
    await expect(slow).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('did not answer page.read') });
    // Disconnect rejects what is still pending and the bridge reports disconnected.
    const pending = bridge.request('tabs.list');
    socket.close();
    await expect(pending).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('disconnected') });
    expect(bridge.connected).toBe(false);
    expect((await bridge.status()).connected).toBe(false);
    await expect(bridge.request('tabs.list')).rejects.toBeInstanceOf(RpError);
  });

  it('forwards tab events only from an active connection and ignores unknown ones', async () => {
    const { bridge, connect } = setup();
    const events: BrowserBridgeEvent[] = [];
    const off = bridge.onEvent((e) => events.push(e));
    const socket = await connect();
    socket.receive({ event: 'tab-updated', data: { tabId: 3, url: 'https://a.test/', title: 'A', status: 'complete' } });
    socket.receive({ event: 'tab-removed', data: { tabId: 3 } });
    socket.receive({ event: 'page-message', data: { tabId: 3, url: 'https://a.test/', nonce: 'n', message: { kind: 'k' } } });
    socket.receive({ event: 'bogus', data: { tabId: 3 } });
    socket.receive({ event: 'tab-activated', data: 'not an object' });
    expect(events).toEqual([
      { event: 'tab-updated', data: { tabId: 3, url: 'https://a.test/', title: 'A', status: 'complete' } },
      { event: 'tab-removed', data: { tabId: 3 } },
      { event: 'page-message', data: { tabId: 3, url: 'https://a.test/', nonce: 'n', message: { kind: 'k' } } },
    ]);
    off();
    socket.receive({ event: 'tab-activated', data: { tabId: 3 } });
    expect(events).toHaveLength(3);
  });

  it('waitForConnection resolves on the next connection, true right away when one is live, false on timeout', async () => {
    const { bridge, connect } = setup();
    expect(await bridge.waitForConnection(20)).toBe(false);
    const waiting = bridge.waitForConnection(1000);
    await connect();
    expect(await waiting).toBe(true);
    expect(await bridge.waitForConnection(1000)).toBe(true);
  });

  it('close() drops everything', async () => {
    const { bridge, connect } = setup();
    const b = await connect();
    bridge.close();
    expect(b.closed?.code).toBe(CLOSE_CODES.shutdown);
    expect(bridge.connected).toBe(false);
  });
});

describe('policy', () => {
  it('builds the Chromium policy JSON and update manifest', () => {
    const policy = browserPolicy(ID_A, 47821);
    expect(policy).toEqual({
      ExtensionInstallForcelist: [`${ID_A};http://127.0.0.1:47821/extension/update.xml`],
      ExtensionSettings: {
        [ID_A]: {
          installation_mode: 'force_installed',
          update_url: 'http://127.0.0.1:47821/extension/update.xml',
          override_update_url: true,
        },
      },
      ExtensionInstallSources: ['http://127.0.0.1:47821/*'],
      LoopbackNetworkAllowedForUrls: ['*'],
      LocalNetworkAccessAllowedForUrls: ['*'],
      '3rdparty': { extensions: { [ID_A]: { policy: { port: 47821 } } } },
    });
    expect(JSON.parse(browserPolicyText(ID_A, 5000, 'http://127.0.0.1:5000/extension/update.xml'))).toEqual(browserPolicy(ID_A, 5000));
    // classifyInstalledBrowserPolicy distinguishes current, legacy/outdated and unrelated files.
    expect(classifyInstalledBrowserPolicy(policy, ID_A, 47821)).toBe('current');
    const legacy = { ...policy } as Record<string, unknown>;
    delete legacy['ExtensionSettings'];
    expect(classifyInstalledBrowserPolicy(legacy, ID_A, 47821)).toBe('outdated');
    expect(classifyInstalledBrowserPolicy(legacy, ID_B, 47821)).toBe('other');
    expect(classifyInstalledBrowserPolicy(legacy, ID_A, 5000)).toBe('other');
    expect(classifyInstalledBrowserPolicy({}, ID_A, 47821)).toBe('other');
    // The home page is a character's to set (sdk.browser.setHomePage), so the policy never carries one.
    expect(browserPolicy(ID_A, 5000)).not.toHaveProperty('HomepageLocation');
    expect(browserPolicy(ID_A, 5000)).not.toHaveProperty('HomepageIsNewTabPage');
    const xml = updateXml(ID_A, '0.1.0', 'http://127.0.0.1:47821/extension/rpchat.crx');
    expect(xml).toContain(`<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>`);
    expect(xml).toContain(`<app appid='${ID_A}'>`);
    expect(xml).toContain(`<updatecheck codebase='http://127.0.0.1:47821/extension/rpchat.crx' version='0.1.0' />`);
    expect(updateXml(ID_A, "1'<", 'http://x/a&b')).toContain(`version='1&apos;&lt;'`);
    expect(BROWSER_POLICY_DIRS.map((d) => d.dir)).toEqual([
      '/etc/chromium/policies/managed',
      '/etc/opt/chrome/policies/managed',
      '/etc/brave/policies/managed',
      '/etc/opt/edge/policies/managed',
      '/etc/vivaldi/policies/managed',
      '/etc/opera/policies/managed',
    ]);
  });

  it('names the policy file after the user it is for, and falls back to the uid', () => {
    expect(browserPolicyFilename('alice', 1000)).toBe('rpchat-alice.json');
    expect(browserPolicyFilename('rpchat.test-user_1', 1000)).toBe('rpchat-rpchat.test-user_1.json');
    // Names a policy directory should not carry (winbind/sssd, spaces, path separators) use the uid.
    expect(browserPolicyFilename('CORP\\alice', 1000)).toBe('rpchat-uid-1000.json');
    expect(browserPolicyFilename('a/b', 1001)).toBe('rpchat-uid-1001.json');
    expect(browserPolicyFilename('', 1002)).toBe('rpchat-uid-1002.json');
    // The machine-wide file older versions wrote; the installer deletes it wherever it finds one.
    expect(LEGACY_BROWSER_POLICY_FILENAME).toBe('rpchat.json');
  });

  it.skipIf(process.platform === 'win32')('matches the JSON written by native/rpchatd/install.sh', () => {
    const installer = path.resolve(url.fileURLToPath(import.meta.url), '../../../../../../native/rpchatd/install.sh');
    const src = fs.readFileSync(installer, 'utf8');
    const fn = src.match(/^browser_policy_json\(\) \{[\s\S]*?^\}/m);
    expect(fn).not.toBeNull();
    const out = execFileSync(
      'sh',
      ['-c', `${fn![0]}\nbrowser_policy_json "$1" "$2" "$3"`, 'sh', ID_A, 'http://127.0.0.1:47821/extension/update.xml', '47821'],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(out)).toEqual(browserPolicy(ID_A, 47821));
  });
});

describe('the start page', () => {
  it('is served under /extension/start, the URL a launched browser opens', async () => {
    expect(startUrlFor(47821)).toBe('http://127.0.0.1:47821/extension/start');
    const service = new ExtensionService({ resourcesDirs: [], keyFile: '/nonexistent/key.pem', port: () => 47821, logger });
    const head: Array<[number, Record<string, string>]> = [];
    let body: string | undefined;
    const res = {
      writeHead: (status: number, headers: Record<string, string>) => head.push([status, headers]),
      end: (data?: string) => (body = data),
    } as unknown as http.ServerResponse;
    await service.handle({ method: 'GET' } as http.IncomingMessage, res, new URL(startUrlFor(47821)));
    expect(head[0]![0]).toBe(200);
    expect(head[0]![1]['Content-Type']).toBe('text/html; charset=utf-8');
    expect(body).toBe(START_PAGE_HTML);
    expect(body).toContain('rpchat opened your browser');
  });

  it('stamps update_url into the packed CRX manifest and repacks when the port changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-ext-svc-'));
    try {
      const extDir = path.join(tmp, 'extension');
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'test', version: '0.4.0' }));
      fs.writeFileSync(path.join(extDir, 'background.js'), 'console.log(1);');
      let port = 47821;
      const keyFile = path.join(tmp, 'extension-key.pem');
      const service = new ExtensionService({ resourcesDirs: [tmp], keyFile, port: () => port, logger });
      expect(service.hasKey()).toBe(false);
      const first = await service.crx();
      expect(service.hasKey()).toBe(true);
      const unzipManifest = (crx: Buffer): Record<string, unknown> => {
        const header = parseCrxHeader(crx);
        const files = unzipSync(crx.subarray(header.zipOffset));
        return JSON.parse(new TextDecoder().decode(files['manifest.json']!)) as Record<string, unknown>;
      };
      expect(unzipManifest(first.crx)['update_url']).toBe('http://127.0.0.1:47821/extension/update.xml');
      // Same version + port hits the cache; the unpacked manifest on disk stays untouched.
      expect(await service.crx()).toBe(first);
      expect(JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'))).not.toHaveProperty('update_url');
      // Changing the port repacks with the new update_url.
      port = 50000;
      const second = await service.crx();
      expect(second).not.toBe(first);
      expect(unzipManifest(second.crx)['update_url']).toBe('http://127.0.0.1:50000/extension/update.xml');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps an unpacked copy keyed to the installed id, rewritten when the version changes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-ext-unpacked-'));
    try {
      const extDir = path.join(tmp, 'extension');
      fs.mkdirSync(path.join(extDir, 'icons'), { recursive: true });
      fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'test', version: '0.4.0' }));
      fs.writeFileSync(path.join(extDir, 'icons', 'i.png'), 'png');
      const unpackedDir = path.join(tmp, 'user', 'extension-unpacked');
      const service = new ExtensionService({ resourcesDirs: [tmp], keyFile: path.join(tmp, 'user', 'extension-key.pem'), unpackedDir, port: () => 47821, logger });
      expect(await service.unpackedDir()).toBe(unpackedDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(unpackedDir, 'manifest.json'), 'utf8')) as { key: string; version: string };
      // Chrome derives an unpacked extension's id from its manifest key: the same as the CRX's.
      expect(extensionIdFromPublicKey(Buffer.from(manifest.key, 'base64'))).toBe(await service.id());
      expect(fs.readFileSync(path.join(unpackedDir, 'icons', 'i.png'), 'utf8')).toBe('png');
      // The bundled folder itself is not touched.
      expect(JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'))).not.toHaveProperty('key');
      // A new bundled version rewrites the copy (another service: a later app start).
      fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'test', version: '0.5.0' }));
      const later = new ExtensionService({ resourcesDirs: [tmp], keyFile: path.join(tmp, 'user', 'extension-key.pem'), unpackedDir, port: () => 47821, logger });
      await later.unpackedDir();
      expect(JSON.parse(fs.readFileSync(path.join(unpackedDir, 'manifest.json'), 'utf8'))).toMatchObject({ version: '0.5.0', key: manifest.key });
      // Without a place for the copy, the bundled folder is offered as it is.
      expect(await new ExtensionService({ resourcesDirs: [tmp], keyFile: path.join(tmp, 'user', 'extension-key.pem'), port: () => 47821, logger }).unpackedDir()).toBe(extDir);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
