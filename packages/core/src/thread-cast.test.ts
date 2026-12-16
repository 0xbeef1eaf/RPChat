import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext, ChatAttachment, Json } from '@rp/shared';
import { parseCast } from './services/threads.js';
import { transcriptToMessages } from './prompt.js';
import { ECHO_REF, MINIMAL_DIR, MINIMAL_ID, createTestEngine } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

let t: TestEngine | undefined;

afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

function ctxFor(sessionId: string): ActionContext {
  return { packId: MINIMAL_ID, characterId: 'echo', sessionId, packRoot: t!.engine.packs.getLoaded(MINIMAL_ID).root, trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
}

const invoke = (context: ActionContext, module: string, method: string, ...args: Json[]) =>
  t!.engine.dispatcher.invoke({ callId: `${module}.${method}`, module, method, args, context });

async function value<T>(p: ReturnType<typeof invoke>): Promise<T> {
  const r = (await p) as { ok: boolean; value?: unknown; error?: unknown };
  if (!r.ok) throw new Error(`call failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

const avatars = async (attach: unknown): Promise<ChatAttachment[]> =>
  (attach as string[]).map((p) => ({ kind: p.endsWith('.mp3') ? 'audio' : 'image', blob: `pack:${MINIMAL_ID}/${p.replace(/^home:/, '')}`, mime: 'image/png', size: 10, name: p }));

const CAST = [
  { id: 'mika', name: 'Mika', avatar: 'friends/mika.png', color: '#E86FA8' },
  { id: 'bex', name: 'Bex' },
];

async function castThread(script: Array<{ text: string }> = []) {
  t = await createTestEngine({ script, chatAttachments: avatars });
  await t.engine.packs.install(MINIMAL_DIR);
  const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
  await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'girls', title: 'the girls ♡', cast: CAST }));
  const thread = (await t.engine.sessions.threadsOf(main.id)).find((s) => s.thread?.id === 'girls')!;
  return { main, thread };
}

describe('thread cast', () => {
  it('keeps the cast with avatars as blob ids, lists it, and null removes it', async () => {
    const { main, thread } = await castThread();
    expect(thread.thread!.cast).toEqual([
      { id: 'mika', name: 'Mika', avatar: `pack:${MINIMAL_ID}/friends/mika.png`, color: '#e86fa8' },
      { id: 'bex', name: 'Bex' },
    ]);
    const listed = await value<Array<{ cast?: unknown }>>(invoke(ctxFor(main.id), 'chat', 'threads.list'));
    expect(listed[0]!.cast).toEqual(thread.thread!.cast);
    // Created again without cast: unchanged. With null: gone.
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'girls', title: 'the girls ♡' }));
    expect((await t!.engine.sessions.get(thread.id))!.thread!.cast).toHaveLength(2);
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'girls', title: 'the girls ♡', cast: null }));
    expect((await t!.engine.sessions.get(thread.id))!.thread!.cast).toBeUndefined();
  });

  it('checks the cast', () => {
    expect(() => parseCast([{ id: 'a b', name: 'A' }])).toThrow(/id must be/);
    expect(() => parseCast([{ id: 'a', name: '' }])).toThrow(/name must be/);
    expect(() => parseCast([{ id: 'a', name: 'A: B' }])).toThrow(/name must be/);
    expect(() => parseCast([{ id: 'a', name: 'A' }, { id: 'b', name: 'a' }])).toThrow(/already/);
    expect(() => parseCast([{ id: 'a', name: 'A', color: 'pink' }])).toThrow(/color/);
    expect(() => parseCast(Array.from({ length: 13 }, (_, i) => ({ id: `m${i}`, name: `M${i}` })))).toThrow(/at most 12/);
    expect(() => parseCast('mika')).toThrow(/array/);
  });

  it('splits a reply by speaker into messages posted one at a time after "… is typing", without streaming it', async () => {
    const { thread } = await castThread([{ text: 'hey girls\nmika: omg hi!!\nBex: yo\necho: anyway' }, { text: 'ok' }]);
    const before = t!.events.length;
    await t!.engine.chat.send(thread.id, 'hi all');
    const said = (await t!.engine.sessions.messages(thread.id)).filter((m) => m.role === 'assistant');
    expect(said.map((m) => [m.as, m.content])).toEqual([
      [undefined, 'hey girls'],
      ['mika', 'omg hi!!'],
      ['bex', 'yo'],
      [undefined, 'anyway'],
    ]);
    // All of one turn: a retry takes them all back.
    expect(new Set(said.map((m) => m.turnId)).size).toBe(1);
    const events = t!.events.slice(before).filter((e) => e.sessionId === thread.id);
    expect(events.some((e) => e.type === 'text-delta')).toBe(false);
    // While it was being written its message carried no text.
    expect(events.filter((e) => e.type === 'message-updated' && e.message.id === said[0]!.id && e.message.content.length > 0)).toHaveLength(1);
    const seq = events.filter((e) => e.type === 'typing' || (e.type === 'message-added' && e.message.role === 'assistant') || e.type === 'turn-finished').map((e) =>
      e.type === 'typing' ? `typing:${e.as}` : e.type === 'message-added' ? `added:${e.message.as ?? 'self'}` : e.type,
    );
    expect(seq).toEqual(['added:self', 'typing:mika', 'added:mika', 'typing:bex', 'added:bex', 'typing:null', 'added:self', 'turn-finished']);
    expect(t!.pauses).toHaveLength(3);
    expect(t!.pauses.every((ms) => ms >= 700 && ms <= 3500)).toBe(true);
    // The session preview says who spoke last.
    expect((await t!.engine.sessions.get(thread.id))!.lastMessagePreview).toBe('anyway');

    // The next turn reads them back as "Name: line", and the session notes name the group.
    await t!.engine.chat.send(thread.id, 'and?');
    const request = t!.provider.requests.at(-1)!;
    expect(request.system).toContain('This thread is a group chat with Mika, Bex.');
    const text = JSON.stringify(request.messages);
    expect(text).toContain('Mika: omg hi!!');
    expect(text).toContain('Bex: yo');
    expect(text).not.toContain('Echo: anyway');
  });

  it('say({ as }) posts as a cast member, by id or name; the character id or null is the character', async () => {
    const { main, thread } = await castThread();
    const ctx = ctxFor(main.id);
    await value(invoke(ctx, 'chat', 'say', 'look 👀', { threadId: 'girls', as: 'mika', attach: ['friends/pic.png'] }));
    await value(invoke(ctx, 'chat', 'say', 'nice', { threadId: 'girls', as: 'Bex' }));
    await value(invoke(ctx, 'chat', 'say', 'me', { threadId: 'girls', as: 'echo' }));
    await value(invoke(ctx, 'chat', 'say', 'me too', { threadId: 'girls', as: null }));
    const said = await t!.engine.sessions.messages(thread.id);
    expect(said.map((m) => [m.as, m.content])).toEqual([
      ['mika', 'look 👀'],
      ['bex', 'nice'],
      [undefined, 'me'],
      [undefined, 'me too'],
    ]);
    expect(said[0]!.attachments).toHaveLength(1);
    expect((await t!.engine.sessions.get(thread.id))!.lastMessagePreview).toBe('me too');
    expect(await invoke(ctx, 'chat', 'say', 'x', { threadId: 'girls', as: 'tammy' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    // The main conversation has no cast.
    expect(await invoke(ctx, 'chat', 'say', 'x', { as: 'mika' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    // history gives the speaker.
    const history = await value<Array<{ text: string; as?: string }>>(invoke(ctxFor(thread.id), 'chat', 'history'));
    expect(history.slice(0, 2)).toEqual([expect.objectContaining({ text: 'look 👀', as: 'mika' }), expect.objectContaining({ text: 'nice', as: 'bex' })]);
  });

  it('transcriptToMessages prefixes cast lines and keeps messages in a row apart', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const out = transcriptToMessages(
      [
        { id: '1', sessionId: 's', role: 'assistant', content: 'hey', createdAt: at },
        { id: '2', sessionId: 's', role: 'assistant', content: 'hi!!', as: 'mika', createdAt: at },
      ],
      true,
      { speakerName: (as) => (as === 'mika' ? 'Mika' : as) },
    );
    expect(out).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'hey' }, { type: 'text', text: '\nMika: hi!!' }] }]);
  });
});
