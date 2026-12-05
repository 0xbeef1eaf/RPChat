import { describe, expect, it } from 'vitest';
import type { LlmChatRequest, ProviderConfig, StopReason } from '@rp/shared';
import { mergeSettings } from './defaults.js';
import { LlmHandler } from './handlers/llm.js';
import type { LlmHandlerOptions } from './handlers/llm.js';
import {
  buildVisionPrompt,
  coerceAnswer,
  coerceAnswerValue,
  looksLikeRefusal,
  parseVisionResponse,
  validateAnswerSpec,
  validateQuestion,
} from './vision.js';

describe('validateAnswerSpec / validateQuestion', () => {
  it('accepts identifier keys with boolean/number/string types', () => {
    expect(validateAnswerSpec({ pass: 'boolean', score: 'number', note: 'string' })).toEqual({ pass: 'boolean', score: 'number', note: 'string' });
    expect(validateAnswerSpec(undefined)).toBeUndefined();
    expect(validateAnswerSpec({})).toBeUndefined();
  });

  it('rejects bad shapes, keys and types', () => {
    expect(() => validateAnswerSpec(['pass'])).toThrow(/opts.answer must be an object/);
    expect(() => validateAnswerSpec({ 'bad key': 'boolean' })).toThrow(/must be an identifier/);
    expect(() => validateAnswerSpec({ pass: 'bool' })).toThrow(/"boolean", "number" or "string"/);
    expect(() => validateAnswerSpec(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, 'string'])))).toThrow(/at most 24/);
  });

  it('trims the question and refuses non-strings', () => {
    expect(validateQuestion('  is it red?  ')).toBe('is it red?');
    expect(validateQuestion('   ')).toBeUndefined();
    expect(() => validateQuestion(5)).toThrow(/must be a string/);
  });
});

describe('coerceAnswer', () => {
  it('holds each value to its type and drops what cannot be read honestly', () => {
    expect(coerceAnswerValue('Yes', 'boolean')).toBe(true);
    expect(coerceAnswerValue('false', 'boolean')).toBe(false);
    expect(coerceAnswerValue(1, 'boolean')).toBe(true);
    expect(coerceAnswerValue('maybe', 'boolean')).toBeUndefined();
    expect(coerceAnswerValue(2, 'boolean')).toBeUndefined();
    expect(coerceAnswerValue('7.5', 'number')).toBe(7.5);
    expect(coerceAnswerValue('80%', 'number')).toBe(80);
    expect(coerceAnswerValue('about 7', 'number')).toBeUndefined();
    expect(coerceAnswerValue(true, 'number')).toBeUndefined();
    expect(coerceAnswerValue(3, 'string')).toBe('3');
    expect(coerceAnswerValue({ a: 1 }, 'string')).toBeUndefined();
  });

  it('keeps only the asked-for keys and omits missing ones', () => {
    expect(coerceAnswer({ pass: 'yes', score: 'n/a', extra: 1 }, { pass: 'boolean', score: 'number', people: 'boolean' })).toEqual({ pass: true });
    expect(coerceAnswer(null, { pass: 'boolean' })).toEqual({});
  });
});

describe('buildVisionPrompt', () => {
  it('asks for prose without an answer spec and for schema-shaped JSON with one', () => {
    const plain = buildVisionPrompt({ question: 'What colour is the car?' }, { kind: 'image', frames: 1 });
    expect(plain.schema).toBeUndefined();
    expect(plain.text).toContain('Question: What colour is the car?');

    const structured = buildVisionPrompt({ answer: { pass: 'boolean' } }, { kind: 'video', frames: 4, durationSec: 12.34 });
    expect(structured.text).toContain('4 frames taken at even intervals through a 12.3-second video');
    expect(structured.text).toContain('one answer for the whole video');
    expect(structured.schema).toMatchObject({
      required: ['description', 'refused', 'answer'],
      properties: { answer: { properties: { pass: { type: 'boolean' } }, required: ['pass'], additionalProperties: false } },
    });
  });
});

describe('parseVisionResponse', () => {
  it('returns prose as the description', () => {
    expect(parseVisionResponse('<think>hmm</think>A red car on a street.', {}, 'm')).toEqual({ description: 'A red car on a street.' });
  });

  it('parses and coerces a JSON answer, also when the keys are flattened', () => {
    const spec = { answer: { pass: 'boolean', score: 'number' } } as const;
    expect(parseVisionResponse('```json\n{"description":"a sign","refused":false,"answer":{"pass":"true","score":"8"}}\n```', spec, 'm')).toEqual({
      description: 'a sign',
      answer: { pass: true, score: 8 },
    });
    expect(parseVisionResponse('{"description":"a sign","pass":false}', spec, 'm')).toEqual({ description: 'a sign', answer: { pass: false } });
  });

  it('falls back to the text with an empty answer when there is no JSON', () => {
    expect(parseVisionResponse('A dog in a park.', { answer: { dog: 'boolean' } }, 'm')).toEqual({ description: 'A dog in a park.', answer: {} });
  });

  it('turns refusals into CAPABILITY_FAILED with reason "refused"', () => {
    const refused = { code: 'CAPABILITY_FAILED', details: { reason: 'refused', model: 'm' } };
    expect(() => parseVisionResponse("I'm sorry, but I can't help with describing this image.", {}, 'm')).toThrow(expect.objectContaining(refused));
    expect(() => parseVisionResponse('{"description":"","refused":true,"answer":{}}', { answer: { pass: 'boolean' } }, 'm')).toThrow(expect.objectContaining(refused));
    expect(() => parseVisionResponse('I cannot assist with that request.', { answer: { pass: 'boolean' } }, 'm')).toThrow(expect.objectContaining(refused));
  });

  it('does not mistake a description for a refusal', () => {
    expect(looksLikeRefusal('Sorry-looking dog sitting on a porch, ears down.')).toBe(false);
    expect(looksLikeRefusal(`I can't see the face clearly, but ${'the person is standing in a kitchen. '.repeat(20)}`)).toBe(false);
    expect(looksLikeRefusal("I'm unable to describe explicit images.")).toBe(true);
  });
});

describe('LlmHandler.look', () => {
  function make(opts: {
    providers: ProviderConfig[];
    vision?: { providerId?: string; model?: string; localOnly?: boolean };
    session?: { providerId?: string; model?: string };
    reply?: string;
    stopReason?: StopReason;
  }): { handler: LlmHandler; requests: Array<{ config: ProviderConfig; request: LlmChatRequest }> } {
    const requests: Array<{ config: ProviderConfig; request: LlmChatRequest }> = [];
    const settings = mergeSettings({ providers: opts.providers, defaultProviderId: opts.providers[0]?.id, vision: { localOnly: false, maxImagePx: 1024, ...opts.vision } });
    const handler = new LlmHandler({
      settings: {
        get: async () => settings,
        resolveProvider: async (id?: string) => {
          const found = settings.providers.find((p) => p.id === (id ?? settings.defaultProviderId));
          if (!found) throw new Error(`LLM provider "${id}" is not configured.`);
          return found;
        },
      } as unknown as LlmHandlerOptions['settings'],
      providerFactory: (config) =>
        ({
          chat: async (request: LlmChatRequest) => {
            requests.push({ config, request });
            return { message: { role: 'assistant', content: [{ type: 'text', text: opts.reply ?? 'A cat.' }] }, usage: { inputTokens: 1, outputTokens: 1 }, stopReason: opts.stopReason ?? 'end', model: request.model };
          },
        }) as never,
      timers: {} as never,
      sessions: { get: async () => opts.session },
      chat: () => ({}) as never,
    });
    return { handler, requests };
  }
  const image = [{ mime: 'image/jpeg' as const, data: 'AAAA' }];
  const cloud: ProviderConfig = { id: 'cloud', kind: 'anthropic', label: 'Claude', model: 'claude-x' };
  const local: ProviderConfig = { id: 'local', kind: 'openai-compatible', label: 'Ollama', model: 'qwen-vl', baseUrl: 'http://127.0.0.1:11434/v1', supportsVision: true };

  it('uses the session provider by default and the vision provider and model when set', async () => {
    const a = make({ providers: [cloud, local], session: { providerId: 'cloud', model: 'claude-y' } });
    await a.handler.look('s', image, {}, { kind: 'image', frames: 1 });
    expect(a.requests[0]!.config.id).toBe('cloud');
    expect(a.requests[0]!.request.model).toBe('claude-y');

    const b = make({ providers: [cloud, local], vision: { providerId: 'local', model: 'qwen3-vl:8b' }, session: { providerId: 'cloud' } });
    const result = await b.handler.look('s', image, { answer: { cat: 'boolean' } }, { kind: 'image', frames: 1 });
    expect(b.requests[0]!.config.id).toBe('local');
    expect(b.requests[0]!.request.model).toBe('qwen3-vl:8b');
    expect(b.requests[0]!.request.responseFormat).toMatchObject({ type: 'json_schema', name: 'vision_answer' });
    expect(b.requests[0]!.request.messages[0]!.content[0]).toEqual({ type: 'image', mime: 'image/jpeg', data: 'AAAA' });
    expect(result).toEqual({ description: 'A cat.', answer: {} });
  });

  it('refuses a cloud model when local only is on, before sending anything', async () => {
    const { handler, requests } = make({ providers: [cloud], vision: { localOnly: true } });
    await expect(handler.look('s', image, {}, { kind: 'image', frames: 1 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'not-local', providerId: 'cloud' } });
    expect(requests).toHaveLength(0);
    const ok = make({ providers: [local], vision: { localOnly: true } });
    await expect(ok.handler.look('s', image, {}, { kind: 'image', frames: 1 })).resolves.toEqual({ description: 'A cat.' });
  });

  it('reports a provider without vision, and no provider at all, as not-configured', async () => {
    const blind = make({ providers: [{ ...local, supportsVision: false }] });
    await expect(blind.handler.look('s', image, {}, { kind: 'image', frames: 1 })).rejects.toMatchObject({ details: { reason: 'not-configured' } });
    const none = make({ providers: [], vision: {} });
    await expect(none.handler.look('s', image, {}, { kind: 'image', frames: 1 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'not-configured' } });
  });

  it("treats the provider's refusal stop as a refusal", async () => {
    const { handler } = make({ providers: [cloud], stopReason: 'refusal', reply: '' });
    await expect(handler.look('s', image, {}, { kind: 'image', frames: 1 })).rejects.toMatchObject({ details: { reason: 'refused' } });
  });

  it('describeImage (screen.look) follows the vision provider too', async () => {
    const { handler, requests } = make({ providers: [cloud, local], vision: { providerId: 'local' } });
    expect(await handler.describeImage('s', 'AAAA')).toBe('A cat.');
    expect(requests[0]!.config.id).toBe('local');
  });
});

describe('vision settings', () => {
  it('defaults and clamps the max image size', () => {
    expect(mergeSettings({}).vision).toEqual({ localOnly: false, maxImagePx: 1024 });
    expect(mergeSettings({ vision: { localOnly: true, maxImagePx: 99_999 } }).vision).toEqual({ localOnly: true, maxImagePx: 2048 });
    expect(mergeSettings({ vision: { localOnly: false, maxImagePx: 10 } }).vision.maxImagePx).toBe(512);
  });
});
