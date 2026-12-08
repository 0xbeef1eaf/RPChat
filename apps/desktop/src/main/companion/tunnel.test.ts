import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DEFAULT_COMPANION_SETTINGS, TUNNEL_LABEL_PATTERN, tunnelLabelFrom } from '@rp/shared';
import type { CloudflaredInfo, CompanionSettings } from '@rp/shared';
import type { CommandResult } from '../commands.js';
import type { TunnelProcess } from '../capabilities/web-callbacks.js';
import { CompanionTunnel, cloudflaredFailure, namedHostname, resolveConnection, type QuickLike } from './tunnel.js';
import { TOKEN_NAME, TOKEN_OWNER, type SpawnWithEnv } from './cloudflared.js';

const silent = { info: () => undefined, warn: () => undefined };
const ZONE = '0123456789abcdef0123456789abcdef';
const CERT = '/home/u/.cloudflared/cert.pem';
const TID = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
const TOKEN = 'eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0c2VjcmV0c2VjcmV0In0=';
const certPem = `-----BEGIN ARGO TUNNEL TOKEN-----\n${Buffer.from(JSON.stringify({ zoneID: ZONE, accountID: 'acc', apiToken: 'tok' })).toString('base64')}\n-----END ARGO TUNNEL TOKEN-----\n`;

const INFO: CloudflaredInfo = { source: 'managed', path: '/data/bin/cloudflared', version: '2026.11.1', pinned: '2026.11.1', install: { state: 'idle' } };

class MemSecrets {
  data = new Map<string, string>();
  async get(o: string, n: string) {
    return this.data.get(`${o}/${n}`);
  }
  async set(o: string, n: string, v: string) {
    this.data.set(`${o}/${n}`, v);
  }
  async delete(o: string, n: string) {
    return this.data.delete(`${o}/${n}`);
  }
}

interface RigOptions {
  cert?: string | null;
  zoneLookup?: string | null;
  list?: string;
  routeFails?: string;
  files?: Set<string>;
  settings?: Partial<CompanionSettings>;
  /** Shared across rigs to simulate a restart (settings kept on disk). */
  store?: { settings: CompanionSettings };
  random?: () => Uint8Array;
  /** Cloudflare DNS: the records listed, and how a DELETE answers (default 200). */
  dns?: Array<{ id: string; type: string; name: string; content: string }>;
  dnsList?: 'ok' | 403;
  logs?: string[];
  command?: string | undefined;
  spawn?: SpawnWithEnv;
  quick?: QuickLike;
}

function rig(o: RigOptions = {}) {
  const store = o.store ?? { settings: { ...DEFAULT_COMPANION_SETTINGS, enabled: true, ...(o.settings ?? {}) } };
  const secrets = new MemSecrets();
  const commands: string[][] = [];
  const files = o.files ?? new Set<string>();
  const run = async (_cmd: string, args: string[]): Promise<CommandResult> => {
    commands.push(args);
    const sub = args[3];
    if (sub === 'list') return { code: 0, stdout: o.list ?? '[]', stderr: '' };
    if (sub === 'create') {
      files.add(`/home/u/.cloudflared/${TID}.json`);
      return { code: 0, stdout: JSON.stringify({ id: TID, name: 'rpchat-companion' }), stderr: 'Tunnel credentials written to /home/u/.cloudflared/x.json' };
    }
    if (sub === 'token') {
      files.add(args[5]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (sub === 'route') return o.routeFails ? { code: 1, stdout: '', stderr: `2026-11-20T10:00:00Z ERR ${o.routeFails}\n` } : { code: 0, stdout: '', stderr: 'INF Added CNAME' };
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  const fetches: string[] = [];
  const deleted: string[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    fetches.push(url);
    if (url.includes('/dns_records')) {
      if (init?.method === 'DELETE') {
        deleted.push(url.split('/').pop()!);
        return new Response(JSON.stringify({ success: true, result: { id: url.split('/').pop() } }));
      }
      if (o.dnsList === 403) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 });
      return new Response(JSON.stringify({ success: true, result: o.dns ?? [], result_info: { page: 1, total_pages: 1 } }));
    }
    return o.zoneLookup ? new Response(JSON.stringify({ success: true, result: { name: o.zoneLookup } })) : new Response('{"success":false}', { status: 403 });
  }) as unknown as typeof fetch;
  let refreshes = 0;
  const t = new CompanionTunnel({
    secrets,
    installer: { command: () => ('command' in o ? o.command : '/data/bin/cloudflared'), info: async () => INFO, ensure: async () => '/data/bin/cloudflared' },
    settings: async () => store.settings,
    saveSettings: async (patch) => {
      store.settings = { ...store.settings, ...patch };
    },
    run,
    findCert: () => (o.cert === undefined ? CERT : o.cert),
    readFile: async () => certPem,
    fileExists: (f) => files.has(f),
    fetchImpl,
    randomBytes: o.random ?? ((len: number) => crypto.getRandomValues(new Uint8Array(len))),
    spawn:
      o.spawn ??
      (() => {
        throw new Error('no processes in this test');
      }),
    timers: { set: () => 0, clear: () => undefined },
    quick: o.quick ?? ({ start: async () => 'https://a-b.trycloudflare.com', stop: () => undefined, url: undefined } as QuickLike),
    logger: o.logs ? { info: (m: string) => o.logs!.push(`info ${m}`), warn: (m: string) => o.logs!.push(`warn ${m}`) } : silent,
  });
  t.setRefresh(async () => {
    refreshes += 1;
  });
  return { t, store, secrets, commands, fetches, deleted, files, refreshes: () => refreshes, zoneFetches: () => fetches.filter((f) => !f.includes('/dns_records')) };
}

describe('labels', () => {
  it('is rp- and twelve base32 characters, different every time', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const l = tunnelLabelFrom(crypto.getRandomValues(new Uint8Array(8)));
      expect(l).toMatch(TUNNEL_LABEL_PATTERN);
      seen.add(l);
    }
    expect(seen.size).toBe(200);
    expect(tunnelLabelFrom(new Uint8Array(8))).toBe('rp-aaaaaaaaaaaa');
    expect(tunnelLabelFrom(new Uint8Array(8).fill(255))).toBe('rp-777777777777');
    expect(() => tunnelLabelFrom(new Uint8Array(4))).toThrow();
  });
});

describe('resolveConnection', () => {
  it('auto prefers Cloudflare when cloudflared is authorised, else Tailscale', () => {
    expect(resolveConnection('auto', { token: false, cert: false })).toEqual({ active: 'tailscale', reason: 'cloudflared not set up' });
    expect(resolveConnection('auto', { token: false, cert: true })).toEqual({ active: 'cloudflare', reason: 'cloudflared is logged in' });
    expect(resolveConnection('auto', { token: true, cert: false })).toEqual({ active: 'cloudflare', reason: 'a Cloudflare tunnel token is stored' });
  });

  it('a forced choice wins over authorisation', () => {
    expect(resolveConnection('tailscale', { token: true, cert: true })).toEqual({ active: 'tailscale', reason: 'chosen in Settings' });
    expect(resolveConnection('own-url', { token: true, cert: true }).active).toBe('own-url');
    expect(resolveConnection('quick-tunnel', { token: false, cert: false }).active).toBe('quick-tunnel');
  });

  it('builds the hostname per flavour', () => {
    const c = { ...DEFAULT_COMPANION_SETTINGS, cloudflareHostname: 'https://Phone.example.com/', cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.org' };
    expect(namedHostname(c, 'token')).toBe('phone.example.com');
    expect(namedHostname(c, 'login')).toBe('rp-abcdefghijkl.example.org');
    expect(namedHostname({ ...c, cloudflareTunnelId: '' }, 'login')).toBeNull();
    expect(namedHostname({ ...c, cloudflareLabel: 'guessable' }, 'login')).toBeNull();
  });
});

describe('CompanionTunnel', () => {
  it('auto: logged in, set up → Cloudflare endpoint; no cert → Tailscale', async () => {
    const r = rig({ settings: { cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.com' } });
    const res = await r.t.resolve(r.store.settings);
    expect(res).toMatchObject({ active: 'cloudflare', flavour: 'login', hostname: 'rp-abcdefghijkl.example.com', reason: 'cloudflared is logged in' });
    expect(r.t.endpoints()).toEqual({ named: 'wss://rp-abcdefghijkl.example.com/companion' });
    const none = rig({ cert: null });
    expect(await none.t.resolve(none.store.settings)).toMatchObject({ active: 'tailscale', flavour: null, reason: 'cloudflared not set up' });
    expect(none.t.endpoints()).toEqual({});
  });

  it('sets up with a looked-up zone and a random label: list, create, route', async () => {
    const r = rig({ zoneLookup: 'example.com' });
    await r.t.setup();
    const label = r.store.settings.cloudflareLabel;
    expect(label).toMatch(TUNNEL_LABEL_PATTERN);
    expect(r.store.settings).toMatchObject({ cloudflareTunnelId: TID, cloudflareZone: 'example.com' });
    expect(r.zoneFetches()).toEqual([`https://api.cloudflare.com/client/v4/zones/${ZONE}`]);
    expect(r.commands).toEqual([
      ['tunnel', '--origincert', CERT, 'list', '--output', 'json', '--name', 'rpchat-companion'],
      ['tunnel', '--origincert', CERT, 'create', '--output', 'json', 'rpchat-companion'],
      ['tunnel', '--origincert', CERT, 'route', 'dns', TID, `${label}.example.com`],
    ]);
    expect(r.refreshes()).toBe(1);
  });

  it('keeps the name across restarts and re-setup, reusing the tunnel; New address rotates it', async () => {
    const files = new Set<string>([`/home/u/.cloudflared/${TID}.json`]);
    const first = rig({ zoneLookup: 'example.com', files });
    await first.t.setup();
    const label = first.store.settings.cloudflareLabel;

    // A restart: a new CompanionTunnel over the same saved settings; the tunnel already exists.
    const again = rig({ store: first.store, files, list: JSON.stringify([{ id: TID, name: 'rpchat-companion' }]), zoneLookup: null });
    await again.t.setup();
    expect(again.store.settings.cloudflareLabel).toBe(label);
    expect(again.zoneFetches()).toEqual([]);
    expect(again.commands.map((c) => c[3])).toEqual(['list', 'route']);
    expect(again.commands[1]).toEqual(['tunnel', '--origincert', CERT, 'route', 'dns', TID, `${label}.example.com`]);

    await again.t.newAddress();
    const fresh = again.store.settings.cloudflareLabel;
    expect(fresh).toMatch(TUNNEL_LABEL_PATTERN);
    expect(fresh).not.toBe(label);
    expect(again.commands.at(-1)).toEqual(['tunnel', '--origincert', CERT, 'route', 'dns', TID, `${fresh}.example.com`]);
    await again.t.setup();
    expect(again.store.settings.cloudflareLabel).toBe(fresh);
  });

  it('writes a missing credentials file for an existing tunnel', async () => {
    const r = rig({ zoneLookup: 'example.com', list: JSON.stringify([{ id: TID, name: 'rpchat-companion' }]) });
    await r.t.setup();
    expect(r.commands.map((c) => c[3])).toEqual(['list', 'token', 'route']);
    expect(r.commands[1]).toEqual(['tunnel', '--origincert', CERT, 'token', '--cred-file', `/home/u/.cloudflared/${TID}.json`, TID]);
  });

  it('asks for the domain when the zone cannot be looked up, then remembers it', async () => {
    const r = rig({ zoneLookup: null });
    await expect(r.t.setup()).rejects.toThrow(/type it/);
    await r.t.setup('Example.NET');
    expect(r.store.settings.cloudflareZone).toBe('example.net');
    await expect(r.t.setup('not a domain!')).resolves.toBeUndefined(); // ignored: a zone is stored
  });

  it("shows cloudflared's own words when route dns fails and keeps the zone unsaved", async () => {
    const r = rig({ zoneLookup: 'example.com', routeFails: 'Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.' });
    await expect(r.t.setup()).rejects.toThrow('cloudflared: Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.');
    expect(r.store.settings.cloudflareZone).toBe('');
    expect(r.store.settings.cloudflareLabel).toMatch(TUNNEL_LABEL_PATTERN);
  });

  it('refuses to set up without a login', async () => {
    const r = rig({ cert: null });
    await expect(r.t.setup()).rejects.toThrow(/cloudflared tunnel login/);
    await expect(r.t.newAddress()).rejects.toThrow();
  });

  it('stores the token in the secret store and never puts it in the status', async () => {
    const r = rig({ cert: null, settings: { cloudflareHostname: 'phone.example.com' } });
    await r.t.setToken(`sudo cloudflared service install ${TOKEN}`);
    expect(r.secrets.data.get(`${TOKEN_OWNER}/${TOKEN_NAME}`)).toBe(TOKEN);
    const res = await r.t.resolve(r.store.settings);
    expect(res).toMatchObject({ active: 'cloudflare', flavour: 'token', hostname: 'phone.example.com', tokenSet: true });
    const status = await r.t.status(r.store.settings);
    expect(JSON.stringify(status)).not.toContain(TOKEN);
    expect(JSON.stringify(status)).not.toContain('eyJ');
    expect(status).toMatchObject({ active: 'cloudflare', tokenSet: true, hostname: 'phone.example.com', reason: 'a Cloudflare tunnel token is stored' });
    await expect(r.t.setToken('nonsense')).rejects.toThrow(/not a tunnel token/);
    await r.t.setToken(null);
    expect(r.secrets.data.size).toBe(0);
  });

  it('a token wins over a login', async () => {
    const r = rig({ settings: { cloudflareHostname: 'phone.example.com' } });
    await r.secrets.set(TOKEN_OWNER, TOKEN_NAME, TOKEN);
    expect(await r.t.resolve(r.store.settings)).toMatchObject({ flavour: 'token', hostname: 'phone.example.com' });
  });
});

describe('old addresses in Cloudflare DNS', () => {
  const OLD = 'rp-olvl65k266ra';
  const target = `${TID}.cfargotunnel.com`;
  const files = () => new Set<string>([`/home/u/.cloudflared/${TID}.json`]);
  const existing = JSON.stringify([{ id: TID, name: 'rpchat-companion' }]);

  it('New address routes the new name, then removes the old one in the background', async () => {
    const logs: string[] = [];
    const r = rig({ files: files(), list: existing, logs, settings: { cloudflareTunnelId: TID, cloudflareLabel: OLD, cloudflareZone: 'example.com' }, dns: [{ id: 'rec1', type: 'CNAME', name: `${OLD}.example.com`, content: target }] });
    await r.t.newAddress();
    await r.t.dnsSettled();
    const fresh = r.store.settings.cloudflareLabel;
    expect(fresh).not.toBe(OLD);
    expect(r.commands.at(-1)).toEqual(['tunnel', '--origincert', CERT, 'route', 'dns', TID, `${fresh}.example.com`]);
    expect(r.fetches[0]).toBe(`https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records?type=CNAME&content=${encodeURIComponent(target)}&per_page=100&page=1`);
    expect(r.deleted).toEqual(['rec1']);
    expect(logs).toContain(`info [companion] removed old address ${OLD}.example.com from Cloudflare DNS`);
    expect((await r.t.status(r.store.settings)).dnsWarning).toBeUndefined();
  });

  it('Set up tunnel with an existing tunnel sweeps a leftover too', async () => {
    const r = rig({ files: files(), list: existing, settings: { cloudflareTunnelId: TID, cloudflareLabel: 'rp-lb3lzfyfrwfv', cloudflareZone: 'example.com' }, dns: [
      { id: 'cur', type: 'CNAME', name: 'rp-lb3lzfyfrwfv.example.com', content: target },
      { id: 'old', type: 'CNAME', name: `${OLD}.example.com`, content: target },
    ] });
    await r.t.setup();
    await r.t.dnsSettled();
    expect(r.deleted).toEqual(['old']);
  });

  it('a failure is a status message, never a thrown error, and never shows the token', async () => {
    const logs: string[] = [];
    const r = rig({ files: files(), list: existing, logs, dnsList: 403, settings: { cloudflareTunnelId: TID, cloudflareLabel: OLD, cloudflareZone: 'example.com' } });
    await expect(r.t.newAddress()).resolves.toBeUndefined();
    await r.t.dnsSettled();
    const status = await r.t.status(r.store.settings);
    expect(status.dnsWarning).toMatch(new RegExp(`^Could not remove the old address ${OLD}\\.example\\.com \\(.*HTTP 403.*\\); delete it in the Cloudflare DNS tab$`));
    expect(logs.some((l) => l.startsWith('warn') && l.includes(OLD))).toBe(true);
    expect(r.deleted).toEqual([]);
    // 'tok' is the test cert's token.
    expect(JSON.stringify(status)).not.toMatch(/\btok\b/);
    expect(logs.join('\n')).not.toMatch(/\btok\b/);
  });
});

describe('cloudflaredFailure', () => {
  it('keeps the error lines, drops timestamps', () => {
    expect(cloudflaredFailure({ code: 1, stdout: '', stderr: '2026-01-01T00:00:00Z INF hello\n2026-01-01T00:00:00Z ERR error parsing tunnel ID\n' })).toBe('cloudflared: error parsing tunnel ID');
    expect(cloudflaredFailure({ code: 3, stdout: '', stderr: '' })).toBe('cloudflared failed (exit 3)');
  });
});

function fakeProc(): TunnelProcess & { emitter: EventEmitter; stderr: PassThrough; killed: string[] } {
  const emitter = new EventEmitter();
  const stderr = new PassThrough();
  const killed: string[] = [];
  return {
    emitter,
    stdout: new PassThrough(),
    stderr,
    killed,
    on: (event: string, listener: (...a: never[]) => void) => emitter.on(event, listener),
    kill: (signal?: NodeJS.Signals) => {
      killed.push(signal ?? 'SIGTERM');
      return true;
    },
  } as never;
}

describe('sharing the Cloudflare tunnel with web callbacks', () => {
  const files = () => new Set<string>([`/home/u/.cloudflared/${TID}.json`]);

  it('reuses the companion named tunnel (login or token) while the gateway is running', async () => {
    const procs: Array<{ args: string[]; proc: ReturnType<typeof fakeProc> }> = [];
    const r = rig({
      files: files(),
      settings: { cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.com' },
      spawn: (_cmd, args) => {
        const proc = fakeProc();
        procs.push({ args, proc });
        return proc;
      },
    });
    const resolved = await r.t.resolve(r.store.settings);
    await r.t.apply(resolved, 47841, r.store.settings);
    expect(procs).toHaveLength(1);
    expect(procs[0]!.args).toContain('http://127.0.0.1:47841');
    expect(await r.t.callbackTunnel()).toEqual({ mode: 'companion', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' });

    const acquired = r.t.acquireForCallbacks(null);
    procs[0]!.proc.stderr.write('2026-12-08T10:00:00Z INF Registered tunnel connection connIndex=0\n');
    expect(await acquired).toEqual({ url: 'https://rp-abcdefghijkl.example.com', kind: 'named' });

    // Token tunnel also shares with callbacks while companion is running.
    await r.secrets.set(TOKEN_OWNER, TOKEN_NAME, TOKEN);
    r.store.settings.cloudflareHostname = 'desk.example.com';
    const tokenResolved = await r.t.resolve(r.store.settings);
    await r.t.apply(tokenResolved, 47841, r.store.settings);
    expect(await r.t.callbackTunnel()).toEqual({ mode: 'companion', kind: 'named', url: 'https://desk.example.com' });
    // Companion off with a token tunnel: dashboard points at companion port, so callbacks cannot claim it.
    await r.t.apply(null, null, r.store.settings);
    expect(await r.t.callbackTunnel()).toBeNull();
  });

  it('reuses the companion quick tunnel when companion is in quick-tunnel mode', async () => {
    let resolveStart!: (url: string) => void;
    const quick: QuickLike = {
      url: undefined,
      start: () =>
        new Promise<string>((resolve) => {
          resolveStart = (u) => {
            (quick as { url: string | undefined }).url = u;
            resolve(u);
          };
        }),
      stop() {
        (quick as { url: string | undefined }).url = undefined;
      },
    };
    const r = rig({ cert: null, settings: { connection: 'quick-tunnel' }, quick });
    const resolved = await r.t.resolve(r.store.settings);
    await r.t.apply(resolved, 47841, r.store.settings);
    expect(await r.t.callbackTunnel()).toEqual({ mode: 'companion', kind: 'quick', url: null });

    const acquired = r.t.acquireForCallbacks(null);
    resolveStart('https://shared-quick.trycloudflare.com');
    expect(await acquired).toEqual({ url: 'https://shared-quick.trycloudflare.com', kind: 'quick' });
    expect(await r.t.callbackTunnel()).toEqual({ mode: 'companion', kind: 'quick', url: 'https://shared-quick.trycloudflare.com' });
  });

  it('points a logged-in named tunnel at the callback port when companion is off, and moves it smoothly when companion turns on/off', async () => {
    const procs: Array<{ args: string[]; proc: ReturnType<typeof fakeProc> }> = [];
    const r = rig({
      files: files(),
      settings: { enabled: false, cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.com' },
      spawn: (_cmd, args) => {
        const proc = fakeProc();
        procs.push({ args, proc });
        return proc;
      },
    });
    expect(await r.t.callbackTunnel()).toEqual({ mode: 'callback-port', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' });

    const acquired = r.t.acquireForCallbacks(47831);
    await new Promise((res) => setImmediate(res));
    expect(procs).toHaveLength(1);
    expect(procs[0]!.args).toContain('http://127.0.0.1:47831');
    procs[0]!.proc.stderr.write('2026-12-08T10:00:00Z INF Registered tunnel connection connIndex=0\n');
    expect(await acquired).toEqual({ url: 'https://rp-abcdefghijkl.example.com', kind: 'named' });

    // Companion turns on: tunnel moves to companion's port; releasing callbacks leaves companion running.
    r.store.settings.enabled = true;
    const resolved = await r.t.resolve(r.store.settings);
    await r.t.apply(resolved, 47841, r.store.settings);
    expect(procs).toHaveLength(2);
    expect(procs[0]!.proc.killed).toEqual(['SIGTERM']);
    expect(procs[1]!.args).toContain('http://127.0.0.1:47841');
    await r.t.releaseForCallbacks();
    expect(procs[1]!.proc.killed).toEqual([]);

    // Companion turns off while callbacks still need it: acquire moves back to 47831; release stops it.
    r.store.settings.enabled = false;
    await r.t.apply(null, null, r.store.settings);
    expect(procs[1]!.proc.killed).toEqual(['SIGTERM']);
    await r.t.acquireForCallbacks(47831, { wait: false });
    expect(procs).toHaveLength(3);
    expect(procs[2]!.args).toContain('http://127.0.0.1:47831');
    await r.t.releaseForCallbacks();
    expect(procs[2]!.proc.killed).toEqual(['SIGTERM']);
  });

  it('returns null when cloudflared is not installed or credentials are missing', async () => {
    const noBin = rig({ command: undefined, files: files(), settings: { cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.com' } });
    expect(await noBin.t.callbackTunnel()).toBeNull();

    const noCreds = rig({ files: new Set(), settings: { cloudflareTunnelId: TID, cloudflareLabel: 'rp-abcdefghijkl', cloudflareZone: 'example.com' } });
    expect(await noCreds.t.callbackTunnel()).toBeNull();
  });
});
