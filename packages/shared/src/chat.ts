import type { ActionRecord } from './action.js';
import type { SerializedError } from './errors.js';
import type { CharacterRef, MessageId, SessionId } from './ids.js';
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
   * For a user message that did not come from the chat box: the messaging channel it arrived on
   * (a reply from the user's phone in a character's own Telegram thread). The reply to it goes
   * back there too.
   */
  via?: MessageVia;
  /**
   * For an assistant message: the messaging channel it was also delivered to (a self-wake with
   * `replyTo`, or the answer to a message from the phone), so the app need not announce it again.
   */
  sentVia?: MessageVia;
  /** Provider usage for the turn that produced this message. */
  usage?: { inputTokens: number; outputTokens: number };
  error?: SerializedError;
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

export interface Session {
  id: SessionId;
  characterRef: CharacterRef;
  title: string;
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
  /** The messaging channel's kind, e.g. `telegram`. */
  kind: string;
  /** The messaging channel's name in Settings → Integrations. */
  channel: string;
  /** Photos that came with it, saved in the character's home folder (paths relative to it, e.g. `telegram/….jpg`). */
  photos?: string[];
  /** The sender's own id for this message (a companion phone's `clientMessageId`), echoed back when it is synced. */
  ref?: string;
}

/**
 * Streaming events emitted by the engine while a turn is in progress.
 * Delivered to the renderer over IPC and consumed by tests.
 */
export type ChatEvent =
  | { type: 'turn-started'; sessionId: SessionId; turnId: string }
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
 * the character's own messaging thread, like the answer to a message from the phone), or `auto`
 * (the host picks the thread when the user cannot see the chat).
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
