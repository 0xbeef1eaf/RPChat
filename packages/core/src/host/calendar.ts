/**
 * `sdk.calendar`: events from the user's ICS sources (files, http(s) or webcal URLs), cached 5
 * minutes, and the character's own calendar (`create` / `delete` / `list` / `feed`, own-calendar.ts).
 * A source that is one of the characters' own calendars is read from disk and named after it
 * ("<character> (rpchat)"), never "127.0.0.1", and counted once however often it is listed.
 */
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CalendarEvent, CapabilityHandler, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { expandEvents, parseIcs } from './ics.js';
import type { RawEvent } from './ics.js';
import type { OwnCalendarStore } from './own-calendar.js';
import { ownCalendarTokenForSource, webcalUrl } from './own-calendar.js';

export const CALENDAR_CACHE_MS = 5 * 60_000;
export const CALENDAR_MAX_HOURS = 14 * 24;

export interface CalendarHandlerDeps {
  sources(): Promise<string[]>;
  logger: Pick<Console, 'warn' | 'debug'>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** The characters' own calendars; without it create/delete/list/feed are unavailable. */
  own?: {
    store: OwnCalendarStore;
    characterName(context: ActionContext): string;
    /** The http URL the loopback server serves a calendar at (`/calendar/<token>.ics`). */
    feedUrl(token: string): string;
    /**
     * `{ device }` on create/update: the paired device it names ("phone", an id or a name), or a
     * CAPABILITY_FAILED (`reason: 'no-device'`) when there is none. Without it, `device` is refused.
     */
    device?(device: string): { name: string; online: boolean };
  };
}

interface CacheEntry {
  at: number;
  events: RawEvent[];
}

export class CalendarHandler implements CapabilityHandler {
  readonly moduleId = 'calendar';
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly deps: CalendarHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const now = (this.deps.now ?? (() => new Date()))();
    switch (method) {
      case 'upcoming': {
        const hoursArg = args[0];
        let hours = 24;
        if (typeof hoursArg === 'number' && Number.isFinite(hoursArg) && hoursArg > 0) hours = Math.min(CALENDAR_MAX_HOURS, hoursArg);
        return (await this.events(now, new Date(now.getTime() + hours * 3_600_000))) as unknown as Json;
      }
      case 'today': {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        return (await this.events(start, new Date(end.getTime() - 1))) as unknown as Json;
      }
      case 'create': {
        const target = this.device(args[1], false);
        const { id } = await this.ownStore().create(this.owner(context), args[0], target?.device);
        return target ? { id, device: target.name, online: target.online } : { id };
      }
      case 'update': {
        const target = this.device(args[2], true);
        const result = await this.ownStore().update(this.owner(context), args[0], args[1], target === undefined ? undefined : target === null ? null : target.device);
        return target ? { ...result, device: target.name, online: target.online } : result;
      }
      case 'setWeek':
        return this.ownStore().setWeek(this.owner(context), args[0]);
      case 'week':
        return (await this.ownStore().week(this.owner(context))) as unknown as Json;
      case 'delete':
        return this.ownStore().delete(this.owner(context), args[0]);
      case 'list':
        return (await this.ownStore().list(this.owner(context))) as unknown as Json;
      case 'feed': {
        const info = await this.ownStore().ensure(this.owner(context));
        const url = this.deps.own!.feedUrl(info.token);
        return { name: info.name, url, webcal: webcalUrl(url), file: info.file, events: info.events };
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.calendar.${method}`);
    }
  }

  private ownStore(): OwnCalendarStore {
    if (!this.deps.own) throw new RpError('CAPABILITY_FAILED', 'Writing to a calendar is not available in this build');
    return this.deps.own.store;
  }

  /**
   * `opts.device` of create (`args[1]`) and update (`args[2]`). Undefined: not given. Null (update
   * only, `{ device: null }` or `"desktop"`): stop copying to a device.
   */
  private device(opts: Json | undefined, clearable: boolean): { device: string; name: string; online: boolean } | null | undefined {
    if (opts === undefined || opts === null) return undefined;
    if (typeof opts !== 'object' || Array.isArray(opts)) throw new RpError('INVALID_ARGUMENT', 'options must be an object like { device: "phone" }');
    if (!('device' in opts)) return undefined;
    const v = opts['device'];
    if (v === null || v === 'desktop') {
      if (!clearable) return undefined;
      return null;
    }
    if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone", "desktop" or a paired device id or name');
    const check = this.deps.own?.device;
    if (!check) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    const found = check(v.trim());
    return { device: v.trim(), name: found.name, online: found.online };
  }

  private owner(context: ActionContext): { packId: string; characterId: string; characterName: string } {
    return { packId: context.packId, characterId: context.characterId, characterName: this.deps.own?.characterName(context) ?? context.characterId };
  }

  /**
   * Events of every configured source in the window. No sources → `[]` (documented: an empty
   * list can mean "no calendar configured"). Sources that cannot be read fall back to their
   * cached copy; when every source fails and nothing is cached the call throws
   * CAPABILITY_FAILED naming the sources, instead of pretending the user is free.
   */
  async events(from: Date, to: Date): Promise<CalendarEvent[]> {
    const out: CalendarEvent[] = [];
    const failures: string[] = [];
    let readable = 0;
    const sources = await this.deps.sources();
    const own = this.deps.own ? await this.ownFiles(sources) : [];
    const seenOwn = new Set<string>();
    for (const source of sources) {
      const token = own.length > 0 ? ownCalendarTokenForSource(source, own) : undefined;
      if (token) {
        // One of the characters' own calendars: read it from disk, name it after itself, once.
        if (seenOwn.has(token)) continue;
        seenOwn.add(token);
        const ics = await this.deps.own!.store.icsForToken(token);
        readable += 1;
        if (ics) out.push(...expandEvents(parseIcs(ics), own.find((f) => f.token === token)!.name, from, to));
        continue;
      }
      const loaded = await this.load(source);
      if (loaded.ok) readable += 1;
      else failures.push(`${source}: ${loaded.error}`);
      out.push(...expandEvents(loaded.events, calendarName(source), from, to));
    }
    if (readable === 0 && failures.length > 0) {
      throw new RpError('CAPABILITY_FAILED', `None of the user's calendar sources could be read (${failures.join('; ')}); they can fix them under Settings → Senses → Calendar sources`, {
        failures,
      });
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  /** The own calendars, only looked up when a source could be one (a file, or a URL on this computer). */
  private async ownFiles(sources: string[]): Promise<Array<{ token: string; icsPath: string; name: string }>> {
    if (!sources.some((s) => !/^(https?|webcal):\/\//i.test(s.trim()) || /^(https?|webcal):\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(s.trim()))) return [];
    const store = this.deps.own!.store;
    return (await store.all()).map((f) => ({ token: f.token, icsPath: store.icsPath(f.packId, f.characterId), name: f.name }));
  }

  private async load(source: string): Promise<{ ok: boolean; events: RawEvent[]; error?: string }> {
    const nowMs = Date.now();
    const cached = this.cache.get(source);
    if (cached && nowMs - cached.at < CALENDAR_CACHE_MS) return { ok: true, events: cached.events };
    try {
      const text = await this.read(source);
      const events = parseIcs(text);
      this.cache.set(source, { at: nowMs, events });
      return { ok: true, events };
    } catch (err) {
      this.deps.logger.warn(`[calendar] cannot read ${source}`, err);
      const error = (err as Error).message || String(err);
      // A stale copy is better than nothing; only a source that never loaded counts as failed.
      return cached ? { ok: true, events: cached.events } : { ok: false, events: [], error };
    }
  }

  private async read(rawSource: string): Promise<string> {
    // webcal:// is http(s) by another name: https on the internet, http on this computer.
    const source = /^webcal:\/\//i.test(rawSource)
      ? rawSource.replace(/^webcal:\/\//i, /^webcal:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(rawSource) ? 'http://' : 'https://')
      : rawSource;
    if (/^https?:\/\//i.test(source)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const res = await (this.deps.fetchImpl ?? fetch)(source, { signal: controller.signal, headers: { accept: 'text/calendar, */*' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.text();
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      return await fs.readFile(expandHome(source), 'utf8');
    } catch (err) {
      // On a server, a path the user picked on their own computer does not exist here.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('no such file on the host that runs the characters (use an http(s) or webcal URL instead)');
      throw err;
    }
  }
}

/** `~` and `~/…`: the home folder of the user the host runs as (on a server, the server's). */
function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function calendarName(source: string): string {
  if (/^(https?|webcal):\/\//i.test(source)) {
    try {
      return new URL(source.replace(/^webcal:/i, 'https:')).hostname;
    } catch {
      return source;
    }
  }
  return path.basename(source).replace(/\.ics$/i, '');
}
