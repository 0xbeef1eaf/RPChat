/** `sdk.web.callbackUrl`: tokens, limits, the callback server's routing and the quick tunnel's output parsing. */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, HostEvent } from '@rp/shared';
import { RpError, WEB_CALLBACKS_PER_CHARACTER } from '@rp/shared';
import { CallbackServer, CallbackStore, QuickTunnel, RateLimiter, WebCallbacks, newCallbackToken, normaliseBaseUrl, parseCallbackOptions, parseQuickTunnelUrl } from './web-callbacks.js';
import type { CallbackRequest, SharedTunnel, SharedTunnelState, TunnelProcess } from './web-callbacks.js';
import { WebHandler } from './web.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const LUNA = 'com.x.p/luna';
const MIA = 'com.x.p/mia';

let dir: string;
let file: string;
const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-webcb-'));
  file = path.join(dir, 'web-callbacks.json');
});
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('tokens', () => {
  it('are at least 128 random bits of base64url', () => {
    const a = newCallbackToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(Buffer.from(a, 'base64url').byteLength * 8).toBeGreaterThanOrEqual(128);
    expect(new Set(Array.from({ length: 50 }, newCallbackToken)).size).toBe(50);
  });

  it('are stable per (character, id), rotate on request, persist and are revocable', async () => {
    const store = new CallbackStore({ file });
    const a = await store.put(LUNA, 'pair', {});
    expect((await store.put(LUNA, 'pair', {})).token).toBe(a.token);
    expect((await store.put(MIA, 'pair', {})).token).not.toBe(a.token);
    expect(await store.lookup(a.token)).toEqual({ owner: LUNA, id: 'pair' });
    const rotated = await store.put(LUNA, 'pair', { rotate: true });
    expect(rotated.token).not.toBe(a.token);
    expect(await store.lookup(a.token)).toBeUndefined();

    const reread = new CallbackStore({ file });
    expect(await reread.lookup(rotated.token)).toEqual({ owner: LUNA, id: 'pair' });
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe('600');
    expect(await reread.delete(LUNA, 'pair')).toBe(true);
    expect(await reread.lookup(rotated.token)).toBeUndefined();
    expect(await reread.delete(LUNA, 'pair')).toBe(false);
  });

  it('are capped per character', async () => {
    const store = new CallbackStore({ file });
    for (let i = 0; i < WEB_CALLBACKS_PER_CHARACTER; i++) await store.put(LUNA, `c${i}`, {});
    await expect(store.put(LUNA, 'one-more', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await store.put(LUNA, 'c0', {}); // an existing id is not a new one
    await store.put(MIA, 'c0', {}); // another character has its own cap
  });

  it('go with a reset or an uninstall, approval included', async () => {
    const store = new CallbackStore({ file });
    await store.put(LUNA, 'a', {});
    await store.setApproved(LUNA, true);
    await store.put(MIA, 'b', {});
    await store.put('com.other/zoe', 'c', {});
    expect(await store.clearOwner(LUNA)).toBe(1);
    expect(await store.approved(LUNA)).toBe(false);
    expect(await store.clearPack('com.x.p')).toBe(1);
    expect((await store.all()).map((e) => e.owner)).toEqual(['com.other/zoe']);
  });
});

describe('RateLimiter', () => {
  it('allows the limit per window, then refuses until the window slides', () => {
    let t = 0;
    const rl = new RateLimiter(3, 60_000, () => t);
    expect([rl.take('a'), rl.take('a'), rl.take('a'), rl.take('a')]).toEqual([true, true, true, false]);
    expect(rl.take('b')).toBe(true);
    expect(rl.retryAfterSeconds('a')).toBe(60);
    t = 59_999;
    expect(rl.take('a')).toBe(false);
    t = 60_000;
    expect(rl.take('a')).toBe(true);
    rl.forget('a');
    expect([rl.take('a'), rl.take('a')]).toEqual([true, true]);
  });
});

describe('parseQuickTunnelUrl', () => {
  it('finds the trycloudflare URL in cloudflared output', () => {
    const out = [
      '2026-12-06T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...',
      '2026-12-06T10:00:01Z INF +--------------------------------------------------------------------------------------------+',
      '2026-12-06T10:00:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
      '2026-12-06T10:00:01Z INF |  https://quiet-river-lamp-example.trycloudflare.com                                        |',
    ].join('\n');
    expect(parseQuickTunnelUrl(out)).toBe('https://quiet-river-lamp-example.trycloudflare.com');
  });

  it('ignores the API host and output without a URL', () => {
    expect(parseQuickTunnelUrl('POST https://api.trycloudflare.com/tunnel failed')).toBeUndefined();
    expect(parseQuickTunnelUrl('INF Starting tunnel')).toBeUndefined();
  });
});

describe('normaliseBaseUrl / parseCallbackOptions', () => {
  it('takes https bases and drops the trailing slash', () => {
    expect(normaliseBaseUrl(' https://box.tail1.ts.net/ ')).toEqual({ url: 'https://box.tail1.ts.net' });
    expect(normaliseBaseUrl('https://example.ngrok.app/hooks/')).toEqual({ url: 'https://example.ngrok.app/hooks' });
    expect(normaliseBaseUrl('http://example.com')).toHaveProperty('error');
    expect(normaliseBaseUrl('https://x.com/?a=1')).toHaveProperty('error');
    expect(normaliseBaseUrl('nope')).toHaveProperty('error');
  });

  it('validates reply and rotate', () => {
    expect(parseCallbackOptions(undefined)).toEqual({ rotate: false });
    expect(parseCallbackOptions({ rotate: true, reply: 'paired' })).toEqual({ rotate: true, reply: { body: 'paired', contentType: 'text/plain' } });
    expect(parseCallbackOptions({ reply: { body: '{}', contentType: 'application/json' } }).reply).toEqual({ body: '{}', contentType: 'application/json' });
    expect(parseCallbackOptions({ reply: null }).reply).toBeNull();
    expect(() => parseCallbackOptions({ reply: { body: '<b>', contentType: 'text/html' } })).toThrow(RpError);
    expect(() => parseCallbackOptions({ reply: 'x'.repeat(5000) })).toThrow(RpError);
  });
});

async function startServer(o: { maxBodyBytes?: number; limit?: number; reply?: { body: string; contentType: 'text/plain' | 'application/json' } } = {}): Promise<{ base: string; token: string; seen: CallbackRequest[] }> {
  const token = newCallbackToken();
  const seen: CallbackRequest[] = [];
  const server = new CallbackServer({
    lookup: async (t) => (t === token ? { owner: LUNA, id: 'pair', ...(o.reply ? { reply: o.reply } : {}) } : undefined),
    onRequest: (r) => seen.push(r),
    ...(o.maxBodyBytes ? { maxBodyBytes: o.maxBodyBytes } : {}),
    ...(o.limit ? { limiter: new RateLimiter(o.limit, 60_000) } : {}),
  });
  const port = await server.listen(0);
  cleanups.push(() => server.close());
  return { base: `http://127.0.0.1:${port}`, token, seen };
}

describe('CallbackServer', () => {
  it('delivers GET and POST to /cb/<token> with path, query, headers and body', async () => {
    const { base, token, seen } = await startServer();
    const get = await fetch(`${base}/cb/${token}?uid=7&uid=8&x=y`);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe('ok\n');
    const post = await fetch(`${base}/cb/${token}/status/now`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sig': 'abc' }, body: '{"toy":"lush"}' });
    expect(post.status).toBe(200);
    const put = await fetch(`${base}/cb/${token}`, { method: 'PUT', body: 'p' });
    expect(put.status).toBe(200);
    expect(seen).toHaveLength(3);
    expect(seen[0]).toMatchObject({ owner: LUNA, id: 'pair', method: 'GET', path: '/', query: { uid: '7', x: 'y' }, body: '' });
    expect(seen[1]).toMatchObject({ method: 'POST', path: '/status/now', body: '{"toy":"lush"}' });
    expect(seen[1]!.headers['content-type']).toBe('application/json');
    expect(seen[1]!.headers['x-sig']).toBe('abc');
    expect(seen[2]).toMatchObject({ method: 'PUT', body: 'p' });
  });

  it('serves nothing but known tokens', async () => {
    const { base, token, seen } = await startServer();
    for (const p of ['/', '/assets/x.png', '/cb', '/cb/', `/cb/${'A'.repeat(32)}`, '/cb/short', `/x/cb/${token}`, `/CB/${token}`]) {
      const res = await fetch(`${base}${p}`);
      expect(res.status, p).toBe(404);
      expect(await res.text()).toBe('not found\n');
    }
    expect(seen).toHaveLength(0);
  });

  it('refuses other methods with 405', async () => {
    const { base, token, seen } = await startServer();
    for (const method of ['DELETE', 'PATCH']) {
      const res = await fetch(`${base}/cb/${token}`, { method });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, POST, PUT');
    }
    expect(seen).toHaveLength(0);
  });

  it('refuses bodies over the cap with 413', async () => {
    const { base, token, seen } = await startServer({ maxBodyBytes: 1024 });
    const ok = await fetch(`${base}/cb/${token}`, { method: 'POST', body: 'x'.repeat(1024) });
    expect(ok.status).toBe(200);
    const big = await fetch(`${base}/cb/${token}`, { method: 'POST', body: 'x'.repeat(1025) });
    expect(big.status).toBe(413);
    // Chunked, with no content-length: counted while it streams.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(512).fill(120));
        c.close();
      },
    });
    const chunked = await fetch(`${base}/cb/${token}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit).catch(() => null);
    if (chunked) expect(chunked.status).toBe(413);
    expect(seen).toHaveLength(1);
  });

  it('rate-limits per token with 429 and Retry-After', async () => {
    const { base, token, seen } = await startServer({ limit: 2 });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) statuses.push((await fetch(`${base}/cb/${token}`)).status);
    expect(statuses).toEqual([200, 200, 429]);
    const res = await fetch(`${base}/cb/${token}`);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(seen).toHaveLength(2);
  });

  it('answers with the pack-defined reply', async () => {
    const { base, token } = await startServer({ reply: { body: '{"ok":true}', contentType: 'application/json' } });
    const res = await fetch(`${base}/cb/${token}`);
    expect(res.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await res.text()).toBe('{"ok":true}');
  });

  it('listens on loopback only', async () => {
    const server = new CallbackServer({ lookup: async () => undefined, onRequest: () => undefined });
    await server.listen(0);
    cleanups.push(() => server.close());
    expect((server as unknown as { server: { address(): { address: string } } }).server.address().address).toBe('127.0.0.1');
  });
});

/** A fake cloudflared that prints what the test tells it to. */
function fakeTunnelProcess(): TunnelProcess & { emitter: EventEmitter; stderr: PassThrough; killed: string[] } {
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
      setImmediate(() => emitter.emit('exit', null, signal ?? 'SIGTERM'));
      return true;
    },
  } as never;
}

describe('QuickTunnel', () => {
  it('resolves with the URL once cloudflared registered a connection, and stops it', async () => {
    const proc = fakeTunnelProcess();
    const calls: string[][] = [];
    const tunnel = new QuickTunnel({ spawn: (cmd, args) => (calls.push([cmd, ...args]), proc) });
    const started = tunnel.start(4321);
    proc.stderr.write('INF |  https://a-b-c.trycloudflare.com  |\n');
    proc.stderr.write('INF Registered tunnel connection connIndex=0\n');
    expect(await started).toBe('https://a-b-c.trycloudflare.com');
    expect(calls[0]).toEqual(['cloudflared', 'tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:4321']);
    expect(tunnel.url).toBe('https://a-b-c.trycloudflare.com');
    expect(tunnel.start(4321)).toBe(tunnel.start(4321));
    tunnel.stop();
    expect(proc.killed).toEqual(['SIGTERM']);
    expect(tunnel.url).toBeUndefined();
  });

  it('fails when cloudflared exits before the URL', async () => {
    const proc = fakeTunnelProcess();
    const tunnel = new QuickTunnel({ spawn: () => proc });
    const started = tunnel.start(1);
    proc.stderr.write('ERR failed to request quick Tunnel: 429 Too Many Requests\n');
    proc.emitter.emit('exit', 1, null);
    await expect(started).rejects.toThrow(/429 Too Many Requests/);
  });

  it('times out', async () => {
    const proc = fakeTunnelProcess();
    const tunnel = new QuickTunnel({ spawn: () => proc, timeoutMs: 20 });
    await expect(tunnel.start(1)).rejects.toThrow(/did not print a tunnel URL/);
    expect(proc.killed).toEqual(['SIGTERM']);
  });
});

function service(o: { base?: string; cloudflared?: boolean; confirm?: boolean; sharedTunnel?: SharedTunnel } = {}) {
  const events: HostEvent[] = [];
  const asked: string[] = [];
  let tunnelStarts = 0;
  let baseUrl = o.base ?? '';
  const tunnel = {
    url: undefined as string | undefined,
    async start(port: number) {
      tunnelStarts++;
      this.url = `https://t${tunnelStarts}-${port > 0 ? 'p' : 'x'}.trycloudflare.com`;
      return this.url;
    },
    stop() {
      this.url = undefined;
    },
  };
  const store = new CallbackStore({ file });
  const svc = new WebCallbacks({
    store,
    settings: async () => ({ callbackBaseUrl: baseUrl, callbackPort: 0 }),
    emit: (e) => events.push(e),
    confirm: async (owner) => (asked.push(owner), o.confirm ?? true),
    cloudflaredAvailable: () => o.cloudflared ?? false,
    ...(o.sharedTunnel ? { sharedTunnel: o.sharedTunnel } : {}),
    tunnel,
  });
  cleanups.push(() => svc.dispose());
  const web = new WebHandler({ settings: async () => ({ allowlist: [], maxBytes: 1024 }), callbacks: svc });
  return { svc, web, events, asked, store, tunnel, starts: () => tunnelStarts, setBase: (b: string) => (baseUrl = b) };
}

describe('WebCallbacks through sdk.web', () => {
  it('hands out <base>/cb/<token> with the user\'s base URL, asks once per character, and raises web-callback for that character', async () => {
    const { svc, web, events, asked } = service({ base: 'https://box.tail1.ts.net/' });
    const url = (await web.invoke('callbackUrl', ['pair'], ctx)) as string;
    expect(url).toMatch(/^https:\/\/box\.tail1\.ts\.net\/cb\/[A-Za-z0-9_-]{32}$/);
    expect(await web.invoke('callbackUrl', ['pair'], ctx)).toBe(url);
    expect(await web.invoke('callbackUrl', ['other'], ctx)).not.toBe(url);
    expect(asked).toEqual([LUNA]);

    const local = `http://127.0.0.1:${svc.port}${new URL(url).pathname}`;
    const res = await fetch(`${local}/x?y=1`, { method: 'POST', body: 'hello' });
    expect(res.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]!.name).toBe('web-callback');
    expect(events[0]!.data).toMatchObject({ characterRef: LUNA, id: 'pair', method: 'POST', path: '/x', query: { y: '1' }, body: 'hello' });

    const list = (await web.invoke('listCallbacks', [], ctx)) as Array<{ id: string; url: string; calls: number }>;
    expect(list.map((c) => [c.id, c.url, c.calls])).toEqual([
      ['other', expect.stringContaining('/cb/'), 0],
      ['pair', url, 1],
    ]);
    expect(await web.invoke('revokeCallback', ['pair'], ctx)).toBe(true);
    expect((await fetch(local)).status).toBe(404);
    expect(await web.invoke('revokeCallback', ['pair'], ctx)).toBe(false);
  });

  it('refuses when the user says no', async () => {
    const { web } = service({ base: 'https://box.example', confirm: false });
    await expect(web.invoke('callbackUrl', ['pair'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('starts a quick tunnel without a base URL when cloudflared is installed', async () => {
    const { web, starts } = service({ cloudflared: true });
    const url = (await web.invoke('callbackUrl', ['pair'], ctx)) as string;
    expect(url).toMatch(/^https:\/\/t1-p\.trycloudflare\.com\/cb\//);
    await web.invoke('callbackUrl', ['two'], ctx);
    expect(starts()).toBe(1);
  });

  it('fails with both options named when there is neither', async () => {
    const { web, asked } = service();
    const err = (await web.invoke('callbackUrl', ['pair'], ctx).catch((e: unknown) => e)) as RpError;
    expect(err.code).toBe('CAPABILITY_FAILED');
    expect(err.message).toMatch(/base URL/);
    expect(err.message).toMatch(/cloudflared/);
    expect(asked).toEqual([]);
  });

  it('a Settings revoke asks again next time; stopping when nothing is left', async () => {
    const { svc, web, asked, tunnel } = service({ cloudflared: true });
    await web.invoke('callbackUrl', ['pair'], ctx);
    expect(svc.port).not.toBeNull();
    const status = await svc.status();
    expect(status).toMatchObject({ source: 'cloudflared', cloudflaredAvailable: true });
    expect(status.callbacks.map((c) => [c.characterRef, c.id])).toEqual([[LUNA, 'pair']]);
    await svc.revokeByUser(LUNA, 'pair');
    expect(svc.port).toBeNull();
    expect(tunnel.url).toBeUndefined();
    await web.invoke('callbackUrl', ['pair'], ctx);
    expect(asked).toEqual([LUNA, LUNA]);
  });

  it('rejects bad ids', async () => {
    const { web } = service({ base: 'https://box.example' });
    await expect(web.invoke('callbackUrl', ['no spaces'], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('uses the shared companion named Cloudflare tunnel without starting a local server or quick tunnel', async () => {
    let state: SharedTunnelState | null = { mode: 'companion', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' };
    const calls: string[] = [];
    const sharedTunnel: SharedTunnel = {
      callbackTunnel: async () => state,
      acquireForCallbacks: async (port) => {
        calls.push(`acquire:${port}`);
        return state?.url ? { url: state.url, kind: state.kind } : null;
      },
      releaseForCallbacks: async () => {
        calls.push('release');
      },
    };
    const { svc, web, starts, setBase } = service({ cloudflared: true, sharedTunnel });
    const url = (await web.invoke('callbackUrl', ['pair'], ctx)) as string;
    expect(url).toMatch(/^https:\/\/rp-abcdefghijkl\.example\.com\/cb\/[A-Za-z0-9_-]{32}$/);
    expect(starts()).toBe(0);
    expect(svc.port).toBeNull();
    expect(calls).toEqual(['acquire:null']);
    expect(await svc.status()).toMatchObject({ source: 'cloudflare', baseUrl: 'https://rp-abcdefghijkl.example.com', port: null });

    // An explicit callbackBaseUrl still wins over the shared Cloudflare tunnel.
    setBase('https://own.example.net');
    expect(await svc.status()).toMatchObject({ source: 'settings', baseUrl: 'https://own.example.net' });
    const ownUrl = (await web.invoke('callbackUrl', ['pair'], ctx)) as string;
    expect(ownUrl).toMatch(/^https:\/\/own\.example\.net\/cb\//);
    expect(svc.port).not.toBeNull();
    expect(calls.at(-1)).toBe('release');
    state = null;
  });

  it('shares the companion quick tunnel and stops any standalone quick tunnel on refresh()', async () => {
    let state: SharedTunnelState | null = null;
    const sharedTunnel: SharedTunnel = {
      callbackTunnel: async () => state,
      acquireForCallbacks: async () => (state?.url ? { url: state.url, kind: state.kind } : null),
      releaseForCallbacks: async () => undefined,
    };
    const { svc, web, tunnel, starts } = service({ cloudflared: true, sharedTunnel });
    // First starts a standalone quick tunnel.
    await web.invoke('callbackUrl', ['pair'], ctx);
    expect(starts()).toBe(1);
    expect(tunnel.url).toBeDefined();
    expect(svc.port).not.toBeNull();

    // Companion quick tunnel comes up: refresh() drops the standalone quick tunnel and local server.
    state = { mode: 'companion', kind: 'quick', url: 'https://comp-quick.trycloudflare.com' };
    await svc.refresh();
    expect(tunnel.url).toBeUndefined();
    expect(svc.port).toBeNull();
    expect(await svc.status()).toMatchObject({ source: 'cloudflared', baseUrl: 'https://comp-quick.trycloudflare.com' });
    expect(await web.invoke('callbackUrl', ['pair'], ctx)).toMatch(/^https:\/\/comp-quick\.trycloudflare\.com\/cb\//);
    expect(starts()).toBe(1);
  });

  it('starts CallbackServer and acquires/releases callback-port mode for a logged-in tunnel when companion is off', async () => {
    const acquiredPorts: Array<number | null> = [];
    let releases = 0;
    const state: SharedTunnelState = { mode: 'callback-port', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' };
    const sharedTunnel: SharedTunnel = {
      callbackTunnel: async () => state,
      acquireForCallbacks: async (port) => {
        acquiredPorts.push(port);
        return { url: state.url!, kind: 'named' };
      },
      releaseForCallbacks: async () => {
        releases += 1;
      },
    };
    const { svc, web, starts } = service({ cloudflared: true, sharedTunnel });
    // Before any callback exists, status reports the configured named tunnel without starting CallbackServer.
    expect(await svc.status()).toMatchObject({ source: 'cloudflare', baseUrl: 'https://rp-abcdefghijkl.example.com', port: null });

    const url = (await web.invoke('callbackUrl', ['hook'], ctx)) as string;
    expect(url).toMatch(/^https:\/\/rp-abcdefghijkl\.example\.com\/cb\//);
    expect(starts()).toBe(0);
    expect(svc.port).not.toBeNull();
    expect(acquiredPorts).toEqual([svc.port]);

    // Revoking the last callback stops the local server and releases the shared tunnel.
    await svc.revoke(LUNA, 'hook');
    expect(svc.port).toBeNull();
    expect(releases).toBe(1);
  });

  it('restore() starts CallbackServer and acquires callback-port when callbacks are stored', async () => {
    const store = new CallbackStore({ file });
    await store.put(LUNA, 'persisted', {});
    const acquired: Array<{ port: number | null; wait?: boolean }> = [];
    const svc = new WebCallbacks({
      store,
      settings: async () => ({ callbackBaseUrl: '', callbackPort: 0 }),
      emit: () => undefined,
      confirm: async () => true,
      cloudflaredAvailable: () => true,
      sharedTunnel: {
        callbackTunnel: async () => ({ mode: 'callback-port', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' }),
        acquireForCallbacks: async (port, opts) => {
          acquired.push({ port, ...(opts?.wait !== undefined ? { wait: opts.wait } : {}) });
          return { url: 'https://rp-abcdefghijkl.example.com', kind: 'named' };
        },
        releaseForCallbacks: async () => undefined,
      },
    });
    cleanups.push(() => svc.dispose());
    await svc.restore();
    expect(svc.port).not.toBeNull();
    expect(acquired).toEqual([{ port: svc.port, wait: false }]);
  });
});
