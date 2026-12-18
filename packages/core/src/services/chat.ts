import type { CapabilityRegistry } from '@rp/sdk';
import { randomUUID } from 'node:crypto';
import type { ChatMessage, LlmProvider, MessageVia, ProviderConfig, QueuedMessage, ReplyTarget, ScheduledTimer, Session, Storage } from '@rp/shared';
import { RpError, capOf, castMemberOf, parseCharacterRef, serializeError } from '@rp/shared';
import type { ActionLoop } from '../action-loop.js';
import type { MemoryService } from './memory.js';
import type { BehaviourRunner } from '../behaviours.js';
import { ESTIMATED_SYSTEM_TOKENS, MIN_TRANSCRIPT_BUDGET, PromptBuilder, SELF_WAKE_PREFIX } from '../prompt.js';
import type { AuditService } from './audit.js';
import type { HistoryService } from './history.js';
import type { HushService } from './hush.js';
import type { PackService } from './packs.js';
import { promptSelection, selectionOptions } from './permissions.js';
import type { PermissionService } from './permissions.js';
import type { SessionService } from './sessions.js';
import type { ProviderFactory, SettingsService } from './settings.js';
import type { TimerService } from './timers.js';
import type { Clock, EngineEmitter, Logger } from '../types.js';
import { INSTALL_SESSION_PREFIX } from '../types.js';
import { KeyedQueue } from '../keyed-queue.js';
import { characterScope } from '../handlers/state.js';
import { providerLabel } from './exchanges.js';
import { LIB_STATE_KEY } from './library.js';
import type { LibraryService } from './library.js';
import { acceptsWakes, threadIdOf, type ThreadService } from './threads.js';

export interface ChatServiceOptions {
  storage: Pick<Storage, 'state'>;
  packs: PackService;
  sessions: SessionService;
  settings: SettingsService;
  permissions: PermissionService;
  timers: TimerService;
  behaviours: BehaviourRunner;
  actionLoop: ActionLoop;
  providerFactory: ProviderFactory;
  registry: CapabilityRegistry;
  emitter: EngineEmitter;
  now: Clock;
  logger: Logger;
  /** Read-only threads (`sdk.chat.threads.lock`): refuses the user's messages there, counts answers. */
  threads?: Pick<ThreadService, 'admitUserMessage'>;
  promptBuilder?: PromptBuilder;
  locale?: string;
  /** When present, memories are injected into the prompt and consolidated every `settings.memory.consolidateEveryTurns` turns. */
  memories?: MemoryService;
  /** When present, old messages are replaced by a rolling summary written in the background. */
  history?: HistoryService;
  /** Used for `timers.run` entries of code timers and `llm.wake` denials. */
  audit?: Pick<AuditService, 'record'>;
  /** Host presence sampler (Phase 2); the senses line is added when the pack has `presence`. */
  senses?: Pick<import('../types.js').SensesProvider, 'snapshot'>;
  mood?: Pick<import('./mood.js').MoodService, 'get'>;
  routine?: Pick<import('./routine.js').RoutineService, 'status'>;
  /** The character's function library: its prelude goes into every action, its listing into the prompt. */
  library?: Pick<LibraryService, 'preludeFor' | 'functions'>;
  /** The host's messaging side: where a self-wake's reply goes when it asked for `replyTo` other than the chat. */
  replies?: ReplyChannel;
  /** The quiet window after Stop (`safe-stop`): wakes are paused, one high-priority wake per character allowed. */
  hush?: Pick<HushService, 'allowWake' | 'state'>;
}

/**
 * What the chat needs from the host to send a turn's reply to the character's own messaging thread
 * (`sdk.llm.wake(prompt, { replyTo })`), as answers to messages from the phone already are.
 */
export interface ReplyChannel {
  /**
   * The character's own messaging thread, or undefined when it has none (the reply then stays in
   * the chat). `threadId` names one of the character's chat threads (`sdk.chat.threads`); null or
   * absent is its main conversation.
   */
  channelFor(characterRef: string, threadId?: string | null): Promise<MessageVia | undefined>;
  /**
   * Whether the user can see the chat right now, for `replyTo: "auto"`; null when the host cannot
   * tell. Given the session, a host with several screens (the phone companion) answers for that
   * session's chat on any of them.
   */
  chatVisible(session?: { sessionId: string; characterRef: string }): Promise<boolean | null> | boolean | null;
  /**
   * Send the reply's messages to the thread, in order; resolves whether they were accepted. `via`
   * is the channel `channelFor` named for this turn.
   */
  deliver(characterRef: string, texts: string[], via?: MessageVia, threadId?: string | null): Promise<boolean>;
}

/** What one turn carries besides the transcript: notes from `onUserMessage` and where its reply goes. */
export interface TurnExtras {
  /** Short system-side notes for this turn only (`onUserMessage` returning `{ turnNote }`). */
  turnNotes?: string[];
  /** Library functions to list for this turn only (`onUserMessage` returning `{ promptLibrary }`). */
  promptLibrary?: string[] | null;
  replyTo?: ReplyTarget;
}

/** Longest `turnNote` kept; the rest is cut off. */
export const TURN_NOTE_MAX = 1000;
/** Session-state key of the prompt library chosen with `sdk.llm.setPromptLibrary(names, { scope: "session" })`. */
export const PROMPT_LIBRARY_KEY = 'prompt.library';

export type SelfWakeSource = 'immediate' | 'timer' | 'wake-timer';
/**
 * `high`: the wake reacts to something that happened (a guard attempt, a breach), not to the
 * character's own chain of turns, so it skips the consecutive limit. It still counts towards,
 * and is bounded by, the per-hour limit.
 */
export type WakePriority = 'normal' | 'high';

/** What is left of a session's self-wake allowance (`sdk.llm.wakeBudget`). `null` limit = unlimited. */
export interface WakeBudget {
  perHour: { limit: number | null; used: number; remaining: number | null };
  consecutive: { limit: number | null; used: number; remaining: number | null };
}

/**
 * A queued message plus the `send` call waiting on it. The call resolves when the turn that
 * delivered the message has finished, so `await send(...)` still means "said and answered" —
 * and resolves without a reply when the user takes the message back instead.
 */
interface PendingMessage extends QueuedMessage {
  settle: { resolve: () => void; reject: (err: unknown) => void };
}

const AUTONOMY_TIMESTAMPS_KEY = 'autonomy.wakeTimestamps';
const AUTONOMY_CONSECUTIVE_KEY = 'autonomy.consecutive';
const HOUR_MS = 60 * 60 * 1000;
/** How many of the latest messages the memory ranker matches against (`memoryFocus`). */
const MEMORY_FOCUS_MESSAGES = 6;

/**
 * Serialises turns per session, runs behaviours around the LLM turn, handles timer wake-ups.
 *
 * What the user types is never refused for being early: a message that arrives while the
 * character is answering is held in `pending` and delivered by the next turn, along with
 * everything else that arrived meanwhile — one reply to the whole batch, rather than one reply
 * per message chasing the last. The app shows that queue (`queue-changed`) and can take a
 * message back out of it (`unqueue`) for as long as no turn has started on it.
 *
 * Two queues, deliberately separate. `turns` is the session's conversation: the user's messages,
 * self-wakes, the LLM turns they run, and the edits (retry, reset, clear) that must not race with
 * one. `background` is the character's own code — a `code` timer, an `onTimer` behaviour — keyed by
 * what triggered it, so a repeating timer never overlaps itself but nothing it does holds up a
 * reply. Event handlers already worked this way (`EventService.fire`); timers now match them.
 *
 * The tradeoff is the one the event handlers already accepted: a background run and a turn can
 * interleave their writes, so a read-modify-write split across the two — `sdk.state.get` in one and
 * `sdk.state.set` in the other — can lose an update. A single call is safe (`FileStorage` holds one
 * mutable map per scope and serialises the writes to its file); a pair of them is not, and nothing
 * on the host side can make it so. Character code that needs the pair to be atomic needs an atomic
 * primitive in the SDK, which this does not add.
 */
export class ChatService {
  private readonly turns = new KeyedQueue();
  private readonly background = new KeyedQueue();
  /** Messages the user has sent that no turn has taken yet, per session, oldest first. */
  private readonly pending = new Map<string, PendingMessage[]>();
  /** Sessions whose next drain is on the turn queue but has not taken its batch yet. */
  private readonly drains = new Set<string>();
  /** The in-flight LLM turn of a session: what Stop aborts and what `isRunning` reports. */
  private readonly controllers = new Map<string, AbortController>();
  /** In-flight background runs, keyed like `background`, so shutdown can cut them short. */
  private readonly backgroundControllers = new Map<string, AbortController>();
  private readonly providers = new Map<string, LlmProvider>();
  private readonly promptBuilder: PromptBuilder;
  private readonly turnCounts = new Map<string, number>();
  private readonly pendingWakes = new Map<string, string>();
  /** Sessions whose pending immediate wake includes a high-priority prompt (the joined wake inherits it). */
  private readonly pendingHighWakes = new Set<string>();
  /** Where the pending immediate wake of a session replies, when not the chat. */
  private readonly pendingWakeReplyTo = new Map<string, ReplyTarget>();
  /** A prompt library chosen for the next turn only (`setPromptLibrary(..., { scope: "turn" })`); `null` lists everything. */
  private readonly nextTurnLibrary = new Map<string, string[] | null>();
  /** What the last prompt of a session actually measured, for the background jobs after the turn. */
  private readonly lastPrompt = new Map<string, { transcriptBudgetTokens: number; droppedMessages: number }>();

  constructor(private readonly o: ChatServiceOptions) {
    this.promptBuilder = o.promptBuilder ?? new PromptBuilder();
  }

  /**
   * Take a message from the user: queue it, then persist it, run `onUserMessage` and an LLM turn.
   * On an idle session that happens straight away; while a reply is in flight the message waits
   * for it and is delivered by the next turn, together with anything else queued behind it.
   * Resolves when the turn that delivered it has finished. `opts.via` marks a message that came in
   * from a messaging channel rather than the chat box (`ChatMessage.via`).
   */
  async send(sessionId: string, text: string, opts: { via?: MessageVia } = {}): Promise<void> {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new RpError('INVALID_ARGUMENT', 'Message text must be a non-empty string');
    }
    const session = await this.o.sessions.require(sessionId);
    this.requireCharacter(session); // fail fast (NOT_FOUND) before queueing
    await this.o.threads?.admitUserMessage(session);
    return new Promise<void>((resolve, reject) => {
      const pending = this.pending.get(sessionId) ?? [];
      const queued: PendingMessage = { id: randomUUID(), sessionId, text, queuedAt: this.o.now().toISOString(), settle: { resolve, reject } };
      if (opts.via) queued.via = { kind: opts.via.kind, channel: opts.via.channel, ...(opts.via.photos?.length ? { photos: [...opts.via.photos] } : {}), ...(opts.via.voice ? { voice: opts.via.voice } : {}), ...(opts.via.ref ? { ref: opts.via.ref } : {}) };
      pending.push(queued);
      this.pending.set(sessionId, pending);
      this.emitQueue(sessionId);
      // One drain per batch. While it is still waiting its turn it collects the messages that
      // arrive after it, which is what makes them one reply; the first `send` after it has taken
      // its batch queues a fresh drain behind the turn it is running.
      if (this.drains.has(sessionId)) return;
      this.drains.add(sessionId);
      // `drain` reports a failure to the senders whose messages it took, and never rejects.
      void this.enqueue(sessionId, () => this.drain(sessionId));
    });
  }

  /**
   * Deliver everything queued for the session as one exchange: each message is persisted and put
   * through `onUserMessage` in the order it was sent, then a single turn answers them all. The
   * reply is skipped only when *every* message asked for it (`{ skipLlm: true }`), so a pack that
   * scripts some replies itself does not silence the rest of the batch.
   */
  private async drain(sessionId: string): Promise<void> {
    const batch = this.take(sessionId);
    if (batch.length === 0) return; // everything in it was taken back while it waited
    try {
      let skip = true;
      const extras: TurnExtras = {};
      for (const message of batch) {
        await this.o.sessions.addMessage({ sessionId, role: 'user', content: message.text, ...(message.via ? { via: message.via } : {}) });
        await this.o.storage.state.set(`session:${sessionId}`, AUTONOMY_CONSECUTIVE_KEY, 0); // a user message resets the consecutive limit
        const current = await this.o.sessions.require(sessionId);
        const threadId = threadIdOf(current);
        const hook = await this.runBehaviour(current, 'onUserMessage', message.via ? { text: message.text, threadId, source: { ...message.via, ...(message.via.photos ? { photos: [...message.via.photos] } : {}) } } : { text: message.text, threadId });
        const returned = hook?.ok === true ? hook.returnValue : undefined;
        if (!isSkipLlm(returned)) skip = false;
        mergeTurnExtras(extras, returned);
      }
      if (!skip) {
        await this.runLlmTurn(await this.o.sessions.require(sessionId), 'llm', extras);
        await this.afterTurn(sessionId);
      }
    } catch (err) {
      for (const message of batch) message.settle.reject(err);
      return;
    }
    for (const message of batch) message.settle.resolve();
  }

  /**
   * One exchange of a live voice call (`sdk.voice.call`). What the user said on the call is kept
   * as a user message (`via` says it came from the call, like a phone's voice message) and is
   * answered by a normal turn, with `turnNotes` for this turn only; `onUserMessage` does not run,
   * the call's own notes steer it. Queued behind any running turn. Resolves with what the
   * character said (its words, without emotes, questions or cards; may be empty). `signal`
   * cancels the turn (the user talked over it); what it already said stays in the conversation.
   */
  async callTurn(sessionId: string, text: string, opts: { via: MessageVia; turnNotes?: string[]; signal?: AbortSignal }): Promise<string> {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new RpError('INVALID_ARGUMENT', 'Message text must be a non-empty string');
    }
    const session = await this.o.sessions.require(sessionId);
    this.requireCharacter(session);
    return this.enqueue(sessionId, async () => {
      if (opts.signal?.aborted) return '';
      await this.o.sessions.addMessage({ sessionId, role: 'user', content: text.trim(), via: { kind: opts.via.kind, channel: opts.via.channel } });
      await this.o.storage.state.set(`session:${sessionId}`, AUTONOMY_CONSECUTIVE_KEY, 0);
      if (opts.signal?.aborted) return '';
      const cancel = (): void => this.controllers.get(sessionId)?.abort();
      opts.signal?.addEventListener('abort', cancel, { once: true });
      try {
        const notes = (opts.turnNotes ?? []).filter((n) => n.trim().length > 0).map((n) => n.trim().slice(0, TURN_NOTE_MAX));
        const reply = await this.runLlmTurn(await this.o.sessions.require(sessionId), 'llm', notes.length > 0 ? { turnNotes: notes } : {});
        await this.afterTurn(sessionId);
        if (opts.signal?.aborted || reply.turnId === undefined) return '';
        const said = (await this.o.sessions.messages(sessionId)).filter(
          (m) => m.role === 'assistant' && m.turnId === reply.turnId && !m.error && m.kind !== 'emote' && !m.question && !m.notification && m.content.trim().length > 0,
        );
        return said.map((m) => m.content.trim()).join(' ');
      } finally {
        opts.signal?.removeEventListener('abort', cancel);
      }
    });
  }

  /**
   * A line the character said on a live voice call without a turn (the call's opening), kept in
   * the conversation so its next turns know it was said. Queued like a turn.
   */
  async callLine(sessionId: string, text: string): Promise<void> {
    if (typeof text !== 'string' || text.trim().length === 0) return;
    await this.o.sessions.require(sessionId);
    await this.enqueue(sessionId, async () => {
      await this.o.sessions.addMessage({ sessionId, role: 'assistant', content: text.trim() });
    });
  }

  /** Take the session's whole queue; the next `send` starts a new batch behind this one. */
  private take(sessionId: string): PendingMessage[] {
    const batch = this.pending.get(sessionId) ?? [];
    this.pending.delete(sessionId);
    this.drains.delete(sessionId);
    if (batch.length > 0) this.emitQueue(sessionId);
    return batch;
  }

  /** What the user has queued for this session and no turn has taken yet, oldest first. */
  queued(sessionId: string): QueuedMessage[] {
    return (this.pending.get(sessionId) ?? []).map(({ id, sessionId: session, text, queuedAt, via }) => ({ id, sessionId: session, text, queuedAt, ...(via ? { via } : {}) }));
  }

  /**
   * Take a queued message back before any turn has started on it. The `send` waiting on it
   * resolves rather than failing: the user asked for this, so there is nothing to report.
   * Returns `false` when the message is no longer queued — the turn already took it.
   */
  async unqueue(sessionId: string, messageId: string): Promise<boolean> {
    const pending = this.pending.get(sessionId);
    const at = pending?.findIndex((m) => m.id === messageId) ?? -1;
    if (!pending || at < 0) return false;
    const [dropped] = pending.splice(at, 1);
    if (pending.length === 0) this.pending.delete(sessionId);
    dropped?.settle.resolve();
    this.emitQueue(sessionId);
    return true;
  }

  /**
   * Drop the session's queue without delivering it — the conversation it was meant for is gone
   * (cleared or deleted), so the words have nowhere to land. The waiting `send` calls resolve.
   */
  dropQueue(sessionId: string): void {
    const pending = this.pending.get(sessionId);
    if (!pending) return;
    this.pending.delete(sessionId);
    for (const message of pending) message.settle.resolve();
    this.emitQueue(sessionId);
  }

  private emitQueue(sessionId: string): void {
    this.o.emitter.emit('chat', { type: 'queue-changed', sessionId, queued: this.queued(sessionId) });
  }

  /**
   * Re-generate the character's last reply: drop the assistant messages the last turn produced
   * and run the turn again over the history that produced them. Nothing the user typed is
   * re-sent and nothing before the reply is touched, so a retried timer or event turn is still
   * answering the same `[self-wake]` note. With no reply to drop (the turn errored, or was
   * aborted before it said anything) it simply runs the turn again.
   *
   * What the discarded reply already did — media it opened, memories it wrote, timers it set —
   * is not undone: a retry is about the words, not about rewinding the machine.
   */
  async retry(sessionId: string): Promise<void> {
    const session = await this.o.sessions.require(sessionId);
    this.requireCharacter(session); // fail fast (NOT_FOUND) before queueing
    await this.abort(sessionId);
    await this.enqueue(sessionId, async () => {
      const transcript = await this.o.sessions.messages(sessionId);
      const discard = trailingReply(transcript);
      if (discard.length === transcript.length) {
        throw new RpError('INVALID_ARGUMENT', 'There is nothing to reply to yet', { sessionId });
      }
      for (const message of discard) await this.o.sessions.removeMessage(sessionId, message.id);
      const fresh = await this.o.sessions.require(sessionId);
      await this.runLlmTurn(fresh, 'llm');
      await this.afterTurn(sessionId);
    });
  }

  /**
   * Whether a turn is in flight for this session. The app's `allowStopGeneration` restriction
   * reads it to tell a plain retry or reset from one that would cut a reply short.
   */
  isRunning(sessionId: string): boolean {
    return this.controllers.has(sessionId);
  }

  /** Abort the running turn of a session (provider request and sandbox run). */
  async abort(sessionId: string): Promise<void> {
    this.controllers.get(sessionId)?.abort();
  }

  /** Delete one message; a running or queued turn is aborted first so it cannot resurrect it. */
  async removeMessage(sessionId: string, messageId: string): Promise<void> {
    await this.abort(sessionId);
    await this.runExclusive(sessionId, () => this.o.sessions.removeMessage(sessionId, messageId));
  }

  /** Reset the session's runtime state (see `SessionService.resetState`); a running turn is aborted first. */
  async resetState(sessionId: string): Promise<void> {
    await this.abort(sessionId);
    await this.runExclusive(sessionId, () => this.o.sessions.resetState(sessionId));
  }

  /**
   * Clear the whole history of a session; a running or queued turn is aborted first, and what the
   * user had queued is dropped — a message waiting to be said belongs to the conversation being
   * thrown away, not to the empty one left behind.
   */
  async clearMessages(sessionId: string): Promise<void> {
    await this.abort(sessionId);
    this.dropQueue(sessionId);
    await this.runExclusive(sessionId, async () => {
      await this.o.sessions.clearMessages(sessionId);
      // The summary describes messages that no longer exist, and so do the prompt's measurements.
      await this.o.history?.clear(sessionId);
      this.lastPrompt.delete(sessionId);
    });
  }

  /**
   * Run `task` serialised with the session's turns. Only the Sandbox tab uses this now: the user is
   * sitting in front of that run, so it is meant to have the session to itself. The character's own
   * background code (`code` timers, `onTimer`, event handlers) runs off the turn queue instead.
   */
  runExclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const result = this.enqueue(sessionId, task);
    void result.then(() => this.flushImmediateWake(sessionId), () => this.flushImmediateWake(sessionId));
    return result;
  }

  /**
   * `true` while a turn is running or queued for the session. Background code (timers, event
   * handlers) is deliberately not counted: it does not stop the character from being spoken to.
   */
  isBusy(sessionId: string): boolean {
    return this.turns.has(sessionId);
  }

  /**
   * Wait for everything queued on the session to finish — its turns and the background runs
   * they may have started. A background run can queue a turn (an immediate self-wake) and a turn
   * can start a background run, so this keeps draining until both are quiet.
   */
  async idle(sessionId?: string): Promise<void> {
    for (let pass = 0; pass < 100; pass++) {
      await this.turns.idle(sessionId);
      await this.backgroundIdle(sessionId);
      const turnsQuiet = sessionId === undefined ? this.turns.size === 0 : !this.turns.has(sessionId);
      if (turnsQuiet && this.backgroundKeys(sessionId).length === 0) return;
    }
  }

  /** Background keys are `<sessionId>\0<what triggered the run>`, so they can be drained per session. */
  private backgroundKeys(sessionId?: string): string[] {
    const keys = this.background.keys();
    return sessionId === undefined ? keys : keys.filter((key) => key.startsWith(`${sessionId}\u0000`));
  }

  private async backgroundIdle(sessionId?: string): Promise<void> {
    await Promise.all(this.backgroundKeys(sessionId).map((key) => this.background.idle(key)));
  }

  /**
   * Queue a self-wake that runs right after the current turn finishes (or immediately when the
   * session is idle). A second call before it runs joins the prompts with a newline.
   */
  queueImmediateWake(sessionId: string, prompt: string, priority: WakePriority = 'normal', replyTo?: ReplyTarget): void {
    const existing = this.pendingWakes.get(sessionId);
    this.pendingWakes.set(sessionId, existing ? `${existing}\n${prompt}` : prompt);
    if (priority === 'high') this.pendingHighWakes.add(sessionId);
    // Joined wakes are one turn with one reply: the most phone-ward target asked for wins.
    const target = strongerReplyTarget(this.pendingWakeReplyTo.get(sessionId), replyTo);
    if (target) this.pendingWakeReplyTo.set(sessionId, target);
    if (!this.isBusy(sessionId)) this.flushImmediateWake(sessionId);
  }

  /** Move the pending immediate wake (if any) onto the session queue. */
  private flushImmediateWake(sessionId: string): void {
    const prompt = this.pendingWakes.get(sessionId);
    if (prompt === undefined) return;
    this.pendingWakes.delete(sessionId);
    const priority: WakePriority = this.pendingHighWakes.delete(sessionId) ? 'high' : 'normal';
    const replyTo = this.pendingWakeReplyTo.get(sessionId);
    this.pendingWakeReplyTo.delete(sessionId);
    void this.selfWake(sessionId, prompt, 'immediate', priority, replyTo).catch((err) => this.o.logger.warn('[chat] immediate self-wake failed', err));
  }

  /**
   * Wake the character with a prompt from its past self: appends a `[self-wake]` system message and
   * runs a normal turn, queued behind any running turn. Subject to the autonomy limits; a dropped
   * wake is audited (`llm.wake` denied) and announced through a `status` event. Resolves `true` when it ran.
   */
  async selfWake(sessionId: string, prompt: string, source: SelfWakeSource = 'immediate', priority: WakePriority = 'normal', replyTo?: ReplyTarget): Promise<boolean> {
    const session = await this.o.sessions.get(sessionId);
    if (!session) return false;
    const { packId } = parseCharacterRef(session.characterRef);
    if (!this.o.packs.tryGetLoaded(packId)) return false;
    if (!acceptsWakes(session)) {
      this.o.logger.info(`[chat] self-wake dropped: thread "${session.thread?.id}" is archived`);
      return false;
    }
    return this.enqueue(sessionId, async () => {
      const fresh = await this.o.sessions.require(sessionId);
      if (!acceptsWakes(fresh)) return false;
      if (!(await this.consumeSelfWake(fresh, source, prompt, priority))) return false;
      await this.o.sessions.addMessage({ sessionId, role: 'system', content: `${SELF_WAKE_PREFIX}${prompt}`, origin: 'timer' });
      await this.runLlmTurn(await this.o.sessions.require(sessionId), 'timer', replyTo ? { replyTo } : {});
      await this.afterTurn(sessionId);
      return true;
    });
  }

  /** The session's self-wakes in the last hour and its consecutive count, as stored. */
  private async wakeUsage(sessionId: string): Promise<{ stamps: string[]; consecutive: number }> {
    const scope = `session:${sessionId}`;
    const nowMs = this.o.now().getTime();
    const rawStamps = await this.o.storage.state.get(scope, AUTONOMY_TIMESTAMPS_KEY);
    const stamps = (Array.isArray(rawStamps) ? rawStamps : []).filter((s): s is string => typeof s === 'string' && nowMs - Date.parse(s) < HOUR_MS);
    const rawConsecutive = await this.o.storage.state.get(scope, AUTONOMY_CONSECUTIVE_KEY);
    return { stamps, consecutive: typeof rawConsecutive === 'number' ? rawConsecutive : 0 };
  }

  /** What is left of the session's self-wake allowance right now (`sdk.llm.wakeBudget`). */
  async wakeBudget(sessionId: string): Promise<WakeBudget> {
    const { autonomy } = await this.o.settings.get();
    const { stamps, consecutive } = await this.wakeUsage(sessionId);
    const part = (limit: number, used: number): WakeBudget['perHour'] => {
      const cap = capOf(limit);
      return Number.isFinite(cap) ? { limit: cap, used, remaining: Math.max(0, cap - used) } : { limit: null, used, remaining: null };
    };
    return { perHour: part(autonomy.maxSelfWakesPerHour, stamps.length), consecutive: part(autonomy.maxConsecutiveSelfWakes, consecutive) };
  }

  /** Apply the per-hour and consecutive self-wake limits; records the wake when allowed. */
  private async consumeSelfWake(session: Session, source: SelfWakeSource, prompt: string, priority: WakePriority = 'normal'): Promise<boolean> {
    const { autonomy } = await this.o.settings.get();
    const scope = `session:${session.id}`;
    const { stamps, consecutive } = await this.wakeUsage(session.id);
    let reason =
      stamps.length >= capOf(autonomy.maxSelfWakesPerHour)
        ? `per-hour limit (${autonomy.maxSelfWakesPerHour}) reached`
        : priority !== 'high' && consecutive >= capOf(autonomy.maxConsecutiveSelfWakes)
          ? `consecutive limit (${autonomy.maxConsecutiveSelfWakes}) reached`
          : undefined;
    // Checked after the limits, so a wake those drop does not use up the one high wake of a hush.
    const hushed = reason === undefined && this.o.hush !== undefined && !this.o.hush.allowWake(session.characterRef, priority);
    if (hushed) {
      const until = this.o.hush!.state()?.until;
      reason = `paused after Stop (safe-stop)${until ? ` until ${until}` : ''}`;
    }
    if (reason) {
      this.o.logger.warn(`[chat] self-wake dropped in session ${session.id}: ${reason}`);
      await this.o.audit?.record({
        sessionId: session.id,
        characterRef: session.characterRef,
        module: 'llm',
        method: 'wake',
        args: [prompt, { source, ...(priority === 'high' ? { priority } : {}) }],
        outcome: 'denied',
        error: { code: 'PERMISSION_DENIED', message: `Self-wake dropped: ${reason}` },
      });
      this.o.emitter.emit('chat', { type: 'status', sessionId: session.id, text: hushed ? 'paused: quiet after Stop' : 'paused: autonomy limit reached' });
      return false;
    }
    stamps.push(this.o.now().toISOString());
    await this.o.storage.state.set(scope, AUTONOMY_TIMESTAMPS_KEY, stamps);
    await this.o.storage.state.set(scope, AUTONOMY_CONSECUTIVE_KEY, consecutive + 1);
    return true;
  }

  /** Timer fired: dispatch by kind (`wake` → onTimer behaviour or LLM turn; `code` → run the code; `prompt` → self-wake). */
  async handleTimer(timer: ScheduledTimer): Promise<void | 'defer'> {
    if (timer.sessionId.startsWith(INSTALL_SESSION_PREFIX)) return this.handleInstallTimer(timer);
    const session = await this.o.sessions.get(timer.sessionId);
    if (!session) {
      this.o.logger.info(`[chat] timer ${timer.id} dropped: session ${timer.sessionId} no longer exists`);
      return;
    }
    if (session.characterRef !== timer.characterRef) {
      this.o.logger.warn(`[chat] timer ${timer.id} dropped: character mismatch`);
      return;
    }
    if (!acceptsWakes(session)) {
      this.o.logger.info(`[chat] timer ${timer.id} dropped: thread "${session.thread?.id}" is archived`);
      return;
    }
    const { packId } = parseCharacterRef(session.characterRef);
    // A disabled pack keeps its timers: they wait (and catch up) until it is switched back on.
    if (this.o.packs.isDisabled(packId)) return 'defer';
    if (!this.o.packs.tryGetLoaded(packId)) {
      this.o.logger.info(`[chat] timer ${timer.id} dropped: pack ${packId} is not installed`);
      return;
    }
    if (timer.kind === 'prompt') {
      const prompt = timer.prompt ?? '';
      await this.selfWake(session.id, timer.late ? `${prompt}\n${lateNote(timer.late)}` : prompt, 'timer', timer.priority === 'high' ? 'high' : 'normal', timer.replyTo);
      return;
    }
    if (timer.kind === 'code') {
      // Off the session's turn queue: the timer's code is the character's own background work,
      // and a reply it lands in the middle of should not have to wait for it. Still awaited here,
      // so `TimerService` re-arms a repeating timer only once this run is done.
      await this.runInBackground(session.id, `timer:${timer.id}`, (signal) => this.runCodeTimer(session, timer, signal));
      return;
    }
    if (this.o.behaviours.has(session, 'onTimer')) {
      const info: Record<string, import('@rp/shared').Json> = { id: timer.id, payload: (timer.payload ?? null) as import('@rp/shared').Json };
      if (timer.label !== undefined) info.label = timer.label;
      if (timer.late) Object.assign(info, { late: true, scheduledAt: timer.late.scheduledAt, missed: timer.late.missed });
      await this.runInBackground(session.id, `timer:${timer.id}`, (signal) =>
        this.runBehaviour(session, 'onTimer', { timer: info }, { kind: 'timer', timerId: timer.id }, signal),
      );
      return;
    }
    // No script to run: this one is a turn, and turns stay on the session's queue.
    await this.enqueue(session.id, async () => {
      if (!(await this.consumeSelfWake(session, 'wake-timer', JSON.stringify(timer.payload ?? null)))) return;
      const label = timer.label ? `${timer.label} ` : '';
      await this.o.sessions.addMessage({
        sessionId: session.id,
        role: 'system',
        content: `[timer fired] ${label}${JSON.stringify(timer.payload ?? null)}${timer.late ? ` ${lateNote(timer.late)}` : ''}`,
        origin: 'timer',
      });
      await this.runLlmTurn(await this.o.sessions.require(session.id), 'timer');
      await this.afterTurn(session.id);
    });
  }

  /**
   * A timer scheduled from `onInstall` before the character had a conversation, under the
   * synthetic `install:<packId>` session. It belongs to the character, not to that id: it fires in
   * the character's main session (so whatever it schedules or wakes binds there). With no session
   * yet, a `code` timer runs sessionless, as the install hook did, and a `wake` or `prompt` timer
   * waits (deferred, then caught up) until there is one to wake.
   */
  private async handleInstallTimer(timer: ScheduledTimer): Promise<void | 'defer'> {
    const packId = timer.sessionId.slice(INSTALL_SESSION_PREFIX.length);
    let owner: string;
    try {
      owner = parseCharacterRef(timer.characterRef).packId;
    } catch {
      owner = '';
    }
    if (owner !== packId) {
      this.o.logger.warn(`[chat] timer ${timer.id} dropped: character ${timer.characterRef} is not in pack ${packId}`);
      return;
    }
    if (this.o.packs.isDisabled(packId)) return 'defer';
    if (!this.o.packs.tryGetLoaded(packId)) {
      this.o.logger.info(`[chat] timer ${timer.id} dropped: pack ${packId} is not installed`);
      return;
    }
    const primary = await this.o.sessions.forCharacter(timer.characterRef);
    if (primary) return this.handleTimer({ ...timer, sessionId: primary.id });
    if (timer.kind !== 'code') {
      this.o.logger.info(`[chat] timer ${timer.id} deferred: ${timer.characterRef} has no conversation to wake yet`);
      return 'defer';
    }
    const runAs = { id: timer.sessionId, characterRef: timer.characterRef };
    await this.runInBackground(runAs.id, `timer:${timer.id}`, (signal) => this.runCodeTimer(runAs, timer, signal));
  }

  // ---- internals ----------------------------------------------------------

  /**
   * Run a background task off the session's turn queue, serialised against anything else queued
   * under the same `key` (a repeating timer, the same subscription). Its abort signal is registered
   * so `abortBackground` can cut it short at shutdown; the session's Stop button does not reach it,
   * because stopping a reply is not meant to cancel the character's standing work.
   */
  private async runInBackground(sessionId: string, key: string, task: (signal: AbortSignal) => Promise<unknown>): Promise<void> {
    const full = `${sessionId}\u0000${key}`;
    await this.background.run(full, async () => {
      const controller = new AbortController();
      if (this.shuttingDown) controller.abort();
      this.backgroundControllers.set(full, controller);
      try {
        await task(controller.signal);
      } catch (err) {
        this.o.logger.warn(`[chat] background run ${key} in session ${sessionId} failed`, err);
      } finally {
        if (this.backgroundControllers.get(full) === controller) this.backgroundControllers.delete(full);
      }
    });
    this.flushImmediateWake(sessionId);
  }

  private shuttingDown = false;

  /**
   * The engine is stopping: cut short every running turn and background run, and every one that
   * starts from now on (an event handler can still wake the character while the engine drains), so
   * `idle()` settles in seconds instead of waiting for replies that take minutes.
   */
  shutdown(): void {
    this.shuttingDown = true;
    for (const controller of this.controllers.values()) controller.abort();
    this.abortBackground();
  }

  /** Cut short every background run, or only a session's. Used when the engine stops. */
  abortBackground(sessionId?: string): void {
    for (const [key, controller] of this.backgroundControllers) {
      if (sessionId !== undefined && !key.startsWith(`${sessionId}\u0000`)) continue;
      controller.abort();
    }
  }

  /** Run a `code` timer through the behaviour path (character surface + permissions) and audit it. */
  private async runCodeTimer(session: Pick<Session, 'id' | 'characterRef'>, timer: ScheduledTimer, signal: AbortSignal): Promise<void> {
    const { packId, characterId } = parseCharacterRef(session.characterRef);
    const started = this.o.now().getTime();
    let result: import('@rp/shared').CodeRunResult | undefined;
    let failure: unknown;
    try {
      result = await this.o.behaviours.runScript(packId, characterId, session.id, timer.code ?? '', codeTimerInput(timer), { kind: 'timer', timerId: timer.id }, { signal });
    } catch (err) {
      failure = err;
    }
    const error = failure ? serializeError(failure) : result && !result.ok ? result.error : undefined;
    if (error) this.o.logger.warn(`[chat] code timer ${timer.id} failed: ${error.message}`);
    const entry: Parameters<AuditService['record']>[0] = {
      sessionId: session.id,
      characterRef: session.characterRef,
      module: 'timers',
      method: 'run',
      args: [timer.id, timer.label ?? null, { runs: (timer.runs ?? 0) + 1 }],
      outcome: error ? 'failed' : 'allowed',
      durationMs: this.o.now().getTime() - started,
    };
    if (error) entry.error = error;
    await this.o.audit?.record(entry);
  }

  /**
   * After `turn-finished`: run a queued immediate self-wake, count turns, then kick off the two
   * background jobs — memory consolidation and, once the transcript outgrows its share of the room
   * the last prompt measured for it, history compression. Both run off the turn.
   */
  private async afterTurn(sessionId: string): Promise<void> {
    this.finishTurn(sessionId);
    const count = (this.turnCounts.get(sessionId) ?? 0) + 1;
    this.turnCounts.set(sessionId, count);
    const settings = await this.o.settings.get();

    const memories = this.o.memories;
    if (memories) {
      const every = Math.max(1, Math.floor(settings.memory.consolidateEveryTurns));
      if (settings.memory.enabled && count % every === 0 && !memories.isConsolidating(sessionId)) {
        void memories.consolidate(sessionId, { auto: true }).catch((err) => this.o.logger.warn('[chat] consolidation failed', err));
      }
    }

    const history = this.o.history;
    if (history && !history.isCompressing(sessionId)) {
      const transcript = await this.o.sessions.messages(sessionId);
      const last = this.lastPrompt.get(sessionId);
      // Messages the window dropped are covered by neither the summary nor the prompt — they fell
      // out of the conversation entirely. Summarise now so the next turn keeps them.
      const dropped = (last?.droppedMessages ?? 0) > 0;
      if (dropped || history.shouldCompress(transcript, settings.history, this.transcriptBudget(sessionId, settings))) {
        void history.compress(sessionId, { auto: true }).catch((err) => this.o.logger.warn('[chat] history compression failed', err));
      }
    }
  }

  /**
   * The room the transcript has, as the last prompt of this session measured it; before there is
   * one, the budget less an estimate of the system prompt.
   */
  private transcriptBudget(sessionId: string, settings: { contextTokenBudget: number }): number {
    const measured = this.lastPrompt.get(sessionId)?.transcriptBudgetTokens;
    if (measured !== undefined) return measured;
    return Math.max(MIN_TRANSCRIPT_BUDGET, settings.contextTokenBudget - ESTIMATED_SYSTEM_TOKENS);
  }

  /** Called when a turn's work is complete: an immediate wake queued during the turn runs next. */
  private finishTurn(sessionId: string): void {
    this.flushImmediateWake(sessionId);
  }

  private enqueue<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    return this.turns.run(sessionId, task);
  }

  private requireCharacter(session: Session): ReturnType<PackService['getCharacter']> {
    return this.o.packs.getCharacter(session.characterRef);
  }

  /**
   * Run a behaviour hook. With no `signal` it is part of the turn (`onUserMessage`, which runs
   * before the LLM call and which Stop must reach), so it registers as the session's running
   * controller; with one it is a background run that brought its own.
   */
  private async runBehaviour(
    session: Session,
    hook: 'onUserMessage' | 'onTimer',
    input: import('@rp/shared').Json,
    trigger?: import('@rp/shared').ActionTrigger,
    signal?: AbortSignal,
  ): Promise<import('@rp/shared').CodeRunResult | undefined> {
    if (!this.o.behaviours.has(session, hook)) return undefined;
    const controller = signal ? undefined : new AbortController();
    if (controller && this.shuttingDown) controller.abort();
    if (controller) this.controllers.set(session.id, controller);
    try {
      const options: import('../behaviours.js').BehaviourRunOptions = { signal: signal ?? controller!.signal };
      if (trigger) options.trigger = trigger;
      return await this.o.behaviours.run(session, hook, input, options);
    } catch (err) {
      this.o.logger.warn(`[chat] ${hook} behaviour failed in session ${session.id}`, err);
      this.o.emitter.emit('chat', { type: 'error', sessionId: session.id, error: serializeError(err) });
      return undefined;
    } finally {
      if (controller && this.controllers.get(session.id) === controller) this.controllers.delete(session.id);
    }
  }

  /** Fill `sinceLastMessageMs`, `localTime` and `dayPart` when the host left them out. */
  private completeSnapshot(snapshot: import('@rp/shared').PresenceSnapshot, transcript: ChatMessage[]): import('@rp/shared').PresenceSnapshot {
    const now = this.o.now();
    const out = { ...snapshot };
    if (out.sinceLastMessageMs == null) {
      const lastUser = [...transcript].reverse().find((m) => m.role === 'user');
      out.sinceLastMessageMs = lastUser ? now.getTime() - Date.parse(lastUser.createdAt) : null;
    }
    if (!out.localTime) out.localTime = now.toLocaleTimeString(this.o.locale, { hour: '2-digit', minute: '2-digit', hour12: false });
    if (!out.dayPart) out.dayPart = dayPartOf(now.getHours());
    if (!out.at) out.at = now.toISOString();
    if (!Array.isArray(out.devices)) out.devices = [];
    return out;
  }

  private providerFor(config: ProviderConfig): LlmProvider {
    const key = JSON.stringify(config);
    let provider = this.providers.get(key);
    if (!provider) {
      provider = this.o.providerFactory(config);
      this.providers.set(key, provider);
    }
    return provider;
  }

  private async runLlmTurn(session: Session, origin: 'llm' | 'timer', turnExtras: TurnExtras = {}): Promise<ChatMessage> {
    const { pack, character } = this.requireCharacter(session);
    const extras = threadExtras(session, turnExtras);
    const settings = await this.o.settings.get();
    const config = await this.o.settings.resolveProvider(session.providerId);
    const provider = this.providerFor(config);
    const model = session.model ?? character.definition.modelHints?.model ?? config.model;
    const useTools = settings.useToolCalling && config.supportsTools !== false;

    // What the code may call, and — narrowed by the pack author's `promptFunctions` — what the
    // character is told about. The two differ on purpose: an author may keep a module out of the
    // reference while their own `lib` functions still use it.
    const allowedFunctions = await this.o.permissions.allowedFunctions(pack.manifest.id, character.definition.id);
    const sdkSelection = selectionOptions(promptSelection(allowedFunctions, character.definition.promptFunctions));
    const allowedModules = allowedFunctions.map((m) => m.id);
    const surface = await this.o.behaviours.surfaceFor(pack.manifest.id, character.definition.id);
    const target = { packId: pack.manifest.id, characterId: character.definition.id };
    const state = await this.o.storage.state.all(characterScope(target));
    delete state[LIB_STATE_KEY]; // the library has its own <library> section; the raw sources would only bloat <state>
    const library = this.o.library ? await this.o.library.functions(target) : [];
    const prelude = this.o.library ? await this.o.library.preludeFor(target.packId, target.characterId) : undefined;
    const timers = await this.o.timers.list({ characterRef: session.characterRef });
    const transcript = await this.o.sessions.messages(session.id);
    let memories: import('@rp/shared').MemoryEntry[] = [];
    if (this.o.memories && settings.memory.enabled) {
      memories = await this.o.memories.forPrompt(session.characterRef, memoryFocus(transcript), settings.memory.promptBudgetTokens);
    }

    const summary = this.o.history ? await this.o.history.summaryFor(session.id) : undefined;

    const promptInput: import('../prompt.js').PromptInput = {
      pack,
      character,
      registry: this.o.registry,
      sdkSelection,
      session,
      transcript,
      state,
      timers,
      memories,
      userDisplayName: settings.userDisplayName,
      minDelayMs: Math.max(1000, settings.autonomy.minDelayMs),
      contextTokenBudget: settings.contextTokenBudget,
      keepActionDetailFor: Math.max(0, Math.floor(settings.history.keepActionDetailFor)),
      useTools,
      now: this.o.now(),
    };
    if (summary) promptInput.historySummary = summary;
    if (library.length > 0) promptInput.library = library;
    const listed = await this.promptLibraryFor(session, extras);
    if (listed !== undefined) promptInput.promptLibrary = listed;
    if (extras.turnNotes && extras.turnNotes.length > 0) promptInput.turnNotes = extras.turnNotes;
    const sendTo = await this.replyVia(session, extras.replyTo);
    if (this.o.locale !== undefined) promptInput.locale = this.o.locale;
    if (this.o.senses && settings.senses.includeInPrompt && allowedModules.includes('presence')) {
      try {
        promptInput.senses = this.completeSnapshot(await this.o.senses.snapshot(session.id), transcript);
      } catch (err) {
        this.o.logger.warn('[chat] senses snapshot failed', err);
      }
    }
    if (this.o.mood) promptInput.mood = await this.o.mood.get(session.characterRef);
    if (this.o.routine) promptInput.routine = await this.o.routine.status(session.characterRef);
    const { system, messages, stats, stablePrefixLength } = this.promptBuilder.build(promptInput);
    this.lastPrompt.set(session.id, { transcriptBudgetTokens: stats.transcriptBudgetTokens, droppedMessages: stats.droppedMessages });
    if (stats.systemTokens * 2 > stats.budgetTokens || stats.droppedMessages > 0) {
      this.o.logger.warn(
        `[chat] prompt budget: system ~${stats.systemTokens} tokens (sdk reference ~${stats.sdkReferenceTokens}) of ${stats.budgetTokens}; ` +
          `${stats.transcriptBudgetTokens} left for the transcript, ${stats.droppedMessages} older message(s) dropped` +
          (stats.summarisedMessages > 0 ? `; ${stats.summarisedMessages} summarised into ~${stats.summaryTokens} tokens` : '') +
          (stats.trimmedActionMessages > 0 ? `; action detail trimmed from ${stats.trimmedActionMessages} message(s)` : '') +
          (stats.systemTokens * 2 > stats.budgetTokens ? ' — raise Settings → General → context token budget or switch off modules under Settings → Permissions' : ''),
      );
    }

    const controller = new AbortController();
    if (this.shuttingDown) controller.abort();
    this.controllers.set(session.id, controller);
    try {
      const turn: import('../action-loop.js').TurnInput = {
        session,
        provider,
        model,
        system,
        systemStablePrefixChars: stablePrefixLength,
        messages,
        useTools,
        maxActionRounds: settings.maxActionRounds,
        maxActionRepairs: settings.maxActionRepairs,
        actor: { packId: pack.manifest.id, characterId: character.definition.id, packRoot: pack.root },
        surface,
        limits: settings.runLimits,
        signal: controller.signal,
        origin,
        captureExchanges: settings.debug.showModelTraffic,
        providerLabel: providerLabel(config),
      };
      if (prelude !== undefined) turn.prelude = prelude;
      if (sendTo) turn.sentVia = sendTo;
      const cast = session.thread?.cast;
      if (cast && cast.length > 0) turn.cast = { members: cast, self: [character.definition.name, character.definition.id] };
      const hints = character.definition.modelHints;
      if (hints?.temperature !== undefined) turn.temperature = hints.temperature;
      if (hints?.maxTokens !== undefined) turn.maxTokens = hints.maxTokens;
      const reply = await this.o.actionLoop.runTurn(turn);
      if (sendTo) await this.deliverReply(session, reply, sendTo);
      return reply;
    } finally {
      if (this.controllers.get(session.id) === controller) this.controllers.delete(session.id);
    }
  }

  /**
   * `sdk.llm.setPromptLibrary`: which library functions the prompt lists. `session` scope is kept
   * in the session's state until changed (`null` goes back to the character's `promptLibrary`);
   * `turn` scope applies to the next turn of the session only.
   */
  async setPromptLibrary(sessionId: string, names: string[] | null, scope: 'session' | 'turn'): Promise<void> {
    if (scope === 'turn') {
      this.nextTurnLibrary.set(sessionId, names);
      return;
    }
    const stateScope = `session:${sessionId}`;
    if (names === null) await this.o.storage.state.delete(stateScope, PROMPT_LIBRARY_KEY);
    else await this.o.storage.state.set(stateScope, PROMPT_LIBRARY_KEY, names);
  }

  /**
   * The library list this turn uses: the turn's own, else the session's, else the thread's
   * (`threads.create({ promptLibrary })`), else undefined (the character's).
   */
  private async promptLibraryFor(session: Session, extras: TurnExtras): Promise<string[] | null | undefined> {
    const sessionId = session.id;
    const turn = this.nextTurnLibrary.get(sessionId);
    this.nextTurnLibrary.delete(sessionId);
    if (extras.promptLibrary !== undefined) return extras.promptLibrary;
    if (turn !== undefined) return turn;
    const stored = await this.o.storage.state.get(`session:${sessionId}`, PROMPT_LIBRARY_KEY);
    if (Array.isArray(stored)) return stored.filter((n): n is string => typeof n === 'string');
    return session.thread?.promptLibrary;
  }

  /**
   * The thread a turn's reply also goes to, or undefined for the chat alone. `auto` sends it there
   * only when the user cannot see the chat (as the host tells it); without a thread of its own the
   * character's reply stays in the chat whatever was asked.
   */
  private async replyVia(session: Session, replyTo: ReplyTarget | undefined): Promise<MessageVia | undefined> {
    const replies = this.o.replies;
    if (!replies || !replyTo || replyTo === 'chat') return undefined;
    // The user muted this thread: its replies stay in the app.
    if (session.thread?.muted) return undefined;
    let channel: MessageVia | undefined;
    try {
      channel = await replies.channelFor(session.characterRef, threadIdOf(session));
    } catch (err) {
      this.o.logger.warn(`[chat] looking up the messaging thread of ${session.characterRef} failed`, err);
      return undefined;
    }
    if (!channel) return undefined;
    if (replyTo === 'auto') {
      let visible: boolean | null = null;
      try {
        visible = await replies.chatVisible({ sessionId: session.id, characterRef: session.characterRef });
      } catch (err) {
        this.o.logger.warn('[chat] chat visibility check failed', err);
      }
      if (visible !== false) return undefined; // unknown counts as visible: the chat is where replies live
    }
    return channel;
  }

  /** Send what the turn said to the thread; a message that did not get there loses its `sentVia` mark. */
  private async deliverReply(session: Session, reply: ChatMessage, via: MessageVia): Promise<void> {
    const said = (await this.o.sessions.messages(session.id)).filter(
      (m) => m.role === 'assistant' && m.turnId !== undefined && m.turnId === reply.turnId && !m.error && m.content.trim().length > 0,
    );
    if (said.length === 0) return;
    let ok = false;
    try {
      // In a group chat each message says who it is from.
      const who = (m: ChatMessage): string => (m.as ? `${castMemberOf(session.thread, m.as)?.name ?? m.as}: ` : '');
      ok = await this.o.replies!.deliver(session.characterRef, said.map((m) => who(m) + (m.kind === 'emote' ? `_${m.content.trim()}_` : m.content.trim())), via, threadIdOf(session));
    } catch (err) {
      this.o.logger.warn(`[chat] sending a reply to "${via.channel}" failed`, err);
    }
    if (ok) {
      for (const m of said) {
        if (m.sentVia) continue;
        m.sentVia = { kind: via.kind, channel: via.channel };
        await this.o.sessions.persistMessage(m);
        this.o.emitter.emit('chat', { type: 'message-updated', sessionId: session.id, message: m });
      }
      return;
    }
    this.o.logger.warn(`[chat] the reply in session ${session.id} could not be sent to "${via.channel}"; it stays in the chat`);
    for (const m of said) {
      if (!m.sentVia) continue;
      delete m.sentVia;
      await this.o.sessions.persistMessage(m);
      this.o.emitter.emit('chat', { type: 'message-updated', sessionId: session.id, message: m });
    }
  }
}

/**
 * What the memory ranker matches against: the last few things either of them said, newest last.
 * The latest message alone is too narrow a handle — a thread picked up a few messages ago should
 * still pull its memories into the prompt.
 */
export function memoryFocus(transcript: ChatMessage[], count = MEMORY_FOCUS_MESSAGES): string {
  const said = transcript.filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim().length > 0);
  return said
    .slice(-Math.max(1, count))
    .map((m) => m.content)
    .join('\n');
}

/**
 * The messages the last turn produced: the run of assistant messages at the end of the
 * transcript (a turn can add several — an `sdk.chat.emote`, then the reply). Everything
 * before them is the turn's input and stays.
 *
 * Within that run, only the messages of the last turn are its own. Background code runs
 * alongside a turn now, so an event handler or a timer may have said something in the middle of
 * the reply; those messages carry no `turnId` and are not the turn's to take back. Messages from
 * before `turnId` existed have none either, so a run with no turn in it at all is treated the old
 * way — the whole run is the reply.
 */
export function trailingReply(transcript: ChatMessage[]): ChatMessage[] {
  let start = transcript.length;
  while (start > 0 && transcript[start - 1]?.role === 'assistant') start--;
  const run = transcript.slice(start);
  const last = [...run].reverse().find((m) => m.turnId !== undefined)?.turnId;
  // Questions and notification cards are not words of the reply: the user may already have answered them.
  if (last === undefined) return run.filter((m) => !m.question && !m.notification);
  return run.filter((m) => m.turnId === last);
}

export function dayPartOf(hour: number): import('@rp/shared').PresenceSnapshot['dayPart'] {
  if (hour < 5) return 'night';
  if (hour < 8) return 'early-morning';
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  if (hour < 22) return 'evening';
  return 'late-evening';
}

/**
 * Pure: a turn's extras with its thread's standing ones added: the thread's `note` goes first among
 * the turn notes, and its `replyTo` applies when the turn asked for none. The thread's
 * `promptLibrary` is the last fallback of `promptLibraryFor`.
 */
export function threadExtras(session: Pick<Session, 'thread'>, extras: TurnExtras): TurnExtras {
  const thread = session.thread;
  if (!thread) return extras;
  const out: TurnExtras = { ...extras };
  if (thread.note) out.turnNotes = [thread.note.slice(0, TURN_NOTE_MAX * 2), ...(extras.turnNotes ?? [])];
  if (out.replyTo === undefined && thread.replyTo) out.replyTo = thread.replyTo;
  return out;
}

function isSkipLlm(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const v = value as { skipLlm?: unknown; suppressReply?: unknown };
  return v.skipLlm === true || v.suppressReply === true;
}

/**
 * Fold what one `onUserMessage` returned into the turn's extras: `turnNote` (a string, kept in
 * order across a batch), `promptLibrary` (string[] or null; the last one in a batch wins) and
 * `replyTo`. Anything malformed is ignored rather than failing the reply.
 */
export function mergeTurnExtras(extras: TurnExtras, value: unknown): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const v = value as { turnNote?: unknown; promptLibrary?: unknown; replyTo?: unknown };
  if (typeof v.turnNote === 'string' && v.turnNote.trim().length > 0) {
    (extras.turnNotes ??= []).push(v.turnNote.trim().slice(0, TURN_NOTE_MAX));
  }
  if (v.promptLibrary === null) extras.promptLibrary = null;
  else if (Array.isArray(v.promptLibrary)) extras.promptLibrary = v.promptLibrary.filter((n): n is string => typeof n === 'string');
  if (v.replyTo === 'chat' || v.replyTo === 'messaging' || v.replyTo === 'auto') extras.replyTo = strongerReplyTarget(extras.replyTo, v.replyTo);
}

const REPLY_STRENGTH: Record<ReplyTarget, number> = { chat: 0, auto: 1, messaging: 2 };

/** Of two reply targets, the one further towards the phone (`messaging` > `auto` > `chat`). */
export function strongerReplyTarget(a: ReplyTarget | undefined, b: ReplyTarget | undefined): ReplyTarget | undefined {
  if (!a) return b;
  if (!b) return a;
  return REPLY_STRENGTH[b] > REPLY_STRENGTH[a] ? b : a;
}

/** What the transcript says about a timer that fired late: when it was due and how much was missed. */
function lateNote(late: NonNullable<ScheduledTimer['late']>): string {
  return `(late: this was due at ${late.scheduledAt}${late.missed > 1 ? `; ${late.missed} firings were missed while the app was closed` : '; the app was closed or asleep then'})`;
}

/**
 * A code timer's input, with `{ late: true, scheduledAt, missed }` added when it fired late and its
 * input is an object (or absent). Any other input is handed over unchanged.
 */
export function codeTimerInput(timer: ScheduledTimer): import('@rp/shared').Json {
  const input = (timer.input ?? null) as import('@rp/shared').Json;
  if (!timer.late) return input;
  if (input !== null && (typeof input !== 'object' || Array.isArray(input))) return input;
  return { ...(input ?? {}), late: true, scheduledAt: timer.late.scheduledAt, missed: timer.late.missed };
}
