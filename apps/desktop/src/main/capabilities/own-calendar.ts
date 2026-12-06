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
const DAY_MS = 86_400_000;

/** One event as stored. Timed: ISO date-times (UTC). All-day: `YYYY-MM-DD`, `end` exclusive (the day after the last). */
export interface OwnEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  description?: string;
  createdAt: string;
}

export interface OwnCalendarFile {
  packId: string;
  characterId: string;
  name: string;
  /** The secret in the subscription URL. */
  token: string;
  events: OwnEvent[];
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
    lines.push('BEGIN:VEVENT', `UID:${ev.id}@rpchat`, `DTSTAMP:${stamp}`, `CREATED:${icsUtc(ev.createdAt)}`);
    if (ev.allDay) {
      lines.push(`DTSTART;VALUE=DATE:${icsDate(ev.start)}`, `DTEND;VALUE=DATE:${icsDate(ev.end ?? addDays(ev.start, 1))}`);
    } else {
      lines.push(`DTSTART:${icsUtc(ev.start)}`);
      if (ev.end) lines.push(`DTEND:${icsUtc(ev.end)}`);
    }
    lines.push(`SUMMARY:${escapeIcsText(ev.title)}`);
    if (ev.description) lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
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

/** Validate `create()`'s argument into an event (without id and creation time). */
export function parseOwnEventInput(raw: Json | undefined, now: Date): Omit<OwnEvent, 'id' | 'createdAt'> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'create takes { title, start, end?, allDay?, description? }');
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
  return { title, start, ...(end !== undefined ? { end } : {}), allDay, ...(description ? { description } : {}) };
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
  return { id: ev.id, title: ev.title, start: ev.start, ...(ev.end ? { end: ev.end } : {}), allDay: ev.allDay, ...(ev.description ? { description: ev.description } : {}), calendar };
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
            createdAt: typeof x['createdAt'] === 'string' ? x['createdAt'] : new Date(0).toISOString(),
          },
        ];
      })
    : [];
  return { packId: r['packId'], characterId: r['characterId'], name: typeof r['name'] === 'string' ? r['name'] : ownCalendarName(r['characterId']), token: r['token'], events };
}

function safePart(s: string): string {
  return s.replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
}

// ---- the store ----------------------------------------------------------------------------

export interface OwnCalendarStoreOptions {
  dir: string;
  now?: () => Date;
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

  async create(owner: OwnCalendarOwner, input: Json | undefined): Promise<{ id: string }> {
    const event = parseOwnEventInput(input, this.now());
    return this.change(owner, (file) => {
      if (file.events.length >= OWN_CALENDAR_MAX_EVENTS) {
        throw new RpError('INVALID_ARGUMENT', `Your calendar is full (${OWN_CALENDAR_MAX_EVENTS} events); delete some first`);
      }
      const id = randomUUID();
      file.events.push({ id, ...event, createdAt: this.now().toISOString() });
      return { id };
    });
  }

  async delete(owner: OwnCalendarOwner, id: Json | undefined): Promise<{ deleted: boolean }> {
    if (typeof id !== 'string' || id.length === 0) throw new RpError('INVALID_ARGUMENT', 'id must be an event id from create() or list()');
    return this.change(owner, (file) => {
      const before = file.events.length;
      file.events = file.events.filter((e) => e.id !== id);
      return { deleted: file.events.length < before };
    });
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
    });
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
