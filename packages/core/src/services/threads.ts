import type { Session, SessionThread, ThreadCastMember } from '@rp/shared';
import { RpError, THREAD_CAST_MAX, THREADS_MAX_ACTIVE, threadOpen, threadReadOnly } from '@rp/shared';
import type { HistoryService } from './history.js';
import type { SessionService } from './sessions.js';
import { validateReplyTo } from './timers.js';

/** A thread id: what the character names it by (`threads.create({ id })`). */
export const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
export const THREAD_TITLE_MAX = 80;
export const THREAD_NOTE_MAX = 2000;
export const THREAD_ICON_MAX = 8;
export const THREAD_LIBRARY_MAX = 200;
export const CAST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
export const CAST_NAME_MAX = 40;

/** What `sdk.chat.threads.create` takes. */
export interface CreateThreadInput {
  id: string;
  title: string;
  note?: string;
  promptLibrary?: string[] | null;
  replyTo?: SessionThread['replyTo'];
  icon?: string;
  /** The thread's group-chat cast; null or [] removes it. Avatars are blob ids by now (the chat handler resolves them). */
  cast?: ThreadCastMember[] | null;
}

/** A one-time opening of a locked thread lasts at most this long, and this many messages. */
export const THREAD_OPEN_MAX_MS = 24 * 3_600_000;
export const THREAD_OPEN_DEFAULT_MS = 3_600_000;
export const THREAD_OPEN_MAX_REPLIES = 20;
export const THREAD_QUESTION_MAX = 200;

/** What `sdk.chat.threads.lock(id)` answers. */
export interface ThreadLockStatus {
  /** Locked: read only, except while open for an answer. */
  locked: boolean;
  /** The user cannot write there right now. */
  readOnly: boolean;
  /** While open for an answer: until when (ISO), how many messages are left, and what for. */
  until?: string;
  replies?: number;
  question?: string;
}

/** A one-time opening: for how long and how many messages (`{ ms?, replies? }`), and what for. */
export interface ThreadOpening {
  ms?: number;
  replies?: number;
  question?: string;
}

/** Pure: `{ ms?, replies?, question? }` checked; defaults one reply within an hour. */
export function parseOpening(raw: unknown): Required<Pick<ThreadOpening, 'ms' | 'replies'>> & { question?: string } {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) throw new RpError('INVALID_ARGUMENT', 'the opening must be { ms?, replies?, question? }');
  const o = (raw ?? {}) as Record<string, unknown>;
  const ms = o.ms ?? o.untilMs;
  if (ms !== undefined && (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 1000 || ms > THREAD_OPEN_MAX_MS)) throw new RpError('INVALID_ARGUMENT', `ms must be how long it stays open: 1000..${THREAD_OPEN_MAX_MS} milliseconds`);
  const replies = o.replies;
  if (replies !== undefined && (typeof replies !== 'number' || !Number.isInteger(replies) || replies < 1 || replies > THREAD_OPEN_MAX_REPLIES)) throw new RpError('INVALID_ARGUMENT', `replies must be a whole number from 1 to ${THREAD_OPEN_MAX_REPLIES}`);
  const q = o.question;
  if (q !== undefined && q !== null && typeof q !== 'string') throw new RpError('INVALID_ARGUMENT', 'question must be a string');
  const question = typeof q === 'string' ? q.trim().slice(0, THREAD_QUESTION_MAX) : '';
  return { ms: typeof ms === 'number' ? Math.round(ms) : THREAD_OPEN_DEFAULT_MS, replies: typeof replies === 'number' ? replies : 1, ...(question ? { question } : {}) };
}

/** Pure: a thread's lock as `threads.lock(id)` reports it. */
export function lockStatus(t: SessionThread, nowMs: number): ThreadLockStatus {
  const out: ThreadLockStatus = { locked: t.locked === true, readOnly: threadReadOnly(t, nowMs) };
  if (t.locked && threadOpen(t, nowMs)) {
    if (t.openUntil) out.until = t.openUntil;
    if (t.openReplies !== undefined) out.replies = t.openReplies;
    if (t.openQuestion) out.question = t.openQuestion;
  }
  return out;
}

/** One thread as `sdk.chat.threads.list()` returns it. */
export interface ThreadInfo {
  /** The thread's id, as create() took it (the same as threadId). */
  id: string;
  threadId: string;
  /** Read only for the user now (`lock`). */
  readOnly: boolean;
  lock: ThreadLockStatus;
  title: string;
  icon?: string;
  note?: string;
  /** The group-chat cast (`create({ cast })`), avatars as blob ids. */
  cast?: ThreadCastMember[];
  archived: boolean;
  muted: boolean;
  messageCount: number;
  lastMessagePreview?: string;
  updatedAt: string;
}

/** The thread id of a session: null for a main session. */
export function threadIdOf(session: Pick<Session, 'thread'>): string | null {
  return session.thread?.id ?? null;
}

/** Whether a session may be woken (a wake, a timer, an event): not an archived thread. */
export function acceptsWakes(session: Pick<Session, 'thread'>): boolean {
  return session.thread?.archived !== true;
}

/**
 * A character's extra threads (`sdk.chat.threads`, request 36): side conversations next to its main
 * one. Each is a session with `parentId` (the main session) and `thread`. It keeps its own
 * transcript, history summary and session state; the character's state, memories and persona are
 * shared, because they are per character already.
 *
 * At most `THREADS_MAX_ACTIVE` threads per character are active at once; an archived thread does
 * not count, stays readable, and gets no wakes. Creating one with an id that already exists updates
 * it (and brings it back from the archive), so a pack can call `create` every time it starts.
 */
export class ThreadService {
  constructor(
    private readonly sessions: Pick<SessionService, 'require' | 'get' | 'threadsOf' | 'create' | 'updateThread' | 'remove'>,
    private readonly history?: Pick<HistoryService, 'summaryFor'>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * `sdk.chat.threads.lock(id, state?, opening?)`: true locks the thread (read only for the user),
   * false unlocks it; false with an opening (`{ ms?, replies?, question? }`) only opens it for an
   * answer and it locks again after that many messages or that long. No state: just the status.
   */
  async lock(sessionId: string, threadId: unknown, state: unknown, opening?: unknown): Promise<ThreadLockStatus> {
    const thread = await this.resolveNamed(sessionId, threadId);
    if (state !== undefined && state !== null && typeof state !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'state must be true (lock), false (unlock) or null (just read it)');
    let next = thread;
    const clear = { openUntil: undefined, openReplies: undefined, openQuestion: undefined };
    if (state === true) next = await this.sessions.updateThread(thread.id, { locked: true, ...clear });
    else if (state === false && opening !== undefined && opening !== null) next = await this.open(thread.id, opening);
    else if (state === false) next = await this.sessions.updateThread(thread.id, { locked: undefined, ...clear });
    return lockStatus(next.thread!, this.now());
  }

  /** Locks the thread and opens it for an answer (`{ ms?, replies?, question? }`). */
  async open(threadSessionId: string, opening: unknown): Promise<Session> {
    const o = parseOpening(opening);
    return this.sessions.updateThread(threadSessionId, {
      locked: true,
      openUntil: new Date(this.now() + o.ms).toISOString(),
      openReplies: o.replies,
      openQuestion: o.question,
    });
  }

  /**
   * A message from the user is about to go into `session`: refused (PERMISSION_DENIED, reason
   * "read-only") while the thread is read only; while it is open for an answer, one reply is used up.
   */
  async admitUserMessage(session: Session): Promise<void> {
    const t = session.thread;
    if (!t?.locked) return;
    const now = this.now();
    if (threadReadOnly(t, now)) {
      throw new RpError('PERMISSION_DENIED', `"${t.title}" is read only: you can write there when you are asked something`, { reason: 'read-only', threadId: t.id });
    }
    if (t.openReplies !== undefined) {
      const left = t.openReplies - 1;
      await this.sessions.updateThread(session.id, left > 0 ? { openReplies: left } : { openUntil: undefined, openReplies: undefined, openQuestion: undefined });
    }
  }

  /** The main session of the conversation `sessionId` belongs to (itself, or a thread's parent). */
  async mainOf(sessionId: string): Promise<Session> {
    const session = await this.sessions.require(sessionId);
    return session.parentId ? this.sessions.require(session.parentId) : session;
  }

  /** The session of one thread of the conversation `sessionId` belongs to, or undefined. */
  async find(sessionId: string, threadId: string): Promise<Session | undefined> {
    const main = await this.mainOf(sessionId);
    return (await this.sessions.threadsOf(main.id)).find((s) => s.thread?.id === threadId);
  }

  /**
   * The session a `{ threadId }` option names, seen from `sessionId`: undefined → that session
   * itself, null → the main session, a string → that thread (NOT_FOUND when there is none). With
   * `forWake`, an archived thread is refused: it receives no wakes.
   */
  async resolve(sessionId: string, threadId: unknown, opts: { forWake?: boolean } = {}): Promise<Session> {
    if (threadId === undefined) return this.sessions.require(sessionId);
    if (threadId === null) return this.mainOf(sessionId);
    if (typeof threadId !== 'string' || threadId.length === 0) throw new RpError('INVALID_ARGUMENT', 'threadId must be a thread id string, or null for the main conversation');
    const found = await this.find(sessionId, threadId);
    if (!found) throw new RpError('NOT_FOUND', `You have no thread "${threadId}"`, { threadId });
    if (opts.forWake && found.thread?.archived) throw new RpError('INVALID_ARGUMENT', `Thread "${threadId}" is archived and receives no wakes; create it again to bring it back`, { threadId });
    return found;
  }

  async create(sessionId: string, raw: unknown): Promise<{ threadId: string; created: boolean }> {
    const input = parseCreate(raw);
    const main = await this.mainOf(sessionId);
    const threads = await this.sessions.threadsOf(main.id);
    const existing = threads.find((s) => s.thread?.id === input.id);
    const active = threads.filter((s) => s.thread && !s.thread.archived && s !== existing).length;
    if (active >= THREADS_MAX_ACTIVE && (!existing || existing.thread?.archived)) {
      throw new RpError('INVALID_ARGUMENT', `You already have ${THREADS_MAX_ACTIVE} active threads; archive or delete one first`, { max: THREADS_MAX_ACTIVE });
    }
    const fields: Partial<SessionThread> = { title: input.title };
    if (input.note !== undefined) fields.note = input.note;
    if (input.promptLibrary !== undefined) fields.promptLibrary = input.promptLibrary;
    if (input.replyTo !== undefined) fields.replyTo = input.replyTo;
    if (input.icon !== undefined) fields.icon = input.icon;
    if (input.cast !== undefined) fields.cast = input.cast && input.cast.length > 0 ? input.cast : undefined;
    if (existing) {
      await this.sessions.updateThread(existing.id, { ...fields, archived: undefined });
      return { threadId: input.id, created: false };
    }
    await this.sessions.create({ characterRef: main.characterRef, parentId: main.id, thread: { id: input.id, ...fields } as SessionThread });
    return { threadId: input.id, created: true };
  }

  async list(sessionId: string): Promise<ThreadInfo[]> {
    const main = await this.mainOf(sessionId);
    const now = this.now();
    return (await this.sessions.threadsOf(main.id)).map((s) => infoOf(s, now));
  }

  async rename(sessionId: string, threadId: unknown, title: unknown): Promise<void> {
    const thread = await this.resolveNamed(sessionId, threadId);
    await this.sessions.updateThread(thread.id, { title: parseTitle(title) });
  }

  async archive(sessionId: string, threadId: unknown): Promise<void> {
    const thread = await this.resolveNamed(sessionId, threadId);
    await this.sessions.updateThread(thread.id, { archived: true });
  }

  /** Delete a thread with its messages and session state. */
  async delete(sessionId: string, threadId: unknown): Promise<void> {
    const thread = await this.resolveNamed(sessionId, threadId);
    await this.sessions.remove(thread.id);
  }

  /** The thread's history summary (what the main conversation can be told), or null when none was written yet. */
  async summary(sessionId: string, threadId: unknown): Promise<string | null> {
    const thread = await this.resolveNamed(sessionId, threadId);
    const summary = await this.history?.summaryFor(thread.id);
    return summary?.text ?? null;
  }

  /** The user's mute switch on a thread (no notifications for it). */
  async setMuted(threadSessionId: string, muted: boolean): Promise<Session> {
    return this.sessions.updateThread(threadSessionId, { muted: muted ? true : undefined });
  }

  /** The user closes a thread: it is archived, like `archive(id)`. */
  async close(threadSessionId: string): Promise<Session> {
    return this.sessions.updateThread(threadSessionId, { archived: true });
  }

  private async resolveNamed(sessionId: string, threadId: unknown): Promise<Session> {
    if (typeof threadId !== 'string' || threadId.length === 0) throw new RpError('INVALID_ARGUMENT', 'id must be a thread id string');
    return this.resolve(sessionId, threadId);
  }
}

function infoOf(s: Session, now: number): ThreadInfo {
  const t = s.thread!;
  const lock = lockStatus(t, now);
  return {
    id: t.id,
    threadId: t.id,
    readOnly: lock.readOnly,
    lock,
    title: t.title,
    ...(t.icon ? { icon: t.icon } : {}),
    ...(t.note ? { note: t.note } : {}),
    ...(t.cast ? { cast: t.cast } : {}),
    archived: t.archived === true,
    muted: t.muted === true,
    messageCount: s.messageCount,
    ...(s.lastMessagePreview ? { lastMessagePreview: s.lastMessagePreview } : {}),
    updatedAt: s.updatedAt,
  };
}

function parseTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!title) throw new RpError('INVALID_ARGUMENT', 'title must be a non-empty string');
  return title.length > THREAD_TITLE_MAX ? `${title.slice(0, THREAD_TITLE_MAX - 1)}…` : title;
}

/** Pure: `threads.create` input checked and tidied. */
export function parseCreate(raw: unknown): CreateThreadInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'threads.create takes { id, title, note?, promptLibrary?, replyTo?, icon?, cast? }');
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== 'string' || !THREAD_ID_RE.test(v.id)) throw new RpError('INVALID_ARGUMENT', 'id must be 1-48 letters, digits or _ . - (starting with a letter or digit)');
  const out: CreateThreadInput = { id: v.id, title: parseTitle(v.title) };
  if (v.note !== undefined && v.note !== null) {
    if (typeof v.note !== 'string') throw new RpError('INVALID_ARGUMENT', 'note must be a string');
    const note = v.note.trim();
    if (note) out.note = note.slice(0, THREAD_NOTE_MAX);
  }
  if (v.promptLibrary === null) out.promptLibrary = null;
  else if (v.promptLibrary !== undefined) {
    if (!Array.isArray(v.promptLibrary) || !v.promptLibrary.every((n) => typeof n === 'string')) throw new RpError('INVALID_ARGUMENT', 'promptLibrary must be an array of function names, or null');
    if (v.promptLibrary.length > THREAD_LIBRARY_MAX) throw new RpError('INVALID_ARGUMENT', `promptLibrary may list at most ${THREAD_LIBRARY_MAX} functions`);
    out.promptLibrary = [...new Set((v.promptLibrary as string[]).map((n) => n.replace(/^(sdk\.)?lib\./, '').trim()).filter(Boolean))];
  }
  const replyTo = validateReplyTo(v.replyTo);
  if (replyTo) out.replyTo = replyTo;
  if (v.icon !== undefined && v.icon !== null) {
    if (typeof v.icon !== 'string') throw new RpError('INVALID_ARGUMENT', 'icon must be a short string (an emoji)');
    const icon = v.icon.trim();
    if (icon) out.icon = [...icon].slice(0, THREAD_ICON_MAX).join('');
  }
  if (v.cast === null) out.cast = null;
  else if (v.cast !== undefined) out.cast = parseCast(v.cast);
  return out;
}

/**
 * Pure: a thread's cast checked: `[{ id, name, avatar?, color? }]`, ids and names unique (case
 * ignored), at most `THREAD_CAST_MAX`. `avatar` must be a string by now (a blob id).
 */
export function parseCast(raw: unknown): ThreadCastMember[] {
  if (!Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'cast must be an array of { id, name, avatar?, color? }');
  if (raw.length > THREAD_CAST_MAX) throw new RpError('INVALID_ARGUMENT', `cast may have at most ${THREAD_CAST_MAX} members`, { max: THREAD_CAST_MAX });
  const seen = new Set<string>();
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new RpError('INVALID_ARGUMENT', `cast[${i}] must be { id, name, avatar?, color? }`);
    const o = item as Record<string, unknown>;
    if (typeof o.id !== 'string' || !CAST_ID_RE.test(o.id)) throw new RpError('INVALID_ARGUMENT', `cast[${i}].id must be 1-32 letters, digits or _ . - (starting with a letter or digit)`);
    const name = typeof o.name === 'string' ? o.name.replace(/\s+/g, ' ').trim() : '';
    if (!name || name.length > CAST_NAME_MAX || name.includes(':')) throw new RpError('INVALID_ARGUMENT', `cast[${i}].name must be 1-${CAST_NAME_MAX} characters without ":"`);
    for (const key of [o.id.toLowerCase(), name.toLowerCase()]) {
      if (seen.has(key)) throw new RpError('INVALID_ARGUMENT', `cast[${i}]: "${key}" is already the id or name of another member`);
    }
    seen.add(o.id.toLowerCase());
    seen.add(name.toLowerCase());
    const member: ThreadCastMember = { id: o.id, name };
    if (o.avatar !== undefined && o.avatar !== null) {
      if (typeof o.avatar !== 'string' || !o.avatar) throw new RpError('INVALID_ARGUMENT', `cast[${i}].avatar must be an image (AssetRef or path)`);
      member.avatar = o.avatar;
    }
    if (o.color !== undefined && o.color !== null) {
      if (typeof o.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(o.color)) throw new RpError('INVALID_ARGUMENT', `cast[${i}].color must be "#rrggbb"`);
      member.color = o.color.toLowerCase();
    }
    return member;
  });
}
