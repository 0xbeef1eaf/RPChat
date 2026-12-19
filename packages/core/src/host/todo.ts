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
 * - Proof: an item with `proof: { label?, verify }` is decided by its own `verify` alone. A tick
 *   puts it in `checking` (still on the list, not done) and runs `verify` with the device that
 *   ticked it; verify gathers the proof itself (camera, recorder, Health Connect, …). Pass: the tick
 *   goes on as a plain one (`todo-done`, the done hook, a counted step). Fail, a throw or no answer
 *   in time: back to open with `checkFailed.why`. Nothing else ever passes it.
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
import { RpError, TODO_HOOKS, characterRef as makeCharacterRef, parseCharacterRef, todoActive } from '@rp/shared';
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
/** An item's `data`, as JSON. */
export const TODO_DATA_MAX_BYTES = 8 * 1024;
/** A counted item's `progress.of`. */
export const TODO_PROGRESS_MAX = 1000;
/** The longest `dueAfterShowMs`: a year. */
export const TODO_DUE_AFTER_SHOW_MAX_MS = 365 * 24 * 60 * 60_000;
/** A proof's `label`. */
export const TODO_PROOF_LABEL_MAX = 120;
/** Why a check failed, as the item shows it. */
export const TODO_CHECK_WHY_MAX = 300;
/** How long a proof's `verify` may take (a person taking a photo, recording, …); then it fails. */
export const TODO_VERIFY_TIMEOUT_MS = 10 * 60_000;
/** What a check that could not decide (a throw, a timeout, no answer) leaves on the item. */
export const TODO_CHECK_UNDECIDED = 'couldn’t check — try again';
const TODO_HOOK_ERROR_MAX = 300;
/** setTimeout's ceiling (about 24.8 days): a later deadline is re-checked then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Where an action came from: the user in the app or on the phone, or the pack acting for them (`asUser`). */
export type TodoActor = 'desktop' | 'phone' | 'pack';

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

/** `proof: { label?, verify }`: verify (a handler) is required; null clears it. */
export function parseProof(v: unknown): TodoProof | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'proof must be { label?, verify }: verify is the function that gathers and checks the proof');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'label' && k !== 'verify') throw new RpError('INVALID_ARGUMENT', `proof takes { label?, verify }, not "${k}"`);
  if (o['verify'] === undefined || o['verify'] === null) throw new RpError('INVALID_ARGUMENT', 'proof.verify is required: the function that gathers and checks the proof');
  const out: TodoProof = { verify: hookCode(o['verify'], 'proof.verify') };
  const label = text(o['label'], 'proof.label', TODO_PROOF_LABEL_MAX, false);
  if (label) out.label = label;
  return out;
}

/**
 * Pure: what a proof's `verify` answered. `true` / `{ pass: true }` passes; `false` /
 * `{ pass: false, why? }` fails; anything else could not decide (it fails too).
 */
export function parseVerdict(value: unknown): { pass: true } | { pass: false; why: string } {
  if (value === true) return { pass: true };
  const o = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  if (o?.['pass'] === true) return { pass: true };
  if (value === false || o?.['pass'] === false) {
    const why = typeof o?.['why'] === 'string' && o['why'].trim() ? o['why'].trim().slice(0, TODO_CHECK_WHY_MAX) : 'that didn’t pass the check';
    return { pass: false, why };
  }
  return { pass: false, why: TODO_CHECK_UNDECIDED };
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

export function parseData(v: unknown): Json | undefined {
  if (v === undefined || v === null) return undefined;
  const json = JSON.stringify(v);
  if (json === undefined) throw new RpError('INVALID_ARGUMENT', 'data must be JSON');
  if (Buffer.byteLength(json, 'utf8') > TODO_DATA_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `data must be at most ${TODO_DATA_MAX_BYTES} bytes of JSON`, { limit: TODO_DATA_MAX_BYTES });
  return JSON.parse(json) as Json;
}

export function parseProgress(v: unknown): TodoItem['progress'] {
  if (v === undefined || v === null) return undefined;
  const p = obj(v, 'progress');
  const of = int(p['of'], 'progress.of', 1, TODO_PROGRESS_MAX);
  if (of === undefined) throw new RpError('INVALID_ARGUMENT', 'progress.of is required');
  const done = int(p['done'], 'progress.done', 0, of) ?? 0;
  return { done, of };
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
  if (has('proof')) optional('proof', parseProof(raw['proof']));
  if (has('locked')) {
    if (raw['locked'] !== undefined && typeof raw['locked'] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'locked must be true or false');
    out.locked = raw['locked'] === true;
  }
  if (has('discreetTitle')) optional('discreetTitle', text(raw['discreetTitle'], 'discreetTitle', TODO_DISCREET_MAX, false));
  if (has('snooze')) optional('snooze', parseSnooze(raw['snooze']));
  if (has('failAfterMs')) optional('failAfterMs', int(raw['failAfterMs'], 'failAfterMs', 0, TODO_FAIL_AFTER_MAX_MS));
  if (has('on')) optional('on', parseHooks(raw['on'], full ? undefined : base));
  if (has('data')) optional('data', parseData(raw['data']));
  if (has('showAt')) optional('showAt', parseDue(raw['showAt']));
  if (has('dueAfterShowMs')) optional('dueAfterShowMs', int(raw['dueAfterShowMs'], 'dueAfterShowMs', 0, TODO_DUE_AFTER_SHOW_MAX_MS));
  if (has('progress')) optional('progress', parseProgress(raw['progress']));
  return out;
}

const UPDATABLE = new Set(['title', 'notes', 'due', 'steps', 'proof', 'locked', 'discreetTitle', 'snooze', 'failAfterMs', 'on', 'data', 'showAt', 'dueAfterShowMs', 'progress']);

/** Not shown yet: `showAt` is still ahead. Hidden items are not shown, counted or reminded anywhere. */
export function hiddenAt(i: TodoItem, nowMs: number): boolean {
  return i.showAt !== undefined && Date.parse(i.showAt) > nowMs;
}

/**
 * After `add` / `update` set fields: `due` follows `showAt` + `dueAfterShowMs`; a new due time or a
 * `showAt` moved into the future starts `overdue` / `todo-shown` over.
 */
function settleTimes(item: TodoItem, before: Pick<TodoItem, 'due' | 'showAt'>, nowMs: number): void {
  if (item.dueAfterShowMs !== undefined && item.showAt) item.due = new Date(Date.parse(item.showAt) + item.dueAfterShowMs).toISOString();
  if (item.due !== before.due) delete item.overdueAt;
  if (item.showAt !== before.showAt) {
    // Shown now (or never hidden): no todo-shown for it. Ahead: hidden until then, then todo-shown.
    if (item.showAt && Date.parse(item.showAt) > nowMs) delete item.shownAt;
    else if (item.showAt) item.shownAt ??= new Date(nowMs).toISOString();
    else delete item.shownAt;
  }
}

/** An item as the pack and the clients see it: the hooks' names, never their code. */
export function publicItem(i: TodoItem): TodoItem {
  const { on, proof, ...rest } = i;
  const out: TodoItem = { ...rest };
  // Proof as the user sees it: required, and for what; the check itself stays on the server.
  if (proof) out.proof = proof.label ? { label: proof.label } : {};
  if (i.checking) out.checking = { ...i.checking };
  const hooks = on ? TODO_HOOKS.filter((h) => on[h]) : [];
  if (hooks.length) out.hooks = hooks;
  if (i.hookRuns) out.hookRuns = i.hookRuns.map((r) => ({ ...r }));
  return out;
}

/** When an open item falls due: its due time, pushed back by a snooze. */
export function effectiveDueMs(i: TodoItem): number | undefined {
  if (!i.due) return undefined;
  let due = Date.parse(i.due);
  const until = i.snoozedUntil ? Date.parse(i.snoozedUntil) : NaN;
  if (Number.isFinite(until) && until > due) due = until;
  // Nothing is due before it is shown.
  const show = i.showAt ? Date.parse(i.showAt) : NaN;
  return Number.isFinite(show) && show > due ? show : due;
}

/** An item as an older host stored it: a proof kind (`'photo'`, …) has no verify, so it goes. */
function migrate(i: TodoItem): TodoItem {
  const old = i as TodoItem & Record<string, unknown>;
  if (typeof old.proof !== 'object' || old.proof === null || !(old.proof as TodoProof).verify) delete old.proof;
  delete old['proofAsset'];
  delete old['proofPending'];
  delete old['proofHookWaits'];
  return i;
}

/** The next moment the store's clock has to look at this item, if any. */
export function nextDeadline(i: TodoItem): number | undefined {
  if (i.status !== 'open') return undefined;
  const at: number[] = [];
  if (i.showAt && !i.shownAt) at.push(Date.parse(i.showAt));
  const due = effectiveDueMs(i);
  if (due === undefined) return at.length ? Math.min(...at) : undefined;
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
    if (todoActive(a) !== todoActive(b)) return todoActive(a) ? -1 : 1;
    if (todoActive(a)) return dueKey(a).localeCompare(dueKey(b)) || a.createdAt.localeCompare(b.createdAt);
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
   * Run an item's hook, or its proof's `verify`: `code` with `input`, as the character, without
   * a model turn. Resolves whether it ran cleanly and what it returned; never needed to throw.
   * `deviceId`: the device the user acted on (verify gathers its proof there). Unset: hooks are
   * stored but never run, and a proof item cannot be ticked.
   */
  runHook?(characterRef: string, code: string, input: Json, info: { itemId: string; hook: TodoHook | 'verify'; deviceId?: string }): Promise<{ ok: boolean; error?: string; value?: Json }>;
  /**
   * Whether a character can run now: false while its pack is disabled. Its list then sits out the
   * deadline clock (nothing goes overdue or fails until the pack is back, then it catches up), is
   * left out of `all()` (the phones and tray counts) and cannot be ticked by the user. Default: always.
   */
  active?(characterRef: string): boolean;
  logger: { warn(message: string, ...rest: unknown[]): void };
  now?: () => number;
  /** How long a proof's verify may take; {@link TODO_VERIFY_TIMEOUT_MS} by default (tests shorten it). */
  verifyTimeoutMs?: number;
}

/** A running check of one tick of an item. */
function checkKey(ref: string, item: TodoItem): string {
  return `${ref}\u0000${item.id}\u0000${item.checking?.since ?? ''}`;
}

export interface TodoActOptions {
  by: TodoActor;
  device?: string;
  /** The id of the device it was done on (a proof's verify gathers it there). */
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
  /** Proof checks running now, by `checkKey`. */
  private readonly checks = new Set<string>();

  constructor(private readonly deps: TodoStoreDeps) {}

  private isActive(ref: string): boolean {
    return this.deps.active?.(ref) ?? true;
  }

  /** Start the clock that fires `overdue` and closes items `failAfterMs` past due. */
  async start(): Promise<void> {
    this.started = true;
    await this.reopenStaleChecks();
    await this.checkDeadlines();
  }

  /** Checks that were running when the host stopped never answer: those items go back to open. */
  private reopenStaleChecks(): Promise<void> {
    return this.serial(async () => {
      await this.scan();
      for (const file of [...this.files.values()]) {
        let changed = false;
        for (const item of file.items) {
          if (item.status !== 'checking' || this.checks.has(checkKey(file.characterRef, item))) continue;
          this.failCheck(item, TODO_CHECK_UNDECIDED);
          changed = true;
        }
        if (changed) await this.save(file);
      }
    });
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
      if (!this.isActive(f.characterRef)) continue;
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
        if (!this.isActive(file.characterRef)) continue;
        let changed = false;
        for (const item of file.items) {
          if (item.status !== 'open') continue;
          if (item.showAt && !item.shownAt && now >= Date.parse(item.showAt)) {
            item.shownAt = new Date(now).toISOString();
            changed = true;
            const ref = file.characterRef;
            const itemId = item.id;
            fire.push(() => this.emit('todo-shown', { characterRef: ref, id: itemId }));
          }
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
      if (parsed && parsed.characterRef === ref && Array.isArray(parsed.items)) file = { characterRef: ref, items: parsed.items.filter((i) => i && typeof i.id === 'string' && typeof i.title === 'string').map(migrate) };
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
    const open = file.items.filter(todoActive);
    const closed = sortItems(file.items.filter((i) => !todoActive(i))).slice(0, TODO_CLOSED_KEEP);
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
  /**
   * One character's list as the user sees it (the app, the phone): items not shown yet (`showAt`)
   * are left out unless `hidden` (the pack's own `list()`).
   */
  async list(ref: string, opts: { open?: boolean; hidden?: boolean } = {}): Promise<TodoList> {
    const file = await this.load(ref);
    const now = this.now();
    const items = sortItems(file.items).filter((i) => (!opts.open || todoActive(i)) && (opts.hidden || !hiddenAt(i, now)));
    return { characterRef: ref, items: items.map(publicItem) };
  }

  /** Every character with a list (open or closed items), as the user sees them. */
  async all(): Promise<TodoList[]> {
    await this.scan();
    const now = this.now();
    return [...this.files.values()]
      .filter((f) => this.isActive(f.characterRef))
      .map((f) => ({ characterRef: f.characterRef, items: sortItems(f.items.filter((i) => !hiddenAt(i, now))).map(publicItem) }))
      .filter((l) => l.items.length > 0);
  }

  /** How many open items a character has (the tray count); hidden ones do not count. */
  async openCount(ref: string): Promise<number> {
    const now = this.now();
    return (await this.load(ref)).items.filter((i) => todoActive(i) && !hiddenAt(i, now)).length;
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
        const before = { due: existing.due, showAt: existing.showAt };
        Object.assign(existing, fields, { updatedAt: now });
        settleTimes(existing, before, this.now());
        clean(existing);
        await this.save(file);
        return { id: itemId, created: false };
      }
      if (file.items.filter(todoActive).length >= TODO_OPEN_MAX) {
        throw new RpError('INVALID_ARGUMENT', `at most ${TODO_OPEN_MAX} open to-do items per character; complete or remove some first`);
      }
      const item: TodoItem = { locked: false, ...fields, id: itemId, title: fields.title!, status: 'open', createdAt: now, updatedAt: now, snoozedTimes: 0 };
      settleTimes(item, { due: undefined, showAt: undefined }, this.now());
      clean(item);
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
      const before = { due: item.due, showAt: item.showAt };
      Object.assign(item, fields, { updatedAt: this.iso() });
      // `due` follows a moved `showAt`; a new due time is overdue again once it passes.
      settleTimes(item, before, this.now());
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
      if (!todoActive(item)) return { failed: false };
      delete item.checking;
      this.closeFailed(item, this.now());
      await this.save(file);
      this.fireHook(ref, { ...item }, 'failed', { by: 'character', reason: why });
      return { failed: true };
    });
  }

  /**
   * The character ticks an item itself (no event: it already knows). With `asUser` it ticks it for
   * the user (the pack's own buttons): exactly a tap in the app, with `by: 'pack'`: a counted item
   * counts one, `todo-done` and the done hook fire, and a proof item is checked first (`checking`).
   */
  complete(ref: string, itemId: unknown, opts?: unknown): Promise<{ completed: boolean; checking?: boolean; progress?: { done: number; of: number } }> {
    const o = opts === undefined || opts === null ? {} : obj(opts, 'opts');
    if (o['asUser'] === true) {
      const iid = id(itemId, 'id');
      return this.serial(async () => {
        const item = await this.actNow(ref, iid, 'done', { by: 'pack' });
        return { completed: item.status === 'done', ...(item.status === 'checking' ? { checking: true } : {}), ...(item.progress ? { progress: { ...item.progress } } : {}) };
      });
    }
    return this.serial(async () => {
      const iid = id(itemId, 'id');
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === iid);
      if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
      if (!todoActive(item)) return { completed: false };
      delete item.checking;
      const now = this.iso();
      Object.assign(item, { status: 'done', closedAt: now, closedBy: 'character', updatedAt: now });
      delete item.snoozedUntil;
      await this.save(file);
      return { completed: true };
    });
  }

  /**
   * The character closes an item as declined. With `asUser` it is the user's "can't do it" (the
   * pack's own buttons): `todo-declined` and the declined hook fire, with `by: 'pack'`.
   */
  decline(ref: string, itemId: unknown, opts?: unknown): Promise<{ declined: boolean }> {
    const o = opts === undefined || opts === null ? {} : obj(opts, 'opts');
    const iid = id(itemId, 'id');
    return this.serial(async () => {
      if (o['asUser'] === true) {
        const file = await this.load(ref);
        const item = file.items.find((i) => i.id === iid);
        if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
        if (!todoActive(item)) return { declined: false };
        await this.actNow(ref, iid, 'decline', { by: 'pack' });
        return { declined: true };
      }
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === iid);
      if (!item) throw new RpError('NOT_FOUND', `No to-do item "${iid}"`);
      if (!todoActive(item)) return { declined: false };
      delete item.checking;
      const now = this.iso();
      Object.assign(item, { status: 'declined', closedAt: now, closedBy: 'character', updatedAt: now });
      delete item.snoozedUntil;
      await this.save(file);
      return { declined: true };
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
   * character. Throws when the action is not allowed (closed item, no snoozes left, being checked, …).
   * Ticking a proof item starts its check (`checking`); the tick counts once `verify` passes.
   */
  act(ref: string, itemId: string, action: TodoUserAction, opts: TodoActOptions): Promise<TodoItem> {
    return this.serial(() => this.actNow(ref, itemId, action, opts));
  }

  /** [act], on the serial chain already. */
  private async actNow(ref: string, itemId: string, action: TodoUserAction, opts: TodoActOptions): Promise<TodoItem> {
    {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      if (!item) throw new RpError('NOT_FOUND', 'That to-do item is gone');
      if (opts.by !== 'pack' && !this.isActive(ref)) throw new RpError('NOT_FOUND', 'That character is switched off (its pack is disabled)');
      // The user cannot act on what they cannot see yet; the pack may.
      if (opts.by !== 'pack' && hiddenAt(item, this.now())) throw new RpError('NOT_FOUND', 'That to-do item is not shown yet');
      const base = { characterRef: ref, id: item.id, by: opts.by, ...(opts.device ? { device: opts.device } : {}) };
      const now = this.now();
      if (action === 'open') {
        this.emit('todo-opened', base);
        this.fireHook(ref, item, 'opened', { by: opts.by, device: opts.device });
        return publicItem(item);
      }
      if (item.status === 'checking') throw new RpError('INVALID_ARGUMENT', 'That item is being checked');
      if (item.status !== 'open') throw new RpError('INVALID_ARGUMENT', 'That item is already closed');
      switch (action) {
        case 'done': {
          if (item.proof) {
            if (!item.proof.verify || !this.deps.runHook) throw new RpError('CAPABILITY_FAILED', 'This item’s proof cannot be checked here');
            await this.startCheck(file, item, opts);
            return publicItem(item);
          }
          return this.tickDone(file, item, opts);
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
    }
  }

  /** A tick that counts (a plain item, or a proof item whose verify passed). On the serial chain. */
  private async tickDone(file: TodoFile, item: TodoItem, opts: TodoActOptions): Promise<TodoItem> {
    const ref = file.characterRef;
    const base = { characterRef: ref, id: item.id, by: opts.by, ...(opts.device ? { device: opts.device } : {}) };
    const now = this.now();
    delete item.checkFailed;
    // A counted item: every tick but the last counts one and keeps it open.
    const counted = item.progress;
    if (counted && counted.done + 1 < counted.of) {
      counted.done += 1;
      item.updatedAt = new Date(now).toISOString();
      await this.save(file);
      this.emit('todo-done', { ...base, progress: { done: counted.done, of: counted.of } });
      return publicItem(item);
    }
    if (counted) counted.done = counted.of;
    const progress: Record<string, Json> = counted ? { progress: { done: counted.of, of: counted.of } } : {};
    const at = new Date(now).toISOString();
    Object.assign(item, { status: 'done', closedAt: at, closedBy: opts.by, updatedAt: at });
    delete item.snoozedUntil;
    await this.save(file);
    this.emit('todo-done', { ...base, ...progress });
    this.fireHook(ref, item, 'done', { by: opts.by, device: opts.device });
    return publicItem(item);
  }

  /** The user deletes an item. Locked items cannot be deleted. Raises no event. */
  userRemove(ref: string, itemId: string): Promise<void> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      if (!item) return;
      if (item.locked && todoActive(item)) throw new RpError('PERMISSION_DENIED', 'This item is locked: tick it, snooze it or say you can’t do it');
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
   * A proof item was ticked: it waits in `checking` while its `verify` runs (off the serial chain,
   * on the device it was ticked on). The verdict settles it in {@link settleCheck}.
   */
  private async startCheck(file: TodoFile, item: TodoItem, opts: TodoActOptions): Promise<void> {
    const ref = file.characterRef;
    const since = new Date(this.now()).toISOString();
    item.status = 'checking';
    item.checking = { by: opts.by, ...(opts.device ? { device: opts.device } : {}), ...(opts.deviceId ? { deviceId: opts.deviceId } : {}), since };
    delete item.checkFailed;
    item.updatedAt = since;
    await this.save(file);
    const key = checkKey(ref, item);
    this.checks.add(key);
    const verify = item.proof!.verify!;
    const run = this.deps.runHook!;
    const base = verify.input && typeof verify.input === 'object' && !Array.isArray(verify.input) ? (verify.input as Record<string, Json>) : {};
    const { hookRuns: _runs, ...summary } = publicItem(item);
    const input: Record<string, Json> = { ...base, item: summary as unknown as Json, event: 'verify', by: opts.by };
    if (opts.device) input['device'] = opts.device;
    const timeoutMs = this.deps.verifyTimeoutMs ?? TODO_VERIFY_TIMEOUT_MS;
    const task = (async () => {
      let result: { ok: boolean; error?: string; value?: Json };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          run(ref, verify.code, input, { itemId: item.id, hook: 'verify', ...(opts.deviceId ? { deviceId: opts.deviceId } : {}) }),
          new Promise<{ ok: false; error: string }>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false, error: `no answer in ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
          }),
        ]);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        if (timer) clearTimeout(timer);
      }
      await this.settleCheck(ref, item.id, since, opts, result).catch((err: unknown) => this.deps.logger.warn(`[todo] could not settle the check of ${item.id}`, err));
      this.checks.delete(key);
    })();
    this.running.add(task);
    void task.finally(() => this.running.delete(task));
  }

  /** A proof's verify answered (or failed to): pass ticks the item, anything else reopens it. */
  private settleCheck(ref: string, itemId: string, since: string, opts: TodoActOptions, result: { ok: boolean; error?: string; value?: Json }): Promise<void> {
    return this.serial(async () => {
      const file = await this.load(ref);
      const item = file.items.find((i) => i.id === itemId);
      // Gone, closed meanwhile, or a newer check: this verdict is stale.
      if (!item || item.status !== 'checking' || item.checking?.since !== since) return;
      if (!result.ok) this.deps.logger.warn(`[todo] the proof check of ${ref} ${itemId} failed: ${result.error ?? 'unknown error'}`);
      const verdict = result.ok ? parseVerdict(result.value) : { pass: false as const, why: TODO_CHECK_UNDECIDED };
      const entry: TodoHookRun = { hook: 'verify', at: new Date(this.now()).toISOString(), ok: result.ok };
      if (!result.ok) entry.error = (result.error ?? 'failed').slice(0, TODO_HOOK_ERROR_MAX);
      item.hookRuns = [...(item.hookRuns ?? []), entry].slice(-TODO_HOOK_RUNS_KEEP);
      item.status = 'open';
      delete item.checking;
      if (!verdict.pass) {
        this.failCheck(item, verdict.why);
        await this.save(file);
        return;
      }
      await this.tickDone(file, item, opts);
    });
  }

  /** Back to open after a check that did not pass, saying why. */
  private failCheck(item: TodoItem, why: string): void {
    const at = new Date(this.now()).toISOString();
    item.status = 'open';
    delete item.checking;
    item.checkFailed = { why, at };
    item.updatedAt = at;
  }

  private emit(name: 'todo-done' | 'todo-snoozed' | 'todo-declined' | 'todo-opened' | 'todo-shown', data: Record<string, Json>): void {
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
        return this.store.complete(ref, args[0], args[1]);
      case 'decline':
        return this.store.decline(ref, args[0], args[1]);
      case 'fail':
        return this.store.fail(ref, args[0], args[1]);
      case 'remove':
        return this.store.remove(ref, args[0]);
      case 'list': {
        const opts = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? (args[0] as Record<string, Json>) : {};
        return (await this.store.list(ref, { open: opts['open'] === true, hidden: true })).items as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.todo.${method}`);
    }
  }
}
