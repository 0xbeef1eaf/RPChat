import { describe, expect, it } from 'vitest';
import type { Json } from '@rp/shared';
import { fetchPatternMatches, normaliseFetchPattern } from '@rp/shared';
import {
  DEFAULT_FETCH_ACCEPT,
  FETCH_AS_DEFAULT_BYTES,
  FETCH_AS_MAX_BYTES,
  FETCH_ORIGINS_MAX,
  fetchAsAccept,
  fetchAsMaxBytes,
  fetchAsResult,
  fetchAsUrl,
  isFetchOriginApproved,
  normaliseFetchOrigin,
  parseFetchOrigins,
  withFetchOrigin,
  withoutFetchOrigin,
} from './browser-fetch.js';
import { BrowserHandler } from './browser.js';
import type { BrowserBridgeLike } from './browser.js';
import type { CommandRunner } from './commands-runner.js';

describe('fetchAs origins and URLs', () => {
  it('normalises a site to its origin', () => {
    expect(normaliseFetchOrigin('example.com')).toBe('https://example.com');
    expect(normaliseFetchOrigin('https://Example.com/')).toBe('https://example.com');
    expect(normaliseFetchOrigin('http://example.com:8080')).toBe('http://example.com:8080');
    expect(normaliseFetchOrigin(' https://sub.example.com ')).toBe('https://sub.example.com');
  });

  it('refuses paths, credentials, other schemes and this computer', () => {
    for (const bad of ['', 'https://example.com/a', 'https://example.com/?q', 'https://u:p@example.com', 'ftp://example.com', 'localhost', 'http://127.0.0.1:47821', 'https://[::1]', 'printer.local', 42 as unknown as string]) {
      expect(() => normaliseFetchOrigin(bad), String(bad)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('builds the URL of a path on the origin and keeps it there', () => {
    expect(fetchAsUrl('https://example.com', '/a/b?c=1#frag')).toBe('https://example.com/a/b?c=1');
    expect(fetchAsUrl('https://example.com', undefined)).toBe('https://example.com/');
    expect(fetchAsUrl('https://example.com', '/../x')).toBe('https://example.com/x');
    for (const bad of ['a/b', '//evil.test/x', '/a\nb', '/a\\b', 5 as unknown as string]) {
      expect(() => fetchAsUrl('https://example.com', bad), String(bad)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('only lets Accept through, and caps the size', () => {
    expect(fetchAsAccept(undefined)).toBe(DEFAULT_FETCH_ACCEPT);
    expect(fetchAsAccept('application/json')).toBe('application/json');
    expect(() => fetchAsAccept('a\r\nCookie: x')).toThrow();
    expect(fetchAsMaxBytes(undefined)).toBe(FETCH_AS_DEFAULT_BYTES);
    expect(fetchAsMaxBytes(10)).toBe(1024);
    expect(fetchAsMaxBytes(10 * FETCH_AS_MAX_BYTES)).toBe(FETCH_AS_MAX_BYTES);
    expect(() => fetchAsMaxBytes(-1)).toThrow();
  });

  it('keeps approvals per pack and origin, once each, capped', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    let list = withFetchOrigin([], 'p', 'https://a.test', at);
    list = withFetchOrigin(list, 'p', 'https://a.test', at);
    list = withFetchOrigin(list, 'q', 'https://a.test', at);
    expect(list).toEqual([
      { packId: 'p', origin: 'https://a.test', approvedAt: '2026-12-01T00:00:00.000Z' },
      { packId: 'q', origin: 'https://a.test', approvedAt: '2026-12-01T00:00:00.000Z' },
    ]);
    expect(isFetchOriginApproved(list, 'p', 'https://a.test')).toBe(true);
    expect(isFetchOriginApproved(list, 'p', 'https://b.test')).toBe(false);
    expect(withoutFetchOrigin(list, 'p', 'https://a.test')).toEqual([list[1]]);
    let many: ReturnType<typeof withFetchOrigin> = [];
    for (let i = 0; i < FETCH_ORIGINS_MAX + 5; i++) many = withFetchOrigin(many, 'p', `https://s${i}.test`, at);
    expect(many).toHaveLength(FETCH_ORIGINS_MAX);
    expect(many[0]!.origin).toBe('https://s5.test');
    expect(parseFetchOrigins([null, { packId: 'p' }, { packId: 'p', origin: 'https://a.test' }, 'x'])).toEqual([{ packId: 'p', origin: 'https://a.test', approvedAt: '' }]);
    expect(parseFetchOrigins(undefined)).toEqual([]);
  });

  it('hands back nothing from a response that left the origin', () => {
    expect(fetchAsResult({ status: 200, contentType: 'text/html', url: 'https://a.test/x', body: 'hi', truncated: true }, 'https://a.test')).toEqual({
      status: 200,
      contentType: 'text/html',
      body: 'hi',
      url: 'https://a.test/x',
      truncated: true,
    });
    expect(fetchAsResult({ status: 200, contentType: 'text/html', url: 'https://login.test/sso', body: 'secret form' }, 'https://a.test')).toEqual({
      status: 200,
      contentType: 'text/html',
      body: '',
      url: 'https://login.test/sso',
      redirectedTo: 'https://login.test',
      truncated: false,
    });
  });
});

describe('BrowserHandler.fetchAs', () => {
  const ctx = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };
  const commands = { resolve: async () => ({ command: 'x {url}' }), launchTemplate: async () => ({ code: 0, stdout: '', stderr: '', running: true }) } as unknown as CommandRunner;

  function setup(answer: boolean | (() => Promise<boolean>), approved: string[] = [], pinned = false) {
    const calls: Array<{ op: string; args: Record<string, Json> }> = [];
    const bridge: BrowserBridgeLike = {
      connected: true,
      request: async (op, args = {}) => {
        calls.push({ op, args });
        return { status: 200, contentType: 'application/json', url: String(args['url']), body: '{"points":3}', truncated: false };
      },
      status: async () => ({ connected: true }),
    };
    const store = new Set(approved);
    const questions: string[] = [];
    const h = new BrowserHandler({
      commands,
      bridge,
      allowlist: async () => [],
      characterName: () => 'Velvet',
      packName: () => 'Velvet pack',
      fetchOrigins: { approved: async (packId, origin) => store.has(`${packId} ${origin}`), approve: async (packId, origin) => void store.add(`${packId} ${origin}`), pinned: async () => pinned },
      confirm: async (q) => {
        questions.push(q);
        return typeof answer === 'function' ? answer() : answer;
      },
    });
    return { h, calls, store, questions };
  }

  it('asks once per pack and site, remembers a yes, and fetches through the extension', async () => {
    const { h, calls, store, questions } = setup(true);
    const r = await h.invoke('fetchAs', ['example.com', '/api/points', { accept: 'application/json' }], ctx);
    expect(r).toMatchObject({ status: 200, body: '{"points":3}' });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('https://example.com');
    expect(questions[0]).toContain('Velvet pack');
    expect(store.has('p https://example.com')).toBe(true);
    expect(calls).toEqual([{ op: 'net.fetch', args: { url: 'https://example.com/api/points', accept: 'application/json', maxBytes: FETCH_AS_DEFAULT_BYTES } }]);
    await h.invoke('fetchAs', ['https://example.com', '/other'], ctx);
    expect(questions).toHaveLength(1);
  });

  it('a no fails with PERMISSION_DENIED and is not asked again in this run', async () => {
    const { h, calls, questions } = setup(false);
    await expect(h.invoke('fetchAs', ['example.com', '/'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(h.invoke('fetchAs', ['example.com', '/'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(questions).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  it('calls that arrive together share one question', async () => {
    let release!: (v: boolean) => void;
    const pending = new Promise<boolean>((r) => (release = r));
    const { h, questions } = setup(() => pending);
    const a = h.invoke('fetchAs', ['example.com', '/a'], ctx);
    const b = h.invoke('fetchAs', ['example.com', '/b'], ctx);
    await new Promise((r) => setTimeout(r, 0));
    release(true);
    await Promise.all([a, b]);
    expect(questions).toHaveLength(1);
  });

  it('an approved site needs no question; the web allowlist still applies', async () => {
    const { h, questions } = setup(false, ['p https://example.com']);
    await expect(h.invoke('fetchAs', ['example.com', '/'], ctx)).resolves.toMatchObject({ status: 200 });
    expect(questions).toHaveLength(0);
    const limited = new BrowserHandler({ commands, bridge: { connected: true, request: async () => null, status: async () => ({ connected: true }) }, allowlist: async () => ['other.test'], fetchOrigins: { approved: async () => true, approve: async () => undefined }, confirm: async () => true });
    await expect(limited.invoke('fetchAs', ['example.com', '/'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('with the list pinned by policy, a listed site is read and any other refused without a question', async () => {
    const { h, calls, store, questions } = setup(true, ['p https://example.com'], true);
    await expect(h.invoke('fetchAs', ['example.com', '/'], ctx)).resolves.toMatchObject({ status: 200 });
    await expect(h.invoke('fetchAs', ['other.test', '/'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', message: expect.stringContaining('system policy') });
    expect(questions).toEqual([]);
    expect(store.has('p https://other.test')).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('without an approval store it is unavailable', async () => {
    const h = new BrowserHandler({ commands, bridge: { connected: true, request: async () => null, status: async () => ({ connected: true }) } });
    await expect(h.invoke('fetchAs', ['example.com', '/'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
  });
});

describe('wildcard approvals', () => {
  it('normalises what the user types and refuses what is too broad or local', () => {
    expect(normaliseFetchPattern('Example.com')).toBe('https://example.com');
    expect(normaliseFetchPattern('*.bambicloud.com')).toBe('https://*.bambicloud.com');
    expect(normaliseFetchPattern('http://*.example.com:8080/')).toBe('http://*.example.com:8080');
    expect(normaliseFetchPattern('https://example.com:443')).toBe('https://example.com');
    for (const bad of ['', '*.*', '**', '*.com', 'a.*.com', 'example.com/path', 'ftp://example.com', '*.localhost', 'localhost', '127.0.0.1', 'example..com']) {
      expect(normaliseFetchPattern(bad), bad).toBeUndefined();
    }
  });

  it('matches subdomains like the web allowlist (not the bare domain), with the same scheme and port', () => {
    expect(fetchPatternMatches('https://*.example.com', 'https://www.example.com')).toBe(true);
    expect(fetchPatternMatches('https://*.example.com', 'https://a.b.example.com')).toBe(true);
    expect(fetchPatternMatches('https://*.example.com', 'https://example.com')).toBe(false);
    expect(fetchPatternMatches('https://*.example.com', 'https://badexample.com')).toBe(false);
    expect(fetchPatternMatches('https://*.example.com', 'http://www.example.com')).toBe(false);
    expect(fetchPatternMatches('https://*.example.com', 'https://www.example.com:8443')).toBe(false);
    expect(fetchPatternMatches('https://example.com', 'https://example.com')).toBe(true);
  });

  it('approves through a pattern or an every-pack entry', () => {
    const list = [
      { packId: 'p', origin: 'https://*.bambicloud.com', approvedAt: '' },
      { packId: '*', origin: 'https://news.test', approvedAt: '' },
    ];
    expect(isFetchOriginApproved(list, 'p', 'https://www.bambicloud.com')).toBe(true);
    expect(isFetchOriginApproved(list, 'q', 'https://www.bambicloud.com')).toBe(false);
    expect(isFetchOriginApproved(list, 'q', 'https://news.test')).toBe(true);
  });
  it('takes a bare * as every website, but never this computer', () => {
    expect(normaliseFetchPattern(' * ')).toBe('*');
    expect(fetchPatternMatches('*', 'https://www.example.com')).toBe(true);
    expect(fetchPatternMatches('*', 'http://news.test:8080')).toBe(true);
    expect(fetchPatternMatches('*', 'http://localhost:3000')).toBe(false);
    expect(fetchPatternMatches('*', 'http://127.0.0.1')).toBe(false);
    expect(fetchPatternMatches('*', 'ftp://example.com')).toBe(false);
    expect(isFetchOriginApproved([{ packId: 'p', origin: '*', approvedAt: '' }], 'p', 'https://any.site')).toBe(true);
    expect(isFetchOriginApproved([{ packId: 'p', origin: '*', approvedAt: '' }], 'q', 'https://any.site')).toBe(false);
  });
});
