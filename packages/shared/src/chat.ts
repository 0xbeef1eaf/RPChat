import type { ActionRecord } from './action.js';
import type { SerializedError } from './errors.js';
import type { CharacterRef, Json, MessageId, SessionId } from './ids.js';
import type { ModelExchange } from './llm.js';
import type { MemoryEntry } from './memory.js';
import type { MoodState, RoutineStatus } from './senses.js';

export type MessageRole = 'user' | 'assistant' | 'system';

export interface ChatMessage {
  id: MessageId;
  sessionId: SessionId;
  role: MessageRole;
  /** Markdown text shown to the user. For assistant messages this is the full visible text. */
  content: string;
  createdAt: string;
  /** Actions executed as part of producing this assistant message. */
  actions?: ActionRecord[];
  /** Origin of assistant text: LLM, a behaviour script (`sdk.chat.emote`), a timer, an event or a routine transition. */
  origin?: 'llm' | 'behaviour' | 'timer' | 'event' | 'routine' | 'greeting';
  /** Emotes (`sdk.chat.emote`) are rendered in italics. */
  kind?: 'text' | 'emote';
  /**
   * The turn that produced this message — the same id the `turn-started`/`turn-finished` events
   * carry. Assistant text written by the character's background code (a timer, an event handler)
   * has none, which is how a retry tells the reply it should replace from whatever ran alongside
   * it and should survive.
   */
  turnId?: string;
  /**
   * For a user message that did not come from the chat box: where it arrived from (the companion
   * phone, kind `companion`). Older transcripts may hold other kinds.
   */
  via?: MessageVia;
  /**
   * For an assistant message: where it was also delivered (the companion phone, for a self-wake
   * with `replyTo` or a `sdk.messaging` message with files), so the app need not announce it again.
   */
  sentVia?: MessageVia;
  /**
   * Buttons under an assistant message (`sdk.chat.say(text, { buttons })`). A tap in the app or on
   * the companion phone raises `message-button` with `kind: 'chat'` or `'companion'`.
   */
  buttons?: ChatButton[];
  /**
   * The button the user tapped (the first tap only: the others are gone after it). The chat shows
   * it as "✓ label", and a user line "✓ label" follows the message in the history.
   */
  tapped?: { id: string; label: string; by: 'desktop' | 'phone'; at: string };
  /**
   * A character's structured question (`sdk.ui.confirm` / `choose` / `ask`) and its answer,
   * persisted in the conversation so it stays shown after the prompt window closes.
   */
  question?: ChatQuestion;
  /**
   * A notification with action buttons (`sdk.ui.notify(..., { actions })`), kept in the
   * conversation so the question it asks stays there after the notification is gone. Its buttons
   * are in `buttons` until one is picked (anywhere: the chat, the desktop notification or the
   * phone); a tap on them raises `notify-action`, not `message-button`.
   */
  notification?: ChatNotification;
  /**
   * Pictures, sounds and short videos a character sent with a message (`sdk.messaging.notify(text,
   * { attach })` that went to the phone). The message is the notification as the chat keeps it.
   */
  attachments?: ChatAttachment[];
  /**
   * In a thread with a cast (`SessionThread.cast`): the cast member who said this (their id).
   * Unset means the character itself.
   */
  as?: string;
  /** Provider usage for the turn that produced this message. */
  usage?: { inputTokens: number; outputTokens: number };
  error?: SerializedError;
}

/**
 * A structured question asked via `sdk.ui.confirm`, `sdk.ui.choose` or `sdk.ui.ask`, stored on a
 * `ChatMessage` so it stays visible in the conversation during and after the prompt window.
 */
export interface ChatQuestion {
  promptId: string;
  kind: 'confirm' | 'choose' | 'text';
  question: string;
  /** Choices offered for `kind === 'choose'`. */
  options?: string[];
  /** `pending` while waiting for an answer; `answered` once answered; `dismissed` if closed/timed out. */
  status: 'pending' | 'answered' | 'dismissed';
  /** The user's answer when `status === 'answered'` (`boolean` for `confirm`, `string` for `choose` / `text`). */
  answer?: boolean | string;
}

/** A file sent with a message (`ChatMessage.attachments`). */
export interface ChatAttachment {
  kind: 'image' | 'audio' | 'video';
  /** The blob id a client fetches it by: `pack:<packId>/<path>` or `home:<characterRef, URI-encoded>/<path>`. */
  blob: string;
  mime: string;
  /** Bytes. */
  size: number;
  /** The file name, for display. */
  name: string;
}

/** A notification with buttons as the conversation keeps it (`ChatMessage.notification`). */
export interface ChatNotification {
  /** The id `sdk.ui.notify` returned, which its `notify-action` events carry. */
  notificationId: string;
  title: string;
  /** The text the notification showed (`content` also has the answer once there is one). */
  body: string;
  /** Every button it offered, so the card can still show them once answered. */
  actions: ChatButton[];
  /** The button the user picked; until then the message's `buttons` are live. */
  chosen?: { id: string; label: string; by: 'desktop' | 'phone' };
}

/** Markdown for `ChatMessage.content` of a notification card: its text, then the answer once picked. */
export function formatNotificationContent(n: Pick<ChatNotification, 'body' | 'chosen'>): string {
  return n.chosen ? `${n.body}\n\n> ${n.chosen.label}` : n.body;
}

/** Human-readable answer text for a settled `ChatQuestion`, or undefined while pending/dismissed. */
export function formatQuestionAnswer(q: ChatQuestion): string | undefined {
  if (q.status !== 'answered') return undefined;
  if (q.kind === 'confirm') return q.answer === true ? 'Yes' : 'No';
  return typeof q.answer === 'string' ? q.answer : '';
}

/**
 * Markdown text stored in `ChatMessage.content` for a `ChatQuestion`, so surfaces that render
 * plain Markdown (the companion phone, session previews, history summaries) show the question
 * and its outcome clearly.
 */
export function formatQuestionContent(q: ChatQuestion): string {
  if (q.status === 'pending') return q.question;
  if (q.status === 'dismissed') return `${q.question}\n\n> *Dismissed*`;
  const answer = formatQuestionAnswer(q) ?? '';
  if (answer.length === 0) return `${q.question}\n\n> *(empty)*`;
  const quoted = answer.replace(/\r\n/g, '\n').replace(/\n/g, '\n> ');
  return `${q.question}\n\n> ${quoted}`;
}

/**
 * One span of the conversation, recapped in a single pass. Segments are written once and then
 * kept verbatim, so the earliest parts of a session stop being re-worded on every compression.
 */
export interface HistorySummarySegment {
  text: string;
  /** How many messages this segment stands for. */
  messageCount: number;
}

/**
 * Rolling summary of the oldest messages of a session, written by the model in the background.
 * Every message up to and including `throughMessageId` is replaced by `text` in the prompt, so a
 * long conversation keeps its past without sending it in full.
 */
export interface HistorySummary {
  /** Prose recap of everything the summary covers: `segments` joined, and what the prompt shows. */
  text: string;
  /**
   * The spans `text` is made of, oldest first. A compression appends one; only when the whole
   * summary outgrows its budget are the older ones folded together (`HistoryService`).
   */
  segments: HistorySummarySegment[];
  /** Last message covered. When it is no longer in the transcript the summary is ignored. */
  throughMessageId: MessageId;
  /** How many messages `text` stands for. */
  messageCount: number;
  updatedAt: string;
}

/** One button under a chat message (`ChatMessage.buttons`). */
export interface ChatButton {
  id: string;
  label: string;
  /**
   * A tap opens this widget of the character at once: its phone page in the companion app (with
   * `message` posted to it), with no round trip. `message-button` still fires, with `opened`.
   * `characterRef` is the host's: whose widget it is.
   */
  open?: { widget: string; message?: Json; characterRef?: string };
}

/**
 * What makes a session a character's thread (`sdk.chat.threads`): a side conversation next to the
 * main one, with its own transcript, history summary and session state. Character state, memories
 * and the persona are shared with the main session.
 */
export interface SessionThread {
  /** The id the character chose (`threads.create({ id })`), unique per character. */
  id: string;
  title: string;
  /** A standing `<turn_note>` on every turn in the thread. */
  note?: string;
  /** The library functions the prompt lists in the thread (`<library>`); null lists everything. */
  promptLibrary?: string[] | null;
  /** Where replies in the thread go by default (`sdk.llm.wake` `replyTo`). */
  replyTo?: ReplyTarget;
  /** A short emoji or symbol shown next to the title. */
  icon?: string;
  /** Archived: hidden from the active list and receives no wakes, timers or events. */
  archived?: boolean;
  /** Muted by the user: no desktop or phone notifications for it. */
  muted?: boolean;
  /** Read only (`sdk.chat.threads.lock(id, true)`): the user cannot write here, unless it is open for now. */
  locked?: boolean;
  /** A locked thread open for the user's answer until then (ISO) … */
  openUntil?: string;
  /** … and for this many more messages from them. */
  openReplies?: number;
  /** What it is open for (the question asked), as the pack gave it. */
  openQuestion?: string;
  /**
   * A group chat: the other people who talk in this thread besides the character
   * (`threads.create({ cast })`). The character's reply is split by `name: line` prefixes into one
   * message per speaker (`ChatMessage.as`).
   */
  cast?: ThreadCastMember[];
}

/** One other speaker in a thread's group chat (`SessionThread.cast`). */
export interface ThreadCastMember {
  /** What messages name them by (`ChatMessage.as`, `say({ as })`): 1-32 letters, digits, _ . - */
  id: string;
  /** Shown above their messages and in "… is typing". */
  name: string;
  /** Their picture: a blob id (`pack:<packId>/<path>` or `home:<ref>/<path>`), as `ChatAttachment.blob`. */
  avatar?: string;
  /** Their colour, `#rrggbb` (the name, and the circle when there is no avatar). */
  color?: string;
}

/** Most members a thread's cast may have. */
export const THREAD_CAST_MAX = 12;

/** Pure: the cast member a message is from, if it names one the thread still has. */
export function castMemberOf(thread: Pick<SessionThread, 'cast'> | undefined, as: string | undefined): ThreadCastMember | undefined {
  if (!as || !thread?.cast) return undefined;
  return thread.cast.find((m) => m.id === as);
}

/** The name a message is shown and spoken under: the cast member's, or else the character's. */
export function speakerName(thread: Pick<SessionThread, 'cast'> | undefined, as: string | undefined, characterName: string): string {
  return castMemberOf(thread, as)?.name ?? (as && thread?.cast ? as : characterName);
}

/** One message of a reply split by speaker (`splitCastReply`); `as` unset is the character. */
export interface CastLine {
  as?: string;
  text: string;
}

const CAST_PREFIX_RE = /^\s*(?:\*\*|__)?([^:*_\n]{1,40}?)(?:\*\*|__)?\s*:(?:\*\*|__)?(?:\s+(.*))?$/;

function castKey(s: string): string {
  return s.normalize('NFKC').trim().toLowerCase();
}

/**
 * Pure: a reply in a thread with a cast, split into messages by speaker. A line that starts with
 * a cast member's id or name and a colon (`mika: hi`, `**Mika**: hi`) is one message from them;
 * each such line is its own message. The other lines are the character's: a line prefixed with one
 * of `self` (the character's own name and id) is one message of theirs, and unprefixed lines in a
 * row are one message together. Empty lines only separate; code blocks are never split.
 */
export function splitCastReply(text: string, cast: readonly Pick<ThreadCastMember, 'id' | 'name'>[], self: readonly string[] = []): CastLine[] {
  const who = new Map<string, string | null>();
  for (const s of self) if (s.trim()) who.set(castKey(s), null);
  for (const m of cast) {
    who.set(castKey(m.id), m.id);
    who.set(castKey(m.name), m.id);
  }
  const out: CastLine[] = [];
  let open: string[] | undefined; // the character's unprefixed lines being gathered
  const close = (): void => {
    if (!open) return;
    const t = open.join('\n').trim();
    if (t) out.push({ text: t });
    open = undefined;
  };
  let fence = false;
  for (const line of text.split('\n')) {
    const fenceLine = /^\s*(```|~~~)/.test(line);
    const m = fence || fenceLine ? null : CAST_PREFIX_RE.exec(line);
    if (fenceLine) fence = !fence;
    const speaker = m ? who.get(castKey(m[1]!)) : undefined;
    if (m && speaker !== undefined) {
      close();
      const said = (m[2] ?? '').trim();
      if (said) out.push(speaker === null ? { text: said } : { as: speaker, text: said });
      continue;
    }
    if (!open) {
      if (!line.trim()) continue;
      open = [];
    }
    open.push(line);
  }
  close();
  return out;
}

/** Pure: whether the user may not write in this thread now (locked, and not open for an answer). */
export function threadReadOnly(t: Pick<SessionThread, 'locked' | 'openUntil' | 'openReplies'> | undefined, nowMs: number): boolean {
  if (!t?.locked) return false;
  return !threadOpen(t, nowMs);
}

/** Pure: a locked thread is open for an answer now. */
export function threadOpen(t: Pick<SessionThread, 'locked' | 'openUntil' | 'openReplies'>, nowMs: number): boolean {
  if (t.openUntil === undefined && t.openReplies === undefined) return false;
  if (t.openUntil !== undefined && !(nowMs < Date.parse(t.openUntil))) return false;
  return t.openReplies === undefined || t.openReplies > 0;
}

/** Most active (not archived) threads one character may have. */
export const THREADS_MAX_ACTIVE = 8;

export interface Session {
  id: SessionId;
  characterRef: CharacterRef;
  title: string;
  /** Set on a thread: the character's main session. */
  parentId?: SessionId;
  /** Set on a thread (see `SessionThread`). */
  thread?: SessionThread;
  createdAt: string;
  updatedAt: string;
  /** Optional user-written scenario prepended to the prompt. */
  scenario?: string;
  /** Provider/model override for this session. */
  providerId?: string;
  model?: string;
  messageCount: number;
  lastMessagePreview?: string;
}

/** Content prefix of the `role: 'system'` message a `sdk.llm.wake` self-wake appends to the transcript. The chat view hides these. */
export const SELF_WAKE_PREFIX = '[self-wake] ';

export interface CreateSessionInput {
  characterRef: CharacterRef;
  title?: string;
  /** Create a thread under this main session (with `thread`); see `ThreadService`. */
  parentId?: SessionId;
  thread?: SessionThread;
  scenario?: string;
  providerId?: string;
  model?: string;
}

/**
 * A message the user has sent that no turn has taken yet, because the character was still
 * answering when it arrived. It is held by the engine, not in the transcript: it becomes a real
 * `ChatMessage` only once the turn that delivers it starts, and until then the user may take it
 * back (`IpcApi.chat.unqueue`).
 */
export interface QueuedMessage {
  id: string;
  sessionId: SessionId;
  text: string;
  queuedAt: string;
  /** See `ChatMessage.via`. */
  via?: MessageVia;
}

/** Where a user message came in from, when it was not typed into the app (`ChatMessage.via`). */
export interface MessageVia {
  /** Where it came from: `companion` (the paired phone). Kept a string so older transcripts still load. */
  kind: string;
  /** The device's name. */
  channel: string;
  /** Photos that came with it, saved in the character's home folder (paths relative to it, e.g. `companion/….jpg`). */
  photos?: string[];
  /** A voice message that came with it (a companion phone's), saved in the character's home folder (relative path, e.g. `companion/….m4a`). */
  voice?: string;
  /** The sender's own id for this message (a companion phone's `clientMessageId`), echoed back when it is synced. */
  ref?: string;
}

/**
 * Streaming events emitted by the engine while a turn is in progress.
 * Delivered to the renderer over IPC and consumed by tests.
 */
export type ChatEvent =
  | { type: 'turn-started'; sessionId: SessionId; turnId: string }
  /**
   * Who is writing now in a running turn of a thread with a cast: a cast member's id, or null for
   * the character (who it is until the first of these in a turn).
   */
  | { type: 'typing'; sessionId: SessionId; turnId: string; as: string | null }
  /** A thread was created or changed (title, note, archived, muted); `session` is the new record. */
  | { type: 'session-updated'; sessionId: SessionId; session: Session }
  /** A thread was deleted (with its messages). */
  | { type: 'session-removed'; sessionId: SessionId }
  | { type: 'message-added'; sessionId: SessionId; message: ChatMessage }
  | { type: 'text-delta'; sessionId: SessionId; messageId: MessageId; delta: string }
  | { type: 'message-updated'; sessionId: SessionId; message: ChatMessage }
  /** One message was deleted from the history. */
  | { type: 'message-removed'; sessionId: SessionId; messageId: MessageId }
  /** Every message of the session was deleted (the session itself stays). */
  | { type: 'messages-cleared'; sessionId: SessionId }
  /** The session's scratch state, timers, event subscriptions, history summary and status were reset (messages stay). */
  | { type: 'session-reset'; sessionId: SessionId }
  /** What the user has queued for this session, whenever it changes (`QueuedMessage`); the whole list, oldest first. */
  | { type: 'queue-changed'; sessionId: SessionId; queued: QueuedMessage[] }
  | { type: 'action-started'; sessionId: SessionId; messageId: MessageId; action: ActionRecord }
  | { type: 'action-finished'; sessionId: SessionId; messageId: MessageId; action: ActionRecord }
  | { type: 'status'; sessionId: SessionId; text: string | null }
  | { type: 'memory-added'; sessionId: SessionId; memory: MemoryEntry }
  | { type: 'mood-changed'; sessionId: SessionId; mood: MoodState }
  | { type: 'routine-changed'; sessionId: SessionId; routine: RoutineStatus }
  | { type: 'event-fired'; sessionId: SessionId; subscriptionId: string; event: string }
  | { type: 'turn-finished'; sessionId: SessionId; turnId: string }
  /** A provider call and its outcome; only emitted while `settings.debug.showModelTraffic` is on. */
  | { type: 'model-exchange'; sessionId: SessionId; exchange: ModelExchange }
  | { type: 'error'; sessionId: SessionId; error: SerializedError };

/**
 * What happens when a timer fires:
 * - `wake`: run the `onTimer` behaviour if the character has one, else wake the LLM with `payload`.
 * - `code`: execute `code` (a stored action body) in the sandbox with `input` available; no LLM call unless the code asks for one.
 * - `prompt`: wake the LLM with `prompt` as a self-authored system message (from `sdk.llm.wake`).
 */
export type TimerKind = 'wake' | 'code' | 'prompt';

export interface ScheduledTimer {
  id: string;
  sessionId: SessionId;
  characterRef: CharacterRef;
  kind: TimerKind;
  fireAt: string;
  payload: unknown;
  createdAt: string;
  /** Optional human label supplied by the character. */
  label?: string;
  /** `code` timers: TypeScript action body to run. */
  code?: string;
  /** `code` timers: value exposed to the code as `input`. */
  input?: unknown;
  /** `prompt` timers: the self-authored prompt. */
  prompt?: string;
  /** `prompt` timers: `high` skips the consecutive self-wake limit (`sdk.llm.wake` `priority`). */
  priority?: 'high';
  /** Repeat after firing. `remaining` counts down; undefined = unlimited. */
  repeat?: { everyMs: number; remaining?: number };
  /** How many times it has fired so far. */
  runs?: number;
  /**
   * What to do with firings that were missed while the app was not running (or the machine slept):
   * `once` (default) fires once, `all` fires once per missed firing (capped), `skip` drops them and
   * waits for the next scheduled one. A one-shot timer has one firing to miss.
   */
  catchUp?: TimerCatchUp;
  /**
   * `prompt` timers: where the turn's reply goes (`sdk.llm.wake` `replyTo`). Undefined = the chat.
   */
  replyTo?: ReplyTarget;
  /**
   * Set on the copy handed to the fire handler (never stored) when it fires more than a minute
   * after it was due: when it should have fired, and how many firings were missed in all.
   */
  late?: { scheduledAt: string; missed: number };
}

export type TimerCatchUp = 'once' | 'all' | 'skip';

/**
 * Where a turn's spoken reply is delivered: `chat` (the app, the default), `messaging` (also sent to
 * the user's paired phone), or `auto` (the phone, only when the user cannot see the chat).
 */
export type ReplyTarget = 'chat' | 'messaging' | 'auto';

export interface AuditEntry {
  id: string;
  at: string;
  sessionId: SessionId;
  characterRef: CharacterRef;
  module: string;
  method: string;
  args: unknown[];
  outcome: 'allowed' | 'denied' | 'failed';
  error?: SerializedError;
  durationMs?: number;
}
