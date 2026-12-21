import { randomUUID } from 'node:crypto';
import {
  RUN_ACTION_TOOL,
  extractFencedActions,
  extractTextToolCalls,
  stripCodeComments,
  stripFencedActions,
  stripThinking,
  visibleWhileStreaming,
} from '@rp/llm';
import type {
  ActionContext,
  ActionRecord,
  CapabilityInvoker,
  CastLine,
  ChatMessage,
  CodeRunResult,
  CodeRunner,
  ContentPart,
  LlmChatRequest,
  LlmChatResponse,
  LlmMessage,
  LlmProvider,
  LlmReasoningEffort,
  RpErrorCode,
  RunLimits,
  SdkSurface,
  SerializedError,
  Session,
  ThreadCastMember,
} from '@rp/shared';
import { RUN_ACTION_TOOL_NAME, RpError, capOf, serializeError, splitCastReply } from '@rp/shared';
import { streamableAfter, withoutRepeats } from './repeat-text.js';
import { recordExchange } from './services/exchanges.js';
import type { Clock, EngineEmitter, Logger } from './types.js';
import { NOOP_LOGGER } from './types.js';

export interface ActionLoopOptions {
  runner: CodeRunner;
  invoker: CapabilityInvoker;
  /** Persists messages; `add` must emit `message-added`. */
  messages: {
    add(message: Omit<ChatMessage, 'id' | 'createdAt'> & Partial<Pick<ChatMessage, 'id' | 'createdAt'>>): Promise<ChatMessage>;
    persist(message: ChatMessage): Promise<void>;
  };
  emitter: EngineEmitter;
  now?: Clock;
  logger?: Logger;
  /** Waits between the messages of a group-chat reply (`TurnInput.cast`); tests pass an instant one. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TurnInput {
  session: Session;
  provider: LlmProvider;
  model: string;
  system: string;
  /** See `LlmChatRequest.systemStablePrefixChars`. */
  systemStablePrefixChars?: number;
  messages: LlmMessage[];
  useTools: boolean;
  maxActionRounds: number;
  /**
   * Extra action rounds a failure may buy, on top of `maxActionRounds`, when the round that hit
   * the limit failed in a way a rewrite could fix (`isRepairable`). Without them the last thing
   * the model hears about a broken action can be "reply with text only", and the user gets an
   * apology where a working action was one fix away. `-1` (`UNLIMITED`) keeps granting them for as
   * long as the model keeps failing repairably; default 0 — the round limit is the whole budget.
   */
  maxActionRepairs?: number;
  temperature?: number;
  maxTokens?: number;
  /** Who is acting (trigger is filled in per action). */
  actor: Pick<ActionContext, 'packId' | 'characterId' | 'packRoot'>;
  surface: SdkSurface;
  /** The character's function library prelude (`CodeRunRequest.prelude`), prepended to every action of the turn. */
  prelude?: string;
  /**
   * The messaging thread this turn's reply is sent to as well (a self-wake with `replyTo`): the
   * reply is marked with it from the start, so the app does not also announce it on the desktop.
   */
  sentVia?: import('@rp/shared').MessageVia;
  limits?: Partial<RunLimits>;
  signal?: AbortSignal;
  origin?: 'llm' | 'timer';
  /** Emit a `model-exchange` event per provider call (`settings.debug.showModelTraffic`). Default false. */
  captureExchanges?: boolean;
  /** Provider config label/id written into the exchange records. */
  providerLabel?: string;
  /**
   * A thread with a cast: the reply is not streamed but split by speaker (`splitCastReply`) and
   * posted one message at a time, with a `typing` event and a short pause before each. `self`
   * are the character's own name and id (a line prefixed with them stays the character's).
   */
  cast?: { members: ThreadCastMember[]; self: string[] };
}

/** How long "… is typing" shows before a message of a group-chat reply: longer for longer ones. */
export function castPauseMs(text: string): number {
  return Math.round(Math.min(3500, Math.max(700, 400 + 35 * text.length)));
}

function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

export const ACTION_LIMIT_NOTICE = '[system] action limit reached, reply with text only';
/** Sent with the results of a failed round that bought one more (`TurnInput.maxActionRepairs`). */
export const ACTION_REPAIR_NOTICE =
  '[system] that action failed. You have one more action round: fix the cause the result names (read its `fix`) and run the corrected code — nothing new. If the result says rewriting cannot fix it, reply with text only and tell the user what is wrong, in your own voice.';

/**
 * Sent with the results of a round when the reply already has text the user has read: some models
 * write their whole reply beside the action and then write it again once the result is back.
 */
export const ALREADY_SAID_NOTICE =
  '[system] The user has already seen the text you wrote earlier in this reply. Do not repeat it or reword it: reply only with what is new now that the action has run, or with nothing.';

/** What the user sees on a turn whose reply came back empty twice (`ChatMessage.error`). */
export const EMPTY_REPLY_ERROR =
  'The model returned an empty reply, even when asked again without thinking. If it is a thinking model, set its reasoning effort to "none" or raise the max tokens.';

/** Least output budget assumed for a reply that ran out of tokens with no max tokens configured (the server had its own). */
export const EMPTY_RETRY_BASE_MAX_TOKENS = 4096;
/** Most the retry of a reply that ran out of tokens may ask for (twice the budget it ran out of). */
export const EMPTY_RETRY_MAX_TOKENS_CAP = 16384;

/** The larger output budget for retrying a reply that thought until it ran out of tokens, if any. */
export function retryMaxTokens(configured: number | undefined, used: number): number | undefined {
  const base = configured ?? Math.max(used, EMPTY_RETRY_BASE_MAX_TOKENS);
  const next = Math.min(base * 2, EMPTY_RETRY_MAX_TOKENS_CAP);
  return next > base ? next : undefined;
}

interface PendingAction {
  purpose: string;
  code: string;
  source: ActionRecord['source'];
  /** Tool-use id when the action came from a tool call. */
  toolUseId?: string;
}

function textOf(response: LlmChatResponse): string {
  return response.message.content
    .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/** Whether the text holds anything the user sees once thinking is taken out. */
function hasText(text: string): boolean {
  return stripThinking(text).trim().length > 0;
}

function joinText(a: string, b: string): string {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  return `${a}\n\n${b}`;
}

/**
 * The assistant's message as it goes back into the conversation for the next round: the code of
 * its `run_action` calls loses its comments, the same way `transcriptToMessages` replays it
 * on later turns. The action that ran, and the text the user sees, are untouched.
 */
function withoutCodeComments(message: LlmMessage): LlmMessage {
  if (!message.content.some((p) => p.type === 'tool_use' && p.name === RUN_ACTION_TOOL_NAME)) return message;
  return {
    ...message,
    content: message.content.map((part) => {
      if (part.type !== 'tool_use' || part.name !== RUN_ACTION_TOOL_NAME) return part;
      const parsed = toolInput(part.input);
      if (!parsed) return part;
      return { ...part, input: { ...(part.input as object), purpose: parsed.purpose, code: stripCodeComments(parsed.code) } };
    }),
  };
}

/**
 * The assistant's message with its text replaced (tool-call markup taken out) and `uses` added
 * after its own tool calls. Non-text parts keep their places.
 */
function withText(message: LlmMessage, text: string, uses: ContentPart[]): LlmMessage {
  const content: ContentPart[] = [];
  let placed = false;
  for (const part of message.content) {
    if (part.type !== 'text') content.push(part);
    else if (!placed) {
      placed = true;
      if (text.length > 0) content.push({ type: 'text', text });
    }
  }
  if (!placed && text.length > 0) content.unshift({ type: 'text', text });
  content.push(...uses);
  return { ...message, content };
}

/**
 * Add a line to a round's results. In fenced mode they are already one text part, so the line is
 * folded into it rather than left sitting beside it as a second one.
 */
function appendText(parts: ContentPart[], text: string): void {
  const last = parts.at(-1);
  if (last?.type === 'text') last.text = `${last.text}\n\n${text}`;
  else parts.push({ type: 'text', text });
}

function toolInput(input: unknown): { purpose: string; code: string } | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const { purpose, code } = input as { purpose?: unknown; code?: unknown };
  if (typeof code !== 'string' || code.trim().length === 0) return undefined;
  return { purpose: typeof purpose === 'string' ? purpose : '', code };
}

/**
 * What each failure code means for the model's next move: the line of advice that goes back with
 * the error as `fix`, and whether code written differently could get past it at all. `retryable`
 * is what buys a failing round another one (`TurnInput.maxActionRepairs`): a method name typed
 * wrong is one rewrite away from working, a permission the user switched off is not.
 */
const FAILURE_GUIDE: Record<RpErrorCode, { retryable: boolean; hint: string }> = {
  SANDBOX_COMPILE: {
    retryable: true,
    hint: 'Your code did not compile. `line`, `column` and `frame` are action.ts coordinates — the lines you wrote: fix that line and run the corrected code.',
  },
  SANDBOX_RUNTIME: {
    retryable: true,
    hint: 'Your code threw. `line`, `column`, `frame` and `stack` are action.ts coordinates — the lines you wrote: fix the cause there and run the corrected code.',
  },
  SANDBOX_TIMEOUT: {
    retryable: true,
    hint: 'The run used up its time budget. Never sleep, poll or loop waiting inside an action: do the one thing now and leave the rest to sdk.timers.',
  },
  SANDBOX_MEMORY: {
    retryable: true,
    hint: 'The run ran out of memory. Work on less at a time: fewer items per call, no large strings built up in a loop.',
  },
  SANDBOX_CALL_BUDGET: {
    retryable: true,
    hint: 'One action may only make so many sdk calls. Reach the same result with fewer (one findAssets instead of a listAssets per folder), or split it over two actions.',
  },
  CAPABILITY_UNKNOWN: {
    retryable: true,
    hint: 'That method is not part of the sdk you have. Use one <sdk_reference> lists — `await sdk.help.module("<id>")` returns a module\'s full typings — and do not invent names.',
  },
  INVALID_ARGUMENT: {
    retryable: true,
    hint: 'The arguments did not match the method. Check its signature (`await sdk.help.module("<id>")` for the full typings) and call it again with the right shape.',
  },
  NOT_FOUND: {
    retryable: true,
    hint: 'What you named does not exist. Do not guess again: look it up first (sdk.pack.findAssets or sdk.pack.listAssets for media, the module\'s own list/get elsewhere) and use exactly what comes back.',
  },
  PATH_ESCAPE: {
    retryable: true,
    hint: 'The path left the folder this call may touch. Use one inside it, without "..", taken from a listing rather than written by hand.',
  },
  PERMISSION_DENIED: {
    retryable: false,
    hint: 'The user has this switched off, so running it again fails the same way. Tell them plainly what to switch on — the message names the place — and carry on in character.',
  },
  PERMISSION_PROMPT_REJECTED: {
    retryable: false,
    hint: 'The user said no. Accept it in character and do not ask again this turn.',
  },
  CAPABILITY_FAILED: {
    retryable: false,
    hint: 'The call failed on the host side, so rewriting the code will not help. If the message names something missing or unconfigured, say so in your own voice; otherwise carry on without it.',
  },
  LLM_PROVIDER: { retryable: false, hint: 'The model call behind this sdk method failed. Carry on without its answer.' },
  LLM_ABORTED: { retryable: false, hint: 'The turn was stopped. Do not run anything else.' },
  STORAGE: {
    retryable: false,
    hint: 'The app could not read or write its own files, which different code will not fix. Carry on, and do not count on what was being saved.',
  },
  PACK_INVALID: { retryable: false, hint: 'Something in the character pack is not valid. An action cannot fix that; carry on in character.' },
  PACK_CONFLICT: { retryable: false, hint: 'That name is already taken in the character pack. Pick another one, or carry on in character.' },
  INTERNAL: { retryable: false, hint: 'Something inside the app failed. Running the same call again is unlikely to help; carry on in character.' },
};

/**
 * The guide for one failure. An sdk call that failed and was never caught arrives as
 * `SANDBOX_RUNTIME` — it threw, inside the model's own code — carrying the capability's own code
 * under `details.code`; that inner code is the one worth advising on, so it wins.
 */
function guideFor(error: SerializedError): { retryable: boolean; hint: string } {
  const details = error.details;
  if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
    const inner = (details as { code?: unknown }).code;
    if (typeof inner === 'string' && inner in FAILURE_GUIDE) return FAILURE_GUIDE[inner as RpErrorCode];
  }
  return FAILURE_GUIDE[error.code] ?? FAILURE_GUIDE.INTERNAL;
}

/** Whether a finished run failed in a way the model could plausibly write its way out of. */
export function isRepairable(result: CodeRunResult | undefined): boolean {
  if (!result) return false;
  if (result.error && guideFor(result.error).retryable) return true;
  return result.calls.some((call) => !call.ok && call.error !== undefined && guideFor(call.error).retryable);
}

/**
 * Calls that failed without ending the run: the code caught them, or never awaited them, so the
 * run reports `ok: true` (or a different error) and the model would otherwise be told everything
 * worked. Each one names the sdk method and carries the same detail a failed run gets. The call
 * that *did* end the run is left out — it is already the run's `error`, with the line it was
 * made on.
 */
function unreportedCallFailures(result: CodeRunResult): Array<Record<string, unknown>> {
  const runMessage = result.ok ? undefined : result.error?.message;
  const out: Array<Record<string, unknown>> = [];
  for (const call of result.calls) {
    if (call.ok || call.error === undefined) continue;
    if (runMessage !== undefined && runMessage.includes(call.error.message)) continue;
    out.push({ call: `sdk.${call.module}.${call.method}`, ...errorForModel(call.error) });
  }
  return out;
}

/**
 * Everything the model is told about a failure, so it can fix the code and try
 * again in the next round: the message, how to correct it (`fix`), where in *its
 * own* source the failure happened, that line quoted with a caret, and the mapped
 * stack (the sandbox maps both back through the source map before they get here).
 */
export function errorForModel(error: SerializedError): Record<string, unknown> {
  const out: Record<string, unknown> = { code: error.code, message: error.message, fix: guideFor(error).hint };
  const details = error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? { ...(error.details as Record<string, unknown>) } : undefined;
  if (details) {
    // Lifted out of `details` rather than copied: the model reads them, and the
    // frame is the largest thing in the payload — sending it twice is waste.
    for (const key of ['line', 'column', 'frame'] as const) {
      const value = details[key];
      if (typeof value === (key === 'frame' ? 'string' : 'number')) out[key] = value;
      delete details[key];
    }
    if (Object.keys(details).length > 0) out['details'] = details;
  } else if (error.details !== undefined) out['details'] = error.details;
  if (error.stack !== undefined && error.stack.length > 0) out['stack'] = error.stack;
  return out;
}

/** Result payload sent back to the model. */
export function resultPayload(result: CodeRunResult): Record<string, unknown> {
  const payload: Record<string, unknown> = { ok: result.ok, returnValue: result.returnValue ?? null };
  if (result.error) payload.error = errorForModel(result.error);
  const failedCalls = unreportedCallFailures(result);
  if (failedCalls.length > 0) payload.failedCalls = failedCalls;
  if (result.logs.length > 0) payload.logs = result.logs.map((l) => `${l.level}: ${l.message}`);
  return payload;
}

/**
 * One assistant turn: call the provider, run every requested action in the
 * sandbox, feed the results back, repeat until the model answers with text
 * only or the round limit is hit. Emits the `ChatEvent` stream while doing so.
 */
export class ActionLoop {
  private readonly runner: CodeRunner;
  private readonly invoker: CapabilityInvoker;
  private readonly messages: ActionLoopOptions['messages'];
  private readonly emitter: EngineEmitter;
  private readonly now: Clock;
  private readonly logger: Logger;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: ActionLoopOptions) {
    this.runner = options.runner;
    this.invoker = options.invoker;
    this.messages = options.messages;
    this.emitter = options.emitter;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? NOOP_LOGGER;
    this.sleep = options.sleep ?? sleepFor;
  }

  async runTurn(input: TurnInput): Promise<ChatMessage> {
    const sessionId = input.session.id;
    const turnId = randomUUID();
    // In a group chat the reply is held back until it is split by speaker: clients see the message
    // (and its actions) but not its text while it is being written.
    const emit = (event: import('@rp/shared').ChatEvent): void => {
      if (input.cast && event.type === 'text-delta' && event.messageId === held) return;
      if (input.cast && event.type === 'message-updated' && event.message.id === held) {
        this.emitter.emit('chat', { ...event, message: { ...event.message, content: '' } });
        return;
      }
      this.emitter.emit('chat', event);
    };
    let held: string | undefined;

    emit({ type: 'turn-started', sessionId, turnId });
    const message = await this.messages.add({ sessionId, role: 'assistant', content: '', origin: input.origin ?? 'llm', turnId, actions: [], ...(input.sentVia ? { sentVia: { kind: input.sentVia.kind, channel: input.sentVia.channel } } : {}) });
    if (input.cast) held = message.id;
    const actions: ActionRecord[] = message.actions ?? (message.actions = []);
    const usage = { inputTokens: 0, outputTokens: 0 };
    const conversation: LlmMessage[] = [...input.messages];

    /** Set once a reply came back empty twice (or once without running out of tokens): the rest of the turn asks the model not to think. */
    let effort: LlmReasoningEffort | undefined;
    /** Set once a reply thought until it ran out of tokens: the rest of the turn gets a larger budget. */
    let maxTokens = input.maxTokens;
    const callProvider = async (withTools: boolean, round: number): Promise<LlmChatResponse> => {
      const request: LlmChatRequest = { model: input.model, system: input.system, messages: conversation };
      if (effort) request.reasoningEffort = effort;
      if (input.systemStablePrefixChars) request.systemStablePrefixChars = input.systemStablePrefixChars;
      if (withTools) request.tools = [RUN_ACTION_TOOL];
      if (input.temperature !== undefined) request.temperature = input.temperature;
      if (maxTokens !== undefined) request.maxTokens = maxTokens;
      if (input.signal) request.signal = input.signal;

      const before = message.content;
      /** Earlier rounds already wrote text: this round's is kept only where it says something new. */
      const follows = hasText(before);
      let streamed = '';
      /** What has been sent to clients: the streamed text minus tool-call markup, held back until resolved. */
      let shown = '';
      const chat = (): Promise<LlmChatResponse> =>
        input.provider.chat(request, {
          onTextDelta: (delta) => {
            streamed += delta;
            // After earlier text, what repeats it is held back; the full response settles it (`settleText`).
            const visible = follows ? streamableAfter(before, visibleWhileStreaming(streamed)) : visibleWhileStreaming(streamed);
            if (visible.length <= shown.length || !visible.startsWith(shown)) return;
            const out = visible.slice(shown.length);
            shown = visible;
            message.content = joinText(before, shown);
            emit({ type: 'text-delta', sessionId, messageId: message.id, delta: out });
          },
        });
      const response = input.captureExchanges
        ? await recordExchange(
            this.emitter,
            this.now,
            { sessionId, kind: 'turn', provider: input.providerLabel ?? input.provider.config.label ?? input.provider.id, turnId, messageId: message.id, round },
            request,
            chat,
          )
        : await chat();
      usage.inputTokens += response.usage.inputTokens;
      usage.outputTokens += response.usage.outputTokens;
      return response;
    };

    /**
     * The turn has said nothing the user can see and done nothing: no text once thinking is
     * stripped, and no action. A turn that acted and then said nothing is a turn that acted.
     */
    const saidNothing = (): boolean => actions.length === 0 && stripThinking(message.content).trim().length === 0;
    /** The empty answers of this turn, for the warning when the retry is empty too. */
    const empties: LlmChatResponse[] = [];

    /** Reconcile the message text with the full response (markup and fences stripped, non-streamed text filled in). */
    const settleText = (before: string, clean: string): void => {
      const next = joinText(before, hasText(before) ? withoutRepeats(before, clean) : clean);
      if (next !== message.content) {
        message.content = next;
        emit({ type: 'message-updated', sessionId, message });
      }
    };

    /**
     * Split a reply's text into the tool calls it wrote as text (`extractTextToolCalls`) and the
     * text without them, logging any markup that had to be dropped unparsed.
     */
    const readText = (response: LlmChatResponse): { calls: Array<{ purpose: string; code: string }>; text: string } => {
      const raw = textOf(response);
      const markup = extractTextToolCalls(raw);
      for (const dropped of markup.dropped) {
        this.logger.warn(`[action-loop] dropped tool-call markup that could not be parsed in session ${sessionId}: ${dropped}`);
      }
      if (markup.calls.length > 0) {
        this.logger.info(`[action-loop] ${markup.calls.length} tool call(s) written as text in session ${sessionId}`);
      }
      return { calls: markup.calls, text: markup.text };
    };

    try {
      let round = 0;
      /** Rounds the model may still act in; grows as failures buy repair rounds. */
      let budget = input.maxActionRounds;
      let repairs = 0;
      const maxRepairs = capOf(input.maxActionRepairs ?? 0);
      let exhausted = false;
      for (;;) {
        this.throwIfAborted(input.signal);
        const before = message.content;
        let response: LlmChatResponse;
        try {
          response = await callProvider(input.useTools && round < budget, round);
        } catch (err) {
          // A retry of an empty reply may be refused: effort "none" by a server that has no such
          // level, a larger max tokens by one with a lower limit. That is still an empty reply, not
          // a new failure to show instead; one that asked for more tokens still gets the retry
          // without thinking.
          if (empties.length === 0 || RpError.from(err).code === 'LLM_ABORTED' || input.signal?.aborted) throw err;
          this.logger.warn(`[action-loop] the retry of an empty reply failed in session ${sessionId}`, err);
          if (effort !== 'none') {
            effort = 'none';
            maxTokens = input.maxTokens;
            continue;
          }
          break;
        }

        const pending: PendingAction[] = [];
        if (input.useTools) {
          for (const part of response.message.content) {
            if (part.type !== 'tool_use' || part.name !== RUN_ACTION_TOOL_NAME) continue;
            const parsed = toolInput(part.input);
            if (parsed) pending.push({ ...parsed, source: 'tool', toolUseId: part.id });
          }
        }
        // Calls the model wrote out as text (`<execute_tool>`, ```tool_code, a bare `run_action(…)`
        // or `lib.x(…)` line) run like native ones; in tool mode they become real tool calls in
        // the conversation, so the model sees its call answered by a tool result.
        const { calls: textCalls, text: textWithoutMarkup } = readText(response);
        let assistantMessage = response.message;
        if (textCalls.length > 0) {
          if (input.useTools) {
            const uses: ContentPart[] = textCalls.map((c) => ({ type: 'tool_use', id: `text_call_${randomUUID()}`, name: RUN_ACTION_TOOL_NAME, input: { purpose: c.purpose, code: c.code } }));
            for (const [i, c] of textCalls.entries()) pending.push({ ...c, source: 'tool', toolUseId: (uses[i] as { id: string }).id });
            assistantMessage = withText(response.message, textWithoutMarkup, uses);
          } else {
            for (const c of textCalls) pending.push({ ...c, source: 'fenced' });
          }
        } else if (textWithoutMarkup !== textOf(response).trim()) {
          assistantMessage = withText(response.message, textWithoutMarkup, []);
        }
        const fenced = extractFencedActions(textWithoutMarkup);
        for (const f of fenced) pending.push({ purpose: f.purpose ?? '', code: f.code, source: 'fenced' });
        settleText(before, fenced.length > 0 ? stripFencedActions(textWithoutMarkup) : textWithoutMarkup);

        if (pending.length === 0) {
          if (saidNothing()) {
            empties.push(response);
            const retry = this.nextEmptyRetry(empties, effort, maxTokens);
            if (retry) {
              // An empty reply — most often a thinking model that spent its whole max-tokens
              // budget thinking (finish "length", content ""). First let it think with a larger
              // budget, so it keeps its tools; if that is empty too, ask with thinking off. Then
              // the model may write its tool calls as text, which `readText` runs.
              this.logger.info(`[action-loop] empty reply in session ${sessionId} (${describeEmpty(response)}); retrying ${retry.label}`);
              effort = retry.effort;
              maxTokens = retry.maxTokens;
              this.clearText(message, sessionId);
              continue;
            }
          }
          break;
        }
        if (round >= budget) {
          // The model asked for actions after its last allowed round: refuse them and ask for text.
          this.logger.warn(`[action-loop] action limit (${budget}) reached in session ${sessionId}`);
          exhausted = true;
          conversation.push(withoutCodeComments(assistantMessage));
          conversation.push({ role: 'user', content: this.refusedResults(pending) });
          round += 1; // the text-only call below is its own round in the exchange log
          break;
        }

        const ran: Array<{ action: ActionRecord; pending: PendingAction }> = [];
        for (const p of pending) {
          this.throwIfAborted(input.signal);
          const action: ActionRecord = {
            id: randomUUID(),
            purpose: p.purpose,
            code: p.code,
            language: 'ts',
            source: p.source,
            startedAt: this.now().toISOString(),
          };
          actions.push(action);
          emit({ type: 'action-started', sessionId, messageId: message.id, action });
          action.result = await this.runAction(input, action, message.id, turnId);
          emit({ type: 'action-finished', sessionId, messageId: message.id, action });
          ran.push({ action, pending: p });
        }

        // If no reply text has been written yet and the actions took time (e.g. a question the user
        // answered mid-turn), advance the reply's timestamp so it sits after anything added during
        // the action rather than above it.
        const afterActions = this.now().toISOString();
        if (message.content.length === 0 && afterActions > message.createdAt) {
          message.createdAt = afterActions;
          emit({ type: 'message-updated', sessionId, message });
        }

        // Feed results back.
        conversation.push(withoutCodeComments(assistantMessage));
        const resultParts: ContentPart[] = [];
        const fencedResults: string[] = [];
        for (const { action, pending: p } of ran) {
          const payload = resultPayload(action.result as CodeRunResult);
          if (p.toolUseId !== undefined) {
            resultParts.push({ type: 'tool_result', toolUseId: p.toolUseId, content: JSON.stringify(payload), isError: !payload.ok });
          } else {
            fencedResults.push(`<action_result>${JSON.stringify(payload)}</action_result>`);
          }
        }
        if (fencedResults.length > 0) resultParts.push({ type: 'text', text: fencedResults.join('\n') });
        if (hasText(message.content)) appendText(resultParts, ALREADY_SAID_NOTICE);
        round += 1;

        if (round >= budget) {
          // Out of rounds. A round that ended in a fixable failure buys another one, so the model
          // gets to act on the `fix` it was just handed instead of being told to stop acting.
          if (repairs < maxRepairs && ran.some(({ action }) => isRepairable(action.result))) {
            repairs += 1;
            budget += 1;
            this.logger.info(`[action-loop] granting repair round ${repairs} in session ${sessionId}`);
            appendText(resultParts, ACTION_REPAIR_NOTICE);
          } else {
            exhausted = true;
          }
        }
        conversation.push({ role: 'user', content: resultParts });
        if (exhausted) break;
      }

      if (exhausted) {
        const limit: ContentPart[] = [{ type: 'text', text: ACTION_LIMIT_NOTICE }];
        if (hasText(message.content)) appendText(limit, ALREADY_SAID_NOTICE);
        conversation.push({ role: 'user', content: limit });
        const before = message.content;
        const response = await callProvider(false, round);
        const { text } = readText(response);
        settleText(before, stripFencedActions(text));
      }

      if (empties.length > 0 && saidNothing()) {
        // Empty again (or the retry failed): say so on the message instead of leaving a blank.
        const label = input.providerLabel ?? input.provider.config.label ?? input.provider.id;
        this.logger.warn(
          `[action-loop] empty reply in session ${sessionId} after retrying (more tokens, then no reasoning): provider "${label}", model "${input.model}"; ` +
            empties.map((r, i) => `attempt ${i + 1}: ${describeEmpty(r)}`).join('; '),
        );
        this.clearText(message, sessionId);
        message.error = serializeError(
          new RpError('LLM_PROVIDER', EMPTY_REPLY_ERROR, {
            provider: label,
            model: input.model,
            attempts: empties.map((r) => ({ stopReason: r.stopReason, usage: r.usage, reasoningChars: r.reasoning?.length ?? 0 })),
          }),
        );
        emit({ type: 'error', sessionId, error: message.error });
      }
    } catch (err) {
      const rp = RpError.from(err);
      if (rp.code === 'LLM_ABORTED' || input.signal?.aborted) {
        this.logger.info(`[action-loop] turn aborted in session ${sessionId}`);
      } else {
        this.logger.error(`[action-loop] turn failed in session ${sessionId}`, err);
        message.error = serializeError(rp);
        emit({ type: 'error', sessionId, error: message.error });
      }
    }

    if (actions.length === 0) delete message.actions;
    message.usage = usage;
    const rest = input.cast && !message.error ? this.splitByCast(message, input.cast) : [];
    held = undefined;
    await this.messages.persist(message);
    emit({ type: 'message-updated', sessionId, message });
    await this.postCastLines(input, message, rest);
    emit({ type: 'turn-finished', sessionId, turnId });
    return message;
  }

  /**
   * A group-chat reply split by speaker: the first line stays in `message` (with its speaker),
   * the others are returned to be posted after it.
   */
  private splitByCast(message: ChatMessage, cast: NonNullable<TurnInput['cast']>): CastLine[] {
    const lines = splitCastReply(stripThinking(message.content), cast.members, cast.self);
    const [first, ...rest] = lines;
    if (!first) return [];
    message.content = first.text;
    if (first.as) message.as = first.as;
    return rest;
  }

  /** Post the rest of a group-chat reply, one message at a time, each after "… is typing". */
  private async postCastLines(input: TurnInput, first: ChatMessage, lines: CastLine[]): Promise<void> {
    const sessionId = input.session.id;
    const turnId = first.turnId!;
    for (const line of lines) {
      const aborted = input.signal?.aborted === true;
      if (!aborted) {
        this.emitter.emit('chat', { type: 'typing', sessionId, turnId, as: line.as ?? null });
        await this.sleep(castPauseMs(line.text), input.signal);
      }
      await this.messages.add({
        sessionId,
        role: 'assistant',
        content: line.text,
        origin: first.origin ?? 'llm',
        turnId,
        ...(line.as ? { as: line.as } : {}),
        ...(first.sentVia ? { sentVia: { ...first.sentVia } } : {}),
      });
    }
  }

  private async runAction(input: TurnInput, action: ActionRecord, messageId: string, turnId: string): Promise<CodeRunResult> {
    const context: ActionContext = {
      packId: input.actor.packId,
      characterId: input.actor.characterId,
      sessionId: input.session.id,
      packRoot: input.actor.packRoot,
      trigger: { kind: 'llm', actionId: action.id, messageId, turnId },
    };
    const started = this.now().getTime();
    try {
      const request: import('@rp/shared').CodeRunRequest = {
        code: action.code,
        language: action.language,
        context,
        surface: input.surface,
        invoker: this.invoker,
      };
      if (input.prelude !== undefined) request.prelude = input.prelude;
      if (input.limits) request.limits = input.limits;
      if (input.signal) request.signal = input.signal;
      return await this.runner.run(request);
    } catch (err) {
      return {
        ok: false,
        error: serializeError(RpError.from(err, 'SANDBOX_RUNTIME')),
        logs: [],
        calls: [],
        durationMs: this.now().getTime() - started,
      };
    }
  }

  /** Blank a message whose text is only whitespace or thinking, so neither reaches the user. */
  private clearText(message: ChatMessage, sessionId: string): void {
    if (message.content.length === 0) return;
    message.content = '';
    this.emitter.emit('chat', { type: 'message-updated', sessionId, message });
  }

  /**
   * How to ask again after the empty reply at the end of `empties`, or nothing when the turn has
   * tried everything. A reply that ran out of tokens first gets twice the budget with thinking
   * still on (thinking off often costs a local model its native tool calls); anything still empty,
   * or empty for another reason, gets thinking off.
   */
  private nextEmptyRetry(
    empties: LlmChatResponse[],
    effort: LlmReasoningEffort | undefined,
    maxTokens: number | undefined,
  ): { effort: LlmReasoningEffort | undefined; maxTokens: number | undefined; label: string } | undefined {
    if (effort === 'none') return undefined;
    const last = empties.at(-1)!;
    if (empties.length === 1 && last.stopReason === 'max_tokens') {
      const more = retryMaxTokens(maxTokens, last.usage.outputTokens);
      if (more !== undefined) return { effort, maxTokens: more, label: `with max tokens ${more}` };
    }
    // A larger budget already granted stays: a model that ignores the thinking switch still needs it.
    return { effort: 'none', maxTokens, label: 'with reasoning effort "none"' };
  }

  private refusedResults(pending: PendingAction[]): ContentPart[] {
    const payload = JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: 'Action limit reached; this action was not run.' } });
    const parts: ContentPart[] = [];
    const fenced: string[] = [];
    for (const p of pending) {
      if (p.toolUseId !== undefined) parts.push({ type: 'tool_result', toolUseId: p.toolUseId, content: payload, isError: true });
      else fenced.push(`<action_result>${payload}</action_result>`);
    }
    if (fenced.length > 0) parts.push({ type: 'text', text: fenced.join('\n') });
    return parts;
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new RpError('LLM_ABORTED', 'Turn aborted');
  }
}

/** One empty answer, for the log: why it stopped, what it cost, and whether it thought. */
function describeEmpty(response: LlmChatResponse): string {
  const u = response.usage;
  const reasoning = response.reasoning?.length ?? 0;
  return (
    `stop ${response.stopReason}, ${u.inputTokens} in / ${u.outputTokens} out` +
    (u.reasoningTokens !== undefined ? ` (${u.reasoningTokens} reasoning)` : '') +
    (reasoning > 0 ? `, ${reasoning} chars of reasoning` : ', no reasoning')
  );
}
