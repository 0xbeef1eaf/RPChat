/**
 * `sdk.todo`: a character's to-do list, stored by the host and shown natively in the app, in the
 * tray (a count) and on the phone companion (docs/spec/companion.md §7.1).
 */

import type { Json } from './ids.js';

/** What ticking an item needs first: a photo from the phone camera, the desktop webcam, or nothing. */
export type TodoProof = 'photo' | 'webcam' | 'none';

/** One exercise or sub-step of an item (a workout's "Hip thrust 4×10, 60 s rest"). */
export interface TodoStep {
  id: string;
  title: string;
  sets?: number;
  reps?: number;
  /** Rest between sets, in seconds (the phone's set timer counts it down). */
  restSec?: number;
}

/** The snoozes the character allows: up to `maxTimes`, each pushing the item back `minutes`. */
export interface TodoSnoozeRule {
  maxTimes: number;
  minutes: number;
}

/** `failed`: closed by the character's `sdk.todo.fail`, or `failAfterMs` past due while still open. */
export type TodoStatus = 'open' | 'done' | 'declined' | 'failed';

/** The moments an item's lifecycle hooks (`on`) run at. */
export type TodoHook = 'done' | 'snoozed' | 'overdue' | 'declined' | 'failed' | 'opened';

export const TODO_HOOKS: readonly TodoHook[] = ['done', 'snoozed', 'overdue', 'declined', 'failed', 'opened'];

/** One stored hook: an action body (a handler function arrives as one) and its `input`. */
export interface TodoHookCode {
  code: string;
  input?: Json;
}

/** One run of a hook, kept on the item (the last few) so the pack can see what failed. */
export interface TodoHookRun {
  hook: TodoHook;
  at: string;
  ok: boolean;
  error?: string;
}

/** One item as stored and as `list()` returns it. Times are ISO-8601 strings. */
export interface TodoItem {
  id: string;
  title: string;
  notes?: string;
  due?: string;
  steps?: TodoStep[];
  proof: TodoProof;
  /** The user cannot delete it; they can only tick, snooze (if allowed) or say they can't do it. */
  locked: boolean;
  /** Shown instead of the title wherever others might see it (the phone, its notifications). */
  discreetTitle?: string;
  snooze?: TodoSnoozeRule;
  status: TodoStatus;
  createdAt: string;
  updatedAt: string;
  /** How often the user has snoozed it so far. */
  snoozedTimes: number;
  /** While snoozed: when it comes back. */
  snoozedUntil?: string;
  /** When it was ticked or declined, and where. */
  closedAt?: string;
  closedBy?: 'desktop' | 'phone' | 'character' | 'pack';
  /** The proof photo, in the character's home folder (`source: 'home'`). */
  proofAsset?: { source: 'home'; path: string };
  /** Ticked without the proof it asked for (the phone has no camera support yet). */
  proofPending?: boolean;
  /**
   * Lifecycle hooks, run on the server without a model turn. Stored only: `list()` gives
   * `hooks` (their names) instead.
   */
  on?: Partial<Record<TodoHook, TodoHookCode>>;
  /** The pack's own data for the item: never shown to the user, never sent to the phone. */
  data?: Json;
  /** Hidden until then (not shown, counted or reminded anywhere); `todo-shown` when it appears. */
  showAt?: string;
  /** When it appeared (`showAt` passed). */
  shownAt?: string;
  /** `due` is `showAt` plus this (kept in step when `showAt` moves). */
  dueAfterShowMs?: number;
  /** A counted item ("3 / 10"): each tick counts one; the last one closes it. */
  progress?: { done: number; of: number };
  /** The names of the item's hooks, as `list()` shows them. */
  hooks?: TodoHook[];
  /** Closed as `failed` this long after it fell due (snoozes push it back) while still open. */
  failAfterMs?: number;
  /** When the `overdue` moment passed (it is marked once per due time). */
  overdueAt?: string;
  /** Internal: a `done` hook waiting for the proof photo, and who ticked it. */
  proofHookWaits?: { by: 'desktop' | 'phone' | 'pack'; device?: string };
  /** The last few hook runs, newest last. */
  hookRuns?: TodoHookRun[];
}

/** What the user can do with an item, in the app or on the phone. */
export type TodoUserAction = 'done' | 'snooze' | 'decline' | 'open';

/** One character's list, for the app's to-do panel and the tray. */
export interface TodoList {
  characterRef: string;
  items: TodoItem[];
}
