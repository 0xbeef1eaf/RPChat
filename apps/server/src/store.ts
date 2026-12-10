/**
 * Server-side persistent client registry, per-client state, and chat change journal.
 *
 * Clients authenticate with per-client bearer tokens over TLS (`wss://`); only the SHA-256
 * hex hash of each token is stored on disk (`mode 0600`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PushToken } from '@rp/companion-protocol';
import type { ClientKind, ClientPlatform, CompanionDeviceGuard } from '@rp/shared';

export function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

/** Generate a cryptographically random 32-byte URL-safe bearer token. */
export function generateBearerToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Generate a cryptographically random 16-byte URL-safe single-use pairing code. */
export function generatePairCode(): string {
  return randomBytes(16).toString('base64url');
}

/** SHA-256 hex digest of a bearer token (stored on disk instead of raw tokens). */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Constant-time equality check for UTF-8 strings. */
export function safeEqualString(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export interface PairedClient {
  id: string;
  name: string;
  clientKind: ClientKind;
  platform: ClientPlatform;
  /** SHA-256 hex digest of the client's bearer token. */
  tokenHash: string;
  abilities: string[];
  appVersion?: string;
  pairedAt: string;
  lastSeen: string | null;
  push?: PushToken;
  signingKey?: string;
  guard?: CompanionDeviceGuard;
  /** Whether this client is authorized to perform server admin mutations (packs, settings, state, memories, policy). */
  isAdmin?: boolean;
}

interface RegistryFile {
  version: 2;
  clients: PairedClient[];
  revoked: Array<{ tokenHash: string; at: string; name?: string }>;
}

const MAX_REVOKED = 200;

export class ClientRegistry {
  private data: RegistryFile;

  constructor(private readonly file: string) {
    const raw = readJsonFile<Partial<RegistryFile>>(file);
    const list = Array.isArray(raw?.clients) ? raw.clients : [];
    this.data = {
      version: 2,
      clients: list.filter(isClient).map((c) => ({
        ...c,
        clientKind: c.clientKind ?? (c.platform === 'android' || c.platform === 'ios' ? 'phone' : 'desktop'),
        isAdmin: c.isAdmin === true,
      })),
      revoked: Array.isArray(raw?.revoked) ? raw.revoked.filter((r) => r && typeof r.tokenHash === 'string') : [],
    };
  }

  list(): PairedClient[] {
    return this.data.clients.map((c) => ({ ...c, abilities: [...c.abilities] }));
  }

  get(id: string): PairedClient | undefined {
    return this.data.clients.find((c) => c.id === id);
  }

  byTokenHash(tokenHash: string): PairedClient | undefined {
    for (const c of this.data.clients) {
      if (safeEqualString(c.tokenHash, tokenHash)) return c;
    }
    return undefined;
  }

  isRevoked(tokenHash: string): boolean {
    return this.data.revoked.some((r) => safeEqualString(r.tokenHash, tokenHash));
  }

  add(client: PairedClient): void {
    this.data.clients = this.data.clients.filter((c) => c.id !== client.id && c.tokenHash !== client.tokenHash);
    this.data.clients.push(client);
    this.data.revoked = this.data.revoked.filter((r) => r.tokenHash !== client.tokenHash);
    this.save();
  }

  update(id: string, patch: Partial<Omit<PairedClient, 'id' | 'tokenHash'>>): PairedClient | undefined {
    const c = this.get(id);
    if (!c) return undefined;
    Object.assign(c, patch);
    this.save();
    return c;
  }

  revoke(id: string, at: string): PairedClient | undefined {
    const c = this.get(id);
    if (!c) return undefined;
    this.data.clients = this.data.clients.filter((x) => x.id !== id);
    this.data.revoked.push({ tokenHash: c.tokenHash, at, name: c.name });
    while (this.data.revoked.length > MAX_REVOKED) this.data.revoked.shift();
    this.save();
    return c;
  }

  private save(): void {
    writeJsonFile(this.file, this.data);
  }
}

function isClient(v: unknown): v is PairedClient {
  const r = v as Partial<PairedClient> | null;
  return Boolean(r) && typeof r!.id === 'string' && typeof r!.tokenHash === 'string' && typeof r!.name === 'string' && Array.isArray(r!.abilities);
}

export interface ShownNotification {
  characterRef: string;
  actions: Array<{ id: string; label: string }>;
  at: string;
  message?: { threadId: string | null };
}

export interface ClientState {
  clientMessageIds: string[];
  recentEventIds: string[];
  notifications: Record<string, ShownNotification>;
}

const MAX_CLIENT_IDS = 1000;
const MAX_EVENT_IDS = 2048;
const MAX_NOTIFICATIONS = 200;

export class ClientStateStore {
  private readonly cache = new Map<string, ClientState>();

  constructor(private readonly dir: string) {}

  private file(id: string): string {
    return path.join(this.dir, `${encodeURIComponent(id)}.json`);
  }

  get(id: string): ClientState {
    let s = this.cache.get(id);
    if (!s) {
      const raw = readJsonFile<Partial<ClientState>>(this.file(id));
      s = {
        clientMessageIds: Array.isArray(raw?.clientMessageIds) ? raw.clientMessageIds.filter((x) => typeof x === 'string') : [],
        recentEventIds: Array.isArray(raw?.recentEventIds) ? raw.recentEventIds.filter((x) => typeof x === 'string') : [],
        notifications: raw?.notifications && typeof raw.notifications === 'object' ? raw.notifications : {},
      };
      this.cache.set(id, s);
    }
    return s;
  }

  rememberClientMessage(id: string, clientMessageId: string): boolean {
    const s = this.get(id);
    if (s.clientMessageIds.includes(clientMessageId)) return false;
    s.clientMessageIds.push(clientMessageId);
    while (s.clientMessageIds.length > MAX_CLIENT_IDS) s.clientMessageIds.shift();
    this.save(id);
    return true;
  }

  rememberEvent(id: string, eventId: string): boolean {
    const s = this.get(id);
    if (s.recentEventIds.includes(eventId)) return false;
    s.recentEventIds.push(eventId);
    while (s.recentEventIds.length > MAX_EVENT_IDS) s.recentEventIds.shift();
    this.save(id);
    return true;
  }

  rememberNotification(id: string, notificationId: string, n: ShownNotification): void {
    const s = this.get(id);
    s.notifications[notificationId] = n;
    const keys = Object.keys(s.notifications);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_NOTIFICATIONS))) delete s.notifications[k];
    this.save(id);
  }

  notification(id: string, notificationId: string): ShownNotification | undefined {
    return this.get(id).notifications[notificationId];
  }

  remove(id: string): void {
    this.cache.delete(id);
    try {
      fs.rmSync(this.file(id), { force: true });
    } catch {
      /* already gone */
    }
  }

  save(id: string): void {
    const s = this.cache.get(id);
    if (s) writeJsonFile(this.file(id), s);
  }
}

interface JournalEntry {
  id: string;
  sessionId: string;
  at: number;
  removed?: true;
  session?: true;
}

function keyOf(e: { id: string; session?: true }): string {
  return e.session ? `s:${e.id}` : e.id;
}

const JOURNAL_MAX = 5000;
const JOURNAL_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

export class ChangeJournal {
  private entries: JournalEntry[];
  private readonly byId = new Map<string, JournalEntry>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly file: string) {
    const raw = readJsonFile<{ entries?: JournalEntry[] }>(file);
    this.entries = Array.isArray(raw?.entries) ? raw.entries.filter((e) => e && typeof e.id === 'string' && typeof e.at === 'number') : [];
    for (const e of this.entries) this.byId.set(keyOf(e), e);
  }

  changed(id: string, sessionId: string, at: number): void {
    this.put({ id, sessionId, at });
  }

  removed(id: string, sessionId: string, at: number): void {
    this.put({ id, sessionId, at, removed: true });
  }

  sessionRemoved(sessionId: string, at: number): void {
    this.put({ id: sessionId, sessionId, at, removed: true, session: true });
  }

  changedAt(id: string): number | undefined {
    const e = this.byId.get(keyOf({ id }));
    return e && !e.removed ? e.at : undefined;
  }

  removedSince(since: number, sessionId?: string): string[] {
    return this.entries.filter((e) => e.removed && !e.session && e.at >= since && (!sessionId || e.sessionId === sessionId)).map((e) => e.id);
  }

  sessionsRemovedSince(since: number): string[] {
    return this.entries.filter((e) => e.session && e.at >= since).map((e) => e.id);
  }

  private put(entry: JournalEntry): void {
    const key = keyOf(entry);
    const old = this.byId.get(key);
    if (old) this.entries = this.entries.filter((e) => e !== old);
    this.entries.push(entry);
    this.byId.set(key, entry);
    const cutoff = entry.at - JOURNAL_MAX_AGE_MS;
    while (this.entries.length > JOURNAL_MAX || (this.entries[0] && this.entries[0].at < cutoff)) {
      const gone = this.entries.shift()!;
      if (this.byId.get(keyOf(gone)) === gone) this.byId.delete(keyOf(gone));
    }
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 1000);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      writeJsonFile(this.file, { entries: this.entries });
    } catch {
      /* next change retries */
    }
  }
}
