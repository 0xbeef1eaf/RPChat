import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@rp/shared';
import { ECHO_REF, MINIMAL_DIR, createTestEngine } from './test/helpers.js';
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

/** Everything streamed to clients for the assistant's reply. */
function streamed(engine: TestEngine): string {
  return engine.events.map((e) => (e.type === 'text-delta' ? e.delta : '')).join('');
}

const TAMMY = [
  "She's right here.",
  '<execute_tool>',
  'run_action(',
  '  {',
  '    purpose: "Send a message to Tammy",',
  '    code: "return await lib.send({ text: \\"Hey, she\'s asking for you. 😉\\" });"',
  '  }',
  ')',
  '</execute_tool>',
].join('\n');

describe('tool calls written as text', () => {
  it('runs an <execute_tool> call as a real run_action and never shows the markup', async () => {
    t = await createTestEngine({ script: [{ text: TAMMY }, { text: 'Done, I texted her.' }], runnerHandler: async () => 'sent' });
    const message = await reply(t);

    expect(t.runner.requests.map((r) => r.code)).toEqual(['return await lib.send({ text: "Hey, she\'s asking for you. 😉" });']);
    expect(message.actions?.map((a) => [a.purpose, a.source, a.result?.ok])).toEqual([['Send a message to Tammy', 'tool', true]]);
    expect(message.content).toBe("She's right here.\n\nDone, I texted her.");
    expect(streamed(t)).not.toMatch(/execute_tool|run_action|lib\./);

    // The next round sees a native tool call answered by a tool result, not the markup.
    const next = t.provider.requests[1]!.messages;
    const call = next.at(-2)!;
    expect(call.content.map((p) => p.type)).toEqual(['text', 'tool_use']);
    expect(call.content[0]).toEqual({ type: 'text', text: "She's right here." });
    const use = call.content[1] as { id: string; input: unknown };
    expect(use.input).toMatchObject({ purpose: 'Send a message to Tammy' });
    expect(next.at(-1)!.content[0]).toMatchObject({ type: 'tool_result', toolUseId: use.id });
  });

  it('runs a bare lib.x(...) line with a generic purpose', async () => {
    t = await createTestEngine({
      script: [{ text: "Let's get you something cosy.\nlib.challenge({ kind: 'shopping', id: 'cosy-outfit' })" }, { text: 'Off we go!' }],
      runnerHandler: async () => null,
    });
    const message = await reply(t);
    expect(t.runner.requests.map((r) => r.code)).toEqual(["lib.challenge({ kind: 'shopping', id: 'cosy-outfit' })"]);
    expect(message.actions?.[0]?.purpose).toBe('Run lib.challenge');
    expect(message.content).toBe("Let's get you something cosy.\n\nOff we go!");
    expect(streamed(t)).not.toContain('lib.');
  });

  it('reads single-quoted and JSON variants', async () => {
    t = await createTestEngine({
      script: [
        { text: "<tool_call>run_action({ purpose: 'One', code: 'return lib.a(\\'x\\');' })</tool_call>" },
        { text: '```tool_code\n{"name": "run_action", "arguments": {"purpose": "Two", "code": "return lib.b();"}}\n```' },
        { text: 'Both done.' },
      ],
      runnerHandler: async () => null,
    });
    const message = await reply(t);
    expect(t.runner.requests.map((r) => r.code)).toEqual(["return lib.a('x');", 'return lib.b();']);
    expect(message.actions?.map((a) => a.purpose)).toEqual(['One', 'Two']);
    expect(message.content).toBe('Both done.');
  });

  it('drops markup it cannot parse, logs it, and does not show it', async () => {
    const { warnings, logger } = recordingLogger();
    t = await createTestEngine({
      logger,
      script: [{ text: 'Sure!\n<execute_tool>\nrun_action({ purpose: "x", code: someVariable })\n</execute_tool>' }],
    });
    const message = await reply(t);
    expect(t.runner.requests).toHaveLength(0);
    expect(message.content).toBe('Sure!');
    expect(streamed(t)).toBe('Sure!\n');
    const warning = warnings.find((w) => w.includes('could not be parsed'));
    expect(warning).toContain('code: someVariable');
  });

  it('does not run prose that mentions lib.', async () => {
    const prose = 'You can use lib.send to text me.\nlib.send() is how, by the way.';
    t = await createTestEngine({ script: [{ text: prose }] });
    const message = await reply(t);
    expect(t.runner.requests).toHaveLength(0);
    expect(message.content).toBe(prose);
    expect(message.actions).toBeUndefined();
  });

  it('runs text calls in fenced mode too, answering them as text', async () => {
    t = await createTestEngine({
      useToolCalling: false,
      script: [{ text: 'Hold on.\n<tool_call>run_action({ purpose: "Wave", code: "return lib.wave();" })</tool_call>' }, { text: 'There.' }],
      runnerHandler: async () => null,
    });
    const message = await reply(t);
    expect(message.actions?.map((a) => a.source)).toEqual(['fenced']);
    expect(message.content).toBe('Hold on.\n\nThere.');
    const results = t.provider.requests[1]!.messages.at(-1)!.content[0] as { type: string; text: string };
    expect(results.text).toMatch(/^<action_result>/);
  });
});
