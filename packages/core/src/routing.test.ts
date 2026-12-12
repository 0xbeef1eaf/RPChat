import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext, Json, MessageVia, ScheduledTimer } from '@rp/shared';
import { catchUpPlan } from './services/timers.js';
import { codeTimerInput, mergeTurnExtras, strongerReplyTarget } from './services/chat.js';
import type { ReplyChannel, TurnExtras } from './services/chat.js';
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

class FakeReplies implements ReplyChannel {
  readonly sent: Array<{ ref: string; texts: string[] }> = [];
  visible: boolean | null = false;
  channel: MessageVia | undefined = { kind: 'companion', channel: 'velvet' };
  accept = true;
  async channelFor(): Promise<MessageVia | undefined> {
    return this.channel;
  }
  chatVisible(): boolean | null {
    return this.visible;
  }
  async deliver(ref: string, texts: string[]): Promise<boolean> {
    this.sent.push({ ref, texts });
    return this.accept;
  }
}

describe('wake replyTo', () => {
  it('sends the woken turn\'s reply to the thread and marks it, for "messaging"', async () => {
    const replies = new FakeReplies();
    t = await createTestEngine({ replies, script: [{ text: 'Your parcel is here.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    expect(await invoke(ctxFor(session.id), 'llm', 'wake', 'Tell her the parcel arrived.', { replyTo: 'messaging' })).toMatchObject({ ok: true, value: { queued: true } });
    await t.engine.chat.idle();
    expect(replies.sent).toEqual([{ ref: ECHO_REF, texts: ['Your parcel is here.'] }]);
    const reply = (await t.engine.sessions.messages(session.id)).at(-1)!;
    expect(reply).toMatchObject({ role: 'assistant', content: 'Your parcel is here.', sentVia: { kind: 'companion', channel: 'velvet' } });
    // marked from the start, so the desktop never announces it a second time
    const firstUpdate = t.events.find((e) => e.type === 'message-added' && e.message.role === 'assistant');
    expect(firstUpdate && firstUpdate.type === 'message-added' && firstUpdate.message.sentVia).toEqual({ kind: 'companion', channel: 'velvet' });
  });

  it('"auto" stays in the chat while the user can see it, and goes to the thread when not', async () => {
    const replies = new FakeReplies();
    replies.visible = true;
    t = await createTestEngine({ replies, script: [{ text: 'One.' }, { text: 'Two.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await invoke(ctxFor(session.id), 'llm', 'wake', 'x', { replyTo: 'auto' });
    await t.engine.chat.idle();
    expect(replies.sent).toEqual([]);
    expect((await t.engine.sessions.messages(session.id)).at(-1)!.sentVia).toBeUndefined();
    replies.visible = false;
    await invoke(ctxFor(session.id), 'llm', 'wake', 'y', { replyTo: 'auto' });
    await t.engine.chat.idle();
    expect(replies.sent.map((s) => s.texts)).toEqual([['Two.']]);
  });

  it('keeps the reply in the chat when the thread refuses it or the character has none', async () => {
    const replies = new FakeReplies();
    replies.accept = false;
    t = await createTestEngine({ replies, script: [{ text: 'Refused.' }, { text: 'No thread.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await invoke(ctxFor(session.id), 'llm', 'wake', 'x', { replyTo: 'messaging' });
    await t.engine.chat.idle();
    expect((await t.engine.sessions.messages(session.id)).at(-1)!.sentVia).toBeUndefined();
    replies.channel = undefined;
    await invoke(ctxFor(session.id), 'llm', 'wake', 'y', { replyTo: 'messaging' });
    await t.engine.chat.idle();
    expect(replies.sent).toHaveLength(1);
  });

  it('carries replyTo on a delayed wake and rejects unknown targets', async () => {
    const replies = new FakeReplies();
    t = await createTestEngine({ replies, script: [{ text: 'Later, on the phone.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    expect(await invoke(ctxFor(session.id), 'llm', 'wake', 'x', { replyTo: 'pigeon' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    const res = (await invoke(ctxFor(session.id), 'llm', 'wake', 'x', { delayMs: 5000, replyTo: 'messaging' })) as { ok: true; value: { timer: { id: string } } };
    expect((await t.engine.timers.get(res.value.timer.id))?.replyTo).toBe('messaging');
    t.clock.advance(5000);
    await t.engine.timers.fireDue();
    await t.engine.chat.idle();
    expect(replies.sent.map((s) => s.texts)).toEqual([['Later, on the phone.']]);
  });
});

describe('onUserMessage turn notes', () => {
  it('adds a turnNote to that turn\'s prompt only, and suppressReply skips the model like skipLlm', async () => {
    t = await createTestEngine({ script: [{ text: 'As Daddi.' }, { text: 'Plain.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    t.engine.packs.getLoaded(MINIMAL_ID).characters[0]!.behaviourSources.onUserMessage = 'return input;';
    t.runner.setHandler(async (request) => {
      if (request.context.trigger.kind !== 'behaviour') return undefined;
      const text = /"text":"([^"]*)"/.exec(request.code)?.[1];
      if (text === 'bambi to daddi: hi') return { turnNote: 'Answer as Daddi, one or two lines.' };
      if (text === 'game move') return { suppressReply: true };
      return undefined;
    });
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await t.engine.chat.send(session.id, 'bambi to daddi: hi');
    expect(t.provider.requests.at(-1)!.system).toContain('<turn_note>\nFor this reply only (from your own pack code, not the user):\n- Answer as Daddi, one or two lines.\n</turn_note>');
    await t.engine.chat.send(session.id, 'hello');
    expect(t.provider.requests.at(-1)!.system).not.toContain('<turn_note>');
    await t.engine.chat.send(session.id, 'game move');
    expect(t.provider.requests).toHaveLength(2);
  });

  it('merges a batch: notes in order, the last promptLibrary, the most phone-ward replyTo', () => {
    const extras: TurnExtras = {};
    mergeTurnExtras(extras, { turnNote: ' first ', replyTo: 'auto' });
    mergeTurnExtras(extras, { turnNote: 'second', promptLibrary: ['a', 3, 'b'], replyTo: 'chat' });
    mergeTurnExtras(extras, null);
    mergeTurnExtras(extras, { turnNote: 42, promptLibrary: 'nope' });
    expect(extras).toEqual({ turnNotes: ['first', 'second'], promptLibrary: ['a', 'b'], replyTo: 'auto' });
    expect(strongerReplyTarget('auto', 'messaging')).toBe('messaging');
    expect(strongerReplyTarget(undefined, 'chat')).toBe('chat');
  });
});

describe('setPromptLibrary', () => {
  const LIB = {
    'characters/luna/lib/fns.ts': [
      '/** At work. */',
      'export async function quietOrder() { return 1; }',
      '/** Free time. */',
      'export async function game() { return 2; }',
      '/** @internal */',
      'export async function helper() { return 3; }',
    ].join('\n'),
  };

  it('narrows the listing for the session or for the next turn, and checks the names', async () => {
    t = await createTestEngine({ script: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }] });
    await installLunaWith(t.engine, t.packsDir, { extraFiles: LIB });
    const session = await t.engine.sessions.create({ characterRef: LUNA_REF });
    const ctx = ctxFor(session.id, LUNA_ID, 'luna');
    const listed = (system: string) => ['quietOrder', 'game'].filter((n) => system.includes(`- lib.${n}(`));

    expect(await invoke(ctx, 'llm', 'setPromptLibrary', ['helper'])).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await invoke(ctx, 'llm', 'setPromptLibrary', ['lib.quietOrder'])).toMatchObject({ ok: true, value: { scope: 'session', listed: ['quietOrder'] } });
    await t.engine.chat.send(session.id, 'one');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['quietOrder']);

    await invoke(ctx, 'llm', 'setPromptLibrary', ['game'], { scope: 'turn' });
    await t.engine.chat.send(session.id, 'two');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['game']);
    await t.engine.chat.send(session.id, 'three');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['quietOrder']);

    await invoke(ctx, 'llm', 'setPromptLibrary', null);
    await t.engine.chat.send(session.id, 'four');
    expect(listed(t.provider.requests.at(-1)!.system)).toEqual(['quietOrder', 'game']);
  });
});

describe('timer catch-up', () => {
  const base = { fireAt: '2026-01-01T10:00:00.000Z' } as const;
  const at = (iso: string) => Date.parse(iso);

  it('plans on-time, once, all (capped, newest) and skip', () => {
    expect(catchUpPlan(base, at('2026-01-01T10:00:30.000Z'))).toEqual({ late: false, missed: 1, fire: [base.fireAt] });
    const hourly = { ...base, repeat: { everyMs: 3_600_000 } };
    expect(catchUpPlan(hourly, at('2026-01-01T12:30:00.000Z'))).toEqual({ late: true, missed: 3, fire: [base.fireAt] });
    expect(catchUpPlan({ ...hourly, catchUp: 'all' }, at('2026-01-01T12:30:00.000Z')).fire).toEqual([
      '2026-01-01T10:00:00.000Z', '2026-01-01T11:00:00.000Z', '2026-01-01T12:00:00.000Z',
    ]);
    expect(catchUpPlan({ ...hourly, catchUp: 'skip' }, at('2026-01-01T12:30:00.000Z'))).toEqual({ late: true, missed: 3, fire: [] });
    expect(catchUpPlan({ ...hourly, catchUp: 'all' }, at('2026-01-03T10:00:00.000Z')).fire).toHaveLength(24);
    expect(catchUpPlan({ ...hourly, catchUp: 'all' }, at('2026-01-03T10:00:00.000Z')).fire.at(-1)).toBe('2026-01-03T10:00:00.000Z');
    expect(catchUpPlan({ ...hourly, catchUp: 'all', repeat: { everyMs: 3_600_000, remaining: 1 } }, at('2026-01-01T12:30:00.000Z')).missed).toBe(2);
    expect(catchUpPlan({ ...base, catchUp: 'all' }, at('2026-01-01T12:30:00.000Z')).fire).toEqual([base.fireAt]);
  });

  it('marks late code-timer input only when it is an object', () => {
    const timer = { input: { pic: 'a.png' }, late: { scheduledAt: 'x', missed: 2 } } as unknown as ScheduledTimer;
    expect(codeTimerInput(timer)).toEqual({ pic: 'a.png', late: true, scheduledAt: 'x', missed: 2 });
    expect(codeTimerInput({ ...timer, input: 'text' })).toBe('text');
    expect(codeTimerInput({ ...timer, input: undefined })).toEqual({ late: true, scheduledAt: 'x', missed: 2 });
    expect(codeTimerInput({ ...timer, late: undefined } as ScheduledTimer)).toEqual({ pic: 'a.png' });
  });

  it('fires a late repeating code timer per its catch-up policy and keeps its rhythm', async () => {
    const inputs: Json[] = [];
    t = await createTestEngine({
      runnerHandler: async (request) => {
        if (request.context.trigger.kind === 'timer') inputs.push(JSON.parse(/^const input = (.*?); /.exec(request.code)?.[1] ?? 'null') as Json);
        return null;
      },
    });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    const res = (await invoke(ctxFor(session.id), 'timers', 'every', 60_000, 'return 1;', { input: { n: 1 }, catchUp: 'all', maxRuns: 10 })) as {
      ok: true;
      value: { id: string; fireAt: string; catchUp: string };
    };
    expect(res.value.catchUp).toBe('all');
    // three and a half minutes later: slots at +1, +2, +3 min came due
    t.clock.advance(210_000);
    await t.engine.timers.fireDue();
    await t.engine.chat.idle();
    expect(inputs).toEqual([
      { n: 1, late: true, scheduledAt: '2026-01-01T12:01:00.000Z', missed: 3 },
      { n: 1, late: true, scheduledAt: '2026-01-01T12:02:00.000Z', missed: 3 },
      { n: 1, late: true, scheduledAt: '2026-01-01T12:03:00.000Z', missed: 3 },
    ]);
    const next = await t.engine.timers.get(res.value.id);
    expect(next).toMatchObject({ fireAt: '2026-01-01T12:04:00.000Z', runs: 3, repeat: { everyMs: 60_000, remaining: 6 } });
    expect(next?.late).toBeUndefined();
  });

  it('tells onTimer and a woken turn that the timer is late', async () => {
    t = await createTestEngine({ script: [{ text: 'Sorry I am late.' }] });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await invoke(ctxFor(session.id), 'llm', 'wake', 'Morning check.', { delayMs: 5000 });
    t.clock.advance(3 * 3_600_000);
    await t.engine.timers.fireDue();
    await t.engine.chat.idle();
    const wake = (await t.engine.sessions.messages(session.id)).find((m) => m.role === 'system')!;
    expect(wake.content).toBe('[self-wake] Morning check.\n(late: this was due at 2026-01-01T12:00:05.000Z; the app was closed or asleep then)');
  });
});

describe('app-started', () => {
  it('reports when the app last ran, after a restart', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    await invoke(ctxFor(session.id), 'events', 'on', 'app-started', 'return 1;');
    const { storage, packsDir, clock } = t;
    const lastAlive = await storage.state.get('app', 'lastAliveAt');
    expect(lastAlive).toEqual(expect.any(String));
    await t.engine.stop();

    clock.advance(2 * 3_600_000);
    const seen: Json[] = [];
    t = await createTestEngine({
      storage,
      packsDir,
      clock,
      runnerHandler: async (request) => {
        if (request.context.trigger.kind === 'event') seen.push(JSON.parse(/^const input = (.*?); /.exec(request.code)?.[1] ?? 'null') as Json);
        return null;
      },
    });
    await t.engine.eventService.idle();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ event: 'app-started', data: { downSince: '2026-01-01T12:00:00.000Z', downMs: 2 * 3_600_000 } });
  });
});
