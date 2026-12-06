import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CalendarHandler } from './calendar.js';
import { parseIcs } from './ics.js';
import { OwnCalendarStore, applyOwnEventPatch, parseWeekInput, serializeIcs } from './own-calendar.js';
import type { OwnCalendarChange, OwnEvent } from './own-calendar.js';

const NOW = new Date('2026-12-06T12:00:00Z');
const owner = { packId: 'velvet', characterId: 'v', characterName: 'Velvet' };
const ctx = { packId: 'velvet', characterId: 'v', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'own-cal-week-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('hidden and discreet events', () => {
  const base: OwnEvent = { id: 'a', title: 'Cage opening', start: '2026-12-06T21:00:00.000Z', allDay: false, description: 'The key is in the drawer', createdAt: NOW.toISOString() };

  it('leaves hidden events out of the feed and shows only the discreet title', () => {
    const ics = serializeIcs('Velvet (rpchat)', [base, { ...base, id: 'b', title: 'Lock marathon ends', hidden: true }, { ...base, id: 'c', discreetTitle: 'Errand' }], NOW);
    const parsed = parseIcs(ics);
    expect(parsed.map((e) => e.summary)).toEqual(['Cage opening', 'Errand']);
    expect(parsed[0]!.description).toBe('The key is in the drawer');
    expect(parsed[1]!.description).toBeUndefined();
    expect(ics).not.toContain('Lock marathon');
  });

  it('keeps hidden events, discreet titles, answers and the device in the store and list()', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    const { id } = await store.create(owner, { title: 'Delivery of the box', discreetTitle: '  Delivery  ', start: '2026-12-07T10:00:00Z', answers: [{ id: 'arrived', label: 'Arrived' }] }, 'phone');
    await store.create(owner, { title: 'Surprise draw', start: '2026-12-08T10:00:00Z', hidden: true });
    const list = await store.list(owner);
    expect(list[0]).toMatchObject({ id, title: 'Delivery of the box', discreetTitle: 'Delivery', answers: [{ id: 'arrived', label: 'Arrived' }], device: 'phone' });
    expect(list[1]).toMatchObject({ title: 'Surprise draw', hidden: true });
    const ics = await fs.readFile(store.icsPath('velvet', 'v'), 'utf8');
    expect(ics).not.toContain('Surprise');
    expect(ics).not.toContain('of the box');
  });

  it('refuses bad answers', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    const at = '2026-12-07T10:00:00Z';
    await expect(store.create(owner, { title: 'x', start: at, answers: [{ id: 'bad id', label: 'x' }] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.create(owner, { title: 'x', start: at, answers: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(store.create(owner, { title: 'x', start: at, answers: Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, label: 'A' })) })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('update', () => {
  const ev: OwnEvent = { id: 'a', title: 'Bedtime', start: '2026-12-06T21:30:00.000Z', end: '2026-12-06T22:00:00.000Z', allDay: false, description: 'Lights off', createdAt: NOW.toISOString() };

  it('merges a patch, clears fields with null and validates the result', () => {
    expect(applyOwnEventPatch(ev, { title: 'Bedtime loop', end: null, discreetTitle: 'Bedtime' }, NOW)).toEqual({ title: 'Bedtime loop', start: ev.start, allDay: false, description: 'Lights off', discreetTitle: 'Bedtime' });
    expect(() => applyOwnEventPatch(ev, { start: '2026-12-06T23:00:00Z' }, NOW)).toThrow(/end must be after start/);
    expect(() => applyOwnEventPatch(ev, { createdAt: 'x' }, NOW)).toThrow(/cannot change "createdAt"/);
    expect(() => applyOwnEventPatch(ev, [] as never, NOW)).toThrow(/update takes/);
  });

  it('turns a timed event into an all-day one on the same day', () => {
    const out = applyOwnEventPatch({ ...ev, start: '2026-12-06T12:30:00.000Z' }, { allDay: true }, NOW);
    expect(out).toMatchObject({ allDay: true, start: expect.stringMatching(/^2026-12-0[67]$/) });
    expect(out.end).toBeUndefined();
  });

  it('updates in the store, keeps or changes the device, and reports each change', async () => {
    const changes: OwnCalendarChange[] = [];
    const store = new OwnCalendarStore({ dir, now: () => NOW, onChange: (_o, c) => changes.push(c) });
    const { id } = await store.create(owner, { title: 'Workout', start: '2026-12-07T07:00:00Z' }, 'phone');
    await store.update(owner, id, { title: 'Dance class' });
    expect((await store.list(owner))[0]).toMatchObject({ title: 'Dance class', device: 'phone' });
    await store.update(owner, id, {}, null);
    expect((await store.list(owner))[0]!.device).toBeUndefined();
    await expect(store.update(owner, 'nope', { title: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await store.delete(owner, id);
    expect(changes).toEqual([
      { kind: 'events', upserted: [id], removed: [] },
      { kind: 'events', upserted: [id], removed: [] },
      { kind: 'events', upserted: [id], removed: [] },
      { kind: 'events', upserted: [], removed: [id] },
    ]);
  });
});

describe('setWeek', () => {
  const week = {
    blocks: [
      { day: 1, start: '09:00', end: '17:00', situation: 'work-away', label: 'Office', color: '#5B8DEF' },
      { day: 1, start: '09:00', end: '10:00', situation: 'work-home' },
      { id: 'sleep-mon', day: 1, start: '00:00', end: '07:00', situation: 'asleep', label: 'Asleep' },
    ],
    overrides: [{ id: 'guests', from: '2026-12-06T18:00:00+01:00', until: '2026-12-06T23:00:00+01:00', situation: 'home-not-alone', note: "Someone's home" }],
  };

  it('validates, fills in ids and labels, and derives the situations', () => {
    const w = parseWeekInput(week, NOW);
    expect(w.blocks.map((b) => b.id)).toEqual(['1-09:00', '1-09:00-2', 'sleep-mon']);
    expect(w.blocks[0]).toEqual({ id: '1-09:00', day: 1, start: '09:00', end: '17:00', situation: 'work-away', label: 'Office', color: '#5b8def' });
    expect(w.blocks[1]!.label).toBe('work-home');
    expect(w.overrides[0]).toEqual({ id: 'guests', from: '2026-12-06T17:00:00.000Z', until: '2026-12-06T22:00:00.000Z', situation: 'home-not-alone', note: "Someone's home" });
    expect(w.situations.map((s) => s.id)).toEqual(['work-away', 'work-home', 'asleep']);
    expect(parseWeekInput({ ...week, situations: [{ id: 'free', label: 'Free', color: '#00ff00' }] }, NOW).situations).toEqual([{ id: 'free', label: 'Free', color: '#00ff00' }]);
  });

  it('refuses bad blocks and overrides', () => {
    const block = (b: Record<string, unknown>) => () => parseWeekInput({ blocks: [{ day: 1, start: '09:00', end: '17:00', situation: 's', ...b }] } as never, NOW);
    expect(block({ day: 7 })).toThrow(/day must be/);
    expect(block({ start: '9:00' })).toThrow(/start must be/);
    expect(block({ end: '08:00' })).toThrow(/after start/);
    expect(block({ end: '24:00' })).not.toThrow();
    expect(block({ start: '24:00' })).toThrow(/start must be/);
    expect(block({ color: 'red' })).toThrow(/color/);
    expect(block({ situation: '' })).toThrow(/situation/);
    expect(() => parseWeekInput({ blocks: [{ id: 'x', day: 1, start: '09:00', end: '10:00', situation: 's' }, { id: 'x', day: 2, start: '09:00', end: '10:00', situation: 's' }] }, NOW)).toThrow(/used twice/);
    const override = (o: Record<string, unknown>) => () => parseWeekInput({ blocks: [], overrides: [{ id: 'o', from: '2026-12-06T18:00:00Z', until: '2026-12-06T23:00:00Z', situation: 's', ...o }] } as never, NOW);
    expect(override({ until: '2026-12-06T17:00:00Z' })).toThrow(/until must be after from/);
    expect(override({ until: '2027-02-01T00:00:00Z' })).toThrow(/31 days/);
    expect(override({ id: undefined })).toThrow(/id/);
    expect(() => parseWeekInput({ blocks: [], extra: 1 } as never, NOW)).toThrow(/no "extra"/);
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `o${i}`, from: '2026-12-06T18:00:00Z', until: '2026-12-06T23:00:00Z', situation: 'x'.repeat(64), note: 'n'.repeat(200), label: 'l'.repeat(60) }));
    expect(() => parseWeekInput({ blocks: [], overrides: many }, NOW)).toThrow(/too large/);
  });

  it('stores the week per character, keeps it across reads, and a reset clears it', async () => {
    const changes: OwnCalendarChange[] = [];
    const store = new OwnCalendarStore({ dir, now: () => NOW, onChange: (_o, c) => changes.push(c) });
    expect(await store.week(owner)).toBeNull();
    expect(await store.setWeek(owner, week)).toEqual({ blocks: 3, overrides: 1 });
    await store.create(owner, { title: 'Workout', start: '2026-12-07T07:00:00Z' });
    const again = new OwnCalendarStore({ dir, now: () => NOW });
    expect((await again.week(owner))!.blocks).toHaveLength(3);
    expect(await again.week({ packId: 'velvet', characterId: 'other' })).toBeNull();
    await store.clearOwner('velvet', 'v');
    expect(await store.week(owner)).toBeNull();
    expect(changes.map((c) => c.kind)).toEqual(['week', 'events', 'all']);
  });
});

describe('the calendar handler', () => {
  it('passes update, setWeek and week through, and checks { device }', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    const devices: string[] = [];
    const handler = new CalendarHandler({
      sources: async () => [],
      logger: { warn: () => undefined, debug: () => undefined },
      now: () => NOW,
      own: {
        store,
        characterName: () => 'Velvet',
        feedUrl: (t) => `http://127.0.0.1:1/calendar/${t}.ics`,
        device: (d) => {
          devices.push(d);
          if (d !== 'phone') throw Object.assign(new Error('none'), { code: 'CAPABILITY_FAILED' });
          return { name: 'Pixel 9', online: false };
        },
      },
    });
    const created = (await handler.invoke('create', [{ title: 'Delivery', start: '2026-12-07T10:00:00Z' }, { device: 'phone' }], ctx)) as { id: string };
    expect(created).toEqual({ id: created.id, device: 'Pixel 9', online: false });
    expect(await handler.invoke('create', [{ title: 'Plain', start: '2026-12-07T10:00:00Z' }, { device: 'desktop' }], ctx)).toEqual({ id: expect.any(String) });
    await expect(handler.invoke('create', [{ title: 'x', start: '2026-12-07T10:00:00Z' }, { device: 'Tablet' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
    await expect(handler.invoke('create', [{ title: 'x', start: '2026-12-07T10:00:00Z' }, { device: 5 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(await handler.invoke('update', [created.id, { title: 'Delivery!' }, { device: null }], ctx)).toEqual({ id: created.id, updated: true });
    expect((await store.list(owner)).find((e) => e.id === created.id)).toMatchObject({ title: 'Delivery!' });
    expect((await store.list(owner)).find((e) => e.id === created.id)!.device).toBeUndefined();
    expect(await handler.invoke('setWeek', [{ blocks: [{ day: 0, start: '10:00', end: '12:00', situation: 'free' }] }], ctx)).toEqual({ blocks: 1, overrides: 0 });
    expect(await handler.invoke('week', [], ctx)).toMatchObject({ blocks: [{ id: '0-10:00', label: 'free' }], overrides: [], situations: [{ id: 'free' }] });
    expect(devices).toEqual(['phone', 'Tablet']);

    const bare = new CalendarHandler({ sources: async () => [], logger: { warn: () => undefined, debug: () => undefined }, own: { store, characterName: () => 'Velvet', feedUrl: () => '' } });
    await expect(bare.invoke('create', [{ title: 'x', start: '2026-12-07T10:00:00Z' }, { device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device' } });
  });
});
