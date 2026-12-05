/** `sdk.secrets`: values are stored per character (encrypted when a keyring exists) and can be used but never read back. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { RpError } from '@rp/shared';
import { SecretStore, SecretsHandler, resolveSecretPlaceholders } from './secrets.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const other: ActionContext = { ...ctx, characterId: 'mia' };

/** A fake keyring: reversible but not plain text, so the test can tell the file is not in the clear. */
const keyring = {
  isEncryptionAvailable: () => true,
  encryptString: (s: string) => Buffer.from(s.split('').reverse().join(''), 'utf8'),
  decryptString: (b: Buffer) => b.toString('utf8').split('').reverse().join(''),
};

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-secrets-'));
  file = path.join(dir, 'secrets.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function handler(answer: string | null = 'typed-token-123', store = new SecretStore({ file, safeStorage: keyring })): { h: SecretsHandler; store: SecretStore; asked: string[] } {
  const asked: string[] = [];
  const h = new SecretsHandler({
    store,
    askSecret: async (question) => {
      asked.push(question);
      return answer;
    },
  });
  return { h, store, asked };
}

describe('SecretsHandler', () => {
  it('request() stores what the user typed and returns only true', async () => {
    const { h, store, asked } = handler();
    expect(await h.invoke('request', ['chaster-token', { question: 'Paste your token' }], ctx)).toBe(true);
    expect(asked).toEqual(['Paste your token']);
    expect(await h.invoke('has', ['chaster-token'], ctx)).toBe(true);
    expect(await h.invoke('list', [], ctx)).toEqual(['chaster-token']);
    expect(await store.get('com.x.p/luna', 'chaster-token')).toBe('typed-token-123');
    // Encrypted on disk, 0600.
    const raw = fs.readFileSync(file, 'utf8');
    expect(raw).not.toContain('typed-token-123');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('request() returns false when dismissed and stores nothing', async () => {
    const { h } = handler(null);
    expect(await h.invoke('request', ['t'], ctx)).toBe(false);
    expect(await h.invoke('has', ['t'], ctx)).toBe(false);
  });

  it('keeps characters apart and has no read method', async () => {
    const { h } = handler();
    await h.invoke('set', ['k', 'value-1'], ctx);
    expect(await h.invoke('has', ['k'], other)).toBe(false);
    await expect(h.invoke('get', ['k'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
    expect(await h.invoke('delete', ['k'], ctx)).toBe(true);
    expect(await h.invoke('delete', ['k'], ctx)).toBe(false);
  });

  it('refuses bad names, empty values and host names', async () => {
    const { h } = handler();
    await expect(h.invoke('set', ['oauth:x', 'v'], ctx)).rejects.toBeInstanceOf(RpError);
    await expect(h.invoke('set', ['ok', ''], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('survives a restart and falls back to plain base64 without a keyring', async () => {
    const plain = { isEncryptionAvailable: () => false, encryptString: () => Buffer.alloc(0), decryptString: () => '' };
    await new SecretStore({ file, safeStorage: plain }).set('a/b', 'n', 'v4lue');
    expect(await new SecretStore({ file, safeStorage: plain }).get('a/b', 'n')).toBe('v4lue');
  });

  it('clears per character and per pack, host names included', async () => {
    const store = new SecretStore({ file, safeStorage: keyring });
    await store.set('com.x.p/luna', 'a', '1111');
    await store.set('com.x.p/luna', 'oauth:svc', '{}');
    await store.set('com.x.p/mia', 'a', '2222');
    await store.set('com.y.q/zed', 'a', '3333');
    expect(await store.clearOwner('com.x.p/luna')).toBe(2);
    expect(await store.clearPack('com.x.p')).toBe(1);
    expect(await store.names('com.y.q/zed')).toEqual(['a']);
  });
});

describe('resolveSecretPlaceholders', () => {
  it('fills placeholders and names a missing secret', async () => {
    const store = new SecretStore({ file, safeStorage: keyring });
    await store.set('o/c', 'tok', 'abcd1234');
    const r = await resolveSecretPlaceholders(store, 'o/c', ['Bearer {{secret:tok}}']);
    expect(r.texts).toEqual(['Bearer abcd1234']);
    expect(r.used).toEqual({ tok: 'abcd1234' });
    await expect(resolveSecretPlaceholders(store, 'o/c', ['{{secret:nope}}'])).rejects.toThrow(/no secret "nope"/);
  });
});
