/**
 * `sdk.vision.look`: the model-facing half. The host turns an asset into images (one still, or
 * evenly spaced frames of a video); this module writes the prompt, reads the answer back and holds
 * the structured `answer` to the types the caller asked for. Everything here is pure so it can be
 * tested without a model.
 */
import type { Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { extractJsonObject } from '@rp/llm';

export type VisionAnswerType = 'boolean' | 'number' | 'string';
export type VisionAnswerSpec = Record<string, VisionAnswerType>;

export const VISION_QUESTION_MAX_CHARS = 2_000;
export const VISION_ANSWER_MAX_KEYS = 24;
const ANSWER_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const ANSWER_TYPES: ReadonlySet<string> = new Set(['boolean', 'number', 'string']);
/** A string answer longer than this is cut; the field is for a word or a sentence, not an essay. */
export const VISION_STRING_ANSWER_MAX_CHARS = 2_000;

/** What a caller passes as `opts.question` / `opts.answer`, checked. */
export interface VisionRequest {
  question?: string;
  answer?: VisionAnswerSpec;
}

/** What the images are, so the prompt can say so. */
export interface VisionSubject {
  kind: 'image' | 'video';
  /** Number of frames attached (1 for an image). */
  frames: number;
  /** Video length in seconds, when known. */
  durationSec?: number;
}

export interface VisionPrompt {
  system: string;
  text: string;
  /** JSON schema for providers that can constrain the answer; only when `answer` was asked for. */
  schema?: Record<string, unknown>;
}

export interface VisionResult {
  description: string;
  answer?: Record<string, Json>;
}


export const VISION_DEFAULT_FRAMES = 4;
export const VISION_MAX_FRAMES = 16;
/** Per-call `maxSize` may go below the Settings range (a quick, coarse check) but not above it. */
export const VISION_MAX_SIZE_MIN = 256;
export const VISION_MAX_SIZE_MAX = 2048;

/** `sdk.vision.look`'s options, checked. Shared by the desktop's and the server's handlers so they cannot drift. */
export interface LookOptions {
  request: VisionRequest;
  frames: number;
  maxSize?: number;
}

/** `opts` of `look` → checked values. Unknown keys are ignored. */
export function parseLookOptions(value: unknown): LookOptions {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  const o = (value ?? {}) as Record<string, unknown>;
  const request: VisionRequest = {};
  const question = validateQuestion(o.question);
  if (question !== undefined) request.question = question;
  const answer = validateAnswerSpec(o.answer);
  if (answer !== undefined) request.answer = answer;
  let frames = VISION_DEFAULT_FRAMES;
  if (o.frames !== undefined && o.frames !== null) {
    if (typeof o.frames !== 'number' || !Number.isInteger(o.frames) || o.frames < 1 || o.frames > VISION_MAX_FRAMES) {
      throw new RpError('INVALID_ARGUMENT', `opts.frames must be a whole number from 1 to ${VISION_MAX_FRAMES}`);
    }
    frames = o.frames;
  }
  const out: LookOptions = { request, frames };
  if (o.maxSize !== undefined && o.maxSize !== null) {
    if (typeof o.maxSize !== 'number' || !Number.isFinite(o.maxSize)) throw new RpError('INVALID_ARGUMENT', 'opts.maxSize must be a number of pixels');
    out.maxSize = Math.min(VISION_MAX_SIZE_MAX, Math.max(VISION_MAX_SIZE_MIN, Math.round(o.maxSize)));
  }
  return out;
}

/** `opts.question` → trimmed string or undefined. */
export function validateQuestion(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.question must be a string');
  const q = value.trim();
  if (q.length > VISION_QUESTION_MAX_CHARS) throw new RpError('INVALID_ARGUMENT', `opts.question must be at most ${VISION_QUESTION_MAX_CHARS} characters`);
  return q.length > 0 ? q : undefined;
}

/** `opts.answer` → a checked `{ key: type }` map, or undefined when absent/empty. */
export function validateAnswerSpec(value: unknown): VisionAnswerSpec | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new RpError('INVALID_ARGUMENT', 'opts.answer must be an object like { pass: "boolean", score: "number", note: "string" }');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  if (entries.length > VISION_ANSWER_MAX_KEYS) throw new RpError('INVALID_ARGUMENT', `opts.answer may have at most ${VISION_ANSWER_MAX_KEYS} keys`);
  const out: VisionAnswerSpec = {};
  for (const [key, type] of entries) {
    if (!ANSWER_KEY.test(key)) throw new RpError('INVALID_ARGUMENT', `opts.answer key "${key}" must be an identifier ([A-Za-z_][A-Za-z0-9_]*, up to 64 characters)`);
    if (typeof type !== 'string' || !ANSWER_TYPES.has(type)) {
      throw new RpError('INVALID_ARGUMENT', `opts.answer.${key} must be "boolean", "number" or "string"`);
    }
    out[key] = type as VisionAnswerType;
  }
  return out;
}

const SYSTEM =
  'You look at pictures for a companion app and report what they show. Describe plainly, factually and specifically what is visible, ' +
  'whatever it is, including people, clothing or its absence, text and setting. Never invent details you cannot see; say so when something is unclear.';

/** The JSON schema of a structured answer (OpenAI `strict` mode: every key required, nothing extra). */
export function visionSchema(spec: VisionAnswerSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (const [key, type] of Object.entries(spec)) properties[key] = { type };
  return {
    type: 'object',
    properties: {
      description: { type: 'string' },
      refused: { type: 'boolean' },
      answer: { type: 'object', properties, required: Object.keys(spec), additionalProperties: false },
    },
    required: ['description', 'refused', 'answer'],
    additionalProperties: false,
  };
}

function subjectLine(subject: VisionSubject): string {
  if (subject.kind === 'image') return 'One image is attached.';
  const length = subject.durationSec !== undefined && Number.isFinite(subject.durationSec) ? ` ${Math.round(subject.durationSec * 10) / 10}-second` : '';
  return subject.frames === 1
    ? `One frame from the middle of a${length} video is attached; answer about the video as far as this frame shows it.`
    : `${subject.frames} frames taken at even intervals through a${length} video are attached, in order. Treat them together as one clip and give one answer for the whole video.`;
}

export function buildVisionPrompt(request: VisionRequest, subject: VisionSubject): VisionPrompt {
  const lines = [subjectLine(subject)];
  if (request.question) lines.push(`Question: ${request.question}`);
  if (!request.answer) {
    lines.push(request.question ? 'Answer the question, then describe what is shown in a few sentences.' : 'Describe what is shown in a few sentences.');
    return { system: SYSTEM, text: lines.join('\n') };
  }
  const example: Record<string, string> = {};
  for (const [key, type] of Object.entries(request.answer)) example[key] = type === 'boolean' ? 'true or false' : type === 'number' ? 'a number' : 'a short string';
  lines.push(
    'Reply with one JSON object and nothing else, in this shape:',
    JSON.stringify({ description: 'what is shown, in a few sentences', refused: false, answer: example }),
    `Fill every key of "answer" with a value of the stated type${request.question ? ', answering the question' : ''}. ` +
      'Set "refused" to true only if you will not look at or describe these images at all.',
  );
  return { system: SYSTEM, text: lines.join('\n'), schema: visionSchema(request.answer) };
}

const REFUSAL_START =
  /^(?:(?:i['’]?m|i am) (?:sorry|unable|not able)|sorry,|i apologi[sz]e|unfortunately,? i|as an ai|i (?:can(?:no|['’])t|cannot|won['’]?t|will not|must decline|do not feel comfortable|don['’]t feel comfortable))\b/i;
const REFUSAL_TOPIC = /\b(?:help|assist|describe|provide|analy[sz]e|comply|process|view|look|identify|engage|discuss|that request|this request|this image|these images|explicit|sexual|nud)/i;

/**
 * Whether a free-text answer is the model declining rather than describing. Short answers that open
 * like a refusal ("I'm sorry, but I can't help with that") and talk about the request count; a long
 * description that happens to start with "Sorry" does not.
 */
export function looksLikeRefusal(text: string): boolean {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (t.length === 0 || t.length > 600) return false;
  return REFUSAL_START.test(t) && REFUSAL_TOPIC.test(t);
}

/** One value held to its declared type; `undefined` when it cannot honestly be read as that type. */
export function coerceAnswerValue(value: unknown, type: VisionAnswerType): Json | undefined {
  switch (type) {
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined;
      if (typeof value === 'string') {
        const v = value.trim().toLowerCase().replace(/[.!]$/, '');
        if (['true', 'yes', 'y', '1'].includes(v)) return true;
        if (['false', 'no', 'n', '0'].includes(v)) return false;
      }
      return undefined;
    case 'number':
      if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
      if (typeof value === 'string' && /^\s*[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?\s*%?\s*$/i.test(value)) {
        const n = Number.parseFloat(value);
        return Number.isFinite(n) ? n : undefined;
      }
      return undefined;
    case 'string':
      if (typeof value === 'string') return value.trim().slice(0, VISION_STRING_ANSWER_MAX_CHARS);
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
      if (typeof value === 'boolean') return String(value);
      return undefined;
  }
}

/** Only the asked-for keys, each held to its type; keys the model left out or got wrong are omitted. */
export function coerceAnswer(raw: unknown, spec: VisionAnswerSpec): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const given = raw as Record<string, unknown>;
  for (const [key, type] of Object.entries(spec)) {
    const value = coerceAnswerValue(given[key], type);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Strip a reasoning model's `<think>` block and surrounding whitespace. */
function cleanText(raw: string): string {
  return raw.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim();
}

/** The error a refusal becomes: `CAPABILITY_FAILED` with `details.reason: "refused"`. */
export function refusedError(model: string, text?: string): RpError {
  const said = text ? `: "${text.slice(0, 200)}"` : '';
  return new RpError(
    'CAPABILITY_FAILED',
    `The vision model (${model}) refused to describe this${said}. The user can pick a different model (a local one, for private pictures) under Settings → Providers → Vision.`,
    { reason: 'refused', model },
  );
}

/**
 * The model's reply → the result. Throws `refusedError` when the model declined (a `refused: true`
 * JSON answer, or free text that reads like a refusal and is not a description).
 */
export function parseVisionResponse(raw: string, request: VisionRequest, model: string): VisionResult {
  const text = cleanText(raw);
  if (!request.answer) {
    if (looksLikeRefusal(text)) throw refusedError(model, text);
    if (text.length === 0) throw new RpError('CAPABILITY_FAILED', `The vision model (${model}) returned an empty answer`, { reason: 'empty', model });
    return { description: text };
  }
  const json = extractJsonObject(raw);
  let parsed: unknown;
  if (json !== undefined) {
    try {
      parsed = JSON.parse(json);
    } catch {
      parsed = undefined;
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    // No usable JSON: a refusal in prose, or a model that ignored the format and just described.
    if (looksLikeRefusal(text)) throw refusedError(model, text);
    if (text.length === 0) throw new RpError('CAPABILITY_FAILED', `The vision model (${model}) returned an empty answer`, { reason: 'empty', model });
    return { description: text, answer: {} };
  }
  const obj = parsed as Record<string, unknown>;
  const description = typeof obj.description === 'string' ? obj.description.trim() : '';
  if (obj.refused === true || (description.length > 0 && looksLikeRefusal(description) && Object.keys(coerceAnswer(obj.answer, request.answer)).length === 0)) {
    throw refusedError(model, description || undefined);
  }
  // Some models flatten the answer keys into the top level instead of nesting them under "answer".
  const answerSource = obj.answer && typeof obj.answer === 'object' && !Array.isArray(obj.answer) ? obj.answer : obj;
  return { description, answer: coerceAnswer(answerSource, request.answer) };
}
