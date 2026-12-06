import type { CapabilityModuleSpec } from '@rp/shared';

export const todoModule: CapabilityModuleSpec = {
  id: 'todo',
  version: '1.0.0',
  title: 'To-do',
  summary: "Keep a to-do list for the user that the app shows under your name, counts in the tray and syncs to their phone.",
  permission: 'pack',
  apiTypeName: 'TodoApi',
  typings: `/** One exercise or sub-step of a to-do item (a workout: "Hip thrust", 4 sets of 10, 60 s rest). */
interface TodoStep {
  /** Defaults to "s1", "s2", … by position. */
  id: string;
  title: string;
  sets?: number;
  reps?: number;
  /** Rest between sets in seconds; the phone's set timer counts it down. */
  restSec?: number;
}

/** One item of your to-do list, as list() returns it. Times are ISO-8601. */
interface TodoItem {
  id: string;
  title: string;
  notes?: string;
  due?: string;
  steps?: TodoStep[];
  /** What ticking it needs: "webcam" (a desktop webcam photo, taken on tick), "photo" (the phone camera), or "none". */
  proof: 'photo' | 'webcam' | 'none';
  /** The user cannot delete it, only tick it, snooze it (if allowed) or say they can't do it. */
  locked: boolean;
  /** Shown instead of the title on the phone and its reminders. */
  discreetTitle?: string;
  snooze?: { maxTimes: number; minutes: number };
  status: 'open' | 'done' | 'declined';
  createdAt: string;
  updatedAt: string;
  snoozedTimes: number;
  snoozedUntil?: string;
  closedAt?: string;
  closedBy?: 'desktop' | 'phone' | 'character';
  /** The proof photo in your home folder (pass it to sdk.vision.look or sdk.media.show). */
  proofAsset?: { source: 'home'; path: string };
  /** Ticked without the photo it asked for (the phone cannot take it yet). */
  proofPending?: boolean;
}

/**
 * Your to-do list for the user. The app shows it under your name (title, due, steps, proof) and
 * counts open items in the tray ("Velvet: 3 to do"); a paired phone shows it too, with a set timer
 * for steps. The user ticks, snoozes or declines items there and you get todo-done, todo-snoozed,
 * todo-declined or todo-opened. No model turn runs for them: handle them in an event handler.
 */
interface TodoApi {
  /**
   * Add an item. Pass your own id to find it again; adding the same id again updates that item.
   * At most 200 open items. due is an ISO date-time or epoch ms. snooze lets the user push it back
   * up to maxTimes times by minutes each; without it they cannot snooze.
   * @example await sdk.todo.add({ id: "water", title: "Drink a glass of water", due: Date.now() + 3600_000, snooze: { maxTimes: 2, minutes: 15 } });
   * @example await sdk.todo.add({ id: "legs-mon", title: "Leg day", discreetTitle: "Workout", proof: "photo", locked: true,
   *   steps: [{ title: "Hip thrust", sets: 4, reps: 10, restSec: 60 }, { title: "RDL", sets: 4, reps: 10, restSec: 60 }] });
   */
  add(item: {
    id?: string; title: string; notes?: string; due?: string | number;
    steps?: Array<{ id?: string; title: string; sets?: number; reps?: number; restSec?: number }>;
    proof?: 'photo' | 'webcam' | 'none'; locked?: boolean; discreetTitle?: string;
    snooze?: { maxTimes: number; minutes: number };
  }): Promise<{ id: string; created: boolean }>;
  /** Change some fields of an item (null or undefined clears an optional one). A new snooze rule resets the count. */
  update(id: string, patch: {
    title?: string; notes?: string | null; due?: string | number | null;
    steps?: Array<{ id?: string; title: string; sets?: number; reps?: number; restSec?: number }> | null;
    proof?: 'photo' | 'webcam' | 'none'; locked?: boolean; discreetTitle?: string | null;
    snooze?: { maxTimes: number; minutes: number } | null;
  }): Promise<TodoItem>;
  /** Tick an item yourself. No event is raised. completed is false when it was already closed. */
  complete(id: string): Promise<{ completed: boolean }>;
  /** Delete an item, locked or not. */
  remove(id: string): Promise<{ removed: boolean }>;
  /** Your items: open ones first (soonest due first), then up to 100 recently closed. open: true for open ones only. */
  list(opts?: { open?: boolean }): Promise<TodoItem[]>;
}`,
  docs: `A to-do list the host keeps for you and shows natively: under your name in the app, as a count in the tray, and on the user's phone (the companion app) with a set timer for workouts.

- \`add({ id?, title, notes?, due?, steps?, proof?, locked?, discreetTitle?, snooze? })\`, \`update(id, patch)\`, \`complete(id)\`, \`remove(id)\` and \`list({ open? })\`.
- Use your own ids ("legs-mon"), so adding again on the next run updates instead of duplicating.
- \`locked\`: the user cannot delete it. \`snooze: { maxTimes, minutes }\`: how often, and how long, they may push it back.
- \`discreetTitle\` ("Workout") is what the phone shows and what its reminders say.
- \`proof: "webcam"\` takes a desktop webcam photo when the user ticks it; the event's \`proof\` is the photo. \`proof: "photo"\` is for the phone camera, which is not built yet: the item is ticked without it and the event has \`proofPending: true\`.
- Events, only to you, with no model turn: \`todo-done\` \`{ id, by, device?, proof?, proofPending? }\`, \`todo-snoozed\` \`{ id, by, device?, until, times }\`, \`todo-declined\` \`{ id, by, device? }\` ("can't do it") and \`todo-opened\` \`{ id, by, device? }\`. \`by\` is \`'desktop'\` or \`'phone'\`. Subscribe with \`sdk.events.on\` or handle them in \`onEvent\`.
- The list is cleared when the user resets you or uninstalls your pack.

\`\`\`ts
await sdk.todo.add({ id: "stretch", title: "Stretch for 10 minutes", discreetTitle: "Stretch", due: Date.now() + 2 * 3600_000 });
const open = await sdk.todo.list({ open: true });
return { open: open.length };
\`\`\``,
  methods: {
    add: { description: 'Add an item to your to-do list for the user.' },
    update: { description: 'Change an item of your to-do list.' },
    complete: { description: 'Tick an item of your to-do list yourself.' },
    remove: { description: 'Delete an item from your to-do list.' },
    list: { description: 'List your to-do items.' },
  },
};
