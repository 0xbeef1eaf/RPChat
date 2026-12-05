/**
 * `sdk.secrets`: per-character values a pack can store and use but never read back. The store is
 * one file under userData, each value encrypted with the OS keyring (`safeStorage`) where there is
 * one and written `0600` either way. Values leave it only through `SecretStore.get`, which the web
 * and OAuth handlers call to fill `{{secret:NAME}}` placeholders in outgoing requests.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, SECRET_NAME_PATTERN, SECRET_VALUE_MAX_CHARS, SECRETS_PER_CHARACTER, characterRef, fillSecretPlaceholders, secretPlaceholderNames } from '@rp/shared';
import type { Logger } from '@rp/core';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface StoredValue {
  /** `keyring`: base64 of the safeStorage ciphertext; `plain`: base64 of the UTF-8 value (no keyring on this machine). */
  enc: 'keyring' | 'plain';
  data: string;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  /** characterRef → name → value. */
  owners: Record<string, Record<string, StoredValue>>;
}

/** Names the host keeps for itself (OAuth tokens) start with this; packs cannot use a colon. */
export const HOST_SECRET_PREFIX = 'oauth:';

export interface SecretStoreOptions {
  file: string;
  safeStorage: SafeStorageLike;
  logger?: Pick<Logger, 'warn'>;
  now?: () => Date;
}

/** The encrypted file behind `sdk.secrets` and `sdk.oauth`. Reads are cached; writes are serialised. */
export class SecretStore {
  private cache: StoreFile | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly o: SecretStoreOptions) {}

  /** Whether values are encrypted with the OS keyring (false: written in the clear, `0600`). */
  get encrypted(): boolean {
    return this.o.safeStorage.isEncryptionAvailable();
  }

  async get(owner: string, name: string): Promise<string | undefined> {
    const stored = (await this.load()).owners[owner]?.[name];
    if (!stored) return undefined;
    try {
      const raw = Buffer.from(stored.data, 'base64');
      return stored.enc === 'keyring' ? this.o.safeStorage.decryptString(raw) : raw.toString('utf8');
    } catch (err) {
      this.o.logger?.warn(`[secrets] could not decrypt ${owner} ${name}`, err);
      return undefined;
    }
  }

  async has(owner: string, name: string): Promise<boolean> {
    return (await this.load()).owners[owner]?.[name] !== undefined;
  }

  /** Every name the owner holds, host ones (`oauth:…`) included. */
  async names(owner: string): Promise<string[]> {
    return Object.keys((await this.load()).owners[owner] ?? {}).sort();
  }

  async set(owner: string, name: string, value: string): Promise<void> {
    await this.mutate((file) => {
      const keyring = this.o.safeStorage.isEncryptionAvailable();
      const data = keyring ? this.o.safeStorage.encryptString(value).toString('base64') : Buffer.from(value, 'utf8').toString('base64');
      (file.owners[owner] ??= {})[name] = { enc: keyring ? 'keyring' : 'plain', data, updatedAt: (this.o.now ?? (() => new Date()))().toISOString() };
      return true;
    });
  }

  delete(owner: string, name: string): Promise<boolean> {
    return this.mutate((file) => {
      const entries = file.owners[owner];
      if (!entries || entries[name] === undefined) return false;
      delete entries[name];
      if (Object.keys(entries).length === 0) delete file.owners[owner];
      return true;
    });
  }

  /** Forget everything one character holds (a reset). Returns how many values went. */
  clearOwner(owner: string): Promise<number> {
    return this.mutate((file) => {
      const count = Object.keys(file.owners[owner] ?? {}).length;
      delete file.owners[owner];
      return count;
    });
  }

  /** Forget everything every character of a pack holds (an uninstall). */
  clearPack(packId: string): Promise<number> {
    return this.mutate((file) => {
      let count = 0;
      for (const owner of Object.keys(file.owners)) {
        if (!owner.startsWith(`${packId}/`)) continue;
        count += Object.keys(file.owners[owner] ?? {}).length;
        delete file.owners[owner];
      }
      return count;
    });
  }

  private async load(): Promise<StoreFile> {
    if (this.cache) return this.cache;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.o.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.o.logger?.warn('[secrets] the secret store could not be read; starting empty', err);
    }
    const owners = parsed && typeof parsed === 'object' && (parsed as StoreFile).owners && typeof (parsed as StoreFile).owners === 'object' ? (parsed as StoreFile).owners : {};
    this.cache = { version: 1, owners };
    return this.cache;
  }

  /** Apply `change` to the file and write it out when it says something changed. */
  private mutate<T>(change: (file: StoreFile) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const file = await this.load();
      const result = change(file);
      if (result !== false && result !== 0) await this.write(file);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(file: StoreFile): Promise<void> {
    await fs.mkdir(path.dirname(this.o.file), { recursive: true });
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
    await fs.rename(tmp, this.o.file);
  }
}

/**
 * Fill the `{{secret:NAME}}` placeholders of one or more strings with the owner's values.
 * Throws INVALID_ARGUMENT naming the first secret the owner does not have. Returns the filled
 * strings and the values used (for scrubbing them out of whatever comes back).
 */
export async function resolveSecretPlaceholders(
  store: Pick<SecretStore, 'get'>,
  owner: string,
  texts: string[],
): Promise<{ texts: string[]; used: Record<string, string> }> {
  const used: Record<string, string> = {};
  for (const text of texts) {
    for (const name of secretPlaceholderNames(text)) {
      if (used[name] !== undefined) continue;
      const value = await store.get(owner, name);
      if (value === undefined) {
        throw new RpError('INVALID_ARGUMENT', `There is no secret "${name}" for this character; store it first with sdk.secrets.request("${name}", …) or sdk.secrets.set`, { secret: name });
      }
      used[name] = value;
    }
  }
  return { texts: texts.map((t) => fillSecretPlaceholders(t, used)), used };
}

export interface SecretsHandlerDeps {
  store: SecretStore;
  /** Ask the user for a value in a masked host prompt (`UiHandler.askSecret`). */
  askSecret(question: string, placeholder: string | undefined, context: ActionContext): Promise<string | null>;
}

function nameArg(v: unknown): string {
  if (typeof v !== 'string' || !SECRET_NAME_PATTERN.test(v)) throw new RpError('INVALID_ARGUMENT', 'name must match [a-zA-Z0-9_.-]{1,64}');
  return v;
}

function valueArg(v: unknown): string {
  if (typeof v !== 'string' || v.length === 0) throw new RpError('INVALID_ARGUMENT', 'value must be a non-empty string');
  if (v.length > SECRET_VALUE_MAX_CHARS) throw new RpError('INVALID_ARGUMENT', `value must be at most ${SECRET_VALUE_MAX_CHARS} characters`);
  return v;
}

export class SecretsHandler implements CapabilityHandler {
  readonly moduleId = 'secrets';

  constructor(private readonly deps: SecretsHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = characterRef(context.packId, context.characterId);
    const store = this.deps.store;
    switch (method) {
      case 'request': {
        const name = nameArg(args[0]);
        const o = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? (args[1] as Record<string, unknown>) : {};
        const question = typeof o['question'] === 'string' && o['question'].trim() ? o['question'].trim().slice(0, 1000) : `Enter the value for "${name}".`;
        const placeholder = typeof o['placeholder'] === 'string' ? o['placeholder'].slice(0, 200) : undefined;
        await this.assertRoom(owner, name);
        const value = await this.deps.askSecret(question, placeholder, context);
        if (value === null) return false;
        await store.set(owner, name, valueArg(value));
        return true;
      }
      case 'set': {
        const name = nameArg(args[0]);
        const value = valueArg(args[1]);
        await this.assertRoom(owner, name);
        await store.set(owner, name, value);
        return;
      }
      case 'has':
        return store.has(owner, nameArg(args[0]));
      case 'delete':
        return store.delete(owner, nameArg(args[0]));
      case 'list':
        return (await store.names(owner)).filter((n) => SECRET_NAME_PATTERN.test(n));
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.secrets.${method}`);
    }
  }

  private async assertRoom(owner: string, name: string): Promise<void> {
    const names = (await this.deps.store.names(owner)).filter((n) => SECRET_NAME_PATTERN.test(n));
    if (!names.includes(name) && names.length >= SECRETS_PER_CHARACTER) {
      throw new RpError('INVALID_ARGUMENT', `This character already holds ${SECRETS_PER_CHARACTER} secrets; delete one first`, { limit: SECRETS_PER_CHARACTER });
    }
  }
}
