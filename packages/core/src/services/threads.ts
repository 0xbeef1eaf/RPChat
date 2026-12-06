import type { Session, SessionThread } from '@rp/shared';
import { RpError, THREADS_MAX_ACTIVE } from '@rp/shared';
import type { HistoryService } from './history.js';
import type { SessionService } from './sessions.js';
import { validateReplyTo } from './timers.js';

/** A thread id: what the character names it by (`threads.create({ id })`). */
export const THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;
export const THREAD_TITLE_MAX = 80;
export const THREAD_NOTE_MAX = 2000;
export const THREAD_ICON_MAX = 8;
export const THREAD_LIBRARY_MAX = 200;

/** What `sdk.chat.threads.create` takes. */
export interface CreateThreadInput {
  id: string;
  title: string;
  note?: string;
  promptLibrary?: string[] | null;
  replyTo?: SessionThread['replyTo'];
  icon?: string;
}

/** One thread as `sdk.chat.threads.list()` returns it. */
export interface ThreadInfo {
  threadId: string;
  title: string;
  icon?: string;
  note?: string;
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
  ) {}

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
    if (existing) {
      await this.sessions.updateThread(existing.id, { ...fields, archived: undefined });
      return { threadId: input.id, created: false };
    }
    await this.sessions.create({ characterRef: main.characterRef, parentId: main.id, thread: { id: input.id, ...fields } as SessionThread });
    return { threadId: input.id, created: true };
  }

  async list(sessionId: string): Promise<ThreadInfo[]> {
    const main = await this.mainOf(sessionId);
    return (await this.sessions.threadsOf(main.id)).map(infoOf);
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

function infoOf(s: Session): ThreadInfo {
  const t = s.thread!;
  return {
    threadId: t.id,
    title: t.title,
    ...(t.icon ? { icon: t.icon } : {}),
    ...(t.note ? { note: t.note } : {}),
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
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'threads.create takes { id, title, note?, promptLibrary?, replyTo?, icon? }');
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
  return out;
}
