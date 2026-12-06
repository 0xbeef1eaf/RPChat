/**
 * `sdk.todo`: a character's to-do list, stored by the host and shown natively in the app, in the
 * tray (a count) and on the phone companion (docs/spec/companion.md §7.1).
 */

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

export type TodoStatus = 'open' | 'done' | 'declined';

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
  closedBy?: 'desktop' | 'phone' | 'character';
  /** The proof photo, in the character's home folder (`source: 'home'`). */
  proofAsset?: { source: 'home'; path: string };
  /** Ticked without the proof it asked for (the phone has no camera support yet). */
  proofPending?: boolean;
}

/** What the user can do with an item, in the app or on the phone. */
export type TodoUserAction = 'done' | 'snooze' | 'decline' | 'open';

/** One character's list, for the app's to-do panel and the tray. */
export interface TodoList {
  characterRef: string;
  items: TodoItem[];
}
