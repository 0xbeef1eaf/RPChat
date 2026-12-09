/**
 * A character's own calendar (`sdk.calendar.create` / `delete` / `list` / `feed`): events the
 * character writes, kept per character in `userData/calendars/<pack>--<character>.json`, with an
 * `.ics` copy written next to it on every change. The loopback server serves that ICS read-only at
 * `/calendar/<secret>.ics` so the user can subscribe to it from a calendar app on this computer.
 * The calendar is named "<character> (rpchat)" so the user's own calendars and the character's
 * stay apart (the reader in calendar.ts labels it so too when the user adds it as a source).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { CalendarEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';

export const OWN_CALENDAR_MAX_EVENTS = 500;
export const OWN_EVENT_TITLE_MAX = 200;
export const OWN_EVENT_DESCRIPTION_MAX = 2000;
/** Events that ended this long ago are dropped when the calendar is written. */
export const OWN_EVENT_KEEP_PAST_MS = 90 * 86_400_000;
/** How far back and ahead an event may start. */
export const OWN_EVENT_PAST_MS = 366 * 86_400_000;
export const OWN_EVENT_FUTURE_MS = 5 * 366 * 86_400_000;
export const OWN_CALENDAR_ROUTE = '/calendar/';
export const OWN_EVENT_DISCREET_MAX = 100;
export const OWN_EVENT_ANSWERS_MAX = 4;
export const OWN_EVENT_ANSWER_LABEL_MAX = 32;
export const WEEK_BLOCKS_MAX = 200;
export const WEEK_OVERRIDES_MAX = 100;
export const WEEK_SITUATIONS_MAX = 24;
export const WEEK_LABEL_MAX = 60;
export const WEEK_NOTE_MAX = 200;
export const WEEK_SITUATION_MAX = 64;
/** An override may last at most this long. */
export const WEEK_OVERRIDE_MAX_MS = 31 * 86_400_000;
/** The week as JSON, so it always fits one frame to the phone. */
export const WEEK_MAX_BYTES = 40_000;
const DAY_MS = 86_400_000;

/** One event as stored. Timed: ISO date-times (UTC). All-day: `YYYY-MM-DD`, `end` exclusive (the day after the last). */
export interface OwnEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  description?: string;
  /** Kept for the pack only: never in the feed, on the phone or in any other view. */
  hidden?: boolean;
  /** The title feeds and the phone's own calendar show instead of `title`. */
  discreetTitle?: string;
  /** Buttons the phone shows on the event; a tap raises `calendar-answer`. */
  answers?: OwnEventAnswer[];
  /** `{ device }` from create/update: "phone" or a device id or name, whose own calendar gets a copy. */
  device?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface OwnEventAnswer {
  id: string;
  label: string;
}

/** One block of the regular week (`sdk.calendar.setWeek`). `day` 0 is Sunday; times are local "HH:MM", end after start ("24:00" ends the day). */
export interface WeekBlock {
  id: string;
  day: number;
  start: string;
  end: string;
  situation: string;
  label: string;
  color?: string;
}

/** A one-off change to the week, from `from` to `until` (ISO date-times). */
export interface WeekOverride {
  id: string;
  from: string;
  until: string;
  situation: string;
  note?: string;
  label?: string;
  color?: string;
}

/** A situation the phone offers when the user adds a one-off change. */
export interface WeekSituation {
  id: string;
  label: string;
  color?: string;
}

export interface OwnWeek {
  blocks: WeekBlock[];
  overrides: WeekOverride[];
  situations: WeekSituation[];
  updatedAt: string;
}

/** What changed in a calendar, for the phone sync. */
export type OwnCalendarChange =
  | { kind: 'events'; upserted: string[]; removed: string[] }
  | { kind: 'week' }
  | { kind: 'all' };

export interface OwnCalendarFile {
  packId: string;
  characterId: string;
  name: string;
  /** The secret in the subscription URL. */
  token: string;
  events: OwnEvent[];
  week?: OwnWeek;
}

export interface OwnCalendarOwner {
  packId: string;
  characterId: string;
  /** Character display name; the calendar is called "<name> (rpchat)". */
  characterName: string;
}

export function ownCalendarName(characterName: string): string {
  return `${characterName.trim() || 'Character'} (rpchat)`;
}

// ---- ICS writing ----------------------------------------------------------------------------

/** RFC 5545 TEXT escaping: backslash, semicolon, comma and line breaks. */
export function escapeIcsText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
}

/** Fold a content line at 75 octets (UTF-8), continuation lines starting with one space; never splits a character. */
export function foldIcsLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).byteLength <= 75) return line;
  const parts: string[] = [];
  let current = '';
  let size = 0;
  let limit = 75;
  for (const ch of line) {
    const n = enc.encode(ch).byteLength;
    if (size + n > limit) {
      parts.push(current);
      current = '';
      size = 0;
      limit = 74; // the leading space counts
    }
    current += ch;
    size += n;
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

export function icsUtc(iso: string): string {
  const d = new Date(iso);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function icsDate(ymd: string): string {
  return ymd.replace(/-/g, '');
}

/** The whole calendar as an ICS document (CRLF line ends, folded lines). */
export function serializeIcs(name: string, events: readonly OwnEvent[], now: Date): string {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//rpchat//character calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeIcsText(name)}`,
    'X-PUBLISHED-TTL:PT15M',
    'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
  ];
  const stamp = icsUtc(now.toISOString());
  for (const ev of events) {
    if (ev.hidden) continue;
    lines.push('BEGIN:VEVENT', `UID:${ev.id}@rpchat`, `DTSTAMP:${stamp}`, `CREATED:${icsUtc(ev.createdAt)}`);
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${icsDate(ev.start)}`, `DTEND;VALUE=DATE:${icsDate(ev.end ?? addDays(ev.start, 1))}`);
    } else {
      lines.push(`DTSTART:${icsUtc(ev.start)}`);
      if (ev.end) lines.push(`DTEND:${icsUtc(ev.end)}`);
    }
    // A discreet event shows only its discreet title: the description could give it away.
    lines.push(`SUMMARY:${escapeIcsText(ev.discreetTitle ?? ev.title)}`);
    if (ev.description && !ev.discreetTitle) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    lines.push('TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

// ---- input --------------------------------------------------------------------------------

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidYmd(v: string): boolean {
  const m = YMD_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

function addDays(ymd: string, days: number): string {
  const m = YMD_RE.exec(ymd)!;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + days * DAY_MS);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function localYmd(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** A time given as an ISO string or epoch milliseconds; a plain date means local midnight. */
function timeArg(v: Json | undefined, what: string): Date {
  let d: Date | undefined;
  if (typeof v === 'number' && Number.isFinite(v)) d = new Date(v);
  else if (typeof v === 'string' && v.trim().length > 0) {
    const s = v.trim();
    if (YMD_RE.test(s)) {
      if (!isValidYmd(s)) throw new RpError('INVALID_ARGUMENT', `${what} is not a real date: ${s}`);
      const m = YMD_RE.exec(s)!;
      d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    } else d = new Date(s);
  }
  if (!d || !Number.isFinite(d.getTime())) throw new RpError('INVALID_ARGUMENT', `${what} must be an ISO date-time ("2026-12-24T18:00:00+01:00"), a date ("2026-12-24") or epoch milliseconds`);
  return d;
}

/** A day for an all-day event: `YYYY-MM-DD` as given, or the local date of a date-time. */
function dayArg(v: Json | undefined, what: string): string {
  if (typeof v === 'string' && YMD_RE.test(v.trim())) {
    if (!isValidYmd(v.trim())) throw new RpError('INVALID_ARGUMENT', `${what} is not a real date: ${v}`);
    return v.trim();
  }
  return localYmd(timeArg(v, what));
}

export type OwnEventInput = Omit<OwnEvent, 'id' | 'createdAt' | 'updatedAt' | 'device'>;

const ANSWER_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;

function parseAnswers(v: Json): OwnEventAnswer[] | undefined {
  if (!Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'answers must be an array of { id, label }');
  if (v.length > OWN_EVENT_ANSWERS_MAX) throw new RpError('INVALID_ARGUMENT', `At most ${OWN_EVENT_ANSWERS_MAX} answers`);
  const seen = new Set<string>();
  const out = v.map((a) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) throw new RpError('INVALID_ARGUMENT', 'each answer is { id, label }');
    const id = a['id'];
    const label = a['label'];
    if (typeof id !== 'string' || !ANSWER_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', 'answer ids are 1-48 letters, digits or _.:-');
    if (typeof label !== 'string' || !label.trim()) throw new RpError('INVALID_ARGUMENT', 'answer labels are non-empty strings');
    if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `answer id "${id}" is used twice`);
    seen.add(id);
    return { id, label: label.trim().slice(0, OWN_EVENT_ANSWER_LABEL_MAX) };
  });
  return out.length ? out : undefined;
}

/** Validate `create()`'s argument into an event (without id, times and device). */
export function parseOwnEventInput(raw: Json | undefined, now: Date): OwnEventInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'create takes { title, start, end?, allDay?, description?, hidden?, discreetTitle?, answers? }');
  const o = raw as Record<string, Json>;
  if (typeof o['title'] !== 'string' || o['title'].trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'title must be a non-empty string');
  const title = o['title'].trim().replace(/\s+/g, ' ').slice(0, OWN_EVENT_TITLE_MAX);
  if (o['allDay'] !== undefined && o['allDay'] !== null && typeof o['allDay'] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'allDay must be a boolean');
  const allDay = o['allDay'] === true;
  let description: string | undefined;
  if (o['description'] !== undefined && o['description'] !== null) {
    if (typeof o['description'] !== 'string') throw new RpError('INVALID_ARGUMENT', 'description must be a string');
    description = o['description'].trim().slice(0, OWN_EVENT_DESCRIPTION_MAX) || undefined;
  }
  const hasEnd = o['end'] !== undefined && o['end'] !== null;
  let start: string;
  let end: string | undefined;
  let startMs: number;
  if (allDay) {
    start = dayArg(o['start'], 'start');
    end = hasEnd ? dayArg(o['end'], 'end') : undefined;
    if (end !== undefined && end <= start) throw new RpError('INVALID_ARGUMENT', 'end must be after start (for an all-day event, the day after the last day)');
    startMs = new Date(`${start}T12:00:00`).getTime();
  } else {
    const s = timeArg(o['start'], 'start');
    start = s.toISOString();
    startMs = s.getTime();
    if (hasEnd) {
      const e = timeArg(o['end'], 'end');
      if (e.getTime() <= s.getTime()) throw new RpError('INVALID_ARGUMENT', 'end must be after start');
      end = e.toISOString();
    }
  }
  if (startMs < now.getTime() - OWN_EVENT_PAST_MS || startMs > now.getTime() + OWN_EVENT_FUTURE_MS) {
    throw new RpError('INVALID_ARGUMENT', 'start must be within a year back and five years ahead');
  }
  if (o['hidden'] !== undefined && o['hidden'] !== null && typeof o['hidden'] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'hidden must be a boolean');
  const hidden = o['hidden'] === true;
  let discreetTitle: string | undefined;
  if (o['discreetTitle'] !== undefined && o['discreetTitle'] !== null) {
    if (typeof o['discreetTitle'] !== 'string') throw new RpError('INVALID_ARGUMENT', 'discreetTitle must be a string');
    discreetTitle = o['discreetTitle'].trim().replace(/\s+/g, ' ').slice(0, OWN_EVENT_DISCREET_MAX) || undefined;
  }
  const answers = o['answers'] === undefined || o['answers'] === null ? undefined : parseAnswers(o['answers']);
  return {
    title,
    start,
    ...(end !== undefined ? { end } : {}),
    allDay,
    ...(description ? { description } : {}),
    ...(hidden ? { hidden } : {}),
    ...(discreetTitle ? { discreetTitle } : {}),
    ...(answers ? { answers } : {}),
  };
}

/** The stored event as `create()` input, so `update()` can merge a patch and validate the result. */
function eventAsInput(ev: OwnEvent): Record<string, Json> {
  const out: Record<string, Json> = { title: ev.title, start: ev.start, allDay: ev.allDay };
  if (ev.end !== undefined) out['end'] = ev.end;
  if (ev.description !== undefined) out['description'] = ev.description;
  if (ev.hidden) out['hidden'] = true;
  if (ev.discreetTitle !== undefined) out['discreetTitle'] = ev.discreetTitle;
  if (ev.answers) out['answers'] = ev.answers.map((a) => ({ id: a.id, label: a.label }));
  return out;
}

const PATCH_KEYS = new Set(['title', 'start', 'end', 'allDay', 'description', 'hidden', 'discreetTitle', 'answers']);

/** `update(id, patch)`: the event with the patch applied (null clears an optional field), validated like create(). */
export function applyOwnEventPatch(ev: OwnEvent, patch: Json | undefined, now: Date): OwnEventInput {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new RpError('INVALID_ARGUMENT', 'update takes (id, { title?, start?, end?, allDay?, description?, hidden?, discreetTitle?, answers? })');
  const merged = eventAsInput(ev);
  for (const [k, v] of Object.entries(patch)) {
    if (!PATCH_KEYS.has(k)) throw new RpError('INVALID_ARGUMENT', `update cannot change "${k}"`);
    if (v === null || v === undefined) delete merged[k];
    else merged[k] = v;
  }
  // Switching between timed and all-day without new times: keep the day, drop the end.
  if ('allDay' in patch && Boolean(patch['allDay']) !== ev.allDay && !('start' in patch)) {
    merged['start'] = ev.allDay ? ev.start : localYmd(new Date(ev.start));
    if (!('end' in patch)) delete merged['end'];
  }
  return parseOwnEventInput(merged, now);
}

// ---- the week ----------------------------------------------------------------------------

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const WEEK_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

function minutes(hhmm: string): number {
  return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

function str(o: Record<string, Json>, key: string, max: number, what: string, required: boolean): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (required) throw new RpError('INVALID_ARGUMENT', `${what}.${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string' || (required && !v.trim())) throw new RpError('INVALID_ARGUMENT', `${what}.${key} must be a${required ? ' non-empty' : ''} string`);
  return v.trim().slice(0, max) || undefined;
}

function color(o: Record<string, Json>, what: string): string | undefined {
  const v = o['color'];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !COLOR_RE.test(v)) throw new RpError('INVALID_ARGUMENT', `${what}.color must be "#rrggbb"`);
  return v.toLowerCase();
}

function obj(v: Json | undefined, what: string): Record<string, Json> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return v as Record<string, Json>;
}

/** Validate `setWeek({ blocks, overrides, situations? })`. Blocks without an id get `<day>-<start>` ("1-09:00"). */
export function parseWeekInput(raw: Json | undefined, now: Date): OwnWeek {
  const o = obj(raw, 'setWeek');
  for (const k of Object.keys(o)) if (!['blocks', 'overrides', 'situations'].includes(k)) throw new RpError('INVALID_ARGUMENT', `setWeek has no "${k}"`);
  const blocksRaw = o['blocks'] ?? [];
  const overridesRaw = o['overrides'] ?? [];
  const situationsRaw = o['situations'] ?? [];
  if (!Array.isArray(blocksRaw)) throw new RpError('INVALID_ARGUMENT', 'blocks must be an array');
  if (!Array.isArray(overridesRaw)) throw new RpError('INVALID_ARGUMENT', 'overrides must be an array');
  if (!Array.isArray(situationsRaw)) throw new RpError('INVALID_ARGUMENT', 'situations must be an array');
  if (blocksRaw.length > WEEK_BLOCKS_MAX) throw new RpError('INVALID_ARGUMENT', `At most ${WEEK_BLOCKS_MAX} blocks`);
  if (overridesRaw.length > WEEK_OVERRIDES_MAX) throw new RpError('INVALID_ARGUMENT', `At most ${WEEK_OVERRIDES_MAX} overrides`);
  if (situationsRaw.length > WEEK_SITUATIONS_MAX) throw new RpError('INVALID_ARGUMENT', `At most ${WEEK_SITUATIONS_MAX} situations`);
  const blockIds = new Set<string>();
  const blocks = blocksRaw.map((b, i): WeekBlock => {
    const what = `blocks[${i}]`;
    const x = obj(b, what);
    const day = x['day'];
    if (typeof day !== 'number' || !Number.isInteger(day) || day < 0 || day > 6) throw new RpError('INVALID_ARGUMENT', `${what}.day must be 0 (Sunday) to 6 (Saturday)`);
    const start = x['start'];
    const end = x['end'];
    if (typeof start !== 'string' || !HHMM_RE.test(start) || start === '24:00') throw new RpError('INVALID_ARGUMENT', `${what}.start must be "HH:MM"`);
    if (typeof end !== 'string' || !HHMM_RE.test(end)) throw new RpError('INVALID_ARGUMENT', `${what}.end must be "HH:MM" ("24:00" for midnight)`);
    if (minutes(end) <= minutes(start)) throw new RpError('INVALID_ARGUMENT', `${what}: end must be after start (split a block that runs past midnight in two)`);
    let id = x['id'] === undefined || x['id'] === null ? `${day}-${start}` : x['id'];
    if (typeof id !== 'string' || !WEEK_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', `${what}.id must be 1-64 letters, digits or _.:-`);
    if (blockIds.has(id)) {
      if (x['id'] !== undefined && x['id'] !== null) throw new RpError('INVALID_ARGUMENT', `block id "${id}" is used twice`);
      let n = 2;
      while (blockIds.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    blockIds.add(id);
    const situation = str(x, 'situation', WEEK_SITUATION_MAX, what, true)!;
    const label = str(x, 'label', WEEK_LABEL_MAX, what, false) ?? situation;
    const c = color(x, what);
    return { id, day, start, end, situation, label, ...(c ? { color: c } : {}) };
  });
  const overrideIds = new Set<string>();
  const overrides = overridesRaw.map((v, i): WeekOverride => {
    const what = `overrides[${i}]`;
    const x = obj(v, what);
    const id = x['id'];
    if (typeof id !== 'string' || !WEEK_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', `${what}.id must be 1-64 letters, digits or _.:-`);
    if (overrideIds.has(id)) throw new RpError('INVALID_ARGUMENT', `override id "${id}" is used twice`);
    overrideIds.add(id);
    const from = timeArg(x['from'], `${what}.from`);
    const until = timeArg(x['until'], `${what}.until`);
    if (until.getTime() <= from.getTime()) throw new RpError('INVALID_ARGUMENT', `${what}: until must be after from`);
    if (until.getTime() - from.getTime() > WEEK_OVERRIDE_MAX_MS) throw new RpError('INVALID_ARGUMENT', `${what} may last at most 31 days`);
    if (from.getTime() > now.getTime() + OWN_EVENT_FUTURE_MS || until.getTime() < now.getTime() - OWN_EVENT_PAST_MS) {
      throw new RpError('INVALID_ARGUMENT', `${what} must be within a year back and five years ahead`);
    }
    const situation = str(x, 'situation', WEEK_SITUATION_MAX, what, true)!;
    const note = str(x, 'note', WEEK_NOTE_MAX, what, false);
    const label = str(x, 'label', WEEK_LABEL_MAX, what, false);
    const c = color(x, what);
    return { id, from: from.toISOString(), until: until.toISOString(), situation, ...(note ? { note } : {}), ...(label ? { label } : {}), ...(c ? { color: c } : {}) };
  });
  const situationIds = new Set<string>();
  const situations = situationsRaw.map((v, i): WeekSituation => {
    const what = `situations[${i}]`;
    const x = obj(v, what);
    const id = str(x, 'id', WEEK_SITUATION_MAX, what, true)!;
    if (situationIds.has(id)) throw new RpError('INVALID_ARGUMENT', `situation "${id}" is listed twice`);
    situationIds.add(id);
    const c = color(x, what);
    return { id, label: str(x, 'label', WEEK_LABEL_MAX, what, false) ?? id, ...(c ? { color: c } : {}) };
  });
  // Without a list, the situations are the blocks' own, in order of appearance.
  if (situations.length === 0) {
    for (const b of blocks) {
      if (situationIds.has(b.situation) || situations.length >= WEEK_SITUATIONS_MAX) continue;
      situationIds.add(b.situation);
      situations.push({ id: b.situation, label: b.label, ...(b.color ? { color: b.color } : {}) });
    }
  }
  if (Buffer.byteLength(JSON.stringify({ blocks, overrides, situations }), 'utf8') > WEEK_MAX_BYTES) {
    throw new RpError('INVALID_ARGUMENT', `The week is too large (over ${WEEK_MAX_BYTES / 1000} kB as JSON); use fewer blocks or overrides, or shorter labels and notes`);
  }
  return { blocks, overrides, situations, updatedAt: now.toISOString() };
}

/** When an event is over, in ms (all-day: the end of its last day, local time). */
function endMs(ev: OwnEvent): number {
  if (ev.allDay) return new Date(`${ev.end ?? addDays(ev.start, 1)}T00:00:00`).getTime();
  return new Date(ev.end ?? ev.start).getTime();
}

/** Drop events that ended more than `OWN_EVENT_KEEP_PAST_MS` ago. */
export function pruneOwnEvents(events: readonly OwnEvent[], now: Date): OwnEvent[] {
  return events.filter((ev) => endMs(ev) >= now.getTime() - OWN_EVENT_KEEP_PAST_MS);
}

export function sortOwnEvents(events: readonly OwnEvent[]): OwnEvent[] {
  // All-day starts are dates and timed ones ISO date-times; compare them as times.
  const key = (ev: OwnEvent): number => (ev.allDay ? new Date(`${ev.start}T00:00:00`).getTime() : new Date(ev.start).getTime());
  return [...events].sort((a, b) => key(a) - key(b));
}

/** The stored event as `sdk.calendar` returns events. */
export function toCalendarEvent(ev: OwnEvent, calendar: string): CalendarEvent {
  return {
    id: ev.id,
    title: ev.title,
    start: ev.start,
    ...(ev.end ? { end: ev.end } : {}),
    allDay: ev.allDay,
    ...(ev.description ? { description: ev.description } : {}),
    calendar,
    ...(ev.hidden ? { hidden: true } : {}),
    ...(ev.discreetTitle ? { discreetTitle: ev.discreetTitle } : {}),
    ...(ev.answers ? { answers: ev.answers.map((a) => ({ ...a })) } : {}),
    ...(ev.device ? { device: ev.device } : {}),
  };
}

function parseStoredWeek(raw: unknown): OwnWeek | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const w = raw as Record<string, unknown>;
  try {
    // Stored weeks were validated on the way in; re-validating keeps a hand-edited file safe.
    const now = new Date();
    // Overrides long over are dropped, so an old one never makes the whole week unreadable.
    const overrides = Array.isArray(w['overrides'])
      ? (w['overrides'] as Array<Record<string, unknown>>).filter((o) => !(Date.parse(String(o?.['until'])) < now.getTime() - OWN_EVENT_KEEP_PAST_MS))
      : w['overrides'];
    const parsed = parseWeekInput({ blocks: w['blocks'] as Json, overrides: overrides as Json, situations: w['situations'] as Json }, now);
    return { ...parsed, updatedAt: typeof w['updatedAt'] === 'string' ? w['updatedAt'] : parsed.updatedAt };
  } catch {
    return undefined;
  }
}

function parseFile(raw: unknown): OwnCalendarFile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r['packId'] !== 'string' || typeof r['characterId'] !== 'string' || typeof r['token'] !== 'string' || !/^[a-f0-9]{32}$/.test(r['token'])) return undefined;
  const events = Array.isArray(r['events'])
    ? (r['events'] as unknown[]).flatMap((e): OwnEvent[] => {
        if (!e || typeof e !== 'object') return [];
        const x = e as Record<string, unknown>;
        if (typeof x['id'] !== 'string' || typeof x['title'] !== 'string' || typeof x['start'] !== 'string') return [];
        const allDay = x['allDay'] === true;
        if (allDay ? !isValidYmd(x['start']) : !Number.isFinite(Date.parse(x['start']))) return [];
        return [
          {
            id: x['id'],
            title: x['title'],
            start: x['start'],
            ...(typeof x['end'] === 'string' ? { end: x['end'] } : {}),
            allDay,
            ...(typeof x['description'] === 'string' ? { description: x['description'] } : {}),
            ...(x['hidden'] === true ? { hidden: true } : {}),
            ...(typeof x['discreetTitle'] === 'string' && x['discreetTitle'] ? { discreetTitle: x['discreetTitle'] } : {}),
            ...(Array.isArray(x['answers']) ? storedAnswers(x['answers']) : {}),
            ...(typeof x['device'] === 'string' && x['device'] ? { device: x['device'] } : {}),
            createdAt: typeof x['createdAt'] === 'string' ? x['createdAt'] : new Date(0).toISOString(),
            ...(typeof x['updatedAt'] === 'string' ? { updatedAt: x['updatedAt'] } : {}),
          },
        ];
      })
    : [];
  const week = parseStoredWeek(r['week']);
  return { packId: r['packId'], characterId: r['characterId'], name: typeof r['name'] === 'string' ? r['name'] : ownCalendarName(r['characterId']), token: r['token'], events, ...(week ? { week } : {}) };
}

function storedAnswers(v: unknown[]): { answers?: OwnEventAnswer[] } {
  try {
    const answers = parseAnswers(v as Json);
    return answers ? { answers } : {};
  } catch {
    return {};
  }
}

function safePart(s: string): string {
  return s.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

// ---- the store ----------------------------------------------------------------------------

export interface OwnCalendarStoreOptions {
  dir: string;
  now?: () => Date;
  /** Called after each change is on disk (the phone sync follows it). */
  onChange?: (owner: { packId: string; characterId: string }, change: OwnCalendarChange) => void;
}

/** Per-character calendars on disk. Writes to one file are queued, so concurrent calls do not lose events. */
export class OwnCalendarStore {
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly opts: OwnCalendarStoreOptions) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  base(packId: string, characterId: string): string {
    return path.join(this.opts.dir, `${safePart(packId)}--${safePart(characterId)}`);
  }

  /** The `.ics` file a desktop calendar can also subscribe to directly. */
  icsPath(packId: string, characterId: string): string {
    return `${this.base(packId, characterId)}.ics`;
  }

  private async read(packId: string, characterId: string): Promise<OwnCalendarFile | undefined> {
    try {
      const parsed = parseFile(JSON.parse(await fs.readFile(`${this.base(packId, characterId)}.json`, 'utf8')));
      return parsed && parsed.packId === packId && parsed.characterId === characterId ? parsed : undefined;
    } catch {
      return undefined;
    }
  }

  private async write(file: OwnCalendarFile): Promise<void> {
    await fs.mkdir(this.opts.dir, { recursive: true });
    const base = this.base(file.packId, file.characterId);
    const writeAtomic = async (target: string, text: string): Promise<void> => {
      const tmp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, target);
    };
    await writeAtomic(`${base}.json`, `${JSON.stringify(file, null, 2)}\n`);
    await writeAtomic(`${base}.ics`, serializeIcs(file.name, file.events, this.now()));
  }

  private notify(owner: { packId: string; characterId: string }, change: OwnCalendarChange): void {
    try {
      this.opts.onChange?.({ packId: owner.packId, characterId: owner.characterId }, change);
    } catch {
      // a listener's problem
    }
  }

  /** Run `fn` on the character's calendar after any earlier change to it has finished. */
  private change<T>(owner: OwnCalendarOwner, fn: (file: OwnCalendarFile) => T): Promise<T> {
    const key = this.base(owner.packId, owner.characterId);
    const run = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const file = (await this.read(owner.packId, owner.characterId)) ?? {
        packId: owner.packId,
        characterId: owner.characterId,
        name: ownCalendarName(owner.characterName),
        token: randomBytes(16).toString('hex'),
        events: [],
      };
      file.name = ownCalendarName(owner.characterName);
      file.events = pruneOwnEvents(file.events, this.now());
      const result = fn(file);
      file.events = sortOwnEvents(file.events);
      await this.write(file);
      return result;
    });
    this.queues.set(key, run);
    return run;
  }

  /** `device`: "phone" or a device id or name whose own calendar gets a copy (already checked by the caller). */
  async create(owner: OwnCalendarOwner, input: Json | undefined, device?: string): Promise<{ id: string }> {
    const event = parseOwnEventInput(input, this.now());
    const result = await this.change(owner, (file) => {
      if (file.events.length >= OWN_CALENDAR_MAX_EVENTS) {
        throw new RpError('INVALID_ARGUMENT', `Your calendar is full (${OWN_CALENDAR_MAX_EVENTS} events); delete some first`);
      }
      const id = randomUUID();
      file.events.push({ id, ...event, ...(device ? { device } : {}), createdAt: this.now().toISOString() });
      return { id };
    });
    this.notify(owner, { kind: 'events', upserted: [result.id], removed: [] });
    return result;
  }

  /**
   * Change one event. `device`: undefined keeps the current target, null removes it, a string
   * sets it. Throws NOT_FOUND for an unknown id.
   */
  async update(owner: OwnCalendarOwner, id: Json | undefined, patch: Json | undefined, device?: string | null): Promise<{ id: string; updated: boolean }> {
    if (typeof id !== 'string' || id.length === 0) throw new RpError('INVALID_ARGUMENT', 'id must be an event id from create() or list()');
    const result = await this.change(owner, (file) => {
      const i = file.events.findIndex((e) => e.id === id);
      if (i < 0) throw new RpError('NOT_FOUND', `No event ${id} in your calendar`);
      const old = file.events[i]!;
      const next = applyOwnEventPatch(old, patch, this.now());
      const target = device === undefined ? old.device : device ?? undefined;
      file.events[i] = { id, ...next, ...(target ? { device: target } : {}), createdAt: old.createdAt, updatedAt: this.now().toISOString() };
      return { id, updated: true };
    });
    this.notify(owner, { kind: 'events', upserted: [id], removed: [] });
    return result;
  }

  async delete(owner: OwnCalendarOwner, id: Json | undefined): Promise<{ deleted: boolean }> {
    if (typeof id !== 'string' || id.length === 0) throw new RpError('INVALID_ARGUMENT', 'id must be an event id from create() or list()');
    const result = await this.change(owner, (file) => {
      const before = file.events.length;
      file.events = file.events.filter((e) => e.id !== id);
      return { deleted: file.events.length < before };
    });
    if (result.deleted) this.notify(owner, { kind: 'events', upserted: [], removed: [id] });
    return result;
  }

  /**
   * Delete one visible event on the user's behalf (from the desktop calendar panel or phone).
   * Hidden events belong to the character alone and are left untouched. Returns the deleted event
   * (for `calendar-deleted`), or undefined when no visible event had that id.
   */
  async deleteByUser(owner: OwnCalendarOwner, id: string): Promise<OwnEvent | undefined> {
    if (typeof id !== 'string' || id.length === 0) throw new RpError('INVALID_ARGUMENT', 'id must be an event id from create() or list()');
    const removed = await this.change(owner, (file) => {
      const i = file.events.findIndex((e) => e.id === id && !e.hidden);
      if (i < 0) return undefined;
      const [ev] = file.events.splice(i, 1);
      return ev;
    });
    if (removed) this.notify(owner, { kind: 'events', upserted: [], removed: [id] });
    return removed;
  }

  /** Replace the character's week grid (`sdk.calendar.setWeek`). */
  async setWeek(owner: OwnCalendarOwner, input: Json | undefined): Promise<{ blocks: number; overrides: number }> {
    const week = parseWeekInput(input, this.now());
    const result = await this.change(owner, (file) => {
      file.week = week;
      return { blocks: week.blocks.length, overrides: week.overrides.length };
    });
    this.notify(owner, { kind: 'week' });
    return result;
  }

  /** The stored week grid, or null before the first setWeek. */
  async week(owner: { packId: string; characterId: string }): Promise<OwnWeek | null> {
    return (await this.read(owner.packId, owner.characterId))?.week ?? null;
  }

  /** The whole calendar as stored (events pruned and sorted), for the phone sync; undefined when there is none. */
  async snapshot(packId: string, characterId: string): Promise<OwnCalendarFile | undefined> {
    const file = await this.read(packId, characterId);
    if (!file) return undefined;
    return { ...file, events: sortOwnEvents(pruneOwnEvents(file.events, this.now())) };
  }

  /** One event's answers, for the label of a `calendar-answer` from the phone. */
  async event(packId: string, characterId: string, id: string): Promise<OwnEvent | undefined> {
    return (await this.read(packId, characterId))?.events.find((e) => e.id === id);
  }

  async list(owner: OwnCalendarOwner): Promise<CalendarEvent[]> {
    const file = await this.read(owner.packId, owner.characterId);
    if (!file) return [];
    const name = ownCalendarName(owner.characterName);
    return sortOwnEvents(pruneOwnEvents(file.events, this.now())).map((e) => toCalendarEvent(e, name));
  }

  /** The calendar's name, token and event count, creating an empty one so it can be subscribed to before the first event. */
  async ensure(owner: OwnCalendarOwner): Promise<{ name: string; token: string; events: number; file: string }> {
    const existing = await this.read(owner.packId, owner.characterId);
    if (existing && existing.name === ownCalendarName(owner.characterName)) {
      return { name: existing.name, token: existing.token, events: existing.events.length, file: this.icsPath(owner.packId, owner.characterId) };
    }
    return this.change(owner, (file) => ({ name: file.name, token: file.token, events: file.events.length, file: this.icsPath(owner.packId, owner.characterId) }));
  }

  /** Every calendar on disk (Settings, the feed route, the reader). */
  async all(): Promise<OwnCalendarFile[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.opts.dir);
    } catch {
      return [];
    }
    const out: OwnCalendarFile[] = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        const parsed = parseFile(JSON.parse(await fs.readFile(path.join(this.opts.dir, n), 'utf8')));
        if (parsed) out.push(parsed);
      } catch {
        // a broken file is skipped, not fatal
      }
    }
    return out;
  }

  /** The ICS text for a subscription secret, or undefined. */
  async icsForToken(token: string): Promise<string | undefined> {
    if (!/^[a-f0-9]{32}$/.test(token)) return undefined;
    const file = (await this.all()).find((f) => f.token === token);
    return file ? serializeIcs(file.name, sortOwnEvents(pruneOwnEvents(file.events, this.now())), this.now()) : undefined;
  }

  /** Empty a character's calendar (a reset); the subscription URL stays the same. */
  async clearOwner(packId: string, characterId: string): Promise<void> {
    const file = await this.read(packId, characterId);
    if (!file) return;
    await this.change({ packId, characterId, characterName: file.name.replace(/ \(rpchat\)$/, '') }, (f) => {
      f.events = [];
      delete f.week;
    });
    this.notify({ packId, characterId }, { kind: 'all' });
  }

  /** Remove every calendar of a pack (uninstall). Returns how many went. */
  async clearPack(packId: string): Promise<number> {
    let removed = 0;
    for (const file of await this.all()) {
      if (file.packId !== packId) continue;
      const base = this.base(file.packId, file.characterId);
      await fs.rm(`${base}.json`, { force: true });
      await fs.rm(`${base}.ics`, { force: true });
      removed++;
      this.notify(file, { kind: 'all' });
    }
    return removed;
  }
}

/** `http://127.0.0.1:<port>/calendar/<token>.ics` */
export function ownCalendarUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}${OWN_CALENDAR_ROUTE}${token}.ics`;
}

export function webcalUrl(httpUrl: string): string {
  return httpUrl.replace(/^https?:\/\//, 'webcal://');
}

/** The secret a `/calendar/<token>.ics` path names, or undefined. */
export function tokenFromCalendarPath(pathname: string): string | undefined {
  const m = /^\/calendar\/([a-f0-9]{32})\.ics$/.exec(pathname);
  return m ? m[1] : undefined;
}

/**
 * Whether a calendar source (Settings → Senses) is one of these calendars: its feed URL on this
 * computer, or its `.ics` file. Returns the calendar's token, so the reader can name it.
 */
export function ownCalendarTokenForSource(source: string, files: ReadonlyArray<{ token: string; icsPath: string }>): string | undefined {
  const s = source.trim();
  if (/^(https?|webcal):\/\//i.test(s)) {
    try {
      const url = new URL(s.replace(/^webcal:/i, 'http:'));
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return undefined;
      const token = tokenFromCalendarPath(url.pathname);
      return token && files.some((f) => f.token === token) ? token : undefined;
    } catch {
      return undefined;
    }
  }
  const resolved = path.resolve(s);
  return files.find((f) => path.resolve(f.icsPath) === resolved)?.token;
}
