/**
 * `ChatService.callTurn` / `callLine`: the exchanges of a live voice call (`sdk.voice.call`) are
 * kept in the conversation like any other, with the call's notes on its turns only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { ECHO_REF, MINIMAL_DIR, createTestEngine } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

let t: TestEngine | undefined;

afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

const VIA = { kind: 'call', channel: 'voice call' };

describe('callTurn', () => {
  it('keeps what was said on the call, runs a turn with the call notes and answers its words', async () => {
    t = await createTestEngine({ script: [{ text: 'Hey you. Missed me?' }, { text: 'Plain.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await t.engine.chat.callLine(session.id, 'Hi, it is me.');
    const said = await t.engine.chat.callTurn(session.id, ' hello? ', { via: VIA, turnNotes: ['You are on a call.', ''] });
    expect(said).toBe('Hey you. Missed me?');
    const system = t.provider.requests.at(-1)!.system;
    expect(system).toContain('<turn_note>');
    expect(system).toContain('- You are on a call.');
    const messages = await t.engine.sessions.messages(session.id);
    const tail = messages.slice(-3).map((m) => ({ role: m.role, content: m.content, via: m.via }));
    expect(tail).toEqual([
      { role: 'assistant', content: 'Hi, it is me.', via: undefined },
      { role: 'user', content: 'hello?', via: VIA },
      { role: 'assistant', content: 'Hey you. Missed me?', via: undefined },
    ]);
    // The note was for the call's turn only.
    await t.engine.chat.send(session.id, 'and now typed');
    expect(t.provider.requests.at(-1)!.system).not.toContain('<turn_note>');
  });

  it('answers nothing when cancelled before it starts, and refuses empty text', async () => {
    t = await createTestEngine({ script: [{ text: 'Never said.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const abort = new AbortController();
    abort.abort();
    expect(await t.engine.chat.callTurn(session.id, 'hi', { via: VIA, signal: abort.signal })).toBe('');
    expect(t.provider.requests).toHaveLength(0);
    await expect(t.engine.chat.callTurn(session.id, '  ', { via: VIA })).rejects.toThrow(/non-empty/);
  });
});
