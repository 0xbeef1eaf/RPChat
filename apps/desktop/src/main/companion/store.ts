/**
 * What the companion gateway keeps on disk, all under `userData/companion/`, every file `0600`:
 *
 * - `devices.json`: the paired phones and the revoked keys (`DeviceRegistry`);
 * - `state/<deviceId>.json`: per phone, the outbox state (seq, ack, unacked frames, recent event
 *   ids), the recent `send` ids and the notifications shown on it (`DeviceStateStore`);
 * - `changes.json`: which messages changed or went away, so a phone that was offline catches up
 *   (`ChangeJournal`).
 *
 * Writes are synchronous and atomic (a temp file, then rename): the files are small, and the
 * protocol asks for the state to be on disk before the ack goes out.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { OutboxState, PushToken } from '@rp/companion-protocol';

export function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** Writes `value` as JSON, mode 0600, atomically. */
export function writeJsonFile(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort (e.g. a filesystem without modes) */
  }
}

export interface PairedDevice {
  id: string;
  name: string;
  platform: 'android' | 'ios';
  /** The phone's static X25519 key, base64url. */
  publicKey: string;
  abilities: string[];
  appVersion?: string;
  pairedAt: string;
  /** When it was last connected (ISO), null when never since pairing. */
  lastSeen: string | null;
  /** Where to send a content-free push while it is not connected (from its last `hello`). */
  push?: PushToken;
  /** The phone's Ed25519 key for trusted captures (`hello.signingKey`), base64url; kept from the first hello that had one. */
  signingKey?: string;
}

interface RegistryFile {
  version: 1;
  devices: PairedDevice[];
  /** Keys refused at the handshake (`bye: revoked`). */
  revoked: Array<{ publicKey: string; at: string; name?: string }>;
}

/** The most revoked keys remembered; the oldest go first. */
const MAX_REVOKED = 200;

export class DeviceRegistry {
  private data: RegistryFile;

  constructor(private readonly file: string) {
    const raw = readJsonFile<Partial<RegistryFile>>(file);
    this.data = {
      version: 1,
      devices: Array.isArray(raw?.devices) ? raw.devices.filter(isDevice) : [],
      revoked: Array.isArray(raw?.revoked) ? raw.revoked.filter((r) => r && typeof r.publicKey === 'string') : [],
    };
  }

  list(): PairedDevice[] {
    return this.data.devices.map((d) => ({ ...d, abilities: [...d.abilities] }));
  }

  get(id: string): PairedDevice | undefined {
    return this.data.devices.find((d) => d.id === id);
  }

  byKey(publicKey: string): PairedDevice | undefined {
    return this.data.devices.find((d) => d.publicKey === publicKey);
  }

  isRevoked(publicKey: string): boolean {
    return this.data.revoked.some((r) => r.publicKey === publicKey);
  }

  /** Stores a newly paired device (pairing again un-revokes its key). */
  add(device: PairedDevice): void {
    this.data.devices = this.data.devices.filter((d) => d.id !== device.id && d.publicKey !== device.publicKey);
    this.data.devices.push(device);
    this.data.revoked = this.data.revoked.filter((r) => r.publicKey !== device.publicKey);
    this.save();
  }

  update(id: string, patch: Partial<Omit<PairedDevice, 'id' | 'publicKey'>>): PairedDevice | undefined {
    const d = this.get(id);
    if (!d) return undefined;
    Object.assign(d, patch);
    this.save();
    return d;
  }

  /** Forgets the device and refuses its key from now on. */
  revoke(id: string, at: string): PairedDevice | undefined {
    const d = this.get(id);
    if (!d) return undefined;
    this.data.devices = this.data.devices.filter((x) => x.id !== id);
    this.data.revoked.push({ publicKey: d.publicKey, at, name: d.name });
    while (this.data.revoked.length > MAX_REVOKED) this.data.revoked.shift();
    this.save();
    return d;
  }

  /** Forgets devices not seen (or, never seen, paired) for longer than `maxAgeMs`. Not revoked: they may pair again. */
  expire(nowMs: number, maxAgeMs: number): PairedDevice[] {
    const gone = this.data.devices.filter((d) => nowMs - Date.parse(d.lastSeen ?? d.pairedAt) > maxAgeMs);
    if (gone.length === 0) return [];
    this.data.devices = this.data.devices.filter((d) => !gone.includes(d));
    this.save();
    return gone;
  }

  private save(): void {
    writeJsonFile(this.file, this.data);
  }
}

function isDevice(d: unknown): d is PairedDevice {
  const r = d as Partial<PairedDevice> | null;
  return Boolean(r) && typeof r!.id === 'string' && typeof r!.publicKey === 'string' && typeof r!.name === 'string' && Array.isArray(r!.abilities);
}

/** A notification shown on a phone, so a later `notify-action` can name its character and label. */
export interface ShownNotification {
  characterRef: string;
  actions: Array<{ id: string; label: string }>;
  at: string;
  /**
   * A `sdk.messaging.notify` message shown on the phone: a tap raises `message-button` (kind
   * `companion`) like a tap in the character's Telegram thread, not `notify-action`.
   */
  message?: { threadId: string | null };
}

export interface DeviceState {
  outbox?: OutboxState;
  /** Recent `send.clientMessageId`s, oldest first. */
  clientMessageIds: string[];
  notifications: Record<string, ShownNotification>;
}

const MAX_CLIENT_IDS = 1000;
const MAX_NOTIFICATIONS = 200;

export class DeviceStateStore {
  private readonly cache = new Map<string, DeviceState>();

  constructor(private readonly dir: string) {}

  private file(id: string): string {
    return path.join(this.dir, `${encodeURIComponent(id)}.json`);
  }

  get(id: string): DeviceState {
    let s = this.cache.get(id);
    if (!s) {
      const raw = readJsonFile<Partial<DeviceState>>(this.file(id));
      s = {
        ...(raw?.outbox ? { outbox: raw.outbox } : {}),
        clientMessageIds: Array.isArray(raw?.clientMessageIds) ? raw.clientMessageIds.filter((x) => typeof x === 'string') : [],
        notifications: raw?.notifications && typeof raw.notifications === 'object' ? raw.notifications : {},
      };
      this.cache.set(id, s);
    }
    return s;
  }

  setOutbox(id: string, outbox: OutboxState): void {
    this.get(id).outbox = outbox;
    this.save(id);
  }

  /** Records a send id; false when it was seen before. */
  rememberClientMessage(id: string, clientMessageId: string): boolean {
    const s = this.get(id);
    if (s.clientMessageIds.includes(clientMessageId)) return false;
    s.clientMessageIds.push(clientMessageId);
    while (s.clientMessageIds.length > MAX_CLIENT_IDS) s.clientMessageIds.shift();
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
  /** ms */
  at: number;
  removed?: true;
  /** The entry is a removed session (id = sessionId), not a message. */
  session?: true;
}

/** Session and message ids live in one map; a session's key cannot collide with a message's. */
function keyOf(e: { id: string; session?: true }): string {
  return e.session ? `s:${e.id}` : e.id;
}

/** How many changes the journal remembers, and for how long. */
const JOURNAL_MAX = 5000;
const JOURNAL_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

/**
 * Which messages changed after they were created, and which were removed, with when. A phone's
 * catch-up sync (`cursor` = since) reads it; new messages are found by `createdAt` alone.
 */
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

  /** A session (or thread) was deleted on the desktop. */
  sessionRemoved(sessionId: string, at: number): void {
    this.put({ id: sessionId, sessionId, at, removed: true, session: true });
  }

  /** When the message last changed after creation (ms), or undefined. */
  changedAt(id: string): number | undefined {
    const e = this.byId.get(keyOf({ id }));
    return e && !e.removed ? e.at : undefined;
  }

  /** Message ids removed at or after `since` (ms), optionally in one session. */
  removedSince(since: number, sessionId?: string): string[] {
    return this.entries.filter((e) => e.removed && !e.session && e.at >= since && (!sessionId || e.sessionId === sessionId)).map((e) => e.id);
  }

  /** Session ids removed at or after `since` (ms). */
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
      /* the next change tries again */
    }
  }
}
