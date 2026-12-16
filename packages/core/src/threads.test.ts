import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext, Json, MessageVia } from '@rp/shared';
import { THREADS_MAX_ACTIVE } from '@rp/shared';
import type { ReplyChannel } from './services/chat.js';
import { threadExtras } from './services/chat.js';
import { parseCreate } from './services/threads.js';
import { parseChatButtons } from './handlers/chat.js';
import { ECHO_REF, LUNA_ID, LUNA_REF, MINIMAL_DIR, MINIMAL_ID, createTestEngine, installLunaWith } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

let t: TestEngine | undefined;

afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

function ctxFor(sessionId: string, packId = MINIMAL_ID, characterId = 'echo'): ActionContext {
  return { packId, characterId, sessionId, packRoot: t!.engine.packs.getLoaded(packId).root, trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
}

const invoke = (context: ActionContext, module: string, method: string, ...args: Json[]) =>
  t!.engine.dispatcher.invoke({ callId: `${module}.${method}`, module, method, args, context });

async function value<T>(p: ReturnType<typeof invoke>): Promise<T> {
  const r = (await p) as { ok: boolean; value?: unknown; error?: unknown };
  if (!r.ok) throw new Error(`call failed: ${JSON.stringify(r.error)}`);
  return r.value as T;
}

async function threadSession(mainId: string, threadId: string) {
  return (await t!.engine.sessions.threadsOf(mainId)).find((s) => s.thread?.id === threadId)!;
}

describe('sdk.chat.threads', () => {
  it('creates a child session that forCharacter never returns, and lists, renames, archives and deletes it', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const ctx = ctxFor(main.id);

    expect(await value(invoke(ctx, 'chat', 'threads.create', { id: 'practice', title: 'Practice', icon: '🎯', note: 'Be brief.' }))).toEqual({ threadId: 'practice', created: true });
    const thread = await threadSession(main.id, 'practice');
    expect(thread).toMatchObject({ parentId: main.id, characterRef: ECHO_REF, title: 'Practice', messageCount: 0, thread: { id: 'practice', title: 'Practice', icon: '🎯', note: 'Be brief.' } });
    expect((await t.engine.sessions.forCharacter(ECHO_REF))!.id).toBe(main.id);
    // A session created for the character is still the main one, not a second.
    expect((await t.engine.sessions.create({ characterRef: ECHO_REF })).id).toBe(main.id);
    expect(t.events.some((e) => e.type === 'session-updated' && e.sessionId === thread.id)).toBe(true);

    // Called again with the same id: updated, not duplicated.
    expect(await value(invoke(ctx, 'chat', 'threads.create', { id: 'practice', title: 'Practice 2' }))).toEqual({ threadId: 'practice', created: false });
    expect(await t.engine.sessions.threadsOf(main.id)).toHaveLength(1);

    await value(invoke(ctx, 'chat', 'threads.rename', 'practice', 'Daily practice'));
    const listed = await value<Array<Record<string, unknown>>>(invoke(ctx, 'chat', 'threads.list'));
    expect(listed).toEqual([expect.objectContaining({ threadId: 'practice', title: 'Daily practice', icon: '🎯', archived: false, muted: false, messageCount: 0 })]);
    // Seen from inside the thread, the list is the same.
    expect(await value(invoke(ctxFor(thread.id), 'chat', 'threads.list'))).toEqual(listed);
    expect(await value(invoke(ctxFor(thread.id), 'chat', 'threads.current'))).toBe('practice');
    expect(await value(invoke(ctx, 'chat', 'threads.current'))).toBeNull();

    await value(invoke(ctx, 'chat', 'threads.archive', 'practice'));
    expect((await threadSession(main.id, 'practice')).thread?.archived).toBe(true);
    await value(invoke(ctx, 'chat', 'threads.delete', 'practice'));
    expect(await t.engine.sessions.threadsOf(main.id)).toEqual([]);
    expect(await t.engine.sessions.get(thread.id)).toBeUndefined();
    expect(t.events.some((e) => e.type === 'session-removed' && e.sessionId === thread.id)).toBe(true);
    expect(await invoke(ctx, 'chat', 'threads.rename', 'practice', 'x')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('caps active threads per character; archived ones do not count, and bringing one back is capped too', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const ctx = ctxFor(main.id);
    for (let i = 0; i < THREADS_MAX_ACTIVE; i++) await value(invoke(ctx, 'chat', 'threads.create', { id: `t${i}`, title: `T${i}` }));
    expect(await invoke(ctx, 'chat', 'threads.create', { id: 'extra', title: 'Extra' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    // Updating one that exists is not a new one.
    expect(await invoke(ctx, 'chat', 'threads.create', { id: 't0', title: 'Again' })).toMatchObject({ ok: true });
    await value(invoke(ctx, 'chat', 'threads.archive', 't0'));
    await value(invoke(ctx, 'chat', 'threads.create', { id: 'extra', title: 'Extra' }));
    expect(await invoke(ctx, 'chat', 'threads.create', { id: 't0', title: 'Back' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    await value(invoke(ctx, 'chat', 'threads.delete', 'extra'));
    expect(await value(invoke(ctx, 'chat', 'threads.create', { id: 't0', title: 'Back' }))).toEqual({ threadId: 't0', created: false });
    expect((await threadSession(main.id, 't0')).thread?.archived).toBeUndefined();
  });

  it('deletes the threads with their main session', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'a', title: 'A' }));
    const thread = await threadSession(main.id, 'a');
    await t.engine.sessions.remove(main.id);
    expect(await t.engine.sessions.get(thread.id)).toBeUndefined();
    // Both are announced, so the desktop list and the phone drop them.
    const removed = t.events.filter((e) => e.type === 'session-removed').map((e) => (e as { sessionId: string }).sessionId);
    expect(removed).toEqual([thread.id, main.id]);
  });

  it('checks the create input', () => {
    expect(() => parseCreate({ id: 'bad id', title: 'x' })).toThrow(/id must be/);
    expect(() => parseCreate({ id: 'ok', title: '  ' })).toThrow(/title/);
    expect(() => parseCreate({ id: 'ok', title: 'x', replyTo: 'pigeon' })).toThrow(/replyTo/);
    expect(parseCreate({ id: 'ok', title: ' a   b ', note: '  n  ', promptLibrary: ['lib.x', 'x', 'y'], icon: '🎯🎯🎯🎯🎯🎯🎯🎯🎯' })).toEqual({
      id: 'ok', title: 'a b', note: 'n', promptLibrary: ['x', 'y'], icon: '🎯🎯🎯🎯🎯🎯🎯🎯',
    });
  });
});

describe('read-only threads', () => {
  it('lock refuses the user there; an opening lets one answer in, then it locks again; status and list show it', async () => {
    t = await createTestEngine({ script: [{ text: 'a' }, { text: 'b' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const ctx = ctxFor(main.id);
    await value(invoke(ctx, 'chat', 'threads.create', { id: 'girls', title: 'the girls ♡' }));
    const thread = await threadSession(main.id, 'girls');
    expect(await value(invoke(ctx, 'chat', 'threads.lock', 'girls'))).toEqual({ locked: false, readOnly: false });
    expect(await value(invoke(ctx, 'chat', 'threads.lock', 'girls', true))).toEqual({ locked: true, readOnly: true });
    await expect(t.engine.chat.send(thread.id, 'hi')).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'read-only' } });

    // A question opens it for one answer.
    await value(invoke(ctx, 'chat', 'say', 'what do you think, cutie?', { threadId: 'girls', unlockFor: { replies: 1, ms: 60000 } }));
    const open = await value<Record<string, unknown>>(invoke(ctx, 'chat', 'threads.lock', 'girls'));
    expect(open).toMatchObject({ locked: true, readOnly: false, replies: 1, question: 'what do you think, cutie?' });
    const listed = await value<Array<Record<string, unknown>>>(invoke(ctx, 'chat', 'threads.list'));
    expect(listed[0]).toMatchObject({ id: 'girls', threadId: 'girls', readOnly: false, lock: { locked: true, replies: 1 } });
    await t.engine.chat.send(thread.id, 'cute');
    expect(await value(invoke(ctx, 'chat', 'threads.lock', 'girls'))).toEqual({ locked: true, readOnly: true });
    await expect(t.engine.chat.send(thread.id, 'more')).rejects.toMatchObject({ details: { reason: 'read-only' } });

    // Time runs out too.
    await value(invoke(ctx, 'chat', 'threads.lock', 'girls', false, { ms: 60000, replies: 5 }));
    t.clock.advance(61000);
    expect(await value(invoke(ctx, 'chat', 'threads.lock', 'girls'))).toEqual({ locked: true, readOnly: true });
    expect(await value(invoke(ctx, 'chat', 'threads.lock', 'girls', false))).toEqual({ locked: false, readOnly: false });
    expect((await threadSession(main.id, 'girls')).thread).not.toHaveProperty('openUntil');
  });
});

describe('thread prompts', () => {
  const LIB = {
    'characters/luna/lib/fns.ts': ['/** At work. */', 'export async function quietOrder() { return 1; }', '/** Free time. */', 'export async function game() { return 2; }'].join('\n'),
  };

  it("puts the thread's note on every turn there and lists its promptLibrary; the main session is untouched", async () => {
    t = await createTestEngine({ script: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] });
    await installLunaWith(t.engine, t.packsDir, { extraFiles: LIB });
    const main = await t.engine.sessions.create({ characterRef: LUNA_REF });
    await value(invoke(ctxFor(main.id, LUNA_ID, 'luna'), 'chat', 'threads.create', { id: 'away', title: 'Away Tasks', note: 'Quiet orders only.', promptLibrary: ['quietOrder'] }));
    const thread = await threadSession(main.id, 'away');
    const listed = (system: string) => ['quietOrder', 'game'].filter((n) => system.includes(`- lib.${n}(`));

    await t.engine.chat.send(thread.id, 'one');
    expect(t.provider.requests.at(-1)!.system).toContain('- Quiet orders only.');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['quietOrder']);
    await t.engine.chat.send(thread.id, 'two');
    expect(t.provider.requests.at(-1)!.system).toContain('- Quiet orders only.');

    // A session-scope setPromptLibrary in the thread wins over the thread's own list.
    await value(invoke(ctxFor(thread.id, LUNA_ID, 'luna'), 'llm', 'setPromptLibrary', ['game']));
    await t.engine.chat.send(thread.id, 'three');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['game']);

    await t.engine.chat.send(main.id, 'main');
    expect(t.provider.requests.at(-1)!.system).not.toContain('Quiet orders only.');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['quietOrder', 'game']);
    // Separate transcripts.
    expect((await t.engine.sessions.messages(thread.id)).map((m) => m.content)).toEqual(['one', 'a', 'two', 'b', 'three', 'c']);
    expect((await t.engine.sessions.messages(main.id)).some((m) => m.content === 'one')).toBe(false);
  });

  it('threadExtras: the note first, the thread replyTo only when the turn has none', () => {
    const thread = { thread: { id: 'x', title: 'X', note: 'standing', replyTo: 'messaging' as const } };
    expect(threadExtras(thread, { turnNotes: ['turn'] })).toEqual({ turnNotes: ['standing', 'turn'], replyTo: 'messaging' });
    expect(threadExtras(thread, { replyTo: 'chat' })).toEqual({ turnNotes: ['standing'], replyTo: 'chat' });
    expect(threadExtras({}, { replyTo: 'auto' })).toEqual({ replyTo: 'auto' });
  });

  it('tells onUserMessage which thread a message is in', async () => {
    t = await createTestEngine({ script: [{ text: 'a' }, { text: 'b' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    t.engine.packs.getLoaded(MINIMAL_ID).characters[0]!.behaviourSources.onUserMessage = 'return null;';
    const inputs: string[] = [];
    t.runner.setHandler(async (request) => {
      if (request.context.trigger.kind === 'behaviour') inputs.push(request.code);
      return undefined;
    });
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'game', title: 'Game' }));
    const thread = await threadSession(main.id, 'game');
    await t.engine.chat.send(main.id, 'm');
    await t.engine.chat.send(thread.id, 'g');
    expect(inputs.find((c) => c.includes('"text":"m"'))).toContain('{"text":"m","threadId":null}');
    expect(inputs.find((c) => c.includes('"text":"g"'))).toContain('{"text":"g","threadId":"game"}');
  });

  it('summary(id) returns the thread history summary text, or null', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const ctx = ctxFor(main.id);
    await value(invoke(ctx, 'chat', 'threads.create', { id: 'p', title: 'P' }));
    expect(await value(invoke(ctx, 'chat', 'threads.summary', 'p'))).toBeNull();
    const thread = await threadSession(main.id, 'p');
    await t.engine.storage.state.set(`session:${thread.id}`, 'history.summary', {
      text: 'Bambi practised 12 lines.', segments: [{ text: 'Bambi practised 12 lines.', messageCount: 12 }], throughMessageId: 'm', messageCount: 12, updatedAt: new Date().toISOString(),
    });
    expect(await value(invoke(ctx, 'chat', 'threads.summary', 'p'))).toBe('Bambi practised 12 lines.');
  });
});

class FakeReplies implements ReplyChannel {
  readonly asked: Array<string | null | undefined> = [];
  readonly sent: Array<{ texts: string[]; threadId: string | null | undefined }> = [];
  async channelFor(_ref: string, threadId?: string | null): Promise<MessageVia | undefined> {
    this.asked.push(threadId);
    return { kind: 'companion', channel: 'velvet' };
  }
  chatVisible(): boolean {
    return false;
  }
  async deliver(_ref: string, texts: string[], _via?: MessageVia, threadId?: string | null): Promise<boolean> {
    this.sent.push({ texts, threadId });
    return true;
  }
}

describe('thread routing', () => {
  it('wakes a thread by id, the main conversation with null, and refuses an archived thread', async () => {
    t = await createTestEngine({ script: [{ text: 'in thread' }, { text: 'in main' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'course', title: 'Course' }));
    const thread = await threadSession(main.id, 'course');

    expect(await value(invoke(ctxFor(main.id), 'llm', 'wake', 'lesson', { threadId: 'course' }))).toEqual({ queued: true });
    await t.engine.chat.idle();
    expect((await t.engine.sessions.messages(thread.id)).map((m) => m.content)).toEqual(['[self-wake] lesson', 'in thread']);

    await value(invoke(ctxFor(thread.id), 'llm', 'wake', 'back', { threadId: null }));
    await t.engine.chat.idle();
    expect((await t.engine.sessions.messages(main.id)).at(-1)!.content).toBe('in main');

    expect(await invoke(ctxFor(main.id), 'llm', 'wake', 'x', { threadId: 'nope' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.archive', 'course'));
    expect(await invoke(ctxFor(main.id), 'llm', 'wake', 'x', { threadId: 'course' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
  });

  it('drops a timer that fires in a thread archived after it was set', async () => {
    t = await createTestEngine({ script: [{ text: 'never' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'night', title: 'Night Loop' }));
    const thread = await threadSession(main.id, 'night');
    await value(invoke(ctxFor(main.id), 'llm', 'wake', 'bedtime', { threadId: 'night', delayMs: 60_000 }));
    expect((await t.engine.timers.list({ characterRef: ECHO_REF }))[0]?.sessionId).toBe(thread.id);
    await t.engine.threads.close(thread.id);
    t.clock.advance(60_000);
    await t.engine.timers.fireDue();
    await t.engine.chat.idle();
    expect(t.provider.requests).toHaveLength(0);
    expect(await t.engine.sessions.messages(thread.id)).toEqual([]);
  });

  it("asks the reply channel for the thread's channel and delivers with its id; a muted thread keeps replies in the app", async () => {
    const replies = new FakeReplies();
    t = await createTestEngine({ replies, script: [{ text: 'to the topic' }, { text: 'stays' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'shop', title: 'Shopping List', replyTo: 'messaging' }));
    const thread = await threadSession(main.id, 'shop');
    // The thread's replyTo applies to a wake that asked for none.
    await value(invoke(ctxFor(main.id), 'llm', 'wake', 'order update', { threadId: 'shop' }));
    await t.engine.chat.idle();
    expect(replies.asked).toEqual(['shop']);
    expect(replies.sent).toEqual([{ texts: ['to the topic'], threadId: 'shop' }]);

    await t.engine.threads.setMuted(thread.id, true);
    await value(invoke(ctxFor(main.id), 'llm', 'wake', 'again', { threadId: 'shop' }));
    await t.engine.chat.idle();
    expect(replies.sent).toHaveLength(1);
    expect((await t.engine.sessions.messages(thread.id)).at(-1)).toMatchObject({ content: 'stays' });
    expect((await t.engine.sessions.messages(thread.id)).at(-1)!.sentVia).toBeUndefined();
  });

  it('runs onEvent behaviours in the main session, never a thread', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    t.engine.packs.getLoaded(MINIMAL_ID).characters[0]!.behaviourSources.onEvent = 'return null;';
    const sessions: string[] = [];
    t.runner.setHandler(async (request) => {
      if (request.context.trigger.kind === 'behaviour' && request.context.trigger.hook === 'onEvent') sessions.push(request.context.sessionId);
      return undefined;
    });
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'newer', title: 'Newer' }));
    const thread = await threadSession(main.id, 'newer');
    await t.engine.chat.send(thread.id, 'make the thread the most recent').catch(() => undefined);
    t.engine.hostEvents.emit({ name: 'tray-action', data: { characterRef: ECHO_REF, id: 'x', label: 'X' }, at: new Date().toISOString() });
    await new Promise((r) => setTimeout(r, 50));
    expect(sessions).toEqual([main.id]);
  });
});

describe('sdk.chat.say', () => {
  it('posts an assistant message with buttons, in this conversation or a named thread', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const buttons = [{ id: 'yes', label: 'Yes' }, { id: 'later', label: 'Later' }];
    const said = await value<{ messageId: string; threadId: string | null }>(invoke(ctxFor(main.id), 'chat', 'say', 'Ready?', { buttons }));
    expect(said.threadId).toBeNull();
    expect((await t.engine.sessions.messages(main.id)).at(-1)).toMatchObject({ id: said.messageId, role: 'assistant', content: 'Ready?', buttons });

    await value(invoke(ctxFor(main.id), 'chat', 'threads.create', { id: 'game', title: 'Game' }));
    const thread = await threadSession(main.id, 'game');
    expect(await value(invoke(ctxFor(main.id), 'chat', 'say', 'Your move.', { threadId: 'game' }))).toMatchObject({ threadId: 'game' });
    expect((await t.engine.sessions.messages(thread.id)).at(-1)).toMatchObject({ content: 'Your move.' });
    expect((await t.engine.sessions.messages(thread.id)).at(-1)!.buttons).toBeUndefined();
    expect(await invoke(ctxFor(main.id), 'chat', 'say', 'x', { buttons: [{ id: 'a b', label: 'A' }] })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
  });

  it('attaches files the host finds (a clip from the home), and a message may be only its files', async () => {
    const seen: unknown[] = [];
    t = await createTestEngine({
      chatAttachments: async (attach) => {
        seen.push(attach);
        return [{ kind: 'video', blob: 'home:p%2Fecho/videos/a.mp4', mime: 'video/mp4', size: 5_000_000, name: 'a.mp4' }];
      },
    });
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const said = await value<{ messageId: string; attached: number }>(invoke(ctxFor(main.id), 'chat', 'say', '', { attach: [{ source: 'home', path: 'videos/a.mp4' }] }));
    expect(said.attached).toBe(1);
    // The dispatcher hands the host a home file as `home:<path>`.
    expect(seen).toEqual([['home:videos/a.mp4']]);
    expect((await t.engine.sessions.messages(main.id)).at(-1)).toMatchObject({ id: said.messageId, content: '', attachments: [{ kind: 'video', mime: 'video/mp4' }] });
    // Without files the text is still required.
    expect(await invoke(ctxFor(main.id), 'chat', 'say', '')).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
  });

  it('fails attach on a host that cannot send files', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const main = await t.engine.sessions.create({ characterRef: ECHO_REF });
    expect(await invoke(ctxFor(main.id), 'chat', 'say', 'look', { attach: [{ source: 'home', path: 'videos/a.mp4' }] })).toMatchObject({ ok: false, error: { code: 'CAPABILITY_FAILED' } });
  });

  it('parseChatButtons checks ids, duplicates, count and labels', () => {
    expect(parseChatButtons(undefined)).toBeUndefined();
    expect(parseChatButtons([])).toBeUndefined();
    expect(() => parseChatButtons([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }])).toThrow(/twice/);
    expect(() => parseChatButtons(Array.from({ length: 9 }, (_, i) => ({ id: `b${i}`, label: 'x' })))).toThrow(/at most 8/);
    expect(() => parseChatButtons([{ id: 'a' }])).toThrow(/label/);
    expect(parseChatButtons([{ id: 'a', label: ` ${'x'.repeat(50)} ` }])![0]!.label).toHaveLength(40);
  });
});
