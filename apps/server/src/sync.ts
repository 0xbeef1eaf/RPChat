/**
 * Chat sync projection and paging for connected clients (phone companion `sync.request`/`sync.batch`).
 */
import { MAX_FRAME_BYTES, MESSAGE_ORIGIN_VALUES, blobWireId, encodeFrame, fromBase64Url, toBase64Url } from '@rp/companion-protocol';
import type { MessageOrigin, Message as WireMessage, Session as WireSession, SyncBatchFrame } from '@rp/companion-protocol';
import { SELF_WAKE_PREFIX } from '@rp/shared';
import type { ChatMessage, Session } from '@rp/shared';

export interface SyncCursor {
  t: number;
  u?: number;
  o?: number;
}

export function encodeCursor(c: SyncCursor): string {
  return toBase64Url(new TextEncoder().encode(JSON.stringify(c)));
}

export function decodeCursor(text: string | null | undefined): SyncCursor | null {
  if (!text) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(fromBase64Url(text))) as SyncCursor;
    if (typeof c.t !== 'number' || !Number.isFinite(c.t) || c.t < 0) return null;
    return {
      t: c.t,
      ...(typeof c.u === 'number' && Number.isFinite(c.u) ? { u: c.u } : {}),
      ...(typeof c.o === 'number' && Number.isInteger(c.o) && c.o >= 0 ? { o: c.o } : {}),
    };
  } catch {
    return null;
  }
}

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);

/**
 * A phone app that knows read-only threads offers this marker ability; older apps reject unknown
 * fields, so they get threads without the lock (the server still refuses their messages there).
 */
export const THREAD_LOCK_MARKER = 'read-only-threads';
/** The phone opens a button's widget page itself (`MessageButton.open`); older apps reject the field. */
export const WIDGET_LINK_MARKER = 'widget-links';

/**
 * The phone shows group-chat threads: a thread's `cast`, `as` on messages and typing frames.
 * Older apps reject those fields, so they get "Name: " before a cast member's message instead.
 */
export const THREAD_CAST_MARKER = 'thread-cast';

/** How a phone gets who said a message in a group chat (`ChatMessage.as`). */
export interface WireCast {
  /** It offers [THREAD_CAST_MARKER]: `as` as is; otherwise the name goes before the content. */
  marker: boolean;
  /** The name of a cast member of the message's thread, when known (else the id is shown). */
  nameOf?: (sessionId: string, as: string) => string | undefined;
}

/** Pure: the names of each thread's cast members, by session id, for `WireCast.nameOf`. */
export function castNames(sessions: Session[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const s of sessions) if (s.thread?.cast?.length) out.set(s.id, new Map(s.thread.cast.map((m) => [m.id, m.name])));
  return out;
}

/** For a phone offering [WIDGET_LINK_MARKER]: the page id of a character's widget, if it has a page. */
export type PageIdLookup = (characterRef: string, widgetId: string) => string | undefined;

export function wireSession(s: Session, opts: { threadLocks?: boolean; cast?: boolean } = {}): WireSession {
  return {
    id: s.id,
    characterRef: clip(s.characterRef, 200),
    title: clip(s.title ?? '', 500),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: Math.max(0, Math.floor(s.messageCount ?? 0)),
    ...(s.lastMessagePreview ? { lastMessagePreview: clip(s.lastMessagePreview, 500) } : {}),
    ...(s.parentId && s.thread ? { parentId: s.parentId, thread: wireThread(s.thread, opts.threadLocks === true, opts.cast === true) } : {}),
  };
}

function wireThread(t: NonNullable<Session['thread']>, locks: boolean, cast: boolean): NonNullable<WireSession['thread']> {
  return {
    id: clip(t.id, 48),
    title: clip(t.title, 200) || t.id,
    ...(t.icon ? { icon: clip(t.icon, 32) } : {}),
    ...(t.archived ? { archived: true } : {}),
    ...(t.muted ? { muted: true } : {}),
    ...(locks && t.locked ? { locked: true, ...(t.openUntil ? { openUntil: t.openUntil } : {}), ...(t.openReplies !== undefined ? { openReplies: t.openReplies } : {}), ...(t.openQuestion ? { openQuestion: clip(t.openQuestion, 200) } : {}) } : {}),
    ...(cast && t.cast?.length
      ? {
          cast: t.cast.slice(0, 12).map((m) => ({
            id: clip(m.id, 32),
            name: clip(m.name, 40) || m.id,
            ...(m.avatar ? { avatar: blobWireId(m.avatar) } : {}),
            ...(m.color && /^#[0-9a-fA-F]{6}$/.test(m.color) ? { color: m.color } : {}),
          })),
        }
      : {}),
  };
}

export function isVisibleMessage(m: ChatMessage): boolean {
  if (m.role === 'system' && m.content.startsWith(SELF_WAKE_PREFIX)) return false;
  if (m.role === 'assistant' && m.content.trim().length === 0 && !m.error) return false;
  return true;
}

export const MESSAGE_MAX_BYTES = 48 * 1024;

function via(v: { kind: string; channel: string } | undefined): { kind: string; channel: string } | undefined {
  if (!v || typeof v.kind !== 'string' || !v.kind) return undefined;
  return { kind: clip(v.kind, 64), channel: clip(String(v.channel ?? ''), 200) };
}

export function wireMessage(m: ChatMessage, maxBytes = MESSAGE_MAX_BYTES, pageIdOf?: PageIdLookup, cast?: WireCast): WireMessage {
  const out: WireMessage = { id: m.id, sessionId: m.sessionId, role: m.role, content: m.content, createdAt: m.createdAt };
  if (m.as) {
    if (cast?.marker) out.as = clip(m.as, 32);
    else out.content = `${cast?.nameOf?.(m.sessionId, m.as) ?? m.as}: ${m.content}`;
  }
  if (m.kind) out.kind = m.kind;
  if (m.origin && (MESSAGE_ORIGIN_VALUES as readonly string[]).includes(m.origin)) out.origin = m.origin as MessageOrigin;
  if (m.turnId) out.turnId = m.turnId;
  const v = via(m.via);
  if (v) out.via = v;
  const sv = via(m.sentVia);
  if (sv) out.sentVia = sv;
  if (m.error) out.error = { message: clip(m.error.message ?? 'error', 2000) };
  // After a tap only that button is left, as "✓ label" (the phone shows it as chosen; a tap on it is refused).
  if (m.role === 'assistant' && m.tapped) out.buttons = [{ id: m.tapped.id, label: clip(`✓ ${m.tapped.label}`, 40) }];
  else if (m.role === 'assistant' && m.buttons?.length) {
    out.buttons = m.buttons.slice(0, 8).map((b) => {
      const page = b.open?.characterRef && pageIdOf ? pageIdOf(b.open.characterRef, b.open.widget) : undefined;
      return { id: b.id, label: clip(b.label, 40) || b.id, ...(page ? { open: { id: page, ...(b.open!.message !== undefined ? { message: b.open!.message } : {}) } } : {}) };
    });
  }
  if (m.role === 'user' && m.via?.kind === 'companion' && typeof m.via.ref === 'string' && m.via.ref) out.clientMessageId = m.via.ref;
  if (m.attachments?.length) {
    out.attachments = m.attachments.slice(0, 4).map((a) => ({ kind: a.kind, blob: blobWireId(a.blob), mime: a.mime, size: a.size, ...(a.name ? { name: clip(a.name, 200) } : {}) }));
  }
  let size = Buffer.byteLength(JSON.stringify(out));
  if (size <= maxBytes) return out;
  let content = out.content;
  while (size > maxBytes && content.length > 0) {
    content = content.slice(0, Math.floor(content.length * (maxBytes / size) * 0.95));
    out.content = content;
    out.truncated = true;
    size = Buffer.byteLength(JSON.stringify(out));
  }
  return out;
}

type Item = { k: 's'; v: WireSession } | { k: 'r'; v: string } | { k: 'x'; v: string } | { k: 'm'; v: WireMessage };

export interface SyncInput {
  requestId: string | null;
  cursor: SyncCursor | null;
  limit?: number;
  sessions: Session[];
  messagesOf(sessionId: string): Promise<ChatMessage[]>;
  journal: { changedAt(id: string): number | undefined; removedSince(since: number, sessionId?: string): string[]; sessionsRemovedSince(since: number): string[] };
  sessionId?: string;
  now: number;
  /** The phone shows read-only threads (it offers `THREAD_LOCK_MARKER`). */
  threadLocks?: boolean;
  /** The phone opens widget pages from buttons (it offers `WIDGET_LINK_MARKER`). */
  pageIdOf?: PageIdLookup;
  /** The phone shows group chats (it offers `THREAD_CAST_MARKER`). */
  cast?: boolean;
}

export type SyncBatchBody = Omit<SyncBatchFrame, 'seq' | 'ack'>;

function frameBudget(requestId: string | null): number {
  const skeleton: SyncBatchFrame = {
    t: 'sync.batch',
    seq: Number.MAX_SAFE_INTEGER,
    ack: Number.MAX_SAFE_INTEGER,
    requestId,
    sessions: [],
    messages: [],
    removedMessageIds: [],
    cursor: 'x'.repeat(200),
    more: false,
  };
  return MAX_FRAME_BYTES - encodeFrame(skeleton).length - 256;
}

export async function syncPage(input: SyncInput): Promise<SyncBatchBody> {
  const full = input.cursor === null || input.cursor.t === 0;
  const since = input.cursor?.t ?? 0;
  const upto = input.cursor?.u ?? input.now;
  const offset = input.cursor?.o ?? 0;
  const sessions = input.sessions.filter((s) => !input.sessionId || s.id === input.sessionId).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const items: Item[] = [];
  // Every sync brings every session, not only those changed since the cursor: they are small, and a
  // phone that missed a push (it was offline or older, so it lacked a marker such as read-only threads)
  // otherwise keeps a stale thread (an open composer in a locked thread) until the next change.
  for (const s of sessions) items.push({ k: 's', v: wireSession(s, { threadLocks: input.threadLocks === true, cast: input.cast === true }) });
  if (!full) {
    for (const id of input.journal.sessionsRemovedSince(since)) if (!input.sessionId || id === input.sessionId) items.push({ k: 'x', v: id });
    for (const id of input.journal.removedSince(since, input.sessionId)) items.push({ k: 'r', v: id });
  }
  const messages: ChatMessage[] = [];
  for (const s of sessions) {
    for (const m of await input.messagesOf(s.id)) {
      if (!isVisibleMessage(m)) continue;
      if (full || Date.parse(m.createdAt) >= since || (input.journal.changedAt(m.id) ?? -1) >= since) messages.push(m);
    }
  }
  messages.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const names = castNames(input.sessions);
  const wireCast: WireCast = { marker: input.cast === true, nameOf: (sessionId, as) => names.get(sessionId)?.get(as) };
  for (const m of messages) items.push({ k: 'm', v: wireMessage(m, MESSAGE_MAX_BYTES, input.pageIdOf, wireCast) });

  const limit = Math.min(500, Math.max(1, Math.floor(input.limit ?? 200)));
  const budget = frameBudget(input.requestId);
  const page: SyncBatchBody = { t: 'sync.batch', requestId: input.requestId, sessions: [], messages: [], cursor: '', more: false };
  const removed: string[] = [];
  const removedSessions: string[] = [];
  let used = 0;
  let i = offset;
  let count = 0;
  for (; i < items.length; i++) {
    const item = items[i]!;
    if (item.k === 'm' && count >= limit) break;
    const bytes = Buffer.byteLength(JSON.stringify(item.v)) + 1;
    if (used + bytes > budget && i > offset) break;
    used += bytes;
    if (item.k === 's') page.sessions.push(item.v);
    else if (item.k === 'r') removed.push(item.v);
    else if (item.k === 'x') removedSessions.push(item.v);
    else {
      page.messages.push(item.v);
      count += 1;
    }
  }
  if (removed.length) page.removedMessageIds = removed;
  if (removedSessions.length) page.removedSessionIds = removedSessions;
  page.more = i < items.length;
  page.cursor = encodeCursor(page.more ? { t: since, u: upto, o: i } : { t: upto });
  return page;
}
