import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { TunnelProcess } from '../capabilities/web-callbacks.js';
import {
  CloudflaredRunner,
  credentialsFileFor,
  extractTunnelToken,
  findOriginCert,
  loginRunPlan,
  lookupZoneName,
  normaliseHostname,
  parseCloudflaredLine,
  parseCreatedTunnel,
  parseOriginCert,
  parseTunnelList,
  removeStaleAddresses,
  restartDelayMs,
  staleTunnelRecords,
  setupArgs,
  tokenRunPlan,
} from './cloudflared.js';

const silent = { info: () => undefined, warn: () => undefined };
const TOKEN = 'eyJhIjoiYWNjb3VudCIsInQiOiJ0dW5uZWwiLCJzIjoic2VjcmV0c2VjcmV0c2VjcmV0In0=';
const ZONE = '0123456789abcdef0123456789abcdef';

function certPem(o: Record<string, string> = { zoneID: ZONE, accountID: 'acc', apiToken: 'tok-123' }): string {
  return `-----BEGIN ARGO TUNNEL TOKEN-----\n${Buffer.from(JSON.stringify(o)).toString('base64').replace(/(.{64})/g, '$1\n')}\n-----END ARGO TUNNEL TOKEN-----\n`;
}

describe('authorisation', () => {
  it('finds cert.pem from TUNNEL_ORIGIN_CERT first, then the default directories in order', () => {
    const files = new Set(['/home/u/.cloudflare-warp/cert.pem', '/etc/cloudflared/cert.pem', '/custom/c.pem']);
    const exists = (f: string) => files.has(f);
    expect(findOriginCert({ env: { TUNNEL_ORIGIN_CERT: '/custom/c.pem' }, home: '/home/u', exists, platform: 'linux' })).toBe('/custom/c.pem');
    expect(findOriginCert({ env: { TUNNEL_ORIGIN_CERT: '/missing.pem' }, home: '/home/u', exists, platform: 'linux' })).toBe('/home/u/.cloudflare-warp/cert.pem');
    files.add('/home/u/.cloudflared/cert.pem');
    expect(findOriginCert({ env: {}, home: '/home/u', exists, platform: 'linux' })).toBe('/home/u/.cloudflared/cert.pem');
    expect(findOriginCert({ env: {}, home: '/nobody', exists: (f) => f === '/usr/local/etc/cloudflared/cert.pem', platform: 'linux' })).toBe('/usr/local/etc/cloudflared/cert.pem');
    expect(findOriginCert({ env: {}, home: '/nobody', exists: () => false, platform: 'linux' })).toBeNull();
  });

  it('reads the zone, account and token from cert.pem', () => {
    expect(parseOriginCert(certPem())).toEqual({ zoneId: ZONE, accountId: 'acc', apiToken: 'tok-123' });
    expect(parseOriginCert('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')).toBeNull();
    expect(parseOriginCert(certPem({ zoneID: ZONE }))).toBeNull();
  });

  it('looks the zone name up with the cert token, and gives null when it may not', async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const ok = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response(JSON.stringify({ success: true, result: { id: ZONE, name: 'Example.com' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const cert = parseOriginCert(certPem())!;
    expect(await lookupZoneName(cert, ok)).toBe('example.com');
    expect(calls).toEqual([{ url: `https://api.cloudflare.com/client/v4/zones/${ZONE}`, auth: 'Bearer tok-123' }]);
    const denied = (async () => new Response('{"success":false}', { status: 403 })) as unknown as typeof fetch;
    expect(await lookupZoneName(cert, denied)).toBeNull();
    const broken = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    expect(await lookupZoneName(cert, broken)).toBeNull();
    expect(await lookupZoneName({ ...cert, zoneId: '../x' }, ok)).toBeNull();
  });
});

describe('old addresses in Cloudflare DNS', () => {
  const TID = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
  const OTHER = '11111111-2222-3333-4444-555555555555';
  const SECRET = 'cf-secret-token-XYZ';
  const cert = { zoneId: ZONE, accountId: 'acc', apiToken: SECRET };
  const target = `${TID}.cfargotunnel.com`;
  const CUR = 'rp-lb3lzfyfrwfv.example.com';
  const rec = (id: string, name: string, content = target, type = 'CNAME') => ({ id, type, name, content });

  function capture() {
    const lines: string[] = [];
    return { lines, logger: { info: (m: string, ...r: unknown[]) => lines.push(`info ${m} ${JSON.stringify(r)}`), warn: (m: string, ...r: unknown[]) => lines.push(`warn ${m} ${JSON.stringify(r)}`) } };
  }

  /** A fake DNS API over `pages` of records; DELETE answers from `deletes` (default 200). */
  function api(pages: Array<Array<ReturnType<typeof rec>>>, deletes: Record<string, number | 'throw'> = {}) {
    const calls: Array<{ method: string; url: string; auth: string | null }> = [];
    const deleted: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ method, url, auth: new Headers(init?.headers).get('authorization') });
      if (method === 'DELETE') {
        const id = url.split('/').pop()!;
        const how = deletes[id] ?? 200;
        if (how === 'throw') throw new Error(`connect ECONNREFUSED (Bearer ${SECRET})`);
        if (how === 404) return new Response(JSON.stringify({ success: false, errors: [{ code: 81044, message: 'Record does not exist.' }] }), { status: 404 });
        if (how !== 200) return new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message: 'nope' }] }), { status: how });
        deleted.push(id);
        return new Response(JSON.stringify({ success: true, result: { id } }));
      }
      const page = Number(new URL(url).searchParams.get('page'));
      return new Response(JSON.stringify({ success: true, result: pages[page - 1] ?? [], result_info: { page, per_page: 100, total_pages: pages.length } }));
    }) as unknown as typeof fetch;
    return { calls, deleted, fetchImpl };
  }

  it('keeps only CNAMEs to this tunnel named rp-<12 base32>.<zone>, never the current name', () => {
    const records = [
      rec('a', 'rp-olvl65k266ra.example.com'),
      rec('cur', CUR),
      rec('cur-case', CUR.toUpperCase()),
      rec('other-tunnel', 'rp-olvl65k266rb.example.com', `${OTHER}.cfargotunnel.com`),
      rec('lookalike', 'rp-olvl65k266rc.example.com', `${TID}.cfargotunnel.com.evil.net`),
      rec('user-name', 'phone.example.com'),
      rec('short', 'rp-abc.example.com'),
      rec('bad-chars', 'rp-olvl65k266r1.example.com'),
      rec('sub', 'x.rp-olvl65k266ra.example.com'),
      rec('other-zone', 'rp-olvl65k266ra.example.org'),
      rec('zone-suffix', 'rp-olvl65k266ra.example.com.evil.net'),
      rec('txt', 'rp-olvl65k266rd.example.com', target, 'TXT'),
      rec('a-rec', 'rp-olvl65k266re.example.com', target, 'A'),
    ];
    expect(staleTunnelRecords(records, { tunnelId: TID, zone: 'example.com', current: CUR }).map((r) => r.id)).toEqual(['a']);
    expect(staleTunnelRecords(records, { tunnelId: 'not-a-uuid', zone: 'example.com', current: CUR })).toEqual([]);
  });

  it('follows pagination and deletes only the safe records', async () => {
    const { lines, logger } = capture();
    const pages = [
      [rec('p1-old', 'rp-aaaaaaaaaaaa.example.com'), rec('p1-cur', CUR), rec('p1-user', 'phone.example.com')],
      [rec('p2-other', 'rp-bbbbbbbbbbbb.example.com', `${OTHER}.cfargotunnel.com`), rec('p2-old', 'rp-cccccccccccc.example.com')],
      [rec('p3-txt', 'rp-dddddddddddd.example.com', target, 'TXT'), rec('p3-old', 'rp-eeeeeeeeeeee.example.com')],
    ];
    const f = api(pages);
    const res = await removeStaleAddresses({ cert, tunnelId: TID, zone: 'example.com', current: CUR, fetchImpl: f.fetchImpl, logger });
    expect(f.calls.filter((c) => c.method === 'GET').map((c) => new URL(c.url).searchParams.get('page'))).toEqual(['1', '2', '3']);
    for (const c of f.calls) expect(c.auth).toBe(`Bearer ${SECRET}`);
    expect(new URL(f.calls[0]!.url).searchParams.get('content')).toBe(target);
    expect(new URL(f.calls[0]!.url).searchParams.get('type')).toBe('CNAME');
    expect(f.deleted).toEqual(['p1-old', 'p2-old', 'p3-old']);
    expect(f.calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual(
      ['p1-old', 'p2-old', 'p3-old'].map((id) => `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records/${id}`),
    );
    expect(res).toEqual({ removed: ['rp-aaaaaaaaaaaa.example.com', 'rp-cccccccccccc.example.com', 'rp-eeeeeeeeeeee.example.com'] });
    expect(lines).toContain('info [companion] removed old address rp-aaaaaaaaaaaa.example.com from Cloudflare DNS []');
  });

  it('nothing stale, or a record already gone (404 / 81044), is a quiet success', async () => {
    const { lines, logger } = capture();
    expect(await removeStaleAddresses({ cert, tunnelId: TID, zone: 'example.com', current: CUR, fetchImpl: api([[rec('cur', CUR)]]).fetchImpl, logger })).toEqual({ removed: [] });
    const f = api([[rec('gone', 'rp-aaaaaaaaaaaa.example.com'), rec('old', 'rp-bbbbbbbbbbbb.example.com')]], { gone: 404 });
    const res = await removeStaleAddresses({ cert, tunnelId: TID, zone: 'example.com', current: CUR, previous: 'rp-aaaaaaaaaaaa.example.com', fetchImpl: f.fetchImpl, logger });
    expect(res).toEqual({ removed: ['rp-bbbbbbbbbbbb.example.com'] });
    expect(res.warning).toBeUndefined();
    expect(lines.filter((l) => l.startsWith('warn'))).toEqual([]);
    expect(lines.join('\n')).not.toContain('rp-aaaaaaaaaaaa');
  });

  it('genuine failures become a warning naming the record, and the token never appears', async () => {
    const { lines, logger } = capture();
    const base = { tunnelId: TID, zone: 'example.com', current: CUR, logger };
    // No token in the cert.
    const none = await removeStaleAddresses({ ...base, cert: null, previous: 'rp-olvl65k266ra.example.com' });
    expect(none.warning).toBe('Could not remove the old address rp-olvl65k266ra.example.com (cert.pem has no API token); delete it in the Cloudflare DNS tab');
    // 403 on the list.
    const denied = (async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 })) as unknown as typeof fetch;
    const d = await removeStaleAddresses({ ...base, cert, previous: 'rp-olvl65k266ra.example.com', fetchImpl: denied });
    expect(d.warning).toMatch(/^Could not remove the old address rp-olvl65k266ra\.example\.com \(.*HTTP 403 Authentication error.*\); delete it in the Cloudflare DNS tab$/);
    // Network error on the list, nothing known to name.
    const offline = (async () => {
      throw new Error(`getaddrinfo ENOTFOUND (${SECRET})`);
    }) as unknown as typeof fetch;
    const o = await removeStaleAddresses({ ...base, cert, fetchImpl: offline });
    expect(o.warning).toMatch(/^Could not check Cloudflare DNS for old addresses \(.*ENOTFOUND.*\); delete any old rp-… records/);
    // A delete that fails (network, 500) while another succeeds.
    const f = api([[rec('net', 'rp-aaaaaaaaaaaa.example.com'), rec('ok', 'rp-bbbbbbbbbbbb.example.com'), rec('err', 'rp-cccccccccccc.example.com')]], { net: 'throw', err: 500 });
    const m = await removeStaleAddresses({ ...base, cert, fetchImpl: f.fetchImpl });
    expect(m.removed).toEqual(['rp-bbbbbbbbbbbb.example.com']);
    expect(m.warning).toMatch(/^Could not remove the old address rp-aaaaaaaaaaaa\.example\.com, rp-cccccccccccc\.example\.com \(.*HTTP 500.*\); delete it in the Cloudflare DNS tab$/);
    const everything = JSON.stringify([none, d, o, m, lines]);
    expect(everything).not.toContain(SECRET);
    expect(lines.filter((l) => l.startsWith('warn')).length).toBe(4);
  });
});

describe('command lines', () => {
  it('passes the token only in TUNNEL_TOKEN, never in argv', () => {
    const plan = tokenRunPlan(TOKEN);
    expect(plan.args).toEqual(['tunnel', '--no-autoupdate', 'run']);
    expect(plan.env).toEqual({ TUNNEL_TOKEN: TOKEN });
    expect(plan.args.join(' ')).not.toContain('eyJ');
    expect(plan.key).not.toContain(TOKEN);
  });

  it('runs the logged-in tunnel straight to the gateway port with its credentials file', () => {
    const creds = credentialsFileFor('/home/u/.cloudflared/cert.pem', '6ff42ae2-765d-4adf-8112-31c55c1551ef');
    expect(creds).toBe(path.join('/home/u/.cloudflared', '6ff42ae2-765d-4adf-8112-31c55c1551ef.json'));
    expect(loginRunPlan({ tunnelId: '6ff42ae2-765d-4adf-8112-31c55c1551ef', credentialsFile: creds, port: 47841 }).args).toEqual([
      'tunnel', '--no-autoupdate', 'run', '--url', 'http://127.0.0.1:47841', '--credentials-file', creds, '6ff42ae2-765d-4adf-8112-31c55c1551ef',
    ]);
  });

  it('builds the setup commands', () => {
    const c = '/home/u/.cloudflared/cert.pem';
    expect(setupArgs.list(c)).toEqual(['tunnel', '--origincert', c, 'list', '--output', 'json', '--name', 'rpchat-companion']);
    expect(setupArgs.create(c)).toEqual(['tunnel', '--origincert', c, 'create', '--output', 'json', 'rpchat-companion']);
    expect(setupArgs.route(c, 'id-1', 'rp-abc.example.com')).toEqual(['tunnel', '--origincert', c, 'route', 'dns', 'id-1', 'rp-abc.example.com']);
    expect(setupArgs.credentials(c, 'id-1', '/x/id-1.json')).toEqual(['tunnel', '--origincert', c, 'token', '--cred-file', '/x/id-1.json', 'id-1']);
  });

  it('reads tunnel ids from list and create output', () => {
    const id = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
    expect(parseTunnelList(JSON.stringify([{ id: 'x', name: 'other' }, { id, name: 'rpchat-companion', deleted_at: '0001-01-01T00:00:00Z' }]))).toBe(id);
    expect(parseTunnelList(JSON.stringify([{ id, name: 'rpchat-companion', deleted_at: '2026-01-01T00:00:00Z' }]))).toBeNull();
    expect(parseTunnelList('null')).toBeNull();
    expect(parseTunnelList('not json')).toBeNull();
    expect(parseCreatedTunnel(JSON.stringify({ id, name: 'rpchat-companion' }))).toBe(id);
    expect(parseCreatedTunnel('{}')).toBeNull();
  });

  it('pulls the token out of a pasted install command, and normalises hostnames', () => {
    expect(extractTunnelToken(`sudo cloudflared service install ${TOKEN}`)).toBe(TOKEN);
    expect(extractTunnelToken(TOKEN)).toBe(TOKEN);
    expect(extractTunnelToken('hello')).toBeNull();
    expect(normaliseHostname(' https://RP-abc.Example.com/companion ')).toBe('rp-abc.example.com');
    expect(normaliseHostname('not a host')).toBeNull();
  });
});

describe('the log', () => {
  it('spots connections, disconnections and errors', () => {
    expect(parseCloudflaredLine('2026-11-20T10:00:00Z INF Registered tunnel connection connIndex=0 connection=abc event=0 ip=198.41.200.13 location=ams08 protocol=quic')).toEqual({ kind: 'connected' });
    expect(parseCloudflaredLine('2026-11-20T10:00:00Z INF Unregistered tunnel connection connIndex=0 event=0 ip=198.41.200.13')).toEqual({ kind: 'disconnected' });
    expect(parseCloudflaredLine('2026-11-20T10:00:00Z ERR Failed to serve tunnel connection error="Unauthorized: Invalid tunnel secret"')).toEqual({
      kind: 'error',
      message: 'Failed to serve tunnel connection error="Unauthorized: Invalid tunnel secret"',
    });
    expect(parseCloudflaredLine('Provided Tunnel token is not valid.')).toMatchObject({ kind: 'error' });
    expect(parseCloudflaredLine('2026-11-20T10:00:00Z INF Starting tunnel tunnelID=abc')).toBeUndefined();
    expect(parseCloudflaredLine('')).toBeUndefined();
  });

  it('backs off 1 s, 2 s, 4 s … up to a minute', () => {
    expect([0, 1, 2, 3, 5, 6, 10, 100].map(restartDelayMs)).toEqual([1000, 2000, 4000, 8000, 32_000, 60_000, 60_000, 60_000]);
  });
});

function fakeProcess(): TunnelProcess & { emitter: EventEmitter; stderr: PassThrough; killed: string[] } {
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
      emitter.emit('exit', null, signal ?? 'SIGTERM');
      return true;
    },
  } as never;
}

function fakeTimers() {
  const pending: Array<{ fn: () => void; ms: number; id: number }> = [];
  let next = 0;
  return {
    pending,
    set: (fn: () => void, ms: number) => {
      const id = ++next;
      pending.push({ fn, ms, id });
      return id;
    },
    clear: (h: unknown) => {
      const i = pending.findIndex((p) => p.id === h);
      if (i >= 0) pending.splice(i, 1);
    },
    fire: () => pending.shift()!.fn(),
  };
}

const tick = () => new Promise((r) => setImmediate(r));

describe('CloudflaredRunner', () => {
  it('reports connected, restarts with backoff after exits, and resets the backoff once connected', async () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const spawned: Array<{ cmd: string; args: string[]; token: string | undefined }> = [];
    const timers = fakeTimers();
    const r = new CloudflaredRunner({
      command: () => '/data/bin/cloudflared',
      spawn: (cmd, args, env) => {
        spawned.push({ cmd, args, token: env['TUNNEL_TOKEN'] });
        const p = fakeProcess();
        procs.push(p);
        return p;
      },
      env: { PATH: '/usr/bin' },
      timers,
      logger: silent,
    });
    r.start(tokenRunPlan(TOKEN));
    expect(r.state).toBe('starting');
    expect(spawned[0]).toEqual({ cmd: '/data/bin/cloudflared', args: ['tunnel', '--no-autoupdate', 'run'], token: TOKEN });

    procs[0]!.stderr.write('2026-11-20T10:00:00Z INF Registered tunnel connection connIndex=0\n');
    await tick();
    expect(r.state).toBe('connected');

    // The same plan again: left alone.
    r.start(tokenRunPlan(TOKEN));
    expect(spawned).toHaveLength(1);

    procs[0]!.stderr.write('2026-11-20T10:00:01Z ERR Connection terminated error="boom"\n');
    await tick();
    procs[0]!.emitter.emit('exit', 1, null);
    expect(r.state).toBe('error');
    expect(r.error).toBe('Connection terminated error="boom"');
    expect(timers.pending.map((p) => p.ms)).toEqual([1000]);
    timers.fire();
    expect(spawned).toHaveLength(2);
    procs[1]!.emitter.emit('exit', 1, null);
    expect(timers.pending.map((p) => p.ms)).toEqual([2000]);
    timers.fire();
    procs[2]!.emitter.emit('exit', 1, null);
    expect(timers.pending.map((p) => p.ms)).toEqual([4000]);
    timers.fire();
    procs[3]!.stderr.write('INF Registered tunnel connection connIndex=1\n');
    await tick();
    expect(r.state).toBe('connected');
    expect(r.error).toBeUndefined();
    procs[3]!.emitter.emit('exit', 1, null);
    expect(timers.pending.map((p) => p.ms)).toEqual([1000]);

    r.stop();
    expect(r.state).toBe('off');
    expect(timers.pending).toEqual([]);
  });

  it('stops the process on stop() and on a new plan', () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const r = new CloudflaredRunner({ command: () => 'cloudflared', spawn: () => (procs.push(fakeProcess()), procs.at(-1)!), timers: fakeTimers(), logger: silent });
    r.start(tokenRunPlan(TOKEN));
    r.start(loginRunPlan({ tunnelId: 'id', credentialsFile: '/c.json', port: 1 }));
    expect(procs[0]!.killed).toEqual(['SIGTERM']);
    expect(r.state).toBe('starting');
    r.stop();
    expect(procs[1]!.killed).toEqual(['SIGTERM']);
  });

  it('says so when cloudflared is not installed, and keeps retrying', () => {
    const timers = fakeTimers();
    const r = new CloudflaredRunner({ command: () => undefined, timers, logger: silent });
    r.start(tokenRunPlan(TOKEN));
    expect(r.state).toBe('error');
    expect(r.error).toMatch(/Install cloudflared/);
    expect(timers.pending).toHaveLength(1);
  });

  it('waitConnected resolves immediately when connected, waits while starting, and resolves false on error or timeout', async () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const timers = fakeTimers();
    const r = new CloudflaredRunner({ command: () => 'cloudflared', spawn: () => (procs.push(fakeProcess()), procs.at(-1)!), timers, logger: silent });
    expect(await r.waitConnected(50)).toBe(false);

    r.start(tokenRunPlan(TOKEN));
    const waiting = r.waitConnected(1000);
    procs[0]!.stderr.write('2026-11-20T10:00:00Z INF Registered tunnel connection connIndex=0\n');
    expect(await waiting).toBe(true);
    expect(await r.waitConnected(1000)).toBe(true);

    // Timeout while still starting.
    r.start(loginRunPlan({ tunnelId: 'id', credentialsFile: '/c.json', port: 1 }));
    const timedOut = r.waitConnected(500);
    timers.fire();
    expect(await timedOut).toBe(false);

    // Error while starting.
    const errored = r.waitConnected(500);
    procs[1]!.emitter.emit('exit', 1, null);
    expect(await errored).toBe(false);
    r.stop();
  });
});
