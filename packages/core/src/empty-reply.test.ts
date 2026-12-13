import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@rp/shared';
import { EMPTY_REPLY_ERROR } from './action-loop.js';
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
  it('asks once more without thinking and keeps that answer', async () => {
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
    expect(t.provider.requests[1]!.reasoningEffort).toBe('none');
    // The thinking never reaches the chat.
    expect(message.content).not.toContain('Hmm');
  });

  it('retries a blank reply that did not think too, and one that only thought in <think> tags', async () => {
    t = await createTestEngine({ script: [{ text: '  \n' }, { text: '<think>pondering</think>\n' }] });
    const message = await reply(t);
    expect(t.provider.requests).toHaveLength(2);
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
      ],
    });
    const message = await reply(t);

    expect(t.provider.requests).toHaveLength(2);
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
