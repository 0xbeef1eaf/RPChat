import type { CapabilityModuleSpec } from '@rp/shared';

export const toysModule: CapabilityModuleSpec = {
  id: 'toys',
  version: '1.2.0',
  title: 'Toys',
  summary: "Drive the user's sex toys, on this computer (Bluetooth through RPChat itself, or an Intiface server) or paired with their phone over Bluetooth: list them, vibrate, play patterns, stop.",
  permission: 'pack',
  apiTypeName: 'ToysApi',
  typings: `/** Where a toy is connected: "desktop" (on this computer: RPChat's built-in Bluetooth or the user's Intiface server) or "phone" (Bluetooth, through the phone companion app). */
type ToyTransport = 'desktop' | 'phone';

/**
 * Which toys a call is for. Leave it out for every toy in both places.
 * - "desktop" or a "bp:" id: only the Intiface toys on this computer.
 * - "phone" (or a paired phone's id or name) or a "phone:" id: only the toys connected to the phone.
 * - any other text: the toys whose name contains it (case-insensitive), wherever they are.
 */
type ToyDeviceSelector = 'desktop' | 'phone' | (string & {});

/** One toy (from sdk.toys.list()). */
interface ToyDevice {
  /** "bp:0" for an Intiface toy (stable while the connection lasts), "phone:<id>" for a toy paired on the phone (stable). Pass it (or part of the name) as device. */
  id: string;
  /** The toy's model name, e.g. "Lovense Hush". */
  name: string;
  /** What it can do, lower-case Buttplug actuator types: "vibrate", "rotate", "oscillate", "constrict", "inflate", "position". */
  features: string[];
  /** Where it is connected. */
  transport: ToyTransport;
  /** The phone's name, for a phone toy. */
  device?: string;
  /** Battery percent, when the phone knows it. */
  battery?: number;
  /**
   * The caps that really apply to this toy: the user's global caps, lowered by the toy's own (the
   * user can give each toy a lower strength and running time) and, on the phone, the phone's.
   * Missing for a phone toy when the phone's app is too old to say.
   */
  caps?: ToyCaps;
}

/** A toy's caps: strongest output (0..1) and longest one vibrate() or pattern() may run, ms. */
interface ToyCaps {
  maxStrength: number;
  maxDurationMs: number;
}

/** One step of a pattern: an output level held for a time. */
interface ToyPatternStep {
  /** 0..1 (0 = off). Lowered to the user's maximum strength (that toy's, when it has a lower one). */
  strength: number;
  /** How long to hold it, 50 ms .. the user's duration cap (that toy's, when it has a lower one). */
  durationMs: number;
}

/** A part of a call that did not run while another part did (only when device was left out or was part of a name). */
interface ToySkipped {
  transport: ToyTransport;
  /** The phone's name, for the phone part. */
  device?: string;
  /** e.g. "driving" (the phone says the user is driving), "device-offline", "not_found", "unreachable". */
  reason: string;
  message: string;
}

/** What a vibrate() or pattern() call actually does after the user's caps were applied. */
interface ToyPlayback {
  /** Pass it to nothing yet; use stop() to end it. Each call gets a new one. */
  id: string;
  /** The toys it drives, each with the caps it runs under (see ToyDevice.caps). */
  devices: Array<{ id: string; name: string; transport: ToyTransport; device?: string; caps?: ToyCaps }>;
  /** Total time it will run, ms, after the duration caps (the longest toy, when toys have different caps). */
  durationMs: number;
  /** True when the user's caps (global or one toy's own) lowered a strength or shortened the duration on any toy. */
  clamped: boolean;
  /** The parts that did not run, e.g. the phone toys while the user is driving. */
  skipped?: ToySkipped[];
}

/** What sdk.toys.status() says about one connected phone. */
interface ToyPhoneStatus {
  /** The phone's name. */
  device: string | null;
  /** The phone lets the desktop use its toys (its own switch, off by default). */
  enabled: boolean;
  /** The phone is online and answered. */
  connected: boolean;
  devices: ToyDevice[];
  playing: number;
  /** The caps that really apply on the phone: the stricter of Settings → Toys and the phone's own. */
  maxStrength: number;
  maxDurationMs: number;
  lastError?: string;
}

/** What sdk.toys.status() returns. */
interface ToysStatusInfo {
  /** Something can play: Intiface is switched on, or a connected phone allows its toys. */
  enabled: boolean;
  /** Something is connected now: the Intiface server, or a phone with its toys allowed. */
  connected: boolean;
  /** The Intiface server's name (or the phone's, with { device: "phone" }). */
  serverName: string | null;
  /** The user's caps from Settings → Toys; they apply to the phone too. */
  maxStrength: number;
  maxDurationMs: number;
  /** Every toy, with its transport and its own effective caps. */
  devices: ToyDevice[];
  /** Vibrates and patterns running now, in both places. */
  playing: number;
  /** With a device: which place this status is for. */
  transport?: ToyTransport;
  /** Without a device: the Intiface part on its own. */
  desktop?: { enabled: boolean; connected: boolean; serverName: string | null; playing: number };
  /** Without a device: each connected phone that has the toys ability. */
  phones?: ToyPhoneStatus[];
  lastError?: string;
}

/**
 * The user's sex toys, in two places:
 * - on this computer, paired over Bluetooth by RPChat itself, or through an Intiface server the user runs (the Buttplug protocol);
 * - on their phone, paired over Bluetooth in the phone companion app (Toys), when the user lets the desktop use them.
 * The user sets two caps in Settings → Toys that the host enforces on every command, the phone's toys
 * included: a maximum strength and a maximum running time per vibrate() or pattern(). Each toy may
 * have lower caps of its own (on the desktop or on the phone), and the phone may have stricter global
 * caps too: every toy runs under the strictest that apply to it (list() says which, as caps). Off, or with nothing reachable, every call but status() fails with
 * CAPABILITY_FAILED (details.reason "disabled", "unreachable" or "device-offline").
 * device (see ToyDeviceSelector) picks the toys; leave it out for every toy in both places.
 * vibrate and pattern return straight away: they keep playing after your action ends and stop on
 * their own when their time is up. A pattern on the phone runs on the phone, and stops at once if
 * the phone loses the desktop. A new vibrate or pattern on a toy replaces whatever was playing on it.
 * The user can stop everything at any time: the tray, Settings, or the phone's Stop button.
 * While the phone says the user is driving, vibrate and pattern on phone toys are refused with
 * PERMISSION_DENIED, details.reason "driving" (stop, list and status still work).
 */
interface ToysApi {
  /**
   * The toys connected now, each with its transport. Connects to Intiface first when needed.
   * @param opts device: which toys (default every toy in both places).
   * @example const toys = await sdk.toys.list(); return toys.map((t) => \`\${t.name} (\${t.transport})\`);
   */
  list(opts?: { device?: ToyDeviceSelector }): Promise<ToyDevice[]>;
  /**
   * Vibrate for a while, then stop.
   * @param opts strength 0..1 (lowered to each toy's cap); durationMs (shortened to each toy's cap);
   *   device: which toys (default every toy that can vibrate, in both places).
   * @returns What runs: the toys with their caps, the real duration and strength (the highest any
   *   toy runs at, when toys have different caps), and clamped when a cap changed it on any toy.
   * @example await sdk.toys.vibrate({ strength: 0.4, durationMs: 3000, device: "phone" });
   */
  vibrate(opts: { strength: number; durationMs: number; device?: ToyDeviceSelector }): Promise<ToyPlayback & { strength: number }>;
  /**
   * Play a list of steps on the vibrators, in order, optionally repeated.
   * @param steps 1..100 steps; each strength is lowered to each toy's cap.
   * @param opts device: which toys (default every vibrating toy); repeat: true loops
   *   until stop() or the duration cap, a number plays the list that many times (default 1).
   *   The whole run, repeats included, stops at each toy's duration cap: a toy with a shorter one
   *   stops earlier while the others play on.
   * @returns What runs, with the steps as clamped (for the least capped toy; each toy's caps are in devices).
   * @example await sdk.toys.pattern([{ strength: 0.3, durationMs: 400 }, { strength: 0, durationMs: 300 }], { repeat: 5 });
   */
  pattern(steps: ToyPatternStep[], opts?: { device?: ToyDeviceSelector; repeat?: boolean | number }): Promise<ToyPlayback & { steps: ToyPatternStep[]; plays: number | null }>;
  /**
   * Stop some toys, or every toy in both places when device is left out, and cancel what was playing on them.
   * stop("bp:0") still works; stop({ device: "phone" }) stops the phone's toys.
   * @returns The toys that were stopped.
   * @example await sdk.toys.stop();
   */
  stop(device?: ToyDeviceSelector | { device?: ToyDeviceSelector }): Promise<{ stopped: Array<{ id: string; name: string; transport: ToyTransport; device?: string }> }>;
  /**
   * Whether toys are on and connected, the user's caps and the toys, in both places (or one, with
   * device). Never connects and never fails, so it is safe to call first.
   * @example const s = await sdk.toys.status(); if (!s.connected) return "No toys right now.";
   */
  status(opts?: { device?: ToyDeviceSelector }): Promise<ToysStatusInfo>;
}`,
  docs: `The user's sex toys: on this computer over Bluetooth through RPChat itself, or their own Intiface server (Settings → Toys), and on their phone over Bluetooth through the phone companion app (Toys screen, its own switch).

- Use it only inside play the user has agreed to. Ask before the first buzz of a session, and say what you are doing.
- The user's caps always win, on the phone too. \`strength\` and \`durationMs\` are lowered to them; the result says what really ran (\`clamped\`).
- Each toy may have lower caps of its own: \`list()\` and \`status().devices\` give every toy's \`caps\` (\`{ maxStrength, maxDurationMs }\`, what really applies to it). A pattern on several toys stops on each one at its own cap.
- \`vibrate\` and \`pattern\` return at once and play on their own. A new one on a toy replaces the old one. \`stop()\` ends everything.
- \`device\`: leave it out for every toy; \`"phone"\` for the phone's toys, \`"desktop"\` for the Intiface ones, an id from \`list()\` (\`bp:…\` or \`phone:…\`) or part of a name. Every toy says its \`transport\`.
- Call \`status()\` first: it never fails. Off or offline, the other calls throw CAPABILITY_FAILED; tell the user, do not retry in a loop.
- While the user is driving, phone toys refuse \`vibrate\`/\`pattern\` (PERMISSION_DENIED, \`reason: "driving"\`). Without a device the desktop toys still play and the result lists the phone under \`skipped\`.
- Events: \`toy-connected\` and \`toy-disconnected\`, with \`transport\` (\`"desktop"\` or \`"phone"\`) and, for the phone, \`device\`. Patterns stop when a connection drops; a phone that goes offline gives \`toy-disconnected\` with \`reason: "phone-offline"\`.

\`\`\`ts
const s = await sdk.toys.status();
if (!s.connected) return "toys offline";
await sdk.toys.pattern([{ strength: 0.6, durationMs: 500 }, { strength: 0, durationMs: 500 }], { repeat: 6, device: "phone" });
return { max: s.maxStrength, toys: s.devices.map((d) => d.transport) };
\`\`\``,
  methods: {
    list: { description: "List the user's toys." },
    vibrate: { description: "Vibrate the user's toys for a while.", dangerous: true },
    pattern: { description: "Play a vibration pattern on the user's toys.", dangerous: true },
    stop: { description: "Stop the user's toys." },
    status: { description: 'Whether toys are on and connected, and the user caps.' },
  },
};
