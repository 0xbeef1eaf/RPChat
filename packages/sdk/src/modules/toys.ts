import type { CapabilityModuleSpec } from '@rp/shared';

export const toysModule: CapabilityModuleSpec = {
  id: 'toys',
  version: '1.0.0',
  title: 'Toys',
  summary: "Drive the user's sex toys (Bluetooth, through RPChat itself or an Intiface server): list them, vibrate, play patterns, stop.",
  permission: 'pack',
  apiTypeName: 'ToysApi',
  typings: `/** One toy you can drive (from sdk.toys.list()). */
interface ToyDevice {
  /** Stable for as long as the connection lasts, e.g. "bp:0". Pass it (or part of the name) as device. */
  id: string;
  /** The toy's model name, e.g. "Lovense Hush". */
  name: string;
  /** What it can do, lower-case Buttplug actuator types: "vibrate", "rotate", "oscillate", "constrict", "inflate", "position". */
  features: string[];
}

/** One step of a pattern: an output level held for a time. */
interface ToyPatternStep {
  /** 0..1 (0 = off). Lowered to the user's maximum strength. */
  strength: number;
  /** How long to hold it, 50 ms .. the user's duration cap. */
  durationMs: number;
}

/** What a vibrate() or pattern() call actually does after the user's caps were applied. */
interface ToyPlayback {
  /** Pass it to nothing yet; use stop() to end it. Each call gets a new one. */
  id: string;
  /** The toys it drives. */
  devices: Array<{ id: string; name: string }>;
  /** Total time it will run, ms, after the duration cap. */
  durationMs: number;
  /** True when the user's caps lowered a strength or shortened the duration. */
  clamped: boolean;
}

/**
 * The user's sex toys over the Buttplug protocol: paired over Bluetooth by RPChat itself, or through
 * an Intiface server the user runs. The user switches this on in Settings → Toys and sets two caps the host enforces on
 * every command: a maximum strength and a maximum running time per vibrate() or pattern(). Off, or
 * with the server unreachable, every call but status() fails with CAPABILITY_FAILED.
 * device is a toy id from list() or part of its name (case-insensitive); leave it out for every toy.
 * vibrate and pattern return straight away: the host plays them, so they keep going after your
 * action ends and stop on their own when their time is up. A new vibrate or pattern on a toy
 * replaces whatever was playing on it. The user can stop everything at any time from the tray.
 */
interface ToysApi {
  /**
   * The toys the server knows about right now. Connects first when needed.
   * @example const toys = await sdk.toys.list(); return toys.map((t) => t.name);
   */
  list(): Promise<ToyDevice[]>;
  /**
   * Vibrate for a while, then stop.
   * @param opts strength 0..1 (lowered to the user's cap); durationMs (shortened to the user's cap);
   *   device: an id or part of a name, default every toy that can vibrate.
   * @returns What runs: the toys, the real duration and strength, and clamped when a cap changed it.
   * @example await sdk.toys.vibrate({ strength: 0.4, durationMs: 3000 });
   */
  vibrate(opts: { strength: number; durationMs: number; device?: string }): Promise<ToyPlayback & { strength: number }>;
  /**
   * Play a list of steps on the vibrators, in order, optionally repeated. Played by the host.
   * @param steps 1..100 steps; each strength is lowered to the user's cap.
   * @param opts device: an id or part of a name (default every vibrating toy); repeat: true loops
   *   until stop() or the duration cap, a number plays the list that many times (default 1).
   *   The whole run, repeats included, stops at the user's duration cap.
   * @returns What runs, with the steps as clamped.
   * @example await sdk.toys.pattern([{ strength: 0.3, durationMs: 400 }, { strength: 0, durationMs: 300 }], { repeat: 5 });
   */
  pattern(steps: ToyPatternStep[], opts?: { device?: string; repeat?: boolean | number }): Promise<ToyPlayback & { steps: ToyPatternStep[]; plays: number | null }>;
  /**
   * Stop a toy (an id or part of a name), or every toy when device is left out, and cancel what was playing on it.
   * @returns The toys that were stopped.
   * @example await sdk.toys.stop();
   */
  stop(device?: string): Promise<{ stopped: Array<{ id: string; name: string }> }>;
  /**
   * Whether the module is on and connected, the server's name, the user's caps and the toys. Never
   * connects and never fails, so it is safe to call first.
   * @example const s = await sdk.toys.status(); if (!s.connected) return "No toys right now.";
   */
  status(): Promise<{ enabled: boolean; connected: boolean; serverName: string | null; maxStrength: number; maxDurationMs: number; devices: ToyDevice[]; playing: number }>;
}`,
  docs: `The user's sex toys. RPChat drives them over Bluetooth itself (or through an Intiface server the user runs). The user turns it on and pairs toys in Settings → Toys.

- Use it only inside play the user has agreed to. Ask before the first buzz of a session, and say what you are doing.
- The user's caps always win. \`strength\` and \`durationMs\` are lowered to them; the result says what really ran (\`clamped\`).
- \`vibrate\` and \`pattern\` return at once and play on their own. A new one on a toy replaces the old one. \`stop()\` ends everything.
- \`device\` is an id from \`list()\` or part of a name. Leave it out for every toy.
- Call \`status()\` first: it never fails. Off or offline, the other calls throw CAPABILITY_FAILED; tell the user, do not retry in a loop.
- Events: \`toy-connected\` and \`toy-disconnected\`, with \`transport: 'desktop'\` (patterns stop when the connection drops).

\`\`\`ts
const s = await sdk.toys.status();
if (!s.connected) return "toys offline";
await sdk.toys.pattern([{ strength: 0.6, durationMs: 500 }, { strength: 0, durationMs: 500 }], { repeat: 6 });
return { max: s.maxStrength };
\`\`\``,
  methods: {
    list: { description: "List the user's toys." },
    vibrate: { description: "Vibrate the user's toys for a while.", dangerous: true },
    pattern: { description: "Play a vibration pattern on the user's toys.", dangerous: true },
    stop: { description: "Stop the user's toys." },
    status: { description: 'Whether toys are on and connected, and the user caps.' },
  },
};
