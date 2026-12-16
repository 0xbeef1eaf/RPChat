/**
 * `sdk.todo`: a to-do list per character, stored by the host (docs/spec/companion.md §7.1).
 *
 * - One JSON file per character: `<dir>/<pack>-<character>.json`. The file also names its
 *   owner, so a pack uninstall finds its files without parsing the name.
 * - At most 200 open items per character; the 100 most recent closed items are kept for the list.
 * - The pack adds, updates, completes and removes items. The user ticks, snoozes within the
 *   item's rule, declines ("can't do it") or opens them, in the app or on the phone. Each user
 *   action raises `todo-done` / `todo-snoozed` / `todo-declined` / `todo-opened` for that
 *   character alone, with no model turn. The user cannot delete a `locked` item.
 * - Proof: a `webcam` item ticked on a desktop takes a webcam photo first; the event carries it.
 *   Ticked on the phone, or with no desktop webcam to reach, it closes without the photo and is
 *   flagged `proofPending`. A `photo` item would use the phone camera, which the companion
 *   cannot do yet: it is ticked without proof and flagged `proofPending` too.
 * - Cleared on a character reset and on pack uninstall, like the tray menu and the own calendar.
 * - Hooks (`on`): an action body per moment (done, snoozed, overdue, declined, failed, opened),
 *   run by the host without a model turn, with the character's permissions. `overdue` and the
 *   `failAfterMs` close run on the store's own clock (`start()`), so they fire while the
 *   character is idle. The last runs are kept on the item (`hookRuns`).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, HostEvent, Json, TodoHook, TodoHookCode, TodoHookRun, TodoItem, TodoList, TodoProof, TodoSnoozeRule, TodoStep, TodoUserAction } from '@rp/shared';
import { RpError, TODO_HOOKS, characterRef as makeCharacterRef, parseCharacterRef } from '@rp/shared';
import { TIMER_CODE_MAX_BYTES } from '../services/timers.js';

export const TODO_OPEN_MAX = 200;
export const TODO_CLOSED_KEEP = 100;
export const TODO_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const TODO_TITLE_MAX = 200;
export const TODO_DISCREET_MAX = 80;
export const TODO_NOTES_MAX = 2000;
export const TODO_STEPS_MAX = 30;
export const TODO_STEP_TITLE_MAX = 120;
export const TODO_SNOOZE_MAX_TIMES = 20;
export const TODO_SNOOZE_MAX_MINUTES = 7 * 24 * 60;
/** The longest `failAfterMs`: 30 days. */
export const TODO_FAIL_AFTER_MAX_MS = 30 * 24 * 60 * 60_000;
/** A hook's `input`, as JSON. */
export const TODO_HOOK_INPUT_MAX_BYTES = 16 * 1024;
/** Hook runs kept on an item. */
export const TODO_HOOK_RUNS_KEEP = 5;
const TODO_HOOK_ERROR_MAX = 300;
/** setTimeout's ceiling (about 24.8 days): a later deadline is re-checked then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Where an action came from. */
export type TodoActor = 'desktop' | 'phone';

/** One character's list as stored. */
interface TodoFile {
  characterRef: string;
  items: TodoItem[];
}

// ---- parsing (pure) -------------------------------------------------------------------------

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return v as Record<string, unknown>;
}

function text(v: unknown, what: string, max: number, required: boolean): string | undefined {
  if (v === undefined || v === null || (typeof v === 'string' && !v.trim() && !required)) {
    if (required) throw new RpError('INVALID_ARGUMENT', `${what} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${what} must be a string`);
  const t = v.trim();
  if (!t) throw new RpError('INVALID_ARGUMENT', `${what} must not be empty`);
  if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${what} is longer than ${max} characters`);
  return t;
}

function int(v: unknown, what: string, min: number, max: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new RpError('INVALID_ARGUMENT', `${what} must be a whole number from ${min} to ${max}`);
  return v;
}

function id(v: unknown, what: string): string {
  if (typeof v !== 'string' || !TODO_ID_RE.test(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be 1-64 letters, digits or _ . : -`);
  return v;
}

/** A due time: an ISO date-time, a date, or epoch ms. Stored as ISO. */
export function parseDue(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const ms = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'due must be an ISO date-time or epoch milliseconds');
  return new Date(ms).toISOString();
}

export function parseProof(v: unknown): TodoProof {
  if (v === undefined || v === null) return 'none';
  if (v === 'photo' || v === 'webcam' || v === 'none') return v;
  throw new RpError('INVALID_ARGUMENT', 'proof must be "photo", "webcam" or "none"');
}

export function parseSteps(v: unknown): TodoStep[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'steps must be an array of { id?, title, sets?, reps?, restSec? }');
  if (v.length > TODO_STEPS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${TODO_STEPS_MAX} steps per item`);
  const seen = new Set<string>();
  const steps = v.map((raw, i) => {
    const s = obj(raw, `steps[${i}]`);
    const sid = s['id'] === undefined ? `s${i + 1}` : id(s['id'], `steps[${i}].id`);
    if (seen.has(sid)) throw new RpError('INVALID_ARGUMENT', `step id "${sid}" is used twice`);
    seen.add(sid);
    const step: TodoStep = { id: sid, title: text(s['title'], `steps[${i}].title`, TODO_STEP_TITLE_MAX, true)! };
    const sets = int(s['sets'], `steps[${i}].sets`, 1, 50);
    const reps = int(s['reps'], `steps[${i}].reps`, 1, 1000);
    const rest = int(s['restSec'], `steps[${i}].restSec`, 0, 3600);
    if (sets !== undefined) step.sets = sets;
    if (reps !== undefined) step.reps = reps;
    if (rest !== undefined) step.restSec = rest;
    return step;
  });
  return steps.length ? steps : undefined;
}

export function parseSnooze(v: unknown): TodoSnoozeRule | undefined {
  if (v === undefined || v === null || v === false) return undefined;
  const s = obj(v, 'snooze');
  return {
    maxTimes: int(s['maxTimes'], 'snooze.maxTimes', 1, TODO_SNOOZE_MAX_TIMES) ?? 1,
    minutes: int(s['minutes'], 'snooze.minutes', 1, TODO_SNOOZE_MAX_MINUTES) ?? (() => {
      throw new RpError('INVALID_ARGUMENT', 'snooze.minutes is required');
    })(),
  };
}

function hookCode(v: unknown, what: string): TodoHookCode {
  let code: unknown = v;
  let input: unknown;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== 'handler' && k !== 'input') throw new RpError('INVALID_ARGUMENT', `${what} takes { handler, input? }, not "${k}"`);
    code = o['handler'];
    input = o['input'];
  }
  if (typeof code !== 'string' || code.trim().length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a handler function (or { handler, input? })`);
  if (Buffer.byteLength(code, 'utf8') > TIMER_CODE_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `${what} is longer than ${TIMER_CODE_MAX_BYTES} bytes`, { limit: TIMER_CODE_MAX_BYTES });
  const out: TodoHookCode = { code };
  if (input !== undefined && input !== null) {
    if (typeof input !== 'object' || Array.isArray(input)) throw new RpError('INVALID_ARGUMENT', `${what}.input must be an object`);
    if (Buffer.byteLength(JSON.stringify(input), 'utf8') > TODO_HOOK_INPUT_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `${what}.input is larger than ${TODO_HOOK_INPUT_MAX_BYTES} bytes`);
    out.input = input as Json;
  }
  return out;
}

/**
 * `on`: each hook a handler (sent as its action body) or `{ handler, input? }`. With `base` (an
 * update) the hooks are merged into it and a null hook removes that one; `on: null` clears them all.
 */
export function parseHooks(v: unknown, base?: TodoItem['on']): TodoItem['on'] {
  if (v === undefined || v === null) return undefined;
  const raw = obj(v, 'on');
  const out: NonNullable<TodoItem['on']> = { ...(base ?? {}) };
  for (const [k, value] of Object.entries(raw)) {
    if (!(TODO_HOOKS as readonly string[]).includes(k)) throw new RpError('INVALID_ARGUMENT', `on.${k} is not a hook (hooks: ${TODO_HOOKS.join(', ')})`);
    if (value === undefined || value === null) delete out[k as TodoHook];
    else out[k as TodoHook] = hookCode(value, `on.${k}`);
  }
  return Object.keys(out).length ? out : undefined;
}

/** The fields `add` and `update` set, checked. Only keys present in `raw` are returned. */
export function parseFields(raw: Record<string, unknown>, full: boolean, base?: TodoItem['on']): Partial<TodoItem> {
  const out: Partial<TodoItem> = {};
  const has = (k: string): boolean => full || k in raw;
  if (has('title')) out.title = text(raw['title'], 'title', TODO_TITLE_MAX, true)!;
  const optional = <K extends keyof TodoItem & string>(k: K, value: TodoItem[K] | undefined): void => {
    if (!has(k)) return;
    // undefined in a patch clears the field; the store drops undefined keys.
    out[k] = value as TodoItem[K];
  };
  if (has('notes')) optional('notes', text(raw['notes'], 'notes', TODO_NOTES_MAX, false));
  if (has('due')) optional('due', parseDue(raw['due']));
  if (has('steps')) optional('steps', parseSteps(raw['steps']));
  if (has('proof')) out.proof = parseProof(raw['proof']);
  if (has('locked')) {
    if (raw['locked'] !== undefined && typeof raw['locked'] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'locked must be true or false');
    out.locked = raw['locked'] === true;
  }
  if (has('discreetTitle')) optional('discreetTitle', text(raw['discreetTitle'], 'discreetTitle', TODO_DISCREET_MAX, false));
  if (has('snooze')) optional('snooze', parseSnooze(raw['snooze']));
  if (has('failAfterMs')) optional('failAfterMs', int(raw['failAfterMs'], 'failAfterMs', 0, TODO_FAIL_AFTER_MAX_MS));
  if (has('on')) optional('on', parseHooks(raw['on'], full ? undefined : base));
  return out;
}

const UPDATABLE = new Set(['title', 'notes', 'due', 'steps', 'proof', 'locked', 'discreetTitle', 'snooze', 'failAfterMs', 'on']);

/** An item as the pack and the clients see it: the hooks' names, never their code. */
export function publicItem(i: TodoItem): TodoItem {
  const { on, proofHookWaits: _waits, ...rest } = i;
  const out: TodoItem = { ...rest };
  const hooks = on ? TODO_HOOKS.filter((h) => on[h]) : [];
  if (hooks.length) out.hooks = hooks;
  if (i.hookRuns) out.hookRuns = i.hookRuns.map((r) => ({ ...r }));
  return out;
}

/** When an open item falls due: its due time, pushed back by a snooze. */
export function effectiveDueMs(i: TodoItem): number | undefined {
  if (!i.due) return undefined;
  const due = Date.parse(i.due);
  const until = i.snoozedUntil ? Date.parse(i.snoozedUntil) : NaN;
  return Number.isFinite(until) && until > due ? until : due;
}

/** The next moment the store's clock has to look at this item, if any. */
export function nextDeadline(i: TodoItem): number | undefined {
  if (i.status !== 'open') return undefined;
  const due = effectiveDueMs(i);
  if (due === undefined) return undefined;
  const at: number[] = [];
  if (i.on?.overdue && !i.overdueAt) at.push(due);
  if (i.failAfterMs !== undefined) at.push(due + i.failAfterMs);
  return at.length ? Math.min(...at) : undefined;
}

function clean<T extends object>(o: T): T {
  for (const k of Object.keys(o) as Array<keyof T>) if (o[k] === undefined) delete o[k];
  return o;
}

/** Open first (soonest due, then oldest), then closed (most recent first). */
export function sortItems(items: TodoItem[]): TodoItem[] {
  const dueKey = (i: TodoItem): string => i.snoozedUntil && (!i.due || i.snoozedUntil > i.due) ? i.snoozedUntil : i.due ?? '￿';
  return [...items].sort((a, b) => {
    if ((a.status === 'open') !== (b.status === 'open')) return a.status === 'open' ? -1 : 1;
    if (a.status === 'open') return dueKey(a).localeCompare(dueKey(b)) || a.createdAt.localeCompare(b.createdAt);
    return (b.closedAt ?? '').localeCompare(a.closedAt ?? '');
  });
}

/** `<pack>-<character>.json`, with anything unsafe for a file name replaced. */
export function todoFileName(ref: string): string {
  const { packId, characterId } = parseCharacterRef(ref);
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_');
  return `${safe(packId)}-${safe(characterId)}.json`;
}

// ---- the store ------------------------------------------------------------------------------

export interface TodoStoreDeps {
  /** `userData/todo`. */
  dir: string;
  emit(event: HostEvent): void;
  /**
   * `webcam.takeImage` for the character: the proof photo of a `webcam` item ticked on a desktop.
   * Undefined when no webcam can be reached now (the item then closes with `proofPending`); a
   * throw leaves the item open.
   */
  takeWebcamImage?(characterRef: string): Promise<{ source: 'home'; path: string } | undefined>;
  /**
   * Ask the user for the proof photo of a ticked `photo` (or `webcam`) item on the device they
   * ticked it from (`sdk.camera.ask`). The item closes with `proofPending`; the photo arrives
   * later through {@link TodoStore.attachProof}. False when no device can take one: it stays pending.
   * When set, it replaces `takeWebcamImage`.
   */
  askProof?(characterRef: string, item: { id: string; title: string }, from: { by: TodoActor; deviceId?: string }): Promise<boolean>;
  /**
   * Run an item's hook: `code` with `input`, as the character, without a model turn. Resolves
   * whether it ran cleanly; never needed to throw. Unset: hooks are stored but never run.
   */
  runHook?(characterRef: string, code: string, input: Json, info: { itemId: string; hook: TodoHook }): Promise<{ ok: boolean; error?: string }>;
  logger: { warn(message: string, ...rest: unknown[]): void };
  now?: () => number;
}

export interface TodoActOptions {
  by: TodoActor;
  device?: string;
  /** The id of the device it was done on (the proof photo is asked there). */
  deviceId?: string;
}

export class TodoStore {
  private readonly files = new Map<string, TodoFile>();
  private scanned = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(characterRef: string) => void>();
  private clock: NodeJS.Timeout | undefined;
  private started = false;
  /** Hook runs in flight (`idle()` waits for them). */
  private readonly running = new Set<Promise<void>>();

  constructor(private readonly deps: TodoStoreDeps) {}

  /** Start the clock that fires `overdue` and closes items `failAfterMs` past due. */
  async start(): Promise<void> {
    this.started = true;
    await this.checkDeadlines();
  }

  stop(): void {
    this.started = false;
    if (this.clock) clearTimeout(this.clock);
    this.clock = undefined;
  }

  /** Resolves when no hook is running (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running]);
  }

  /** Arm the clock for the soonest deadline of any loaded list. */
  private arm(): void {
    if (!this.started) return;
    if (this.clock) clearTimeout(this.clock);
    this.clock = undefined;
    let soonest: number | undefined;
    for (const f of this.files.values()) {
      for (const i of f.items) {
        const at = nextDeadline(i);
        if (at !== undefined && (soonest === undefined || at < soonest)) soonest = at;
      }
    }
    if (soonest === undefined) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, soonest - this.now()));
    this.clock = setTimeout(() => void this.checkDeadlines().catch((err: unknown) => this.deps.logger.warn('[todo] the deadline check failed', err)), delay);
    this.clock.unref?.();
  }

  /**
   * Fire every `overdue` that is due and close every item `failAfterMs` past due, then re-arm.
   * Public for tests, which drive `now`.
   */
  checkDeadlines(): Promise<void> {
    return this.serial(async () => {
      await this.scan();
      const now = this.now();
      const fire: Array<() => void> = [];
      for (const file of [...this.files.values()]) {
        let changed = false;
        for (const item of file.items) {
          if (item.status !== 'open') continue;
          const due = effectiveDueMs(item);
          if (due === undefined) continue;
          if (item.on?.overdue && !item.overdueAt && now >= due) {
            item.overdueAt = new Date(now).toISOString();
            changed = true;
            const snapshot = { ...item };
            fire.push(() => this.fireHook(file.characterRef, snapshot, 'overdue', { by: 'clock' }));
          }
          if (item.failAfterMs !== undefined && now >= due + item.failAfterMs) {
            this.closeFailed(item, now);
            changed = true;
            const snapshot = { ...item };
            fire.push(() => this.fireHook(file.characterRef, snapshot, 'failed', { by: 'clock', reason: 'timeout' }));
          }
        }
        if (changed) await this.save(file);
      }
      for (const f of fire) f();
      this.arm();
    });
  }

  private closeFailed(item: TodoItem, now: number): void {
    const at = new Date(now).toISOString();
    Object.assign(item, { status: 'failed', closedAt: at, closedBy: 'character', updatedAt: at });
    delete item.snoozedUntil;
  }

  /**
   * Run one of an item's hooks off the serial chain, then keep the run on the item. `item` is
   * the item as it is now; the handler gets `{ ...input, item, event, ...extra }`.
   */
  private fireHook(ref: string, item: TodoItem, hook: TodoHook, extra: Record<string, Json | undefined>): void {
    const h = item.on?.[hook];
    const run = this.deps.runHook;
    if (!h || !run) return;
    const base = h.input && typeof h.input === 'object' && !Array.isArray(h.input) ? (h.input as Record<string, Json>) : {};
    const { hookRuns: _runs, ...summary } = publicItem(item);
    const input: Record<string, Json> = { ...base, item: summary as unknown as Json, event: hook };
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) input[k] = v;
    const task = (async () => {
      const at = new Date(this.now()).toISOString();
      let result: { ok: boolean; error?: string };
      try {
        result = await run(ref, h.code, input, { itemId: item.id, hook });
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (!result.ok) this.deps.logger.warn(`[todo] the ${hook} hook of ${ref} ${item.id} failed: ${result.error ?? 'unknown error'}`);
      const entry: TodoHookRun = { hook, at, ok: result.ok };
      if (!result.ok) entry.error = (result.error ?? 'failed').slice(0, TODO_HOOK_ERROR_MAX);
      await this.serial(async () => {
        const file = await this.load(ref);
        const stored = file.items.find((i) => i.id === item.id);
        if (!stored) return;
        stored.hookRuns = [...(stored.hookRuns ?? []), entry].slice(-TODO_HOOK_RUNS_KEEP);
        await this.save(file);
      }).catch((err: unknown) => this.deps.logger.warn(`[todo] could not keep the ${hook} hook run of ${item.id}`, err));
    })();
    this.running.add(task);
    void task.finally(() => this.running.delete(task));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Runs mutations one at a time, so two calls never write over each other. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(ref: string): Promise<TodoFile> {
    const cached = this.files.get(ref);
    if (cached) return cached;
    let file: TodoFile = { characterRef: ref, items: [] };
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(this.deps.dir, todoFileName(ref)), 'utf8')) as Partial<TodoFile>;
      if (parsed && parsed.characterRef === ref && Array.isArray(parsed.items)) file = { characterRef: ref, items: parsed.items.filter((i) => i && typeof i.id === 'string' && typeof i.title === 'string') };
    } catch {
      // No file yet, or unreadable: start empty.
    }
    this.files.set(ref, file);
    return file;
  }

  /** Read every file once (for the tray counts, the phone sync and pack uninstall). */
  private async scan(): Promise<void> {
    if (this.scanned) return;
    this.scanned = true;
    let names: string[] = [];
    try {
      names = (await fs.readdir(this.deps.dir)).filter((n) => n.endsWith('.json'));
    } catch {
      return;
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(this.deps.dir, name), 'utf8')) as Partial<TodoFile>;
        const ref = parsed.characterRef;
        if (typeof ref !== 'string' || this.files.has(ref)) continue;
        parseCharacterRef(ref);
        if (todoFileName(ref) !== name) continue;
        await this.load(ref);
      } catch {
        // Skip a file that cannot be read.
      }
    }
  }

  private async save(file: TodoFile): Promise<void> {
    const open = file.items.filter((i) => i.status === 'open');
    const closed = sortItems(file.items.filter((i) => i.status !== 'open')).slice(0, TODO_CLOSED_KEEP);
    file.items = [...open, ...closed];
    const target = path.join(this.deps.dir, todoFileName(file.characterRef));
    try {
      await fs.mkdir(this.deps.dir, { recursive: true });
      if (file.items.length === 0) {
        await fs.rm(target, { force: true });
      } else {
        const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(file, null, 2));
        await fs.rename(tmp, target);
      }
    } catch (err) {
      this.deps.logger.warn(`[todo] could not save the list of ${file.characterRef}`, err);
      throw new RpError('STORAGE', 'The to-do list could not be saved');
    }
    this.arm();
    for (const l of this.listeners) {
      try {
        l(file.characterRef);
      } catch (err) {
        this.deps.logger.warn('[todo] a change listener failed', err);
      }
    }
  }

  /** Called with the character whenever its list changes; returns the unsubscribe. */
  onChange(listener: (characterRef: string) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** One character's list, sorted. Expired snoozes are shown as plain open items. */
  async list(ref: string, opts: { open?: boolean } = {}): Promise<TodoList> {
    const file = await this.load(ref);
    const items = sortItems(file.items).filter((i) => !opts.open || i.status === 'open');
    return { characterRef: ref, items: items.map(publicItem) };
  }

  /** Every character with a list (open or closed items). */
  async all(): Promise<TodoList[]> {
    await this.scan();
    return [...this.files.values()].filter((f) => f.items.length > 0).map((f) => ({ characterRef: f.characterRef, items: sortItems(f.items).map(publicItem) }));
  }

  /** How many open items a character has (the tray count). */
  async openCount(ref: string): Promise<number> {
    return (await this.load(ref)).items.filter((i) => i.status === 'open').length;
  }

  // ---- the pack's side ----

  /** `add`: a new item, or the same id again (re-running a setup) updates that item's fields and reopens nothing. */
  add(ref: string, input: unknown): Promise<{ id: string; created: boolean }> {
    return this.serial(async () => {
      const raw = obj(input, 'item');
      const fields = parseFields(raw, true);
      const itemId = raw['id'] === undefined || raw['id'] === null ? randomUUID().slice(0, 12) : id(raw['id'], 'id');
      const file = await this.load(ref);
      const existing = file.items.find((i) => i.id === itemId);
      const now = this.iso();
      if (existing) {
        if (existing.due !== fields.due) delete existing.overdueAt;
        Object.assign(existing, fields, { updatedAt: now });
        clean(existing);
        await this.save(file);
        return { id: itemId, created: false };
      }
      if (file.items.filter((i) => i.status === 'open').length >= TODO_OPEN_MAX) {
        throw new RpError('INVALID_ARGUMENT', `at most ${TODO_OPEN_MAX} open to-do items per character; complete or remove some first`);
      }
      const item = clean<TodoItem>({ proof: 'none', locked: false, ...fields, id: itemId, title: fields.title!, status: 'open', createdAt: now, updatedAt: now, snoozedTimes: 0 });
      file.items.push(item);
      await this.save(file);
      return { id: itemId, created: true };
    });
  }

  update(ref: string, itemId: unknown, patch: unknown): Promise<TodoItem> {
    return this.serial(async () => {
      const iid = id(itemId, 'id');
      const raw = obj(patch, 'patch');
      for (const k of Object.keys(raw)) if (!UPDATABLE.has(k)) throw new RpError('INVALID_ARGUMENT', `"${k}" cannot be updated (allowed: ${[...UPDATABLE].join(', ')})`);
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === iid);
      if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
      const fields = parseFields(raw, false, item.on);
      // A new due time is overdue again once it passes.
      if ('due' in fields && fields.due !== item.due) delete item.overdueAt;
      Object.assign(item, fields, { updatedAt: this.iso() });
      // A new snooze rule starts its count over.
      if ('snooze' in raw) item.snoozedTimes = 0;
      clean(item);
      await this.save(file);
      return publicItem(item);
    });
  }

  /**
   * The character closes an open item as failed: its `failed` hook runs (`by: 'character'`).
   * False when it was already closed.
   */
  fail(ref: string, itemId: unknown, reason?: unknown): Promise<{ failed: boolean }> {
    return this.serial(async () => {
      const iid = id(itemId, 'id');
      const why = text(reason, 'reason', TODO_TITLE_MAX, false);
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === iid);
      if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
      if (item.status !== 'open') return { failed: false };
      this.closeFailed(item, this.now());
      await this.save(file);
      this.fireHook(ref, { ...item }, 'failed', { by: 'character', reason: why });
      return { failed: true };
    });
  }

  /** The character ticks an item itself (no event: it already knows). */
  complete(ref: string, itemId: unknown): Promise<{ completed: boolean }> {
    return this.serial(async () => {
      const iid = id(itemId, 'id');
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === iid);
      if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
      if (item.status !== 'open') return { completed: false };
      const now = this.iso();
      Object.assign(item, { status: 'done', closedAt: now, closedBy: 'character', updatedAt: now });
      delete item.snoozedUntil;
      await this.save(file);
      return { completed: true };
    });
  }

  /** The character removes an item, locked or not. */
  remove(ref: string, itemId: unknown): Promise<{ removed: boolean }> {
    return this.serial(async () => {
      const iid = id(itemId, 'id');
      const file = await this.load(ref);
      const before = file.items.length;
      file.items = file.items.filter((i) => i.id !== iid);
      if (file.items.length === before) return { removed: false };
      await this.save(file);
      return { removed: true };
    });
  }

  // ---- the user's side ----

  /**
   * The user ticks, snoozes, declines or opens an item. Raises the matching event for the
   * character. Throws when the action is not allowed (closed item, no snoozes left, …).
   * `proofPending` comes from the phone, which cannot take the photo yet.
   */
  act(ref: string, itemId: string, action: TodoUserAction, opts: TodoActOptions): Promise<TodoItem> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      if (!item) throw new RpError('NOT_FOUND', 'That to-do item is gone');
      const base = { characterRef: ref, id: item.id, by: opts.by, ...(opts.device ? { device: opts.device } : {}) };
      const now = this.now();
      if (action === 'open') {
        this.emit('todo-opened', base);
        this.fireHook(ref, item, 'opened', { by: opts.by, device: opts.device });
        return publicItem(item);
      }
      if (item.status !== 'open') throw new RpError('INVALID_ARGUMENT', 'That item is already closed');
      switch (action) {
        case 'done': {
          let proof: { source: 'home'; path: string } | undefined;
          let proofPending = false;
          const wantsPhoto = item.proof === 'webcam' || item.proof === 'photo';
          if (wantsPhoto && this.deps.askProof) {
            // Asked on the device it was ticked on, answered later (`attachProof`).
            proofPending = true;
          } else if (item.proof === 'webcam') {
            // Only a desktop tick has a webcam in front of the user; anything else owes the photo.
            if (opts.by === 'desktop' && this.deps.takeWebcamImage) proof = await this.deps.takeWebcamImage(ref);
            if (!proof) proofPending = true;
          } else if (item.proof === 'photo') {
            // The phone camera (companion upload) is not built yet: tick without the photo.
            proofPending = true;
          }
          const at = new Date(now).toISOString();
          Object.assign(item, { status: 'done', closedAt: at, closedBy: opts.by, updatedAt: at });
          delete item.snoozedUntil;
          if (proof) item.proofAsset = proof;
          if (proofPending) item.proofPending = true;
          await this.save(file);
          this.emit('todo-done', { ...base, ...(proof ? { proof } : {}), ...(proofPending ? { proofPending: true } : {}) });
          const hookExtra = { by: opts.by, device: opts.device };
          if (wantsPhoto && proofPending && this.deps.askProof) {
            const ask = this.deps.askProof;
            const from = { by: opts.by, ...(opts.deviceId ? { deviceId: opts.deviceId } : {}) };
            const target = { id: item.id, title: item.title };
            // The done hook waits for the photo (`attachProof`), or for word it is not coming.
            if (item.on?.done) {
              item.proofHookWaits = { by: opts.by, ...(opts.device ? { device: opts.device } : {}) };
              await this.save(file);
            }
            // Off the serial chain: asking may reach out to a device.
            queueMicrotask(() =>
              void ask(ref, target, from)
                .catch((err: unknown) => {
                  this.deps.logger.warn(`[todo] could not ask for the proof of ${item.id}`, err);
                  return false;
                })
                .then((asked) => (asked ? undefined : this.proofMissed(ref, item.id, 'unavailable'))),
            );
          } else {
            this.fireHook(ref, item, 'done', { ...hookExtra, ...(proof ? { proof } : {}), ...(proofPending ? { proofPending: true } : {}) });
          }
          return publicItem(item);
        }
        case 'snooze': {
          const rule = item.snooze;
          if (!rule) throw new RpError('INVALID_ARGUMENT', 'This item cannot be snoozed');
          if (item.snoozedTimes >= rule.maxTimes) throw new RpError('INVALID_ARGUMENT', 'No snoozes left for this item');
          const from = Math.max(now, item.snoozedUntil ? Date.parse(item.snoozedUntil) : 0);
          const until = new Date(from + rule.minutes * 60_000).toISOString();
          item.snoozedTimes += 1;
          item.snoozedUntil = until;
          item.updatedAt = new Date(now).toISOString();
          // Overdue again once the snooze runs out.
          delete item.overdueAt;
          await this.save(file);
          this.emit('todo-snoozed', { ...base, until, times: item.snoozedTimes });
          this.fireHook(ref, item, 'snoozed', { by: opts.by, device: opts.device, until, times: item.snoozedTimes });
          return publicItem(item);
        }
        case 'decline': {
          const at = new Date(now).toISOString();
          Object.assign(item, { status: 'declined', closedAt: at, closedBy: opts.by, updatedAt: at });
          delete item.snoozedUntil;
          await this.save(file);
          this.emit('todo-declined', base);
          this.fireHook(ref, item, 'declined', { by: opts.by, device: opts.device });
          return publicItem(item);
        }
        default:
          throw new RpError('INVALID_ARGUMENT', `Unknown to-do action "${String(action)}"`);
      }
    });
  }

  /** The user deletes an item. Locked items cannot be deleted. Raises no event. */
  userRemove(ref: string, itemId: string): Promise<void> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      if (!item) return;
      if (item.locked && item.status === 'open') throw new RpError('PERMISSION_DENIED', 'This item is locked: tick it, snooze it or say you can’t do it');
      file.items = file.items.filter((i) => i.id !== itemId);
      await this.save(file);
    });
  }

  /** A character was reset: its list goes. */
  clearOwner(ref: string): Promise<void> {
    return this.serial(async () => {
      const file = await this.load(ref);
      if (file.items.length === 0) return;
      file.items = [];
      await this.save(file);
    });
  }

  /** A pack was uninstalled: its characters' lists go. Returns how many lists were removed. */
  async clearPack(packId: string): Promise<number> {
    await this.scan();
    let removed = 0;
    for (const ref of [...this.files.keys()]) {
      if (parseCharacterRef(ref).packId !== packId) continue;
      if ((this.files.get(ref)?.items.length ?? 0) > 0) removed++;
      await this.clearOwner(ref);
      this.files.delete(ref);
    }
    return removed;
  }

  /**
   * The proof photo of a done item arrived (an answered `askProof`): kept as `proofAsset`,
   * `proofPending` cleared, `todo-proof` raised. Ignored when the item is gone or has its proof.
   */
  attachProof(ref: string, itemId: string, asset: { source: 'home'; path: string }, device?: string): Promise<boolean> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      if (!item || item.proofAsset) return false;
      item.proofAsset = { source: 'home', path: asset.path };
      delete item.proofPending;
      const waits = item.proofHookWaits;
      delete item.proofHookWaits;
      item.updatedAt = new Date(this.now()).toISOString();
      await this.save(file);
      this.emit('todo-proof', { characterRef: ref, id: itemId, proof: { source: 'home', path: asset.path }, ...(device ? { device } : {}) });
      if (waits) this.fireHook(ref, item, 'done', { by: waits.by, device: waits.device ?? device, proof: { source: 'home', path: asset.path } });
      return true;
    });
  }

  /**
   * The proof photo of a done item is not coming (declined, expired, no device could take it):
   * a `done` hook waiting for it runs now, with `proofPending` and `proofMissed`.
   */
  proofMissed(ref: string, itemId: string, reason: 'declined' | 'expired' | 'unavailable'): Promise<boolean> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      const waits = item?.proofHookWaits;
      if (!item || !waits) return false;
      delete item.proofHookWaits;
      await this.save(file);
      this.fireHook(ref, item, 'done', { by: waits.by, device: waits.device, proofPending: true, proofMissed: reason });
      return true;
    });
  }

  private emit(name: 'todo-done' | 'todo-snoozed' | 'todo-declined' | 'todo-opened' | 'todo-proof', data: Record<string, Json>): void {
    this.deps.emit({ name, data, at: this.iso() });
  }
}

// ---- sdk.todo -------------------------------------------------------------------------------

export class TodoHandler implements CapabilityHandler {
  readonly moduleId = 'todo';

  constructor(private readonly store: TodoStore) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const ref = makeCharacterRef(context.packId, context.characterId);
    switch (method) {
      case 'add':
        return this.store.add(ref, args[0]);
      case 'update':
        return (await this.store.update(ref, args[0], args[1])) as unknown as Json;
      case 'complete':
        return this.store.complete(ref, args[0]);
      case 'fail':
        return this.store.fail(ref, args[0], args[1]);
      case 'remove':
        return this.store.remove(ref, args[0]);
      case 'list': {
        const opts = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? (args[0] as Record<string, Json>) : {};
        return (await this.store.list(ref, { open: opts['open'] === true })).items as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.todo.${method}`);
    }
  }
}
