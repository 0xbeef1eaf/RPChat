/**
 * Headless AES-256-GCM encrypted secret store for `@rp/server`.
 *
 * Uses a 32-byte server master key kept on disk with mode `0600` (no Electron `safeStorage`
 * dependency), storing owner-scoped secrets (`rpchat:server`, `<packId>/<characterId>`, etc.).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

interface EncryptedEntry {
  iv: string;
  tag: string;
  ct: string;
}

interface SecretFile {
  version: 1;
  entries: Record<string, Record<string, EncryptedEntry>>;
}

export class ServerSecretStore {
  private key: Buffer | undefined;
  private data: SecretFile | undefined;

  constructor(
    private readonly file: string,
    private readonly keyFile: string = path.join(path.dirname(file), 'master.key'),
  ) {}

  async get(owner: string, name: string): Promise<string | undefined> {
    const entry = this.load().entries[owner]?.[name];
    if (!entry) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey(), Buffer.from(entry.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(entry.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(entry.ct, 'base64')), decipher.final()]);
      return plain.toString('utf8');
    } catch {
      return undefined;
    }
  }

  async set(owner: string, name: string, value: string): Promise<void> {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey(), iv);
    const ct = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const store = this.load();
    store.entries[owner] ??= {};
    store.entries[owner]![name] = {
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    };
    this.save();
  }

  async remove(owner: string, name: string): Promise<boolean> {
    const store = this.load();
    const bucket = store.entries[owner];
    if (!bucket || !(name in bucket)) return false;
    delete bucket[name];
    if (Object.keys(bucket).length === 0) delete store.entries[owner];
    this.save();
    return true;
  }

  async has(owner: string, name: string): Promise<boolean> {
    return (await this.get(owner, name)) !== undefined;
  }

  async list(owner: string): Promise<string[]> {
    return Object.keys(this.load().entries[owner] ?? {});
  }

  async clearOwner(owner: string): Promise<number> {
    const store = this.load();
    const bucket = store.entries[owner];
    if (!bucket) return 0;
    const count = Object.keys(bucket).length;
    delete store.entries[owner];
    this.save();
    return count;
  }

  async clearPack(packId: string): Promise<number> {
    const store = this.load();
    const prefix = `${packId}/`;
    let removed = 0;
    for (const owner of Object.keys(store.entries)) {
      if (owner === packId || owner.startsWith(prefix)) {
        removed += Object.keys(store.entries[owner] ?? {}).length;
        delete store.entries[owner];
      }
    }
    if (removed > 0) this.save();
    return removed;
  }

  private masterKey(): Buffer {
    if (this.key) return this.key;
    try {
      const raw = fs.readFileSync(this.keyFile);
      if (raw.length === 32) {
        this.key = raw;
        return raw;
      }
    } catch {
      /* generate below */
    }
    fs.mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const tmp = `${this.keyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, key, { mode: 0o600 });
    fs.renameSync(tmp, this.keyFile);
    try {
      fs.chmodSync(this.keyFile, 0o600);
    } catch {
      /* best effort */
    }
    this.key = key;
    return key;
  }

  private load(): SecretFile {
    if (this.data) return this.data;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<SecretFile>;
      if (raw && raw.entries && typeof raw.entries === 'object') {
        this.data = { version: 1, entries: raw.entries };
        return this.data;
      }
    } catch {
      /* fresh file */
    }
    this.data = { version: 1, entries: {} };
    return this.data;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* best effort */
    }
  }
}
