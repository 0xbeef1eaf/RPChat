/** `sdk.web.fetch`: every REST method, secret placeholders in headers, OAuth `auth`, and scrubbing of echoed secrets. */
import { describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { WebHandler } from './web.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };

interface Seen {
  url: string;
  init: RequestInit;
}

function setup(reply: (seen: Seen) => Response = () => new Response('ok', { status: 200 }), allowlist: string[] = []) {
  const seen: Seen[] = [];
  const secrets = new Map<string, string>([['com.x.p/luna\u0000tok', 'sekret-value-42']]);
  const web = new WebHandler({
    settings: async () => ({ allowlist, maxBytes: 0 }),
    fetchImpl: (async (url: string, init: RequestInit) => {
      const s = { url, init };
      seen.push(s);
      return reply(s);
    }) as unknown as typeof fetch,
    secrets: { get: async (owner: string, name: string) => secrets.get(`${owner}\u0000${name}`) },
    oauth: {
      authorization: async (owner: string, id: unknown) => {
        if (owner !== 'com.x.p/luna' || id !== 'svc') throw new Error('no connection');
        return { header: 'Bearer oauth-access-777', token: 'oauth-access-777' };
      },
    },
  });
  return { web, seen };
}

const headersOf = (s: Seen): Record<string, string> => s.init.headers as Record<string, string>;

describe('WebHandler.fetch', () => {
  it.each(['PUT', 'PATCH', 'DELETE', 'POST'])('sends %s with its body', async (method) => {
    const { web, seen } = setup();
    await web.invoke('fetch', ['https://api.example.com/x', { method, body: '{"a":1}' }], ctx);
    expect(seen[0]!.init.method).toBe(method);
    expect(seen[0]!.init.body).toBe('{"a":1}');
  });

  it('sends HEAD with no body read and refuses a body on GET/HEAD', async () => {
    const { web, seen } = setup(() => new Response('ignored', { status: 200, headers: { 'content-type': 'text/plain' } }));
    const r = (await web.invoke('fetch', ['https://api.example.com/x', { method: 'head' }], ctx)) as { status: number; text: string; headers: Record<string, string> };
    expect(seen[0]!.init.method).toBe('HEAD');
    expect(r.text).toBe('');
    expect(r.headers['content-type']).toBe('text/plain');
    await expect(web.invoke('fetch', ['https://api.example.com/x', { method: 'GET', body: 'x' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(web.invoke('fetch', ['https://api.example.com/x', { method: 'TRACE' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('fills {{secret:NAME}} in headers and scrubs it out of the echo', async () => {
    const { web, seen } = setup((s) => new Response(`you sent ${headersOf(s)['Authorization']}`, { headers: { 'x-echo': headersOf(s)['Authorization']! } }));
    const r = (await web.invoke('fetch', ['https://api.example.com/x', { headers: { Authorization: 'Bearer {{secret:tok}}' } }], ctx)) as { text: string; headers: Record<string, string> };
    expect(headersOf(seen[0]!)['Authorization']).toBe('Bearer sekret-value-42');
    expect(r.text).toBe('you sent Bearer [secret:tok]');
    expect(r.headers['x-echo']).toBe('Bearer [secret:tok]');
  });

  it('refuses a literal Authorization header and a missing secret', async () => {
    const { web, seen } = setup();
    await expect(web.invoke('fetch', ['https://api.example.com/x', { headers: { authorization: 'Bearer raw' } }], ctx)).rejects.toThrow(/secret/);
    await expect(web.invoke('fetch', ['https://api.example.com/x', { headers: { 'X-Key': '{{secret:missing}}' } }], ctx)).rejects.toThrow(/no secret "missing"/);
    expect(seen).toHaveLength(0);
  });

  it('adds the OAuth bearer for auth and scrubs the token', async () => {
    const { web, seen } = setup((s) => new Response(String(headersOf(s)['authorization'])));
    const r = (await web.invoke('fetch', ['https://api.example.com/me', { auth: 'svc' }], ctx)) as { text: string };
    expect(headersOf(seen[0]!)['authorization']).toBe('Bearer oauth-access-777');
    expect(r.text).toBe('Bearer [secret:oauth:svc]');
  });

  it('scrubs a secret quoted in a network error', async () => {
    const { web } = setup(() => {
      throw new TypeError('Headers.append: "Bearer sekret-value-42\n" is an invalid header value.');
    });
    await expect(web.invoke('fetch', ['https://api.example.com/x', { headers: { Authorization: 'Bearer {{secret:tok}}' } }], ctx)).rejects.toThrow(/\[secret:tok\]/);
  });

  it('still enforces the allowlist', async () => {
    const { web } = setup(undefined, ['api.chaster.app']);
    await expect(web.invoke('fetch', ['https://evil.example.com/x', { method: 'PUT' }], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
