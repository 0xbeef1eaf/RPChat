import type { SerializedError } from './errors.js';
import type { MessageId, ProviderId, SessionId } from './ids.js';

export type ProviderKind = 'anthropic' | 'openai-compatible' | 'mock';

/** User-configured provider instance (stored in settings). */
export interface ProviderConfig {
  id: ProviderId;
  kind: ProviderKind;
  label: string;
  baseUrl?: string;
  apiKey?: string;
  /** Default model for this provider. */
  model: string;
  /** Whether the provider/model supports native tool calling. Default true. */
  supportsTools?: boolean;
  /** Whether the model accepts image content parts. Default true for Anthropic, false otherwise. */
  supportsVision?: boolean;
  /**
   * How hard the model thinks on every call through this provider. A request that asks for its
   * own effort (the pack editor's auto-tagger) still wins. Unset sends nothing and leaves the
   * provider at its own default.
   */
  reasoningEffort?: LlmReasoningEffort;
  extraHeaders?: Record<string, string>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON schema for the tool input. */
  inputSchema: Record<string, unknown>;
}

export type ContentPart =
  | { type: 'text'; text: string }
  /** Inline image for vision-capable models (base64 payload, no data: prefix). */
  | { type: 'image'; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: ContentPart[];
}

export interface LlmChatRequest {
  model: string;
  system: string;
  /**
   * Number of leading characters of `system` that are identical from turn to turn (rules,
   * persona, pack, SDK reference). Providers with prompt caching mark that prefix cacheable;
   * the rest (memory, mood, time) changes every turn and is sent uncached.
   */
  systemStablePrefixChars?: number;
  messages: LlmMessage[];
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /**
   * Constrain the answer to JSON (OpenAI-compatible servers only; Anthropic and the mock
   * provider ignore it). A schema makes a local reasoning model commit to an answer instead
   * of thinking until it runs out of tokens.
   */
  responseFormat?: LlmResponseFormat;
  /**
   * How much the model may think before answering; falls back to the provider config's
   * `reasoningEffort`. `none` is worth a lot on a local thinking model — it answers in tens of
   * tokens instead of thousands — but a model whose template has no thinking switch ignores it
   * and thinks anyway.
   */
  reasoningEffort?: LlmReasoningEffort;
  signal?: AbortSignal;
}

export type LlmResponseFormat =
  | { type: 'json_object' }
  | { type: 'json_schema'; name: string; schema: Record<string, unknown> };

/**
 * `none` and `max` are Ollama extensions; the rest are OpenAI's own values. Anthropic sends
 * `low`–`max` as `output_config.effort` and turns thinking off for `none`.
 */
export type LlmReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';

/** Every level, weakest first — what the settings and auto-tag dialogs offer. */
export const REASONING_EFFORTS: ReadonlyArray<LlmReasoningEffort> = ['none', 'low', 'medium', 'high', 'max'];

/** `refusal`: the provider says the model declined (Anthropic `refusal`, OpenAI `content_filter`). */
export type StopReason = 'end' | 'tool_use' | 'max_tokens' | 'aborted' | 'refusal';

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  /** The part of `outputTokens` the model spent thinking, when the provider reports it. */
  reasoningTokens?: number;
}

export interface LlmChatResponse {
  message: LlmMessage;
  stopReason: StopReason;
  usage: LlmUsage;
  model: string;
  /**
   * What the model thought before answering, when the provider sends it apart from the answer
   * (Ollama's `reasoning`, DeepSeek/vLLM's `reasoning_content`). Never shown to the user: it is
   * kept so a caller can tell "it thought and then said nothing" from "it said nothing".
   */
  reasoning?: string;
}

export interface LlmStreamHandlers {
  onTextDelta?(delta: string): void;
  onToolUseStart?(id: string, name: string): void;
  /** Called once with the fully parsed tool input. */
  onToolUse?(id: string, name: string, input: unknown): void;
}

export interface ModelInfo {
  id: string;
  label?: string;
}

/** A batch of texts to turn into vectors. One vector comes back per text, in the same order. */
export interface LlmEmbedRequest {
  /** The embedding model, which is never the chat model (`nomic-embed-text`, `text-embedding-3-small`, …). */
  model: string;
  texts: string[];
  signal?: AbortSignal;
}

export interface LlmEmbedResponse {
  model: string;
  /** Unit-length vectors, all of the same width, in request order. */
  vectors: number[][];
}

export interface LlmProvider {
  readonly id: ProviderId;
  readonly kind: ProviderKind;
  readonly config: ProviderConfig;
  /** Send a chat request; stream via handlers when supported, always resolve with the full response. */
  chat(request: LlmChatRequest, handlers?: LlmStreamHandlers): Promise<LlmChatResponse>;
  /**
   * Embed texts for semantic memory search. Optional because it is not a universal API:
   * Anthropic publishes no embeddings endpoint (it points at third parties), so that provider
   * leaves this out and the caller falls back to something else.
   */
  embed?(request: LlmEmbedRequest): Promise<LlmEmbedResponse>;
  /** Optional model enumeration for the settings UI. */
  listModels?(): Promise<ModelInfo[]>;
  /** Cheap connectivity/auth check. */
  test?(): Promise<{ ok: boolean; message?: string }>;
}

/**
 * One provider call made on behalf of a chat session, captured when
 * `settings.debug.showModelTraffic` is on (`model-exchange` chat event). The request is a
 * snapshot taken before the call, so later edits to the running conversation do not alter it.
 */
export interface ModelExchange {
  id: string;
  sessionId: SessionId;
  /** Turn and assistant message the call belongs to (`turn` kind only). */
  turnId?: string;
  messageId?: MessageId;
  /**
   * `turn` = one round of a chat turn (round index from 0), `llm.ask` = `sdk.llm.ask` (and
   * screenshot descriptions), `memory` = memory extraction, `history` = background summarisation
   * of the older messages of a session.
   */
  kind: 'turn' | 'llm.ask' | 'memory' | 'history';
  round?: number;
  startedAt: string;
  durationMs?: number;
  request: {
    /** Provider config label (or id) the call went through. */
    provider: string;
    model: string;
    system: string;
    systemStablePrefixChars?: number;
    messages: LlmMessage[];
    tools?: ToolDefinition[];
    temperature?: number;
    maxTokens?: number;
  };
  /** Present when the provider answered. */
  response?: { message: LlmMessage; stopReason: StopReason; usage: LlmUsage; model: string };
  /** Present when the call threw (aborts included). */
  error?: SerializedError;
}

/**
 * Whether a provider runs on this machine or the local network: the mock provider, or an
 * OpenAI-compatible endpoint whose host is loopback (`localhost`, `127.x`, `::1`), a private range
 * (`10.x`, `172.16–31.x`, `192.168.x`, link-local, `fc00::/7`, `fe80::/10`) or an mDNS `.local`
 * name. Anthropic and any other public host are cloud. A name that DNS might point anywhere (an
 * internal hostname without a dot, say) counts as not local: the check never resolves anything.
 */
export function isLocalProvider(config: { kind: string; baseUrl?: string }): boolean {
  if (config.kind === 'mock') return true;
  if (config.kind !== 'openai-compatible' || !config.baseUrl) return false;
  let host: string;
  try {
    host = new URL(config.baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (host.includes(':')) {
    if (host === '::1') return true;
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (mapped) return isLocalProvider({ kind: 'openai-compatible', baseUrl: `http://${mapped[1]}/` });
    return /^f[cd][0-9a-f]{0,2}:/.test(host) || /^fe[89ab][0-9a-f]?:/.test(host);
  }
  return false;
}
