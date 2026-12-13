import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@rp/shared';
import { EMPTY_REPLY_ERROR, EMPTY_RETRY_BASE_MAX_TOKENS, EMPTY_RETRY_MAX_TOKENS_CAP, retryMaxTokens } from './action-loop.js';
import { ECHO_REF, MINIMAL_DIR, createTestEngine, runAction } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

let t: TestEngine | undefined;

afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

function recordingLogger(): { warnings: string[]; logger: { debug(): void; info(): void; warn(m: string): void; error(): void } } {
  const warnings: string[] = [];
  return {
    warnings,
    logger: { debug: () => undefined, info: () => undefined, warn: (m: string) => void warnings.push(m), error: () => undefined },
  };
}

async function reply(engine: TestEngine): Promise<ChatMessage> {
  await engine.engine.packs.install(MINIMAL_DIR);
  const session = await engine.engine.sessions.create({ characterRef: ECHO_REF });
  await engine.engine.chat.send(session.id, 'hello?');
  const messages = await engine.engine.sessions.messages(session.id);
  return messages.at(-1)!;
}

describe('empty replies', () => {
  it('first asks again with thinking on and twice the max tokens, and keeps that answer', async () => {
    // A thinking model that spent the whole max-tokens budget thinking: no text, stop "length".
    t = await createTestEngine({
      script: [{ text: '', reasoning: 'Hmm, let me think about how to greet them…', stopReason: 'max_tokens' }, { text: 'Hi there!' }],
    });
    const message = await reply(t);

    expect(message.role).toBe('assistant');
    expect(message.content).toBe('Hi there!');
    expect(message.error).toBeUndefined();
    expect(t.provider.requests).toHaveLength(2);
    expect(t.provider.requests[0]!.reasoningEffort).toBeUndefined();
    expect(t.provider.requests[0]!.maxTokens).toBeUndefined();
    // Still thinking, still with tools: only the budget grows (no configured max: 2 × 4096).
    expect(t.provider.requests[1]!.reasoningEffort).toBeUndefined();
    expect(t.provider.requests[1]!.maxTokens).toBe(2 * EMPTY_RETRY_BASE_MAX_TOKENS);
    expect(t.provider.requests[1]!.tools).toHaveLength(1);
    // The thinking never reaches the chat.
    expect(message.content).not.toContain('Hmm');
  });

  it('turns thinking off only when the larger budget came back empty too', async () => {
    t = await createTestEngine({
      script: [
        { text: '', reasoning: 'thinking…', stopReason: 'max_tokens' },
        { text: '', reasoning: 'still thinking…', stopReason: 'max_tokens' },
        { text: 'Hi there!' },
      ],
    });
    const message = await reply(t);

    expect(message.content).toBe('Hi there!');
    expect(message.error).toBeUndefined();
    expect(t.provider.requests.map((r) => [r.reasoningEffort, r.maxTokens])).toEqual([
      [undefined, undefined],
      [undefined, 8192],
      ['none', 8192],
    ]);
  });

  it('runs the tool call a reply without thinking writes as text', async () => {
    const markup = '<execute_tool>\nrun_action({ purpose: "Wave", code: "return lib.wave();" })\n</execute_tool>';
    t = await createTestEngine({
      script: [
        { text: '', stopReason: 'max_tokens' },
        { text: '', stopReason: 'max_tokens' },
        { text: `*waves* ${markup}` },
        { text: 'Hi!' },
      ],
      runnerHandler: async () => 'waved',
    });
    const message = await reply(t);

    expect(t.provider.requests).toHaveLength(4);
    expect(t.runner.requests.map((r) => r.code)).toEqual(['return lib.wave();']);
    expect(message.actions?.map((a) => [a.purpose, a.source])).toEqual([['Wave', 'tool']]);
    expect(message.content).toBe('*waves*\n\nHi!');
    expect(message.error).toBeUndefined();
  });

  it('doubles a configured max tokens, capped', () => {
    expect(retryMaxTokens(1000, 1000)).toBe(2000);
    expect(retryMaxTokens(undefined, 3000)).toBe(8192);
    expect(retryMaxTokens(undefined, 6000)).toBe(12000);
    expect(retryMaxTokens(undefined, 0)).toBe(8192);
    expect(retryMaxTokens(12000, 12000)).toBe(EMPTY_RETRY_MAX_TOKENS_CAP);
    expect(retryMaxTokens(EMPTY_RETRY_MAX_TOKENS_CAP, 0)).toBeUndefined();
  });

  it('retries a blank reply that did not think too, and one that only thought in <think> tags', async () => {
    t = await createTestEngine({ script: [{ text: '  \n' }, { text: '<think>pondering</think>\n' }] });
    const message = await reply(t);
    expect(t.provider.requests).toHaveLength(2);
    // Stopped without running out of tokens: more of them would not help, so straight to no thinking.
    expect(t.provider.requests[1]!.reasoningEffort).toBe('none');
    expect(t.provider.requests[1]!.maxTokens).toBeUndefined();
    // Empty both times: nothing blank (or thought-only) is kept, and the user is told.
    expect(message.content).toBe('');
    expect(message.error).toMatchObject({ code: 'LLM_PROVIDER', message: EMPTY_REPLY_ERROR });
  });

  it('shows an error instead of a blank when the retry is empty too, and logs why', async () => {
    const { warnings, logger } = recordingLogger();
    t = await createTestEngine({
      logger,
      script: [
        { text: '', reasoning: 'thinking…', stopReason: 'max_tokens' },
        { text: '', stopReason: 'end' },
        { text: '', stopReason: 'end' },
      ],
    });
    const message = await reply(t);

    expect(t.provider.requests).toHaveLength(3);
    expect(message.content).toBe('');
    expect(message.error).toMatchObject({ code: 'LLM_PROVIDER', message: EMPTY_REPLY_ERROR });
    expect(message.error?.details).toMatchObject({ provider: 'Mock', model: 'mock-model' });
    expect(t.events.some((e) => e.type === 'error' && e.error.message === EMPTY_REPLY_ERROR)).toBe(true);
    const warning = warnings.find((w) => w.includes('empty reply'));
    expect(warning).toContain('provider "Mock"');
    expect(warning).toContain('model "mock-model"');
    expect(warning).toContain('stop max_tokens');
    expect(warning).toContain('chars of reasoning');
  });

  it('shows the empty-reply error when the retry itself fails', async () => {
    let calls = 0;
    t = await createTestEngine({
      respond: () => {
        calls += 1;
        if (calls === 1) return { text: '' };
        throw new Error('unknown reasoning_effort "none"');
      },
    });
    const message = await reply(t);
    expect(message.content).toBe('');
    expect(message.error).toMatchObject({ code: 'LLM_PROVIDER', message: EMPTY_REPLY_ERROR });
  });

  it('leaves a turn that only acted alone', async () => {
    t = await createTestEngine({
      script: [{ toolCalls: [runAction('return 1;', 'do it', 'tu_1')] }, { text: '' }],
      runnerHandler: async () => 1,
    });
    const message = await reply(t);

    // No retry: the turn did something, it just had nothing to add.
    expect(t.provider.requests).toHaveLength(2);
    expect(t.provider.requests.every((r) => r.reasoningEffort === undefined)).toBe(true);
    expect(message.actions).toHaveLength(1);
    expect(message.content).toBe('');
    expect(message.error).toBeUndefined();
  });
});

describe('empty replies: a refused retry', () => {
  it('goes on to the retry without thinking when the larger budget is refused', async () => {
    let calls = 0;
    t = await createTestEngine({
      respond: () => {
        calls += 1;
        if (calls === 1) return { text: '', stopReason: 'max_tokens' };
        if (calls === 2) throw new Error('max_tokens too large');
        return { text: 'Hi!' };
      },
    });
    const message = await reply(t);
    expect(message.content).toBe('Hi!');
    expect(message.error).toBeUndefined();
    expect(t.provider.requests.map((r) => [r.reasoningEffort, r.maxTokens])).toEqual([
      [undefined, undefined],
      [undefined, 8192],
      ['none', undefined],
    ]);
  });
});
