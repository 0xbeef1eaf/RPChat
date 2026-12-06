/**
 * The phone's Calendar screen (docs/spec/companion.md §7.2): each character's own calendar and
 * week grid, pushed to every connected phone that offers the `calendar` ability.
 *
 * - `calendar.sync` `{ characterRef, name, week, events }`: the full state of one character. Sent
 *   when a phone connects and after `setWeek`. When the events do not fit one frame, the rest
 *   follow as `calendar.upsert`.
 * - `calendar.upsert` `{ characterRef, name, events }` and `calendar.remove` `{ characterRef, ids }`:
 *   after create, update and delete.
 * - `calendar.prune` `{ keep }`: when a phone connects, the characters it should still have.
 *
 * Hidden events never leave the desktop. Calls are never queued: a phone that is offline gets
 * the full state at its next connection instead.
 */
import type { OwnCalendarChange, OwnCalendarFile, OwnEvent, OwnWeek } from '../capabilities/own-calendar.js';

export const CALENDAR_ABILITY = 'calendar';
/** Events the phone gets: those ending at most this long ago … */
export const PHONE_PAST_MS = 7 * 86_400_000;
/** … and starting at most this far ahead. */
export const PHONE_FUTURE_MS = 90 * 86_400_000;
/** Descriptions are cut to this on the phone. */
export const PHONE_DESCRIPTION_MAX = 500;
/** The JSON size of one call's args; a frame is 65519 bytes, the rest is headroom. */
export const PHONE_CALL_BUDGET = 56_000;
const CALL_TIMEOUT_MS = 20_000;

/** An event as the phone gets it. `device`: whether this phone's own calendar should have a copy. */
export interface PhoneEvent {
  id: string;
  title: string;
  discreetTitle?: string;
  start: string;
  end?: string;
  allDay: boolean;
  description?: string;
  answers?: Array<{ id: string; label: string }>;
  device: boolean;
}

export interface PhoneWeek {
  blocks: OwnWeek['blocks'];
  overrides: OwnWeek['overrides'];
  situations: OwnWeek['situations'];
}

export interface CalendarSyncDeps {
  store: {
    snapshot(packId: string, characterId: string): Promise<OwnCalendarFile | undefined>;
    all(): Promise<OwnCalendarFile[]>;
  };
  /** Connected devices that offer the `calendar` ability. */
  devices(): Array<{ id: string; name: string }>;
  call(deviceId: string, method: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  /** The character's display name, or undefined when its pack is not loaded. */
  characterName(characterRef: string): string | undefined;
  logger: Pick<Console, 'debug' | 'warn'>;
  now?: () => Date;
}

/** Whether a stored `device` target ("phone", an id or a name) means this device. */
export function targetsDevice(target: string | undefined, device: { id: string; name: string }): boolean {
  if (!target) return false;
  return target === 'phone' || target === device.id || target === device.name;
}

function endMs(ev: OwnEvent): number {
  if (ev.allDay) {
    const end = ev.end ?? ev.start;
    return new Date(`${end}T00:00:00`).getTime() + (ev.end ? 0 : 86_400_000);
  }
  return new Date(ev.end ?? ev.start).getTime();
}

function startMs(ev: OwnEvent): number {
  return ev.allDay ? new Date(`${ev.start}T00:00:00`).getTime() : new Date(ev.start).getTime();
}

/** Whether the phone gets this event at all: not hidden, and inside the window. */
export function phoneVisible(ev: OwnEvent, now: Date): boolean {
  if (ev.hidden) return false;
  return endMs(ev) >= now.getTime() - PHONE_PAST_MS && startMs(ev) <= now.getTime() + PHONE_FUTURE_MS;
}

export function toPhoneEvent(ev: OwnEvent, device: { id: string; name: string }): PhoneEvent {
  return {
    id: ev.id,
    title: ev.title,
    ...(ev.discreetTitle ? { discreetTitle: ev.discreetTitle } : {}),
    start: ev.start,
    ...(ev.end ? { end: ev.end } : {}),
    allDay: ev.allDay,
    ...(ev.description ? { description: ev.description.slice(0, PHONE_DESCRIPTION_MAX) } : {}),
    ...(ev.answers?.length ? { answers: ev.answers.map((a) => ({ id: a.id, label: a.label })) } : {}),
    device: targetsDevice(ev.device, device),
  };
}

function bytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v), 'utf8');
}

/** Split events into runs whose JSON fits `budget` bytes next to `base`. */
export function chunkEvents(base: Record<string, unknown>, events: PhoneEvent[], budget = PHONE_CALL_BUDGET): PhoneEvent[][] {
  const chunks: PhoneEvent[][] = [];
  let current: PhoneEvent[] = [];
  let size = bytes({ ...base, events: [] });
  for (const ev of events) {
    const n = bytes(ev) + 1;
    if (current.length > 0 && size + n > budget) {
      chunks.push(current);
      current = [];
      size = bytes({ ...base, events: [] });
    }
    current.push(ev);
    size += n;
  }
  chunks.push(current);
  return chunks;
}

export class CalendarSync {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly deps: CalendarSyncDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Runs one character's pushes in order, so a sync and the upserts after it never interleave. */
  private enqueue(key: string, fn: () => Promise<void>): Promise<void> {
    const run = (this.queues.get(key) ?? Promise.resolve()).then(fn).catch((err: unknown) => this.deps.logger.warn('[companion] calendar sync failed', err));
    this.queues.set(key, run);
    void run.then(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    });
    return run;
  }

  private async send(device: { id: string; name: string }, method: string, args: Record<string, unknown>): Promise<boolean> {
    try {
      await this.deps.call(device.id, method, args, CALL_TIMEOUT_MS);
      return true;
    } catch (err) {
      // Never queued: the phone gets everything again at its next connection.
      this.deps.logger.debug(`[companion] calendar.${method} to ${device.name} failed`, err);
      return false;
    }
  }

  /** The store changed (`OwnCalendarStore` `onChange`). */
  onChange(owner: { packId: string; characterId: string }, change: OwnCalendarChange): Promise<void> {
    const ref = `${owner.packId}/${owner.characterId}`;
    return this.enqueue(ref, async () => {
      const devices = this.deps.devices();
      if (devices.length === 0) return;
      const file = await this.deps.store.snapshot(owner.packId, owner.characterId);
      const name = this.deps.characterName(ref);
      if (change.kind !== 'events' || !file || !name) {
        for (const d of devices) await this.pushCharacter(d, ref, name, file);
        return;
      }
      const now = this.now();
      for (const d of devices) {
        const upserts: PhoneEvent[] = [];
        const removed = [...change.removed];
        for (const id of change.upserted) {
          const ev = file.events.find((e) => e.id === id);
          if (ev && phoneVisible(ev, now)) upserts.push(toPhoneEvent(ev, d));
          else removed.push(id);
        }
        if (upserts.length) {
          for (const chunk of chunkEvents({ characterRef: ref, name }, upserts)) await this.send(d, 'upsert', { characterRef: ref, name, events: chunk });
        }
        if (removed.length) await this.send(d, 'remove', { characterRef: ref, ids: removed });
      }
    });
  }

  /** A phone connected: drop characters it should no longer have, then send each calendar in full. */
  async syncDevice(device: { id: string; name: string }): Promise<void> {
    const files = (await this.deps.store.all()).filter((f) => this.deps.characterName(`${f.packId}/${f.characterId}`) !== undefined);
    const refs = files.map((f) => `${f.packId}/${f.characterId}`);
    if (!(await this.send(device, 'prune', { keep: refs }))) return;
    for (const f of files) {
      const ref = `${f.packId}/${f.characterId}`;
      await this.enqueue(ref, async () => {
        const file = await this.deps.store.snapshot(f.packId, f.characterId);
        await this.pushCharacter(device, ref, this.deps.characterName(ref), file);
      });
    }
  }

  /** The full state of one character; no file or no loaded character: an empty state, which drops it on the phone. */
  private async pushCharacter(device: { id: string; name: string }, ref: string, name: string | undefined, file: OwnCalendarFile | undefined): Promise<void> {
    if (!file || !name) {
      await this.send(device, 'remove', { characterRef: ref });
      return;
    }
    const now = this.now();
    const week: PhoneWeek | null = file.week ? { blocks: file.week.blocks, overrides: file.week.overrides, situations: file.week.situations } : null;
    const events = file.events.filter((e) => phoneVisible(e, now)).map((e) => toPhoneEvent(e, device));
    const [first = [], ...rest] = chunkEvents({ characterRef: ref, name, week }, events);
    if (!(await this.send(device, 'sync', { characterRef: ref, name, week, events: first }))) return;
    for (const chunk of rest) await this.send(device, 'upsert', { characterRef: ref, name, events: chunk });
  }
}
