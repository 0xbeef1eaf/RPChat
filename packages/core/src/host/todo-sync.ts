/**
 * The to-do lists on the phone (docs/spec/companion.md §7.1), through the companion's `todo`
 * ability. No new frames: the desktop calls the phone, and the phone's ticks come back as the
 * reliable `todo-action` event.
 *
 * - `todo.retain { characterRefs }`: drop every list not named (sent first on each connection).
 * - `todo.sync { characterRef, items }`: replace one character's list.
 * - `todo.upsert { characterRef, items }`: add or replace items (the rest of a list too big for one frame).
 * - `todo.remove { characterRef, ids }`: drop items.
 *
 * The phone gets open items only, in a small wire shape. A list is sent whole whenever it
 * changes, and every list when a phone connects. An offline phone is skipped, never queued: it
 * gets everything on its next connection.
 */
import type { TodoItem, TodoList } from '@rp/shared';
import { todoActive } from '@rp/shared';

export const TODO_ABILITY = 'todo';
/** Stay well under the frame limit (64 KiB) for one call's JSON. */
export const TODO_CALL_BUDGET = 40_000;
const WIRE_NOTES_MAX = 1000;

/** One item as the phone gets it. */
export interface WireTodoItem {
  id: string;
  title: string;
  discreetTitle?: string;
  notes?: string;
  due?: string;
  steps?: TodoItem['steps'];
  /** A proof item: ticking it runs its check (the label says what it wants). */
  proof?: { label?: string };
  /** Its check is running: not tickable until it settles. */
  checking?: boolean;
  /** Why its last check did not pass (it is open again). */
  checkFailed?: string;
  locked: boolean;
  snooze?: TodoItem['snooze'];
  snoozedTimes: number;
  snoozedUntil?: string;
  /** A counted item, to a phone offering [TODO_PROGRESS_ABILITY]; older ones get it in the title. */
  progress?: { done: number; of: number };
}

/** The phone shows a counted item's "3 / 10" and counts a tick (`hello` marker). */
export const TODO_PROGRESS_ABILITY = 'todo-progress';

export function wireItem(i: TodoItem, opts: { progress?: boolean } = {}): WireTodoItem {
  const counted = i.progress;
  const title = counted && !opts.progress ? `${i.title} (${counted.done} / ${counted.of})` : i.title;
  const w: WireTodoItem = { id: i.id, title, locked: i.locked, snoozedTimes: i.snoozedTimes };
  if (i.proof) w.proof = i.proof.label ? { label: i.proof.label } : {};
  if (i.status === 'checking') w.checking = true;
  if (i.checkFailed) w.checkFailed = i.checkFailed.why;
  if (counted && opts.progress) w.progress = { done: counted.done, of: counted.of };
  if (i.discreetTitle) w.discreetTitle = counted && !opts.progress ? `${i.discreetTitle} (${counted.done} / ${counted.of})` : i.discreetTitle;
  if (i.notes) w.notes = i.notes.length > WIRE_NOTES_MAX ? `${i.notes.slice(0, WIRE_NOTES_MAX - 1)}…` : i.notes;
  if (i.due) w.due = i.due;
  if (i.steps?.length) w.steps = i.steps;
  if (i.snooze) w.snooze = i.snooze;
  if (i.snoozedUntil) w.snoozedUntil = i.snoozedUntil;
  return w;
}

/** Pure: a list's open items in calls that each fit the budget: one `sync`, then `upsert`s. */
export function syncCalls(list: TodoList, budget = TODO_CALL_BUDGET, opts: { progress?: boolean } = {}): Array<{ method: 'sync' | 'upsert'; args: { characterRef: string; items: WireTodoItem[] } }> {
  const items = list.items.filter(todoActive).map((i) => wireItem(i, opts));
  const calls: Array<{ method: 'sync' | 'upsert'; args: { characterRef: string; items: WireTodoItem[] } }> = [];
  let batch: WireTodoItem[] = [];
  let size = 0;
  const flush = (): void => {
    calls.push({ method: calls.length === 0 ? 'sync' : 'upsert', args: { characterRef: list.characterRef, items: batch } });
    batch = [];
    size = 0;
  };
  for (const item of items) {
    const n = JSON.stringify(item).length + 1;
    if (batch.length > 0 && size + n > budget) flush();
    batch.push(item);
    size += n;
  }
  if (batch.length > 0 || calls.length === 0) flush();
  return calls;
}

export interface TodoPhoneSyncDeps {
  lists(): Promise<TodoList[]>;
  list(characterRef: string): Promise<TodoList>;
  gateway: {
    liveDevices(ability: string): string[];
    call(device: string, ability: string, method: string, args: Record<string, unknown>): Promise<unknown>;
  };
  logger: { debug(message: string, ...rest: unknown[]): void };
}

export class TodoPhoneSync {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: TodoPhoneSyncDeps) {}

  /** One at a time, so a list's calls never interleave with another sync of it. */
  private serial(f: () => Promise<void>): Promise<void> {
    const run = this.chain.then(f, f).catch((err: unknown) => this.deps.logger.debug('[todo] phone sync failed', err));
    this.chain = run;
    return run;
  }

  /** A phone connected: send it every list (and drop the lists it has that are gone). */
  deviceReady(deviceId: string): Promise<void> {
    return this.serial(async () => {
      if (!this.deps.gateway.liveDevices(TODO_ABILITY).includes(deviceId)) return;
      const lists = (await this.deps.lists()).filter((l) => l.items.some(todoActive));
      await this.deps.gateway.call(deviceId, TODO_ABILITY, 'retain', { characterRefs: lists.map((l) => l.characterRef) });
      for (const list of lists) await this.send(deviceId, list);
    });
  }

  /** Which lists exist changed without any list changing (a pack disabled or enabled): every phone starts over. */
  resyncAll(): Promise<void> {
    return Promise.all(this.deps.gateway.liveDevices(TODO_ABILITY).map((d) => this.deviceReady(d))).then(() => undefined);
  }

  /** A character's list changed: send it to every connected phone. */
  listChanged(characterRef: string): Promise<void> {
    return this.serial(async () => {
      const devices = this.deps.gateway.liveDevices(TODO_ABILITY);
      if (devices.length === 0) return;
      const list = await this.deps.list(characterRef);
      for (const d of devices) await this.send(d, list).catch((err: unknown) => this.deps.logger.debug(`[todo] could not sync ${characterRef} to ${d}`, err));
    });
  }

  private async send(deviceId: string, list: TodoList): Promise<void> {
    const progress = this.deps.gateway.liveDevices(TODO_PROGRESS_ABILITY).includes(deviceId);
    for (const c of syncCalls(list, TODO_CALL_BUDGET, { progress })) await this.deps.gateway.call(deviceId, TODO_ABILITY, c.method, c.args);
  }
}
