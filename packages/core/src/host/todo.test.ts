import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext, HostEvent } from '@rp/shared';
import { TODO_OPEN_MAX, TodoHandler, TodoStore, parseFields, sortItems, todoFileName } from './todo.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(opts: { webcam?: () => Promise<{ source: 'home'; path: string }> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-todo-'));
  dirs.push(dir);
  const emitted: HostEvent[] = [];
  let now = Date.parse('2026-12-06T10:00:00.000Z');
  const make = () =>
    new TodoStore({
      dir,
      emit: (e) => emitted.push(e),
      ...(opts.webcam ? { takeWebcamImage: opts.webcam } : {}),
      logger: { warn: () => undefined },
      now: () => now,
    });
  return { dir, emitted, store: make(), make, advance: (ms: number) => (now += ms) };
}

const V = 'p/velvet';
const ctx: ActionContext = { packId: 'p', characterId: 'velvet', sessionId: 's1', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } };

describe('parsing', () => {
  it('checks and tidies the fields', () => {
    expect(parseFields({ title: '  Water  ', due: 0, steps: [{ title: 'Hip thrust', sets: 4, reps: 10, restSec: 60 }, { title: 'RDL' }], snooze: { maxTimes: 2, minutes: 15 } }, true)).toEqual({
      title: 'Water',
      notes: undefined,
      due: '1970-01-01T00:00:00.000Z',
      steps: [
        { id: 's1', title: 'Hip thrust', sets: 4, reps: 10, restSec: 60 },
        { id: 's2', title: 'RDL' },
      ],
      proof: 'none',
      locked: false,
      discreetTitle: undefined,
      snooze: { maxTimes: 2, minutes: 15 },
    });
    expect(() => parseFields({}, true)).toThrow(/title/);
    expect(() => parseFields({ title: 'x', proof: 'selfie' }, true)).toThrow(/proof/);
    expect(() => parseFields({ title: 'x', steps: [{ title: 'a', sets: 0 }] }, true)).toThrow(/sets/);
    expect(() => parseFields({ title: 'x', due: 'soon' }, true)).toThrow(/due/);
    expect(() => parseFields({ title: 'x', snooze: { maxTimes: 1 } }, true)).toThrow(/minutes/);
    // A patch only sets what it names.
    expect(parseFields({ notes: null }, false)).toEqual({ notes: undefined });
  });

  it('names files <pack>-<character>.json and sorts open items by due', () => {
    expect(todoFileName('pack.one/velvet')).toBe('pack.one-velvet.json');
    const base = { proof: 'none' as const, locked: false, snoozedTimes: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '' };
    const items = sortItems([
      { ...base, id: 'c', title: 'closed', status: 'done', closedAt: '2026-01-02T00:00:00.000Z' },
      { ...base, id: 'b', title: 'no due', status: 'open' },
      { ...base, id: 'a', title: 'soon', status: 'open', due: '2026-01-01T09:00:00.000Z' },
    ]);
    expect(items.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('the pack side', () => {
  it('adds, updates, completes and removes, and keeps the list across a restart', async () => {
    const t = setup();
    expect(await t.store.add(V, { id: 'water', title: 'Water', locked: true })).toEqual({ id: 'water', created: true });
    const auto = await t.store.add(V, { title: 'Stretch' });
    expect(auto.created).toBe(true);
    expect(auto.id).toMatch(/^[a-z0-9-]{12}$/);
    // The same id again updates it (a pack's setup run twice).
    expect(await t.store.add(V, { id: 'water', title: 'Two glasses', locked: true })).toEqual({ id: 'water', created: false });
    expect((await t.store.update(V, 'water', { notes: 'cold', due: '2026-12-06T12:00:00Z' })).notes).toBe('cold');
    await expect(t.store.update(V, 'water', { status: 'done' })).rejects.toThrow(/cannot be updated/);
    await expect(t.store.update(V, 'nope', { title: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await t.store.complete(V, auto.id)).toEqual({ completed: true });
    expect(await t.store.complete(V, auto.id)).toEqual({ completed: false });
    expect(fs.existsSync(path.join(t.dir, 'p-velvet.json'))).toBe(true);

    const reloaded = t.make();
    const list = await reloaded.list(V);
    expect(list.items.map((i) => [i.id, i.status, i.title])).toEqual([
      ['water', 'open', 'Two glasses'],
      [auto.id, 'done', 'Stretch'],
    ]);
    expect(list.items[1]!.closedBy).toBe('character');
    expect((await reloaded.list(V, { open: true })).items.map((i) => i.id)).toEqual(['water']);
    // The pack may remove a locked item; nothing is raised for the pack's own changes.
    expect(await reloaded.remove(V, 'water')).toEqual({ removed: true });
    expect(await reloaded.remove(V, 'water')).toEqual({ removed: false });
    expect(t.emitted).toEqual([]);
  });

  it('caps open items at 200 per character', async () => {
    const t = setup();
    for (let i = 0; i < TODO_OPEN_MAX; i++) await t.store.add(V, { id: `i${i}`, title: `Item ${i}` });
    await expect(t.store.add(V, { id: 'one-more', title: 'x' })).rejects.toThrow(/at most 200/);
    // Another character has its own cap; a closed item frees a place.
    await t.store.add('p/other', { title: 'fine' });
    await t.store.complete(V, 'i0');
    await t.store.add(V, { id: 'one-more', title: 'x' });
    expect(await t.store.openCount(V)).toBe(TODO_OPEN_MAX);
  });

  it('is sdk.todo through the handler, for the calling character only', async () => {
    const t = setup();
    const h = new TodoHandler(t.store);
    await h.invoke('add', [{ id: 'a', title: 'A' }], ctx);
    await h.invoke('add', [{ id: 'b', title: 'B' }], ctx);
    await h.invoke('complete', ['b'], ctx);
    expect(((await h.invoke('list', [{ open: true }], ctx)) as Array<{ id: string }>).map((i) => i.id)).toEqual(['a']);
    expect(((await h.invoke('list', [], ctx)) as unknown[]).length).toBe(2);
    expect((await t.store.list('p/someone-else')).items).toEqual([]);
    await expect(h.invoke('nope', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });
});

describe('the user side', () => {
  it('raises todo-done, todo-declined and todo-opened for the character, with who did it', async () => {
    const t = setup();
    await t.store.add(V, { id: 'a', title: 'A' });
    await t.store.add(V, { id: 'b', title: 'B' });
    await t.store.act(V, 'a', 'open', { by: 'desktop' });
    await t.store.act(V, 'a', 'done', { by: 'desktop' });
    await t.store.act(V, 'b', 'decline', { by: 'phone', device: 'Pixel 9' });
    expect(t.emitted.map((e) => [e.name, e.data])).toEqual([
      ['todo-opened', { characterRef: V, id: 'a', by: 'desktop' }],
      ['todo-done', { characterRef: V, id: 'a', by: 'desktop' }],
      ['todo-declined', { characterRef: V, id: 'b', by: 'phone', device: 'Pixel 9' }],
    ]);
    const list = await t.store.list(V);
    expect(list.items.find((i) => i.id === 'b')).toMatchObject({ status: 'declined', closedBy: 'phone' });
    await expect(t.store.act(V, 'a', 'done', { by: 'desktop' })).rejects.toThrow(/already closed/);
    await expect(t.store.act(V, 'gone', 'done', { by: 'desktop' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('snoozes only within the rule, each time from the later of now and the last snooze', async () => {
    const t = setup();
    await t.store.add(V, { id: 'nap', title: 'Nap', snooze: { maxTimes: 2, minutes: 15 } });
    await t.store.add(V, { id: 'strict', title: 'Strict' });
    await expect(t.store.act(V, 'strict', 'snooze', { by: 'desktop' })).rejects.toThrow(/cannot be snoozed/);
    const first = await t.store.act(V, 'nap', 'snooze', { by: 'desktop' });
    expect(first).toMatchObject({ snoozedTimes: 1, snoozedUntil: '2026-12-06T10:15:00.000Z' });
    t.advance(60_000);
    const second = await t.store.act(V, 'nap', 'snooze', { by: 'phone' });
    expect(second).toMatchObject({ snoozedTimes: 2, snoozedUntil: '2026-12-06T10:30:00.000Z' });
    await expect(t.store.act(V, 'nap', 'snooze', { by: 'desktop' })).rejects.toThrow(/No snoozes left/);
    expect(t.emitted.map((e) => e.data)).toEqual([
      { characterRef: V, id: 'nap', by: 'desktop', until: '2026-12-06T10:15:00.000Z', times: 1 },
      { characterRef: V, id: 'nap', by: 'phone', until: '2026-12-06T10:30:00.000Z', times: 2 },
    ]);
    // A new rule from the pack starts the count again.
    await t.store.update(V, 'nap', { snooze: { maxTimes: 1, minutes: 5 } });
    expect((await t.store.act(V, 'nap', 'snooze', { by: 'desktop' })).snoozedTimes).toBe(1);
  });

  it('takes a webcam photo on a desktop tick and sends it with the event', async () => {
    const shots: number[] = [];
    const t = setup({
      webcam: async () => {
        shots.push(1);
        return { source: 'home', path: 'webcam/shot.jpg' };
      },
    });
    await t.store.add(V, { id: 'cam', title: 'Show me', proof: 'webcam' });
    const done = await t.store.act(V, 'cam', 'done', { by: 'desktop' });
    expect(shots).toEqual([1]);
    expect(done.proofAsset).toEqual({ source: 'home', path: 'webcam/shot.jpg' });
    expect(done.proofPending).toBeUndefined();
    expect(t.emitted.at(-1)).toMatchObject({ name: 'todo-done', data: { characterRef: V, id: 'cam', by: 'desktop', proof: { source: 'home', path: 'webcam/shot.jpg' } } });
  });

  it('closes a webcam item with proofPending when ticked on the phone or with no webcam to reach', async () => {
    const shots: number[] = [];
    const t = setup({
      webcam: async () => {
        shots.push(1);
        return undefined;
      },
    });
    await t.store.add(V, { id: 'phone', title: 'Show me', proof: 'webcam' });
    await t.store.add(V, { id: 'nodesk', title: 'Show me', proof: 'webcam' });
    expect((await t.store.act(V, 'phone', 'done', { by: 'phone', device: 'Pixel 9' })).proofPending).toBe(true);
    expect(shots).toEqual([]);
    expect((await t.store.act(V, 'nodesk', 'done', { by: 'desktop' })).proofPending).toBe(true);
    expect(shots).toEqual([1]);
    expect(t.emitted.map((e) => e.data)).toEqual([
      { characterRef: V, id: 'phone', by: 'phone', device: 'Pixel 9', proofPending: true },
      { characterRef: V, id: 'nodesk', by: 'desktop', proofPending: true },
    ]);
  });

  it('leaves the item open when the webcam fails', async () => {
    const t = setup({ webcam: async () => Promise.reject(new Error('no camera command')) });
    await t.store.add(V, { id: 'cam', title: 'Show me', proof: 'webcam' });
    await expect(t.store.act(V, 'cam', 'done', { by: 'desktop' })).rejects.toThrow(/no camera/);
    expect((await t.store.list(V)).items[0]!.status).toBe('open');
    expect(t.emitted).toEqual([]);
  });

  it('ticks a photo item without the photo and flags proofPending (no phone camera yet)', async () => {
    const t = setup();
    await t.store.add(V, { id: 'gym', title: 'Mirror selfie', proof: 'photo' });
    const done = await t.store.act(V, 'gym', 'done', { by: 'phone', device: 'Pixel 9' });
    expect(done.proofPending).toBe(true);
    expect(t.emitted.at(-1)!.data).toEqual({ characterRef: V, id: 'gym', by: 'phone', device: 'Pixel 9', proofPending: true });
  });

  it('refuses to delete a locked item, deletes others without an event', async () => {
    const t = setup();
    await t.store.add(V, { id: 'l', title: 'Locked', locked: true });
    await t.store.add(V, { id: 'u', title: 'Unlocked' });
    await expect(t.store.userRemove(V, 'l')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await t.store.userRemove(V, 'u');
    expect((await t.store.list(V)).items.map((i) => i.id)).toEqual(['l']);
    // Once closed, a locked item can be cleared from the list.
    await t.store.act(V, 'l', 'done', { by: 'desktop' });
    await t.store.userRemove(V, 'l');
    expect((await t.store.list(V)).items).toEqual([]);
  });
});

describe('reset and uninstall', () => {
  it('empties a character on reset and every character of a pack on uninstall', async () => {
    const t = setup();
    await t.store.add('p/velvet', { title: 'a' });
    await t.store.add('p/luna', { title: 'b' });
    await t.store.add('q/zed', { title: 'c' });
    const changed: string[] = [];
    t.store.onChange((ref) => changed.push(ref));
    await t.store.clearOwner('p/velvet');
    expect(changed).toEqual(['p/velvet']);
    expect(await t.store.openCount('p/velvet')).toBe(0);
    expect(fs.existsSync(path.join(t.dir, 'p-velvet.json'))).toBe(false);

    // A fresh store (after a restart) still finds the pack's files.
    const fresh = t.make();
    expect(await fresh.clearPack('p')).toBe(1);
    expect(fs.readdirSync(t.dir)).toEqual(['q-zed.json']);
    expect((await fresh.all()).map((l) => l.characterRef)).toEqual(['q/zed']);
  });
});

describe('hooks (on)', () => {
  type Run = { ref: string; code: string; input: Record<string, unknown>; info: { itemId: string; hook: string } };
  function hooked(opts: { fail?: boolean; askProof?: () => Promise<boolean> } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-todo-'));
    dirs.push(dir);
    const runs: Run[] = [];
    let now = Date.parse('2026-12-06T10:00:00.000Z');
    const store = new TodoStore({
      dir,
      emit: () => undefined,
      runHook: async (ref, code, input, info) => {
        runs.push({ ref, code, input: input as Record<string, unknown>, info });
        return opts.fail ? { ok: false, error: 'ReferenceError: x is not defined' } : { ok: true };
      },
      ...(opts.askProof ? { askProof: opts.askProof } : {}),
      logger: { warn: () => undefined },
      now: () => now,
    });
    return { store, runs, advance: (ms: number) => (now += ms), now: () => now };
  }
  const H = 'return await (async (input) => input)(input);';

  it('checks hooks when they are added and never shows their code', async () => {
    const t = hooked();
    await expect(t.store.add(V, { title: 'x', on: { finished: H } })).rejects.toThrow(/not a hook/);
    await expect(t.store.add(V, { title: 'x', on: { done: '  ' } })).rejects.toThrow(/handler/);
    await expect(t.store.add(V, { title: 'x', on: { done: 'x'.repeat(17 * 1024) } })).rejects.toThrow(/bytes/);
    await expect(t.store.add(V, { title: 'x', on: { done: { handler: H, input: [1] } } })).rejects.toThrow(/input must be an object/);
    await expect(t.store.add(V, { title: 'x', failAfterMs: -1 })).rejects.toThrow(/failAfterMs/);
    await t.store.add(V, { id: 'a', title: 'A', on: { done: H, opened: { handler: H, input: { mood: 'proud' } } } });
    const [item] = (await t.store.list(V)).items;
    expect(item!.hooks).toEqual(['done', 'opened']);
    expect(item!.on).toBeUndefined();
    // An update merges: null removes one hook.
    const updated = await t.store.update(V, 'a', { on: { opened: null, declined: H } });
    expect(updated.hooks).toEqual(['done', 'declined']);
    expect((await t.store.update(V, 'a', { on: null })).hooks).toBeUndefined();
  });

  it('runs done, snoozed, declined and opened with the item and who did it; the run is kept', async () => {
    const t = hooked();
    await t.store.add(V, { id: 'a', title: 'Water', due: t.now() + 60_000, snooze: { maxTimes: 1, minutes: 10 }, on: { done: { handler: H, input: { mood: 'proud' } }, snoozed: H, opened: H } });
    await t.store.add(V, { id: 'b', title: 'Run', on: { declined: H } });
    await t.store.act(V, 'a', 'open', { by: 'phone', device: 'Pixel' });
    await t.store.act(V, 'a', 'snooze', { by: 'phone', device: 'Pixel' });
    await t.store.act(V, 'a', 'done', { by: 'desktop' });
    await t.store.act(V, 'b', 'decline', { by: 'desktop' });
    await t.store.idle();
    expect(t.runs.map((r) => [r.info.itemId, r.info.hook, r.input.event, r.input.by])).toEqual([
      ['a', 'opened', 'opened', 'phone'],
      ['a', 'snoozed', 'snoozed', 'phone'],
      ['a', 'done', 'done', 'desktop'],
      ['b', 'declined', 'declined', 'desktop'],
    ]);
    expect(t.runs[1]!.input).toMatchObject({ device: 'Pixel', until: '2026-12-06T10:10:00.000Z', times: 1 });
    expect(t.runs[2]!.input).toMatchObject({ mood: 'proud', item: { id: 'a', title: 'Water', status: 'done', hooks: ['done', 'snoozed', 'opened'] } });
    expect((t.runs[2]!.input.item as Record<string, unknown>).on).toBeUndefined();
    const a = (await t.store.list(V)).items.find((i) => i.id === 'a')!;
    expect(a.hookRuns?.map((r) => [r.hook, r.ok])).toEqual([['opened', true], ['snoozed', true], ['done', true]]);
  });

  it('keeps a failed run with its error, the last five only', async () => {
    const t = hooked({ fail: true });
    await t.store.add(V, { id: 'a', title: 'A', on: { opened: H } });
    for (let i = 0; i < 7; i++) await t.store.act(V, 'a', 'open', { by: 'desktop' });
    await t.store.idle();
    const [a] = (await t.store.list(V)).items;
    expect(a!.hookRuns).toHaveLength(5);
    expect(a!.hookRuns![4]).toMatchObject({ hook: 'opened', ok: false, error: 'ReferenceError: x is not defined' });
  });

  it('fires overdue once on its own clock, again after a snooze, and closes failAfterMs past due', async () => {
    const t = hooked();
    await t.store.add(V, { id: 'a', title: 'A', due: t.now() + 60_000, failAfterMs: 3_600_000, snooze: { maxTimes: 1, minutes: 30 }, on: { overdue: H, failed: H } });
    await t.store.add(V, { id: 'b', title: 'B', on: { overdue: H } }); // no due: never overdue
    await t.store.checkDeadlines();
    expect(t.runs).toHaveLength(0);
    t.advance(60_000);
    await t.store.checkDeadlines();
    await t.store.checkDeadlines();
    await t.store.idle();
    expect(t.runs.map((r) => [r.info.hook, r.input.by])).toEqual([['overdue', 'clock']]);
    // A snooze pushes the due time back: overdue again once it runs out.
    await t.store.act(V, 'a', 'snooze', { by: 'phone' });
    t.advance(30 * 60_000);
    await t.store.checkDeadlines();
    await t.store.idle();
    expect(t.runs.map((r) => r.info.hook)).toEqual(['overdue', 'overdue']);
    t.advance(3_600_000);
    await t.store.checkDeadlines();
    await t.store.idle();
    expect(t.runs.map((r) => r.info.hook)).toEqual(['overdue', 'overdue', 'failed']);
    expect(t.runs[2]!.input).toMatchObject({ by: 'clock', reason: 'timeout', item: { status: 'failed' } });
    const a = (await t.store.list(V)).items.find((i) => i.id === 'a')!;
    expect(a.status).toBe('failed');
    expect(a.closedBy).toBe('character');
  });

  it('runs the clock by itself once started', async () => {
    const t = hooked();
    const clockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-todo-'));
    dirs.push(clockDir);
    const store = new TodoStore({ dir: clockDir, emit: () => undefined, runHook: async (ref, code, input, info) => (t.runs.push({ ref, code, input: input as Record<string, unknown>, info }), { ok: true }), logger: { warn: () => undefined }, now: () => Date.now() });
    await store.start();
    await store.add(V, { id: 'a', title: 'A', due: Date.now() + 30, on: { overdue: H } });
    await new Promise((r) => setTimeout(r, 150));
    await store.idle();
    store.stop();
    expect(t.runs.map((r) => r.info.hook)).toEqual(['overdue']);
  });

  it('sdk.todo.fail closes an open item as failed and runs its hook', async () => {
    const t = hooked();
    const h = new TodoHandler(t.store);
    await h.invoke('add', [{ id: 'a', title: 'A', on: { failed: H } }], ctx);
    expect(await h.invoke('fail', ['a', 'skipped it'], ctx)).toEqual({ failed: true });
    expect(await h.invoke('fail', ['a'], ctx)).toEqual({ failed: false });
    await t.store.idle();
    expect(t.runs.map((r) => [r.info.hook, r.input.by, r.input.reason])).toEqual([['failed', 'character', 'skipped it']]);
  });

  it('a proof item runs done once the photo arrives, or when it will not', async () => {
    const t = hooked({ askProof: async () => true });
    await t.store.add(V, { id: 'a', title: 'A', proof: 'photo', on: { done: H } });
    await t.store.add(V, { id: 'b', title: 'B', proof: 'photo', on: { done: H } });
    await t.store.act(V, 'a', 'done', { by: 'phone', device: 'Pixel' });
    await t.store.act(V, 'b', 'done', { by: 'phone', device: 'Pixel' });
    await t.store.idle();
    expect(t.runs).toHaveLength(0);
    await t.store.attachProof(V, 'a', { source: 'home', path: 'companion/a.jpg' }, 'Pixel');
    await t.store.proofMissed(V, 'b', 'declined');
    await t.store.proofMissed(V, 'b', 'declined'); // once only
    await t.store.idle();
    expect(t.runs.map((r) => [r.info.itemId, r.input.by, r.input.proof ?? null, r.input.proofMissed ?? null])).toEqual([
      ['a', 'phone', { source: 'home', path: 'companion/a.jpg' }, null],
      ['b', 'phone', null, 'declined'],
    ]);
  });
});
