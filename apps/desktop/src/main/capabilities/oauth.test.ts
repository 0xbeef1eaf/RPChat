/**
 * `sdk.oauth`: a full authorization-code + PKCE round trip against a fake browser (which follows
 * the redirect to the handler's loopback listener) and a fake token endpoint, then refresh.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { OAuthHandler, authorizationUrl, parseConnectOptions } from './oauth.js';
import { SecretStore } from './secrets.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const plain = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' };

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-oauth-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const base = { id: 'chaster', authUrl: 'https://sso.example.com/auth', tokenUrl: 'https://sso.example.com/token', clientId: 'app', scopes: ['locks:read', 'locks:write'] };

function setup(opts: { deny?: boolean; expiresIn?: number } = {}) {
  let now = 1_000_000;
  const tokenCalls: URLSearchParams[] = [];
  let challenge = '';
  const store = new SecretStore({ file: path.join(dir, 'secrets.json'), safeStorage: plain });
  const handler = new OAuthHandler({
    store,
    now: () => now,
    assertAllowed: async () => undefined,
    // The "browser": read the login URL, then hit the redirect the way the provider would.
    openExternal: async (url) => {
      const u = new URL(url);
      challenge = u.searchParams.get('code_challenge') ?? '';
      const redirect = new URL(u.searchParams.get('redirect_uri')!);
      redirect.searchParams.set('state', u.searchParams.get('state')!);
      if (opts.deny) redirect.searchParams.set('error', 'access_denied');
      else redirect.searchParams.set('code', 'the-code');
      setTimeout(() => void fetch(redirect).then((r) => r.text()), 5);
    },
    fetchImpl: (async (_url: string, init: RequestInit) => {
      const body = new URLSearchParams(String(init.body));
      tokenCalls.push(body);
      if (body.get('grant_type') === 'authorization_code') {
        const ok = createHash('sha256').update(body.get('code_verifier') ?? '').digest('base64url') === challenge && body.get('code') === 'the-code';
        if (!ok) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
        return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: opts.expiresIn ?? 3600, token_type: 'bearer', scope: 'locks:read locks:write' }));
      }
      if (body.get('refresh_token') === 'refresh-1') return new Response(JSON.stringify({ access_token: 'access-2', expires_in: 3600, token_type: 'Bearer' }));
      return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
    }) as unknown as typeof fetch,
  });
  return { handler, store, tokenCalls, advance: (ms: number) => (now += ms) };
}

describe('OAuthHandler', () => {
  it('connects with PKCE, stores tokens out of reach, and hands out the bearer', async () => {
    const { handler, store } = setup();
    const r = (await handler.invoke('connect', [{ ...base, timeoutMs: 15_000 }], ctx)) as { connected: boolean; redirectUri: string; scopes: string[] };
    expect(r.connected).toBe(true);
    expect(r.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(r.scopes).toEqual(['locks:read', 'locks:write']);
    expect(await store.names('com.x.p/luna')).toEqual(['oauth:chaster']);
    expect((await handler.authorization('com.x.p/luna', 'chaster')).header).toBe('Bearer access-1');
    expect(await handler.invoke('status', ['chaster'], ctx)).toMatchObject({ connected: true, refreshable: true });
  });

  it('refreshes an expiring token, keeping the refresh token the server did not replace', async () => {
    const { handler, advance, tokenCalls } = setup({ expiresIn: 120 });
    await handler.invoke('connect', [{ ...base, timeoutMs: 15_000 }], ctx);
    advance(90_000); // inside the one-minute margin
    expect((await handler.authorization('com.x.p/luna', 'chaster')).header).toBe('Bearer access-2');
    expect(tokenCalls.at(-1)!.get('grant_type')).toBe('refresh_token');
    // The server sent no new refresh token, so refresh-1 is kept and works again later.
    advance(4_000_000);
    expect((await handler.authorization('com.x.p/luna', 'chaster')).header).toBe('Bearer access-2');
    expect(tokenCalls.filter((b) => b.get('grant_type') === 'refresh_token')).toHaveLength(2);
  });

  it('drops a connection whose refresh the server refuses', async () => {
    const { handler, store, advance } = setup({ expiresIn: 120 });
    await handler.invoke('connect', [{ ...base, timeoutMs: 15_000 }], ctx);
    // Corrupt the stored refresh token so the fake endpoint refuses it with 400.
    const key = 'oauth:chaster';
    const conn = JSON.parse((await store.get('com.x.p/luna', key))!);
    await store.set('com.x.p/luna', key, JSON.stringify({ ...conn, refreshToken: 'revoked' }));
    advance(90_000);
    await expect(handler.authorization('com.x.p/luna', 'chaster')).rejects.toThrow(/refused on refresh/);
    expect(await store.has('com.x.p/luna', key)).toBe(false);
  });

  it('reports a denied sign-in without storing anything', async () => {
    const { handler, store } = setup({ deny: true });
    const r = (await handler.invoke('connect', [{ ...base, timeoutMs: 15_000 }], ctx)) as { connected: boolean; error: string };
    expect(r).toMatchObject({ connected: false, error: 'access_denied' });
    expect(await store.names('com.x.p/luna')).toEqual([]);
    await expect(handler.authorization('com.x.p/luna', 'chaster')).rejects.toThrow(/sdk.oauth.connect/);
  });

  it('validates options and builds the login URL', () => {
    expect(() => parseConnectOptions({ ...base, authUrl: 'http://sso.example.com/auth' })).toThrow(/https/);
    expect(() => parseConnectOptions({ ...base, redirectPort: 80 })).toThrow(/redirectPort/);
    const o = parseConnectOptions({ ...base, scopes: 'a b' });
    expect(o.scopes).toEqual(['a', 'b']);
    expect(o.pkce).toBe(true);
    const u = new URL(authorizationUrl(o, 'http://127.0.0.1:5000/callback', 'st', 'ch'));
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ response_type: 'code', client_id: 'app', scope: 'a b', state: 'st', code_challenge: 'ch', code_challenge_method: 'S256' });
  });

  it('redirectUri() needs a fixed port', async () => {
    const { handler } = setup();
    expect(await handler.invoke('redirectUri', [{ redirectPort: 47823 }], ctx)).toBe('http://127.0.0.1:47823/callback');
    await expect(handler.invoke('redirectUri', [{}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
