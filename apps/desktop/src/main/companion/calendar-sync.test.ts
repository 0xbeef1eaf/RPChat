import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RpError } from '@rp/shared';
import { OwnCalendarStore } from '../capabilities/own-calendar.js';
import type { OwnEvent } from '../capabilities/own-calendar.js';
import { CalendarSync, PHONE_CALL_BUDGET, chunkEvents, phoneVisible, targetsDevice, toPhoneEvent } from './calendar-sync.js';
import type { PhoneEvent } from './calendar-sync.js';

const NOW = new Date('2026-12-06T12:00:00Z');
const silent = { debug: () => undefined, warn: () => undefined };
const owner = { packId: 'p', characterId: 'velvet', characterName: 'Velvet' };
const phone = { id: 'dev-1', name: 'Pixel 9' };

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cal-sync-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const ev = (extra: Partial<OwnEvent> = {}): OwnEvent => ({ id: 'a', title: 'Bedtime', start: '2026-12-06T21:30:00.000Z', allDay: false, createdAt: NOW.toISOString(), ...extra });

describe('what the phone gets', () => {
  it('never hidden events, and only a window around now', () => {
    expect(phoneVisible(ev(), NOW)).toBe(true);
    expect(phoneVisible(ev({ hidden: true }), NOW)).toBe(false);
    expect(phoneVisible(ev({ start: '2026-11-20T10:00:00.000Z' }), NOW)).toBe(false);
    expect(phoneVisible(ev({ start: '2026-12-01T10:00:00.000Z' }), NOW)).toBe(true);
    expect(phoneVisible(ev({ start: '2027-06-01T10:00:00.000Z' }), NOW)).toBe(false);
    expect(phoneVisible(ev({ start: '2026-11-25', end: '2026-12-02', allDay: true }), NOW)).toBe(true);
  });

  it('marks the copy for the device the event names, and cuts long descriptions', () => {
    expect(targetsDevice('phone', phone)).toBe(true);
    expect(targetsDevice('dev-1', phone)).toBe(true);
    expect(targetsDevice('Pixel 9', phone)).toBe(true);
    expect(targetsDevice('Tablet', phone)).toBe(false);
    expect(targetsDevice(undefined, phone)).toBe(false);
    const out = toPhoneEvent(ev({ description: 'x'.repeat(2000), discreetTitle: 'Errand', device: 'phone', answers: [{ id: 'done', label: 'Done' }] }), phone);
    expect(out).toEqual({ id: 'a', title: 'Bedtime', discreetTitle: 'Errand', start: '2026-12-06T21:30:00.000Z', allDay: false, description: 'x'.repeat(500), answers: [{ id: 'done', label: 'Done' }], device: true });
  });

  it('splits events so every call fits one frame', () => {
    const events: PhoneEvent[] = Array.from({ length: 300 }, (_, i) => ({ id: `e${i}`, title: 'é'.repeat(200), start: NOW.toISOString(), allDay: false, description: '💖'.repeat(250), device: false }));
    const chunks = chunkEvents({ characterRef: 'p/velvet', name: 'Velvet' }, events);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flat()).toHaveLength(300);
    for (const c of chunks) expect(Buffer.byteLength(JSON.stringify({ characterRef: 'p/velvet', name: 'Velvet', events: c }))).toBeLessThanOrEqual(PHONE_CALL_BUDGET);
    expect(chunkEvents({}, [])).toEqual([[]]);
  });
});

interface Call {
  device: string;
  method: string;
  args: Record<string, unknown>;
}

function rig(opts: { devices?: Array<{ id: string; name: string }>; fail?: (c: Call) => boolean } = {}) {
  const calls: Call[] = [];
  let sync: CalendarSync | undefined;
  const store = new OwnCalendarStore({ dir, now: () => NOW, onChange: (o, c) => void sync?.onChange(o, c) });
  const names: Record<string, string> = { 'p/velvet': 'Velvet' };
  sync = new CalendarSync({
    store,
    devices: () => opts.devices ?? [phone],
    call: async (device, method, args) => {
      const c = { device, method, args };
      calls.push(c);
      if (opts.fail?.(c)) throw new RpError('CAPABILITY_FAILED', 'offline', { reason: 'device-offline' });
      return {};
    },
    characterName: (ref) => names[ref],
    logger: silent,
    now: () => NOW,
  });
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { calls, store, sync, names, settle };
}

describe('CalendarSync', () => {
  it('sends the full state of every calendar when a phone connects, after pruning', async () => {
    const r = rig({ devices: [] });
    await r.store.create(owner, { title: 'Bedtime', start: '2026-12-06T21:30:00Z' });
    await r.store.create(owner, { title: 'Secret', start: '2026-12-06T22:30:00Z', hidden: true });
    await r.store.setWeek(owner, { blocks: [{ day: 1, start: '09:00', end: '17:00', situation: 'work-away' }] });
    await r.store.create({ packId: 'gone', characterId: 'x', characterName: 'X' }, { title: 'Old', start: '2026-12-06T21:30:00Z' });
    expect(r.calls).toEqual([]); // no phone connected
    await r.sync.syncDevice(phone);
    expect(r.calls.map((c) => c.method)).toEqual(['prune', 'sync']);
    expect(r.calls[0]!.args).toEqual({ keep: ['p/velvet'] });
    const full = r.calls[1]!.args as { characterRef: string; name: string; week: { blocks: unknown[] }; events: PhoneEvent[] };
    expect(full.characterRef).toBe('p/velvet');
    expect(full.name).toBe('Velvet');
    expect(full.week.blocks).toHaveLength(1);
    expect(full.events.map((e) => e.title)).toEqual(['Bedtime']);
  });

  it('sends what does not fit the first sync as upserts', async () => {
    const events: OwnEvent[] = Array.from({ length: 200 }, (_, i) => ev({ id: `e${i}`, title: `Event ${i} ${'x'.repeat(190)}`, start: '2026-12-07T10:00:00.000Z', description: 'd'.repeat(2000) }));
    const file = { packId: 'p', characterId: 'velvet', name: 'Velvet (rpchat)', token: 'a'.repeat(32), events };
    const calls: Call[] = [];
    const sync = new CalendarSync({
      store: { snapshot: async () => file, all: async () => [file] },
      devices: () => [phone],
      call: async (device, method, args) => void calls.push({ device, method, args }),
      characterName: () => 'Velvet',
      logger: silent,
      now: () => NOW,
    });
    await sync.syncDevice(phone);
    expect(calls.map((c) => c.method).slice(0, 3)).toEqual(['prune', 'sync', 'upsert']);
    expect(calls.slice(2).every((c) => c.method === 'upsert')).toBe(true);
    expect(calls.slice(1).flatMap((c) => (c.args['events'] as PhoneEvent[]).map((e) => e.id))).toEqual(events.map((e) => e.id));
    for (const c of calls.slice(1)) expect(Buffer.byteLength(JSON.stringify(c.args))).toBeLessThanOrEqual(PHONE_CALL_BUDGET);
  });

  it('pushes creates, updates and deletes as upsert and remove, and a hidden event as a removal', async () => {
    const r = rig();
    const { id } = await r.store.create(owner, { title: 'Bedtime', start: '2026-12-06T21:30:00Z' }, 'phone');
    await r.settle();
    await r.store.update(owner, id, { hidden: true });
    await r.settle();
    await r.store.update(owner, id, { hidden: null });
    await r.settle();
    await r.store.delete(owner, id);
    await r.settle();
    await r.store.setWeek(owner, { blocks: [] });
    await r.settle();
    expect(r.calls.map((c) => [c.method, c.args['ids'] ?? (c.args['events'] as PhoneEvent[] | undefined)?.map((e) => [e.id, e.device])])).toEqual([
      ['upsert', [[id, true]]],
      ['remove', [id]],
      ['upsert', [[id, true]]],
      ['remove', [id]],
      ['sync', []],
    ]);
  });

  it('drops a calendar whose character is gone, and never throws when the phone is unreachable', async () => {
    const r = rig({ fail: (c) => c.method === 'upsert' });
    await r.store.create(owner, { title: 'Bedtime', start: '2026-12-06T21:30:00Z' });
    await r.settle();
    await r.store.clearPack('p');
    await r.settle();
    expect(r.calls.map((c) => [c.method, c.args])).toEqual([
      ['upsert', expect.anything()],
      ['remove', { characterRef: 'p/velvet' }],
    ]);
    const offline = rig({ fail: () => true });
    await expect(offline.sync.syncDevice(phone)).resolves.toBeUndefined();
    expect(offline.calls.map((c) => c.method)).toEqual(['prune']);
  });

  it('pushes to every connected calendar phone, each with its own device flag', async () => {
    const tablet = { id: 'dev-2', name: 'Tablet' };
    const r = rig({ devices: [phone, tablet] });
    await r.store.create(owner, { title: 'Bedtime', start: '2026-12-06T21:30:00Z' }, 'Tablet');
    await r.settle();
    expect(r.calls.map((c) => [c.device, (c.args['events'] as PhoneEvent[])[0]!.device])).toEqual([
      ['dev-1', false],
      ['dev-2', true],
    ]);
  });
});
