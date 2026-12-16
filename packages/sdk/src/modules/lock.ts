import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.lock`: the character as keyholder of a timed lock session on the user's paired phone (the
 * rpchat companion app, docs/spec/companion.md "Lock sessions"). The phone holds the session, the
 * combination and the wearer's hard limit; this module only asks it to change things.
 */
export const lockModule: CapabilityModuleSpec = {
  id: 'lock',
  version: '1.1.0',
  title: 'Lock',
  summary: "Be the keyholder of a timed lock session on the user's phone: propose a session, add or remove time, freeze the timer, hide it, allow a hygiene opening, link tasks with rewards and penalties, ask for a verification photo, and release.",
  permission: 'pack',
  apiTypeName: 'LockApi',
  typings: `/** Which paired phone: "phone" (the default: the one seen most recently) or a device id or name from sdk.presence.status().devices. */
type LockDevice = "phone" | string;

/**
 * Where a session is:
 * - "locked": running;
 * - "hygiene": opened for a while (allowHygiene), to be locked again by hygiene.relockBy;
 * - "waiting": the time is up but you asked to release it yourself (requireKeyholder); the phone
 *   releases it anyway at maxEndsAt;
 * - "unlockable": the wearer may open it now and see the combination, which ends the session.
 */
type LockState = "locked" | "hygiene" | "waiting" | "unlockable";

/** A lock session as its keyholder sees it. Times are ms since the epoch. */
interface LockSession {
  id: string;
  mine: true;
  /** The keyholder's character ref, or null for a session the wearer runs alone. */
  keyholder: string | null;
  state: LockState;
  startedAt: number;
  /** The initial duration set on the lock when it started (or updated via setInitialTime), ms. */
  initialDurationMs: number;
  /** When the time runs out (moves with addTime/removeTime, and while frozen). */
  endsAt: number;
  /** The wearer's hard limit: nothing can keep it locked past this. */
  maxEndsAt: number;
  frozen: boolean;
  frozenAt?: number;
  /** Whether the wearer's timer is hidden from them (you always see it). */
  hidden: boolean;
  /** Whether the session waits for your release() when the time is up. */
  requireKeyholder: boolean;
  /** A hygiene opening in progress. */
  hygiene?: { openedAt: number; relockBy: number };
  /** Until when the wearer may start the hygiene opening you allowed. */
  hygieneAllowedUntil?: number;
  /** To-do items linked with task(). */
  tasks: Array<{ todoId: string; penaltyMs: number; rewardMs: number }>;
  /** Time added and removed so far, ms. */
  addedMs: number;
  removedMs: number;
  /** The phone's name. */
  device?: string;
}

/** Another character's session: only that it exists and where it is. */
interface LockSessionOther {
  id: string;
  mine: false;
  state: LockState;
}

/** A verification photo (from sdk.lock.verify()): the same as sdk.phone.capture's result. */
interface LockCapture {
  /** The saved photo, under "companion/" in your home folder (source: 'home'). */
  asset: AssetRef;
  kind: "photo";
  /** When the shutter fired (ISO), as the phone signed it. */
  takenAt: string;
  location?: { lat: number; lon: number; accuracyM?: number };
  /** The phone's name. */
  device: string;
  verified: true;
}

interface LockSettings {
  /** Initial duration set for the lock in ms, if explicitly chosen (otherwise random between minMs and maxMs). */
  initialMs?: number;
  /** Target unlock date & time (epoch ms): when the lock starts, its duration is calculated as unlockAt - startedAt. */
  unlockAt?: number;
  /** Minimum session length in ms (a fixed length has minMs === maxMs). */
  minMs: number;
  /** Maximum session length in ms (the phone still clamps to the wearer's hard limit). */
  maxMs: number;
  /** Whether the remaining time is hidden from the wearer. */
  hidden: boolean;
  /** Whether the lock waits for a keyholder release() once the timer runs out. */
  requireKeyholder: boolean;
}

interface LockStatus {
  /** Whether a combination lock is set up in the phone app. */
  ready: boolean;
  /** The lock: its name and how many digits its combination has (3..8). */
  lock?: { name: string; digits: number };
  /** The session, or null when there is none. */
  session: LockSession | LockSessionOther | null;
  /** A proposal waiting for the wearer's answer. */
  proposal?: { id: string; characterRef: string; mine: boolean };
  /** Settings you configured for the lock (min/max time, hidden, wait for keyholder), if any. */
  settings?: LockSettings;
  device?: string;
}

/**
 * Keyholding on the user's phone (the rpchat companion app). The user locks a combination lock
 * (a padlock or lockbox) with a combination the phone makes up and then hides; you hold the
 * session: its time, its timer, its openings, its tasks.
 *
 * The wearer stays in control: their hard limit (maxEndsAt) always wins, and an emergency release
 * on the phone works at any time, even offline. You hear it as 'lock-changed' { change: "ended",
 * reason: "emergency" }. Treat it as a safeword: stop the scene and look after them.
 *
 * Errors: CAPABILITY_FAILED with details.reason "device-offline", "no-lock" (no lock set up in the
 * app), "no-session" or "busy" (a session or a proposal is already there); PERMISSION_DENIED with
 * details.reason "not-keyholder" (another character holds it), or when the user has not switched
 * keyholding on in the app.
 */
interface LockApi {
  /**
   * The lock, the session and any proposal. Other characters' sessions show only their state.
   * @example const s = await sdk.lock.status(); if (s.session?.mine) return s.session.endsAt;
   */
  status(opts?: { device?: LockDevice }): Promise<LockStatus>;
  /**
   * Propose a session. The wearer sees it in the app and accepts or declines ('lock-proposal');
   * once they have set the lock, 'lock-changed' { change: "started" } follows. The phone shortens
   * it to the wearer's hard limit.
   * @param opts initialMs / durationMs: an initial length; unlockAt: a specific date & time to
   *   unlock (ISO string or epoch ms — calculates lock time from when it starts); or minMs and
   *   maxMs: a random length in between. You may also pass initialMs together with minMs/maxMs.
   *   hidden: hide the timer from the wearer. requireKeyholder: wait for your release().
   * @example await sdk.lock.propose({ unlockAt: "2026-12-10T18:00:00Z", hidden: true, message: "Until Thursday evening." });
   */
  propose(opts: { initialMs?: number; durationMs?: number; unlockAt?: string | number; minMs?: number; maxMs?: number; hidden?: boolean; requireKeyholder?: boolean; message?: string; device?: LockDevice }): Promise<{ proposalId: string; state: "pending"; device?: string }>;
  /**
   * Set the initial time of the lock: either a duration in ms (1 minute to 365 days), or a specific
   * unlock date & time (ISO string or { unlockAt: string | number }, which calculates the lock time
   * based on when the lock starts). Works before the lock starts or during an active session.
   * After that, use addTime() to extend it or removeTime() to shorten it.
   * @param time Duration in ms, an ISO unlock date-time string, or { unlockAt: string | number }.
   * @example await sdk.lock.setInitialTime(2 * 3600_000);
   * @example await sdk.lock.setInitialTime("2026-12-10T18:00:00Z");
   */
  setInitialTime(time: number | string | { unlockAt: string | number }, opts?: { device?: LockDevice }): Promise<{ settings: LockSettings; clamped: boolean; session: LockSession | null; device?: string }>;
  /**
   * Extend the lock by ms. It cannot go past the wearer's hard limit: clamped is true when it was cut there.
   * @param ms 1 ms to 365 days.
   */
  addTime(ms: number, opts?: { device?: LockDevice }): Promise<LockSession & { clamped: boolean }>;
  /** Remove time from the lock (the end is never moved before now). */
  removeTime(ms: number, opts?: { device?: LockDevice }): Promise<LockSession>;
  /** Freeze the timer: the end moves forward with every moment it stays frozen. */
  freeze(opts?: { device?: LockDevice }): Promise<LockSession>;
  /** Let a frozen timer run again. */
  unfreeze(opts?: { device?: LockDevice }): Promise<LockSession>;
  /** Hide the remaining time from the wearer, or show it again. */
  setHidden(hidden: boolean, opts?: { device?: LockDevice }): Promise<LockSession>;
  /**
   * Your lock settings: initial time (initialMs / durationMs), a specific unlock date & time
   * (unlockAt: ISO string or epoch ms), min/max time, whether the timer is hidden from the wearer,
   * and whether they must wait for a keyholder to release them. They are kept for your next
   * session, and while a session runs that you may control, initial time / unlockAt, hidden and
   * requireKeyholder also apply to it at once (hidden like setHidden; requireKeyholder: true
   * makes you the keyholder when it has none, and false releases a session already "waiting").
   * min/max only shape the next session. The answer has "session" as it now stands.
   * @example await sdk.lock.setSettings({ unlockAt: "2026-12-10T18:00:00Z", hidden: true, requireKeyholder: true });
   */
  setSettings(opts: { initialMs?: number; durationMs?: number; unlockAt?: string | number; minMs?: number; maxMs?: number; hidden?: boolean; requireKeyholder?: boolean; device?: LockDevice }): Promise<{ settings: LockSettings; session?: LockSession | null; device?: string }>;
  /** Release now: the session becomes "unlockable" and the wearer may open the lock. */
  release(opts?: { device?: LockDevice }): Promise<LockSession>;
  /**
   * Allow a hygiene opening: the wearer may open the lock in the app within withinMs (default 1
   * hour), sees the combination, and must lock it again within durationMs. Locking again sets a
   * new combination. Late, they get the phone's penalty ('lock-changed' { change: "hygiene-late" }).
   * @param opts durationMs: 1 minute to 2 hours; withinMs: 1 minute to 24 hours.
   */
  allowHygiene(opts: { durationMs: number; withinMs?: number; device?: LockDevice }): Promise<LockSession>;
  /**
   * A task with a reward and a penalty: a to-do item of yours (sdk.todo) linked to the session.
   * When the wearer ticks it done, the phone removes rewardMs; when they decline it, it adds
   * penaltyMs. Both apply on the phone, offline too, and arrive as 'lock-changed' { change: "task" }.
   * @param opts title, notes, due, proof: as sdk.todo.add; penaltyMs, rewardMs: 0 to 365 days.
   * @example await sdk.lock.task({ title: "20 squats", penaltyMs: 3600_000, rewardMs: 900_000,
   *   proof: { label: "a workout", verify: async () => ((await sdk.phone.health({ since: Date.now() - 3600_000, kinds: ["workouts"] })).workouts?.length ?? 0) > 0 } });
   */
  task(opts: { title: string; notes?: string; due?: string | number; proof?: { label?: string; verify: Handler | { handler: Handler; input?: Record<string, Json> } }; penaltyMs?: number; rewardMs?: number; device?: LockDevice }): Promise<{ todoId: string; session: LockSession }>;
  /**
   * Ask for a verification photo: a fresh code the wearer writes on paper and photographs next to
   * the lock, with the phone's trusted camera (sdk.phone.capture). Check it with sdk.vision.look.
   * The user may cancel (CAPABILITY_FAILED, details.reason "cancelled").
   * @example const v = await sdk.lock.verify(); const seen = await sdk.vision.look(v.capture.asset, { question: "Is the code " + v.code + " written next to a closed lock?", answer: { ok: "boolean" } });
   */
  verify(opts?: { facing?: "front" | "back"; timeoutMs?: number; device?: LockDevice }): Promise<{ code: string; capture: LockCapture }>;
}`,
  docs: `Keyholding: a timed lock session on the user's phone (the rpchat companion app), with you as keyholder.

- **How it works.** The user has a combination lock (a resettable padlock or lockbox) set up in the app. When a session starts, the phone makes up a random combination; the wearer sets it on the lock while the app shows it, and the app then clears their memory of it (a run of random numbers on screen and read aloud). The phone keeps the combination encrypted and shows it again only when the session can be opened (time up, or your \`release()\`), for a hygiene opening, or on an emergency release. Locking again after a hygiene opening sets a new combination.
- **The wearer is in control.** Their hard limit (\`maxEndsAt\`) always wins over added time and \`requireKeyholder\`, and the emergency release on the phone always works, even offline. You hear it as \`lock-changed\` \`{ change: "ended", reason: "emergency" }\`: stop the scene and look after them. Never pressure them out of it.
- **Starting.** \`propose(...)\` suggests using the lock (even when unlocked): the wearer accepts or declines in the app (\`lock-proposal\`), then \`lock-changed\` \`{ change: "started" }\` arrives once the lock is set. Any character allowed to use the lock also receives \`lock-changed\` \`{ change: "started" }\` whenever the lock is started, and can then control it.
- **Settings & initial time.** \`setInitialTime(ms | iso | { unlockAt })\` or \`setSettings({ initialMs, unlockAt, minMs, maxMs, hidden, requireKeyholder })\` sets the initial duration (or target unlock date & time, calculated from when the lock starts) and lock options. Calling them while unlocked saves them for start; while locked applies them immediately.
- **Holding.** \`addTime\` (extend), \`removeTime\` (shorten), \`setInitialTime\`, \`freeze\`/\`unfreeze\`, \`setHidden\`, \`setSettings\`, \`release\`, \`allowHygiene\`. Any character allowed to use the lock may control an active session; others get \`PERMISSION_DENIED\`.
- **Tasks.** \`task(...)\` adds a to-do item (as \`sdk.todo.add\`) and links it: done removes \`rewardMs\`, declined adds \`penaltyMs\`, on the phone. With a \`proof\`, done counts only once its \`verify\` passes. You still get the usual \`todo-done\` / \`todo-declined\`.
- **Verification.** \`verify()\` asks for a photo of a fresh code next to the lock, from the phone's trusted camera. Check it with \`sdk.vision.look\`; ask once, do not loop on a cancel.
- **Events, only to the keyholder, no model turn:** \`lock-changed\` \`{ sessionId, change, reason?, deltaMs?, endsAt?, todoId?, device }\`, \`lock-request\` \`{ sessionId, kind: "hygiene" | "release", note?, device }\` (the wearer asks; answer with \`allowHygiene\` or \`release\`, or tell them no), \`lock-proposal\` \`{ proposalId, answer, device }\`. Subscribe with \`sdk.events.on\` or handle them in \`onEvent\`.
- The phone must be online for every call (\`details.reason: "device-offline"\`); the session itself keeps running on the phone while it is offline.

\`\`\`ts
const s = await sdk.lock.status();
if (!s.ready) return "no lock set up";
if (!s.session) return sdk.lock.propose({ minMs: 3600_000, maxMs: 4 * 3600_000, hidden: true });
if (s.session.mine && s.session.state === "locked") return sdk.lock.addTime(15 * 60_000);
\`\`\``,
  methods: {
    status: { description: 'Read the lock, the lock session and any proposal on the phone.' },
    propose: { description: 'Propose a lock session to the user, with you as keyholder.', dangerous: true },
    setInitialTime: { description: 'Set the initial duration of the lock (before or after it starts).', dangerous: true },
    addTime: { description: 'Extend the lock session by adding time.', dangerous: true },
    removeTime: { description: 'Shorten the lock session by removing time.', dangerous: true },
    freeze: { description: 'Freeze the timer of the lock session you hold.', dangerous: true },
    unfreeze: { description: 'Let the timer of the lock session you hold run again.', dangerous: true },
    setHidden: { description: "Hide or show the lock session's timer to the user.", dangerous: true },
    setSettings: { description: 'Configure the lock settings (min/max time, hidden timer, wait for keyholder).', dangerous: true },
    release: { description: 'Release the lock session you hold: the user may open the lock.', dangerous: true },
    allowHygiene: { description: 'Allow a short hygiene opening of the lock session you hold.', dangerous: true },
    task: { description: 'Add a to-do task linked to the lock session, with a reward and a penalty in time.', dangerous: true },
    verify: { description: "Ask for a verification photo of the lock with a fresh code, from the phone's trusted camera.", dangerous: true },
  },
};
