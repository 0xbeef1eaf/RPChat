import type { CapabilityModuleSpec } from '@rp/shared';

export const todoModule: CapabilityModuleSpec = {
  id: 'todo',
  version: '1.3.0',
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
  /** It has a proof: a tick only counts once its verify passes (verify itself is not shown). */
  proof?: { label?: string };
  /** The user cannot delete it, only tick it, snooze it (if allowed) or say they can't do it. */
  locked: boolean;
  /** Shown instead of the title on the phone and its reminders. */
  discreetTitle?: string;
  snooze?: { maxTimes: number; minutes: number };
  /** checking: ticked, its proof's verify is running. failed: closed by fail(id), or failAfterMs past due while still open. */
  status: 'open' | 'checking' | 'done' | 'declined' | 'failed';
  /** While checking: who ticked it, on which device, since when. */
  checking?: { by: 'desktop' | 'phone' | 'pack'; device?: string; since: string };
  /** Its last check did not pass (it is open again): verify's why, or "couldn’t check — try again". */
  checkFailed?: { why: string; at: string };
  createdAt: string;
  updatedAt: string;
  snoozedTimes: number;
  snoozedUntil?: string;
  closedAt?: string;
  /** pack: you closed it for the user (complete/decline with asUser). */
  closedBy?: 'desktop' | 'phone' | 'character' | 'pack';
  /** The names of its hooks (their code is not shown). */
  hooks?: TodoHookName[];
  failAfterMs?: number;
  /** When its overdue hook ran. */
  overdueAt?: string;
  /** The last 5 hook and verify runs, newest last: check error when one seems not to work. */
  hookRuns?: Array<{ hook: TodoHookName | 'verify'; at: string; ok: boolean; error?: string }>;
  /** Your own data for it (never shown to the user or sent to the phone). */
  data?: Json;
  /** Hidden until then: not shown, counted or reminded anywhere; 'todo-shown' { id } when it appears. */
  showAt?: string;
  shownAt?: string;
  dueAfterShowMs?: number;
  /** A counted item, shown as "3 / 10": each tick counts one, the last closes it. */
  progress?: { done: number; of: number };
}

/**
 * Fields add() and update() share. data: your own JSON (at most 8 KB). showAt: hidden until then
 * (ISO or epoch ms; move it with update); nothing is due before it. dueAfterShowMs: due is showAt plus
 * this, and moves with it. progress: { of, done? } counts ticks: each tick (or complete asUser) counts
 * one and raises todo-done with progress; only the last closes it and runs the done hook.
 */
interface TodoServerFields {
  data?: Json | null;
  showAt?: string | number | null;
  dueAfterShowMs?: number | null;
  progress?: { done?: number; of: number } | null;
}

type TodoHookName = 'done' | 'snoozed' | 'overdue' | 'declined' | 'failed' | 'opened';

/**
 * A hook: a function taking input, as for sdk.timers.runLater (nothing around it is in scope), or
 * { handler, input } to pass data. It runs on the server with your permissions, no model turn, and
 * gets { ...input, item, event, by, device?, until?, times?, reason? }.
 */
type TodoHook = Handler | { handler: Handler; input?: Record<string, Json> };

/**
 * A tick's proof. verify (a handler, or { handler, input }) is the only thing that decides it: it
 * runs on the server when the user ticks, gets { ...input, item, event: 'verify', by, device? }, and
 * gathers the proof itself with the usual SDK calls; camera, recorder and phone calls go to the
 * device the item was ticked on unless you name one (sdk.camera.capture, sdk.voice.record,
 * sdk.phone.health, …). Return true or { pass: true } to count the tick; false or { pass: false, why }
 * reopens it with why. A throw, any other value or no answer in 10 minutes reopens it with
 * "couldn’t check — try again". label says what it wants ("a photo of the plate").
 */
interface TodoProof {
  label?: string;
  verify: TodoHook;
}

/**
 * done: the user ticked it (a proof item: once verify passed). snoozed: until, times.
 * overdue: once when due (pushed back by a snooze) passes unticked; by 'clock'. declined: "can't do it".
 * failed: fail(id, reason?) (by 'character') or failAfterMs past due (by 'clock', reason 'timeout').
 * opened: each time the user opens it.
 */
type TodoHooks = Partial<Record<TodoHookName, TodoHook>>;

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
   * @example await sdk.todo.add({ id: "legs-mon", title: "Leg day", discreetTitle: "Workout", locked: true,
   *   steps: [{ title: "Hip thrust", sets: 4, reps: 10, restSec: 60 }, { title: "RDL", sets: 4, reps: 10, restSec: 60 }],
   *   proof: { label: "a workout in Health Connect", verify: async () => {
   *     const h = await sdk.phone.health({ since: Date.now() - 3 * 3600_000, kinds: ["workouts"] });
   *     return h.workouts?.length ? true : { pass: false, why: "no workout logged in the last 3 hours" };
   *   } } });
   */
  add(item: {
    id?: string; title: string; notes?: string; due?: string | number;
    steps?: Array<{ id?: string; title: string; sets?: number; reps?: number; restSec?: number }>;
    proof?: TodoProof; locked?: boolean; discreetTitle?: string;
    snooze?: { maxTimes: number; minutes: number };
    /** Close it as failed this long after it falls due (0..30 days), if still open. */
    failAfterMs?: number;
    on?: TodoHooks;
  } & TodoServerFields): Promise<{ id: string; created: boolean }>;
  /**
   * Change some fields of an item (null or undefined clears an optional one). A new snooze rule resets the count.
   * on is merged into its hooks: a null hook removes that one, on: null removes them all.
   */
  update(id: string, patch: {
    title?: string; notes?: string | null; due?: string | number | null;
    steps?: Array<{ id?: string; title: string; sets?: number; reps?: number; restSec?: number }> | null;
    proof?: TodoProof | null; locked?: boolean; discreetTitle?: string | null;
    snooze?: { maxTimes: number; minutes: number } | null;
    failAfterMs?: number | null;
    on?: { [K in TodoHookName]?: TodoHook | null } | null;
  } & TodoServerFields): Promise<TodoItem>;
  /**
   * Tick an item yourself: no event is raised, no proof checked. completed is false when it was already closed.
   * asUser: tick it for the user (your own buttons): exactly a tap in the app, with by 'pack':
   * todo-done and the done hook fire, a counted item counts one (completed false, progress), and a
   * proof item starts its check (checking: true) and counts only if verify passes.
   */
  complete(id: string, opts?: { asUser?: boolean }): Promise<{ completed: boolean; checking?: boolean; progress?: { done: number; of: number } }>;
  /** Close it as declined yourself (no event); asUser: the user's "can't do it", with todo-declined and the hook (by 'pack'). */
  decline(id: string, opts?: { asUser?: boolean }): Promise<{ declined: boolean }>;
  /** Close an open item as failed; its failed hook runs. failed is false when it was already closed. */
  fail(id: string, reason?: string): Promise<{ failed: boolean }>;
  /** Delete an item, locked or not. */
  remove(id: string): Promise<{ removed: boolean }>;
  /** Your items, hidden ones too: open first (soonest due first), then up to 100 recently closed. open: true for open ones only. */
  list(opts?: { open?: boolean }): Promise<TodoItem[]>;
}`,
  docs: `A to-do list the host keeps for you and shows natively: under your name in the app, as a count in the tray, and on the user's phone (the companion app) with a set timer for workouts.

- \`add({ id?, title, notes?, due?, steps?, proof?, locked?, discreetTitle?, snooze? })\`, \`update(id, patch)\`, \`complete(id)\`, \`remove(id)\` and \`list({ open? })\`.
- Use your own ids ("legs-mon"), so adding again on the next run updates instead of duplicating.
- \`locked\`: the user cannot delete it. \`snooze: { maxTimes, minutes }\`: how often, and how long, they may push it back.
- \`discreetTitle\` ("Workout") is what the phone shows and what its reminders say.
- \`proof: { label?, verify }\`: a tick counts only when \`verify\` passes. It runs on the server when the user ticks, with \`{ item, by, device? }\`, and gathers the proof itself through the SDK (camera, recorder, \`sdk.phone.health\`, …) on the device they ticked it on. Meanwhile the item is \`checking\`. Return \`true\` / \`{ pass: true }\`, or \`false\` / \`{ pass: false, why }\` to reopen it with \`checkFailed.why\`; a throw or 10 minutes without an answer reopens it too.
- Events, only to you, with no model turn: \`todo-done\` \`{ id, by, device?, progress? }\`, \`todo-snoozed\` \`{ id, by, device?, until, times }\`, \`todo-declined\` \`{ id, by, device? }\` ("can't do it") and \`todo-opened\` \`{ id, by, device? }\`. \`by\` is \`'desktop'\`, \`'phone'\` or \`'pack'\`. Subscribe with \`sdk.events.on\` or handle them in \`onEvent\`.
- Hooks: \`on: { done?, snoozed?, overdue?, declined?, failed?, opened? }\`, each a handler \`async (input) => { ... }\` (or \`{ handler, input }\`). They run on the server without a model turn, \`overdue\` and \`failAfterMs\` even while you are idle; the events still fire. \`hookRuns\` in \`list()\` shows their last runs and errors.
- Server-side fields: \`data\` (your own JSON, never shown), \`showAt\` (hidden until then, then \`todo-shown\`; \`dueAfterShowMs\` makes due follow it), \`progress: { of }\` (counted ticks, "3 / 10"). \`complete(id, { asUser })\` and \`decline(id, { asUser })\` close it for the user from your own buttons, as a tap would (\`by: 'pack'\`).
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
    fail: { description: 'Close an item of your to-do list as failed.' },
    decline: { description: 'Close an item of your to-do list as declined, yourself or for the user.' },
    remove: { description: 'Delete an item from your to-do list.' },
    list: { description: 'List your to-do items.' },
  },
};
