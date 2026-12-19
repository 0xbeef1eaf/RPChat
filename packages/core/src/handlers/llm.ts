import type { ActionContext, CapabilityHandler, ContentPart, Json, LlmChatRequest, LlmChatResponse, LlmProvider, LlmReasoningEffort, ProviderConfig } from '@rp/shared';
import { RpError } from '@rp/shared';
import { isLocalProvider, resolveSupportsVision } from '@rp/llm';
import { buildVisionPrompt, parseVisionResponse, refusedError } from '../vision.js';
import type { VisionRequest, VisionResult, VisionSubject } from '../vision.js';
import type { ChatService } from '../services/chat.js';
import { providerLabel, recordExchange } from '../services/exchanges.js';
import type { Clock, EngineEmitter } from '../types.js';
import type { ProviderFactory, SettingsService } from '../services/settings.js';
import type { TimerService } from '../services/timers.js';
import { TIMER_PROMPT_MAX, validateCatchUp, validateReplyTo } from '../services/timers.js';
import { timerInfo } from './timers.js';
import type { ThreadService } from '../services/threads.js';

export const ASK_DEFAULT_MAX_TOKENS = 512;
/** A cap, not a target: a reasoning model spends part of it thinking before it answers. */
export const ASK_MAX_TOKENS = 16_000;
export const ASK_TIMEOUT_MS = 60_000;
export const ASK_DEFAULT_SYSTEM = 'You are a helpful assistant. Answer concisely.';
export const ASK_PROMPT_MAX_CHARS = 32_000;
/** Local vision models are slow, and a video sends several frames. */
export const VISION_TIMEOUT_MS = 180_000;
/** A cap, not a target: reasoning models think before the JSON (a proof check can spend ~1,000 tokens thinking). */
export const VISION_MAX_TOKENS = 16_000;
/** Longest list `setPromptLibrary` takes. */
export const PROMPT_LIBRARY_MAX = 200;

/** A host's own side call (`complete`): a system prompt and one user message, answered as text. */
export interface SideCompletion {
  system: string;
  text: string;
  maxTokens?: number;
  temperature?: number;
  reasoningEffort?: LlmReasoningEffort;
  timeoutMs?: number;
}

/** One picture for `look`: base64 without a `data:` prefix. */
export type VisionImage = Pick<Extract<ContentPart, { type: 'image' }>, 'mime' | 'data'>;

function textOf(response: LlmChatResponse): string {
  return response.message.content
    .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

export interface LlmHandlerOptions {
  settings: SettingsService;
  providerFactory: ProviderFactory;
  timers: TimerService;
  sessions: { get(sessionId: string): Promise<{ providerId?: string; model?: string } | undefined> };
  /** Resolves `wake`'s `threadId` option to the thread's session. Without it, `threadId` is refused. */
  threads?: Pick<ThreadService, 'resolve'>;
  /** Resolved lazily: the chat service is constructed after the handlers. */
  chat: () => Pick<ChatService, 'queueImmediateWake' | 'wakeBudget' | 'setPromptLibrary'>;
  /** The character's public (listable) library function names, to check `setPromptLibrary` against. */
  libraryFunctions?: (packId: string, characterId: string) => Promise<string[]>;
  /** When set, calls are recorded as `model-exchange` events while `settings.debug.showModelTraffic` is on. */
  emitter?: EngineEmitter;
  now?: Clock;
}

/** `sdk.llm`: `ask` (tool-less side completion, off the transcript) and `wake` (self-triggered turn now or later). */
export class LlmHandler implements CapabilityHandler {
  readonly moduleId = 'llm';

  constructor(private readonly o: LlmHandlerOptions) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'ask':
        return this.ask(args[0], args[1], context);
      case 'wake':
        return this.wake(args[0], args[1], context);
      case 'wakeBudget':
        return (await this.o.chat().wakeBudget(context.sessionId)) as unknown as Json;
      case 'setPromptLibrary':
        return this.setPromptLibrary(args[0], args[1], context);
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.llm.${method}`);
    }
  }

  /**
   * Tool-less vision call: describes a PNG (base64, no data: prefix) with the vision model
   * (Settings → Providers → Vision, else the session's provider). Used by the host's `screen.look` handler.
   */
  async describeImage(sessionId: string, pngBase64: string, question?: string): Promise<string> {
    if (typeof pngBase64 !== 'string' || pngBase64.length === 0) throw new RpError('INVALID_ARGUMENT', 'pngBase64 must be a non-empty string');
    const { config, model } = await this.visionProvider(sessionId, 'the screenshot');
    const request: LlmChatRequest = {
      model,
      system: 'You describe screenshots precisely and concisely for a companion character. Mention what the user is doing, visible apps, text that matters, and anything notable. Never invent details.',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', mime: 'image/png', data: pngBase64 },
            { type: 'text', text: question && question.trim().length > 0 ? question.trim() : 'Describe what is on the screen.' },
          ],
        },
      ],
      maxTokens: ASK_MAX_TOKENS,
    };
    try {
      const response = await this.visionChat(sessionId, config, request, ASK_TIMEOUT_MS);
      return textOf(response);
    } catch (err) {
      const rp = RpError.from(err, 'LLM_PROVIDER');
      throw new RpError('CAPABILITY_FAILED', `describeImage failed: ${rp.message}`, { code: rp.code }, { cause: err });
    }
  }

  /**
   * A host's own tool-less call with the session's provider and model, off the transcript (the
   * server's voice director uses it to mark up a line before it is spoken). Throws what the
   * provider throws; recorded as `llm.ask` while the debug setting is on.
   */
  async complete(sessionId: string, req: SideCompletion): Promise<string> {
    const session = await this.o.sessions.get(sessionId);
    const config = await this.o.settings.resolveProvider(session?.providerId);
    const provider = this.o.providerFactory(config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), req.timeoutMs ?? ASK_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const request: LlmChatRequest = {
        model: session?.model ?? config.model,
        system: req.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: req.text }] }],
        maxTokens: req.maxTokens ?? ASK_DEFAULT_MAX_TOKENS,
        signal: controller.signal,
      };
      if (req.temperature !== undefined) request.temperature = req.temperature;
      if (req.reasoningEffort !== undefined) request.reasoningEffort = req.reasoningEffort;
      return textOf(await this.chat(sessionId, provider, providerLabel(config), request));
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * `sdk.vision.look`: one image or several frames of a video, a question, and optionally a
   * structured answer held to the asked-for types. A refusal (the provider's own refusal stop, a
   * `refused: true` answer, or prose that reads like one) throws `CAPABILITY_FAILED` with
   * `details.reason: "refused"` rather than coming back as a description.
   */
  async look(sessionId: string, images: VisionImage[], request: VisionRequest, subject: VisionSubject): Promise<VisionResult> {
    if (!Array.isArray(images) || images.length === 0) throw new RpError('INVALID_ARGUMENT', 'images must be a non-empty array');
    const { config, model } = await this.visionProvider(sessionId, subject.kind === 'video' ? 'the video' : 'the image');
    const prompt = buildVisionPrompt(request, subject);
    const chatRequest: LlmChatRequest = {
      model,
      system: prompt.system,
      messages: [{ role: 'user', content: [...images.map((i) => ({ type: 'image' as const, mime: i.mime, data: i.data })), { type: 'text', text: prompt.text }] }],
      maxTokens: VISION_MAX_TOKENS,
      temperature: 0,
    };
    if (prompt.schema) chatRequest.responseFormat = { type: 'json_schema', name: 'vision_answer', schema: prompt.schema };
    let response: LlmChatResponse;
    try {
      response = await this.visionChat(sessionId, config, chatRequest, VISION_TIMEOUT_MS);
    } catch (err) {
      const rp = RpError.from(err, 'LLM_PROVIDER');
      throw new RpError('CAPABILITY_FAILED', `sdk.vision.look failed: ${rp.message}`, { reason: 'provider', code: rp.code, model }, { cause: err });
    }
    const text = textOf(response);
    if (response.stopReason === 'refusal') throw refusedError(model, text.trim() || undefined);
    return parseVisionResponse(text, request, model);
  }

  /**
   * The provider and model that look at images: Settings → Providers → Vision when set, else the
   * session's. Not configured, not vision-capable, or (with "local only") not local →
   * `CAPABILITY_FAILED` with `details.reason` `not-configured` / `not-local`.
   */
  async visionProvider(sessionId: string, what: string): Promise<{ config: ProviderConfig; model: string }> {
    const vision = (await this.o.settings.get()).vision ?? { localOnly: false };
    const dedicated = typeof vision.providerId === 'string' && vision.providerId.length > 0;
    let config: ProviderConfig;
    let model: string;
    try {
      if (dedicated) {
        config = await this.o.settings.resolveProvider(vision.providerId);
        model = vision.model?.trim() || config.model;
      } else {
        const session = await this.o.sessions.get(sessionId);
        config = await this.o.settings.resolveProvider(session?.providerId);
        model = session?.model ?? config.model;
      }
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Cannot describe ${what}: ${(err as Error).message} (Settings → Providers)`, { reason: 'not-configured' }, { cause: err });
    }
    const name = `${dedicated ? 'The vision provider' : "The session's LLM provider"} "${config.label || config.id}" (${model})`;
    // The mock provider (dev/smoke mode) answers anything; real providers must be marked vision-capable.
    if (config.kind !== 'mock' && !resolveSupportsVision(config)) {
      throw new RpError(
        'CAPABILITY_FAILED',
        `${name} is configured without vision support, so ${what} cannot be described; the user can enable "supports vision" for it or pick a vision-capable model under Settings → Providers`,
        { reason: 'not-configured', providerId: config.id, model },
      );
    }
    if (vision.localOnly && !isLocalProvider(config)) {
      throw new RpError(
        'CAPABILITY_FAILED',
        `${name} is not on this machine or the local network, and Settings → Providers → Vision allows local models only, so ${what} was not sent anywhere`,
        { reason: 'not-local', providerId: config.id, model },
      );
    }
    return { config, model };
  }

  private async visionChat(sessionId: string, config: ProviderConfig, request: LlmChatRequest, timeoutMs: number): Promise<LlmChatResponse> {
    const provider = this.o.providerFactory(config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    timeout.unref?.();
    try {
      return await this.chat(sessionId, provider, providerLabel(config), { ...request, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async ask(promptArg: unknown, optsArg: unknown, context: ActionContext): Promise<string> {
    if (typeof promptArg !== 'string' || promptArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'prompt must be a non-empty string');
    if (promptArg.length > ASK_PROMPT_MAX_CHARS) throw new RpError('INVALID_ARGUMENT', `prompt must be at most ${ASK_PROMPT_MAX_CHARS} characters`);
    const opts = this.options(optsArg);
    let system = ASK_DEFAULT_SYSTEM;
    if (opts.system !== undefined && opts.system !== null) {
      if (typeof opts.system !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.system must be a string');
      if (opts.system.trim().length > 0) system = opts.system;
    }
    let maxTokens = ASK_DEFAULT_MAX_TOKENS;
    if (opts.maxTokens !== undefined && opts.maxTokens !== null) {
      if (typeof opts.maxTokens !== 'number' || !Number.isFinite(opts.maxTokens) || opts.maxTokens < 1) {
        throw new RpError('INVALID_ARGUMENT', 'opts.maxTokens must be a positive number');
      }
      maxTokens = Math.min(ASK_MAX_TOKENS, Math.floor(opts.maxTokens));
    }
    let temperature: number | undefined;
    if (opts.temperature !== undefined && opts.temperature !== null) {
      if (typeof opts.temperature !== 'number' || !Number.isFinite(opts.temperature) || opts.temperature < 0 || opts.temperature > 1) {
        throw new RpError('INVALID_ARGUMENT', 'opts.temperature must be between 0 and 1');
      }
      temperature = opts.temperature;
    }

    const session = await this.o.sessions.get(context.sessionId);
    const config = await this.o.settings.resolveProvider(session?.providerId);
    const provider = this.o.providerFactory(config);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const request: LlmChatRequest = {
        model: session?.model ?? config.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: promptArg }] }],
        maxTokens,
        signal: controller.signal,
      };
      if (temperature !== undefined) request.temperature = temperature;
      const response = await this.chat(context.sessionId, provider, providerLabel(config), request);
      return response.message.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('');
    } catch (err) {
      const rp = RpError.from(err, 'LLM_PROVIDER');
      throw new RpError('CAPABILITY_FAILED', `sdk.llm.ask failed: ${rp.message}`, { code: rp.code }, { cause: err });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async wake(promptArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    if (typeof promptArg !== 'string' || promptArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'prompt must be a non-empty string');
    const prompt = promptArg.trim();
    if (prompt.length > TIMER_PROMPT_MAX) throw new RpError('INVALID_ARGUMENT', `prompt must be at most ${TIMER_PROMPT_MAX} characters`);
    const opts = this.options(optsArg);
    const delay = opts.delayMs === undefined || opts.delayMs === null ? 0 : opts.delayMs;
    if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0) throw new RpError('INVALID_ARGUMENT', 'opts.delayMs must be a non-negative number');
    if (opts.label !== undefined && opts.label !== null && typeof opts.label !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.label must be a string');
    if (opts.priority !== undefined && opts.priority !== null && opts.priority !== 'normal' && opts.priority !== 'high') {
      throw new RpError('INVALID_ARGUMENT', 'opts.priority must be "normal" or "high"');
    }
    const priority = opts.priority === 'high' ? 'high' : 'normal';
    const replyTo = validateReplyTo(opts.replyTo);
    const catchUp = validateCatchUp(opts.catchUp);
    // `threadId`: wake one of your threads (null: the main conversation) instead of this session.
    let target = context;
    if (opts.threadId !== undefined) {
      if (!this.o.threads) throw new RpError('CAPABILITY_FAILED', 'Threads are not available here');
      const session = await this.o.threads.resolve(context.sessionId, opts.threadId, { forWake: true });
      target = { ...context, sessionId: session.id };
    }
    if (delay === 0) {
      this.o.chat().queueImmediateWake(target.sessionId, prompt, priority, replyTo);
      return { queued: true };
    }
    const extra: Parameters<TimerService['schedulePrompt']>[5] = {};
    if (replyTo) extra.replyTo = replyTo;
    if (catchUp) extra.catchUp = catchUp;
    const timer = await this.o.timers.schedulePrompt(target, delay, prompt, typeof opts.label === 'string' ? opts.label : undefined, priority, extra);
    return { queued: false, timer: timerInfo(timer) };
  }

  /** `setPromptLibrary(names | null, { scope })`: which of the character's own functions the prompt lists. */
  private async setPromptLibrary(namesArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    let names: string[] | null;
    if (namesArg === null || namesArg === undefined) names = null;
    else if (Array.isArray(namesArg) && namesArg.every((n) => typeof n === 'string')) {
      if (namesArg.length > PROMPT_LIBRARY_MAX) throw new RpError('INVALID_ARGUMENT', `names may list at most ${PROMPT_LIBRARY_MAX} functions`);
      names = [...new Set(namesArg.map((n) => n.replace(/^(sdk\.)?lib\./, '').trim()).filter(Boolean))];
    } else throw new RpError('INVALID_ARGUMENT', 'names must be an array of function names, or null');
    const opts = this.options(optsArg);
    const scope = opts.scope === undefined || opts.scope === null ? 'session' : opts.scope;
    if (scope !== 'session' && scope !== 'turn') throw new RpError('INVALID_ARGUMENT', 'opts.scope must be "session" or "turn"');
    if (names) {
      const known = this.o.libraryFunctions ? await this.o.libraryFunctions(context.packId, context.characterId) : undefined;
      if (known) {
        const unknown = names.filter((n) => !known.includes(n));
        if (unknown.length > 0) {
          throw new RpError('INVALID_ARGUMENT', `Your library has no public function named ${unknown.map((n) => `"${n}"`).join(', ')}`, { unknown, known });
        }
      }
    }
    await this.o.chat().setPromptLibrary(context.sessionId, names, scope);
    return { scope, listed: names };
  }

  /** `provider.chat`, wrapped in a `model-exchange` record (kind `llm.ask`) when the debug setting is on. */
  private async chat(sessionId: string, provider: LlmProvider, label: string, request: LlmChatRequest): Promise<LlmChatResponse> {
    const emitter = this.o.emitter;
    if (!emitter || !(await this.o.settings.get()).debug.showModelTraffic) return provider.chat(request);
    return recordExchange(emitter, this.o.now ?? (() => new Date()), { sessionId, kind: 'llm.ask', provider: label }, request, () => provider.chat(request));
  }

  private options(value: unknown): Record<string, Json> {
    if (value === undefined || value === null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
    return value as Record<string, Json>;
  }
}
