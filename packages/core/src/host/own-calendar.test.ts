import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CalendarHandler } from './calendar.js';
import { parseIcs, unfoldLines } from './ics.js';
import {
  OWN_CALENDAR_MAX_EVENTS,
  OwnCalendarStore,
  escapeIcsText,
  foldIcsLine,
  ownCalendarName,
  ownCalendarTokenForSource,
  ownCalendarUrl,
  parseOwnEventInput,
  pruneOwnEvents,
  serializeIcs,
  tokenFromCalendarPath,
  webcalUrl,
} from './own-calendar.js';
import type { OwnEvent } from './own-calendar.js';

const NOW = new Date('2026-12-06T12:00:00Z');

describe('ICS writing', () => {
  it('escapes text values', () => {
    expect(escapeIcsText('a;b,c\\d\ne\r\nf')).toBe('a\\;b\\,c\\\\d\\ne\\nf');
  });

  it('folds at 75 octets without splitting a character', () => {
    expect(foldIcsLine('short')).toBe('short');
    const long = `SUMMARY:${'x'.repeat(200)}`;
    const folded = foldIcsLine(long);
    const lines = folded.split('\r\n');
    expect(lines.every((l) => new TextEncoder().encode(l).byteLength <= 75)).toBe(true);
    expect(lines.slice(1).every((l) => l.startsWith(' '))).toBe(true);
    expect(lines.map((l, i) => (i === 0 ? l : l.slice(1))).join('')).toBe(long);
    const emoji = `SUMMARY:${'é💖'.repeat(40)}`;
    const parts = foldIcsLine(emoji).split('\r\n');
    expect(parts.every((l) => new TextEncoder().encode(l).byteLength <= 75)).toBe(true);
    expect(parts.map((l, i) => (i === 0 ? l : l.slice(1))).join('')).toBe(emoji);
  });

  it('writes a calendar the reader parses back', () => {
    const events: OwnEvent[] = [
      { id: 'a', title: 'Bedtime, lights off; now', start: '2026-12-06T21:30:00.000Z', end: '2026-12-06T22:00:00.000Z', allDay: false, description: 'Line one\nLine two', createdAt: NOW.toISOString() },
      { id: 'b', title: 'Takeover Tuesday', start: '2026-12-08', allDay: true, createdAt: NOW.toISOString() },
    ];
    const ics = serializeIcs('Velvet (rpchat)', events, NOW);
    expect(ics).toContain('X-WR-CALNAME:Velvet (rpchat)\r\n');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261208\r\nDTEND;VALUE=DATE:20261209\r\n');
    expect(ics).toContain('DTSTART:20261206T213000Z\r\nDTEND:20261206T220000Z\r\n');
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(unfoldLines(ics).every((l) => l.length > 0)).toBe(true);
    const parsed = parseIcs(ics);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ uid: 'a@rpchat', summary: 'Bedtime, lights off; now', description: 'Line one\nLine two', allDay: false });
    expect(parsed[0]!.start.toISOString()).toBe('2026-12-06T21:30:00.000Z');
    expect(parsed[1]).toMatchObject({ uid: 'b@rpchat', summary: 'Takeover Tuesday', allDay: true });
    expect(parseIcs(serializeIcs('x', [{ ...events[0]!, title: 'C:\\new\\folder' }], NOW))[0]!.summary).toBe('C:\\new\\folder');
  });
});

describe('event input', () => {
  it('normalises timed and all-day events', () => {
    expect(parseOwnEventInput({ title: '  Gym   day ', start: '2026-12-07T18:00:00+01:00', end: '2026-12-07T19:00:00+01:00' }, NOW)).toEqual({
      title: 'Gym day',
      start: '2026-12-07T17:00:00.000Z',
      end: '2026-12-07T18:00:00.000Z',
      allDay: false,
    });
    expect(parseOwnEventInput({ title: 'Trip', start: '2026-12-10', end: '2026-12-13', allDay: true, description: 'x' }, NOW)).toEqual({ title: 'Trip', start: '2026-12-10', end: '2026-12-13', allDay: true, description: 'x' });
    expect(parseOwnEventInput({ title: 'Now', start: NOW.getTime() }, NOW)).toEqual({ title: 'Now', start: NOW.toISOString(), allDay: false });
  });

  it('refuses bad input', () => {
    for (const bad of [
      null,
      { start: '2026-12-07' },
      { title: 'x' },
      { title: 'x', start: 'tomorrow' },
      { title: 'x', start: '2026-02-30', allDay: true },
      { title: 'x', start: '2026-12-07T10:00:00Z', end: '2026-12-07T09:00:00Z' },
      { title: 'x', start: '2026-12-07', end: '2026-12-07', allDay: true },
      { title: 'x', start: '2040-01-01T00:00:00Z' },
      { title: 'x', start: '2026-12-07', allDay: 'yes' },
    ]) {
      expect(() => parseOwnEventInput(bad as never, NOW), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('drops events long over', () => {
    const old: OwnEvent = { id: 'o', title: 'o', start: '2026-08-01T00:00:00.000Z', allDay: false, createdAt: '' };
    const recent: OwnEvent = { id: 'r', title: 'r', start: '2026-11-01', allDay: true, createdAt: '' };
    expect(pruneOwnEvents([old, recent], NOW).map((e) => e.id)).toEqual(['r']);
  });
});

describe('URLs and sources', () => {
  const token = 'a'.repeat(32);
  it('builds and recognises the feed URL', () => {
    const url = ownCalendarUrl(47821, token);
    expect(url).toBe(`http://127.0.0.1:47821/calendar/${token}.ics`);
    expect(webcalUrl(url)).toBe(`webcal://127.0.0.1:47821/calendar/${token}.ics`);
    expect(tokenFromCalendarPath(`/calendar/${token}.ics`)).toBe(token);
    expect(tokenFromCalendarPath('/calendar/../x.ics')).toBeUndefined();
    const files = [{ token, icsPath: '/data/calendars/p--c.ics' }];
    expect(ownCalendarTokenForSource(url, files)).toBe(token);
    expect(ownCalendarTokenForSource(webcalUrl(url).replace('47821', '1234'), files)).toBe(token);
    expect(ownCalendarTokenForSource('/data/calendars/p--c.ics', files)).toBe(token);
    expect(ownCalendarTokenForSource(`https://example.com/calendar/${token}.ics`, files)).toBeUndefined();
    expect(ownCalendarTokenForSource(`http://127.0.0.1:1/calendar/${'b'.repeat(32)}.ics`, files)).toBeUndefined();
  });
});

describe('OwnCalendarStore and the reader', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'own-cal-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const owner = { packId: 'velvet', characterId: 'v', characterName: 'Velvet' };

  it('creates, lists and deletes events, writing JSON and ICS', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    const [a, b] = await Promise.all([
      store.create(owner, { title: 'Later', start: '2026-12-09T10:00:00Z' }),
      store.create(owner, { title: 'Sooner', start: '2026-12-08', allDay: true }),
    ]);
    const list = await store.list(owner);
    expect(list.map((e) => e.title)).toEqual(['Sooner', 'Later']);
    expect(list[0]).toMatchObject({ id: b!.id, calendar: 'Velvet (rpchat)', allDay: true, start: '2026-12-08' });
    const ics = await fs.readFile(store.icsPath('velvet', 'v'), 'utf8');
    expect(ics).toContain('SUMMARY:Later');
    expect(await store.delete(owner, a!.id)).toEqual({ deleted: true });
    expect(await store.delete(owner, a!.id)).toEqual({ deleted: false });
    expect((await store.list(owner)).map((e) => e.title)).toEqual(['Sooner']);
    expect(await store.list({ ...owner, characterId: 'other' })).toEqual([]);
    const info = await store.ensure(owner);
    expect(await store.icsForToken(info.token)).toContain('SUMMARY:Sooner');
    expect(await store.icsForToken('f'.repeat(32))).toBeUndefined();
    await store.clearOwner('velvet', 'v');
    expect(await store.list(owner)).toEqual([]);
    expect((await store.ensure(owner)).token).toBe(info.token);
    expect(await store.clearPack('velvet')).toBe(1);
    expect(await store.all()).toEqual([]);
  });

  it('caps the number of events', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    await store.ensure(owner);
    const file = path.join(dir, 'velvet--v.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    raw.events = Array.from({ length: OWN_CALENDAR_MAX_EVENTS }, (_, i) => ({ id: `e${i}`, title: 't', start: '2026-12-10T10:00:00.000Z', allDay: false, createdAt: NOW.toISOString() }));
    await fs.writeFile(file, JSON.stringify(raw));
    await expect(store.create(owner, { title: 'one more', start: '2026-12-10T10:00:00Z' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('the reader names an own calendar after itself and counts it once', async () => {
    const store = new OwnCalendarStore({ dir, now: () => NOW });
    await store.create(owner, { title: 'Contract deadline', start: '2026-12-06T15:00:00Z' });
    const { token } = await store.ensure(owner);
    const url = ownCalendarUrl(47821, token);
    const handler = new CalendarHandler({
      sources: async () => [url, webcalUrl(url), store.icsPath('velvet', 'v')],
      logger: { warn: () => undefined, debug: () => undefined },
      now: () => NOW,
      fetchImpl: (async () => {
        throw new Error('the own calendar must not be fetched');
      }) as unknown as typeof fetch,
      own: { store, characterName: () => 'Velvet', feedUrl: (t) => ownCalendarUrl(47821, t) },
    });
    const events = await handler.events(new Date('2026-12-06T00:00:00Z'), new Date('2026-12-07T00:00:00Z'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ title: 'Contract deadline', calendar: ownCalendarName('Velvet') });
    const ctx = { packId: 'velvet', characterId: 'v', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };
    expect(await handler.invoke('feed', [], ctx)).toMatchObject({ name: 'Velvet (rpchat)', url, webcal: webcalUrl(url), events: 1 });
    const created = (await handler.invoke('create', [{ title: 'x', start: '2026-12-07' , allDay: true }], ctx)) as { id: string };
    expect(typeof created.id).toBe('string');
    expect(await handler.invoke('delete', [created.id], ctx)).toEqual({ deleted: true });
  });

  it('deleteByUser returns the deleted visible event, skips hidden/missing ones, and notifies onChange', async () => {
    const changes: Array<{ owner: { packId: string; characterId: string }; change: unknown }> = [];
    const store = new OwnCalendarStore({ dir, now: () => NOW, onChange: (o, change) => changes.push({ owner: o, change }) });
    const visible = await store.create(owner, { title: 'Date night', discreetTitle: 'Dinner', start: '2026-12-09T19:00:00Z' });
    const hidden = await store.create(owner, { title: 'Secret countdown', start: '2026-12-10T12:00:00Z', hidden: true });
    changes.length = 0;

    // Hidden events belong to the character alone: deleteByUser leaves them alone.
    expect(await store.deleteByUser(owner, hidden.id)).toBeUndefined();
    expect(changes).toEqual([]);

    // Visible event: returns the event with its real title (not discreetTitle) and notifies onChange.
    const removed = await store.deleteByUser(owner, visible.id);
    expect(removed).toMatchObject({ id: visible.id, title: 'Date night', discreetTitle: 'Dinner' });
    expect(changes).toEqual([{ owner: { packId: 'velvet', characterId: 'v' }, change: { kind: 'events', upserted: [], removed: [visible.id] } }]);

    // Deleting the same id again or an unknown id is a no-op.
    changes.length = 0;
    expect(await store.deleteByUser(owner, visible.id)).toBeUndefined();
    expect(await store.deleteByUser(owner, 'missing')).toBeUndefined();
    expect(changes).toEqual([]);

    // The hidden event is still there and can still be deleted by the character via delete().
    expect((await store.list(owner)).map((e) => e.id)).toEqual([hidden.id]);
    expect(await store.delete(owner, hidden.id)).toEqual({ deleted: true });
  });
});
