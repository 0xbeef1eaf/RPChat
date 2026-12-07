/**
 * Chat sync for the phone: the desktop's sessions and messages as protocol frames, and the paging
 * of `sync.batch` so every frame fits (docs/spec/companion.md §5.1).
 *
 * The cursor is opaque to the phone. Inside it is `{ t, u, o }`:
 * - `t`: the sync covers changes at or after this time (ms); 0 means everything;
 * - `u`: when this pass started; the last page's cursor becomes `{ t: u }`;
 * - `o`: how far into this pass the phone is (paging).
 * New messages are found by `createdAt`, edits and removals through the change journal.
 */
import { MAX_FRAME_BYTES, MESSAGE_ORIGIN_VALUES, encodeFrame, toBase64Url, fromBase64Url } from '@rp/companion-protocol';
import type { Message as WireMessage, Session as WireSession, SyncBatchFrame, MessageOrigin } from '@rp/companion-protocol';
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

/** A cursor from the phone; null (everything) when missing or not one of ours. */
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

export function wireSession(s: Session): WireSession {
  return {
    id: s.id,
    characterRef: clip(s.characterRef, 200),
    title: clip(s.title ?? '', 500),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    messageCount: Math.max(0, Math.floor(s.messageCount ?? 0)),
    ...(s.lastMessagePreview ? { lastMessagePreview: clip(s.lastMessagePreview, 500) } : {}),
    ...(s.parentId && s.thread ? { parentId: s.parentId, thread: wireThread(s.thread) } : {}),
  };
}

/** What the phone sees of a thread: never its note or function list, which are for the model. */
function wireThread(t: NonNullable<Session['thread']>): NonNullable<WireSession['thread']> {
  return {
    id: clip(t.id, 48),
    title: clip(t.title, 200) || t.id,
    ...(t.icon ? { icon: clip(t.icon, 32) } : {}),
    ...(t.archived ? { archived: true } : {}),
    ...(t.muted ? { muted: true } : {}),
  };
}

/** Whether the phone shows this message at all (the chat view hides self-wake prompts and empty action holders). */
export function isVisibleMessage(m: ChatMessage): boolean {
  if (m.role === 'system' && m.content.startsWith(SELF_WAKE_PREFIX)) return false;
  if (m.role === 'assistant' && m.content.trim().length === 0 && !m.error) return false;
  return true;
}

/** The largest one message may be on the wire before its content is cut. */
export const MESSAGE_MAX_BYTES = 48 * 1024;

function via(v: { kind: string; channel: string } | undefined): { kind: string; channel: string } | undefined {
  if (!v || typeof v.kind !== 'string' || !v.kind) return undefined;
  return { kind: clip(v.kind, 64), channel: clip(String(v.channel ?? ''), 200) };
}

/** The visible fields of a message; content cut (with `truncated`) when it would not fit one frame. */
export function wireMessage(m: ChatMessage, maxBytes = MESSAGE_MAX_BYTES): WireMessage {
  const out: WireMessage = { id: m.id, sessionId: m.sessionId, role: m.role, content: m.content, createdAt: m.createdAt };
  if (m.kind) out.kind = m.kind;
  if (m.origin && (MESSAGE_ORIGIN_VALUES as readonly string[]).includes(m.origin)) out.origin = m.origin as MessageOrigin;
  if (m.turnId) out.turnId = m.turnId;
  const v = via(m.via);
  if (v) out.via = v;
  const sv = via(m.sentVia);
  if (sv) out.sentVia = sv;
  if (m.error) out.error = { message: clip(m.error.message ?? 'error', 2000) };
  if (m.role === 'assistant' && m.buttons?.length) out.buttons = m.buttons.slice(0, 8).map((b) => ({ id: b.id, label: clip(b.label, 40) || b.id }));
  // A message the phone sent: its own id, so it can swap the pending copy for this one.
  if (m.role === 'user' && m.via?.kind === 'companion' && typeof m.via.ref === 'string' && m.via.ref) out.clientMessageId = m.via.ref;
  let size = Buffer.byteLength(JSON.stringify(out));
  if (size <= maxBytes) return out;
  // Cut until it fits; each pass shrinks by the overshoot ratio, a little more to be sure.
  let content = m.content;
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
  /** Messages per batch at most (the phone's `limit`, default 200, 1..500). */
  limit?: number;
  sessions: Session[];
  messagesOf(sessionId: string): Promise<ChatMessage[]>;
  journal: { changedAt(id: string): number | undefined; removedSince(since: number, sessionId?: string): string[]; sessionsRemovedSince(since: number): string[] };
  sessionId?: string;
  now: number;
}

export type SyncBatchBody = Omit<SyncBatchFrame, 'seq' | 'ack'>;

/** Room for seq, ack and the cursor around the items, with a margin. */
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

/** One page of a sync answer. */
export async function syncPage(input: SyncInput): Promise<SyncBatchBody> {
  const full = input.cursor === null || input.cursor.t === 0;
  const since = input.cursor?.t ?? 0;
  const upto = input.cursor?.u ?? input.now;
  const offset = input.cursor?.o ?? 0;
  const sessions = input.sessions.filter((s) => !input.sessionId || s.id === input.sessionId).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const items: Item[] = [];
  for (const s of sessions) if (full || Date.parse(s.updatedAt) >= since) items.push({ k: 's', v: wireSession(s) });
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
  for (const m of messages) items.push({ k: 'm', v: wireMessage(m) });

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
