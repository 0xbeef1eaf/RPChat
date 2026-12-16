/**
 * One-time move of the to-do lists and own calendars an older server wrote into the layout the
 * shared stores in `@rp/core` read (`TodoStore`, `OwnCalendarStore`).
 *
 * The older server kept both as bare arrays named after the encoded character ref:
 * - `todo/<encodeURIComponent(ref)>.json`: `TodoItem[]`, sometimes with the same id twice.
 * - `calendars/<encodeURIComponent(ref)>.json`: own events, `start`/`end` possibly epoch ms.
 *
 * The stores name files `todo/<pack>-<character>.json` (`{ characterRef, items }`) and
 * `calendars/<pack>--<character>.json` (`{ packId, characterId, name, token, events }`). An
 * encoded ref always holds `%2F`, which the stores' names never do, so an old file is easy to
 * tell apart. Each one is converted, then renamed to `*.json.migrated` (kept, not deleted, and
 * no longer read). A file the store already has is left alone.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { OwnCalendarStore, ownCalendarName, todoFileName } from '@rp/core';
import type { TodoItem } from '@rp/shared';
import { parseCharacterRef } from '@rp/shared';

export interface HostDataMigrationLogger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
}

/** The character ref an old file is named after, or undefined for any other file. */
function legacyRef(name: string): string | undefined {
  if (!name.endsWith('.json') || !name.includes('%2F')) return undefined;
  try {
    const ref = decodeURIComponent(name.slice(0, -'.json'.length));
    parseCharacterRef(ref);
    return ref;
  } catch {
    return undefined;
  }
}

function readArray(file: string): unknown[] | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeAtomic(target: string, value: unknown): void {
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, target);
}

function retire(file: string): void {
  fs.renameSync(file, `${file}.migrated`);
}

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function isoOf(v: unknown): string | undefined {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** An old item with the fields the store needs filled in; undefined when it has no id or title. */
export function legacyTodoItem(raw: unknown, now: string): TodoItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!str(r['id']) || !str(r['title'])) return undefined;
  const status = r['status'] === 'done' || r['status'] === 'declined' ? r['status'] : 'open';
  const item = {
    ...(r as Partial<TodoItem>),
    id: r['id'],
    title: r['title'],
    locked: r['locked'] === true,
    status,
    snoozedTimes: typeof r['snoozedTimes'] === 'number' && Number.isFinite(r['snoozedTimes']) ? r['snoozedTimes'] : 0,
    createdAt: isoOf(r['createdAt']) ?? now,
    updatedAt: isoOf(r['updatedAt']) ?? isoOf(r['createdAt']) ?? now,
  } as TodoItem;
  // An old proof kind ('photo', …) has no verify to check it with: the item goes without one.
  delete item.proof;
  const due = isoOf(r['due']);
  if (due) item.due = due;
  else delete item.due;
  return item;
}

/** Keeps the most recently updated copy of each id, in the order the ids first appeared. */
export function dedupeTodoItems(items: TodoItem[]): TodoItem[] {
  const byId = new Map<string, TodoItem>();
  for (const item of items) {
    const seen = byId.get(item.id);
    if (!seen || item.updatedAt >= seen.updatedAt) byId.set(item.id, item);
  }
  return [...byId.values()];
}

function migrateTodo(dir: string, logger: HostDataMigrationLogger): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = new Date().toISOString();
  for (const name of names) {
    const ref = legacyRef(name);
    if (!ref) continue;
    const file = path.join(dir, name);
    const raw = readArray(file);
    if (!raw) continue;
    const target = path.join(dir, todoFileName(ref));
    try {
      if (!fs.existsSync(target)) {
        const items = dedupeTodoItems(raw.flatMap((r) => legacyTodoItem(r, now) ?? []));
        writeAtomic(target, { characterRef: ref, items });
        logger.info(`[server] moved ${items.length} to-do item(s) of ${ref} to ${path.basename(target)} (${raw.length - items.length} duplicate or broken entries dropped)`);
      }
      retire(file);
    } catch (err) {
      logger.warn(`[server] could not move the old to-do list ${name}`, err);
    }
  }
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function localYmd(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** An old event in the stored shape; undefined when its times cannot be read. */
export function legacyCalendarEvent(raw: unknown, now: string): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (!str(r['id']) || !str(r['title'])) return undefined;
  const allDay = r['allDay'] === true;
  const time = (v: unknown): string | undefined => {
    if (v === undefined || v === null) return undefined;
    if (allDay) {
      if (typeof v === 'string' && YMD_RE.test(v)) return v;
      const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
      return Number.isFinite(ms) ? localYmd(ms) : undefined;
    }
    return isoOf(v);
  };
  const start = time(r['start']);
  if (!start) return undefined;
  const end = time(r['end']);
  return {
    id: r['id'],
    title: r['title'],
    start,
    ...(end && end > start ? { end } : {}),
    allDay,
    ...(str(r['description']) ? { description: r['description'] } : {}),
    ...(r['hidden'] === true ? { hidden: true } : {}),
    ...(str(r['discreetTitle']) ? { discreetTitle: r['discreetTitle'] } : {}),
    ...(Array.isArray(r['answers']) ? { answers: r['answers'] } : {}),
    ...(str(r['device']) ? { device: r['device'] } : {}),
    createdAt: isoOf(r['createdAt']) ?? now,
    ...(isoOf(r['updatedAt']) ? { updatedAt: isoOf(r['updatedAt']) } : {}),
  };
}

function migrateCalendars(dir: string, logger: HostDataMigrationLogger): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const store = new OwnCalendarStore({ dir });
  const now = new Date().toISOString();
  for (const name of names) {
    const ref = legacyRef(name);
    if (!ref) continue;
    const file = path.join(dir, name);
    const raw = readArray(file);
    if (!raw) continue;
    const { packId, characterId } = parseCharacterRef(ref);
    const target = `${store.base(packId, characterId)}.json`;
    try {
      if (!fs.existsSync(target)) {
        const events = raw.flatMap((e) => legacyCalendarEvent(e, now) ?? []);
        writeAtomic(target, { packId, characterId, name: ownCalendarName(characterId), token: randomBytes(16).toString('hex'), events });
        logger.info(`[server] moved ${events.length} calendar event(s) of ${ref} to ${path.basename(target)}`);
      }
      retire(file);
    } catch (err) {
      logger.warn(`[server] could not move the old calendar ${name}`, err);
    }
  }
}

/** Run once at start, before the stores read anything. */
export function migrateLegacyHostData(dirs: { todo: string; calendars: string }, logger: HostDataMigrationLogger): void {
  migrateTodo(dirs.todo, logger);
  migrateCalendars(dirs.calendars, logger);
}
