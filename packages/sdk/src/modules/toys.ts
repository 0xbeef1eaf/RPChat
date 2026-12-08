import type { CapabilityModuleSpec } from '@rp/shared';

export const toysModule: CapabilityModuleSpec = {
  id: 'toys',
  version: '2.0.0',
  title: 'Toys',
  summary: "Drive the user's sex toys paired with their phone companion over Bluetooth: list them, vibrate, play patterns, stop.",
  permission: 'pack',
  apiTypeName: 'ToysApi',
  typings: `/** Where a toy is connected: "phone" (Bluetooth, through the phone companion app). */
type ToyTransport = 'phone';

/**
 * Which toys a call is for. Leave it out for every toy on every connected phone.
 * - "phone" (or a paired phone's id or name) or a "phone:" id: only the toys on that phone.
 * - any other text: the toys whose name contains it (case-insensitive).
 */
type ToyDeviceSelector = 'phone' | (string & {});

/** One toy (from sdk.toys.list()). */
interface ToyDevice {
  /** "phone:<id>" for a toy paired on the phone (stable). Pass it (or part of the name) as device. */
  id: string;
  /** The toy's model name, e.g. "Lovense Lush". */
  name: string;
  /** What it can do, lower-case actuator types: "vibrate", "rotate", "oscillate", "constrict", "inflate", "position". */
  features: string[];
  /** Where it is connected. */
  transport: ToyTransport;
  /** The phone's name. */
  device?: string;
  /** Battery percent, when the phone knows it. */
  battery?: number;
  /**
   * The caps that really apply to this toy: the user's global caps from Settings → Toys, lowered
   * by the phone's global caps and the toy's own caps on the phone.
   * Missing when the phone's app is too old to say.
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

/** A phone whose part of a call did not run while another phone's did (only when device was left out or was part of a name). */
interface ToySkipped {
  transport: ToyTransport;
  /** The phone's name. */
  device?: string;
  /** e.g. "driving" (the phone says the user is driving), "device-offline", "not_found". */
  reason: string;
  message: string;
}

/** What a vibrate() or pattern() call actually does after the user's caps were applied. */
interface ToyPlayback {
  /** Each call gets a new id; use stop() to end it. */
  id: string;
  /** The toys it drives, each with the caps it runs under (see ToyDevice.caps). */
  devices: Array<{ id: string; name: string; transport: ToyTransport; device?: string; caps?: ToyCaps }>;
  /** Total time it will run, ms, after the duration caps (the longest toy, when toys have different caps). */
  durationMs: number;
  /** True when the user's caps (desktop, phone, or one toy's own) lowered a strength or shortened the duration on any toy. */
  clamped: boolean;
  /** Phones that did not run, e.g. while the user is driving. */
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
  reason?: string;
}

/** What sdk.toys.status() returns. */
interface ToysStatusInfo {
  /** A connected phone allows its toys. */
  enabled: boolean;
  /** A phone with its toys allowed is online and answered. */
  connected: boolean;
  /** The user's caps from Settings → Toys (or, with a device, the stricter of desktop and phone). */
  maxStrength: number;
  maxDurationMs: number;
  /** Every toy on connected phones, with its effective caps. */
  devices: ToyDevice[];
  /** Vibrates and patterns running now across connected phones. */
  playing: number;
  /** Connected phones that offer the toys ability. */
  phones: ToyPhoneStatus[];
  /** With a device: which phone this status is for. */
  device?: string | null;
  /** With a device: always "phone". */
  transport?: ToyTransport;
  lastError?: string;
}

/**
 * The user's sex toys, paired over Bluetooth in the phone companion app (Toys screen) when the
 * user lets the desktop use them.
 * The user sets two caps in Settings → Toys that the desktop sends with every command: a maximum
 * strength and a maximum running time per vibrate() or pattern(). The phone may have stricter
 * global caps and per-toy caps of its own: every toy runs under the strictest that apply to it
 * (list() says which, as caps). With no phone online and allowing toys, every call but status()
 * fails with CAPABILITY_FAILED (details.reason "disabled" or "device-offline").
 * device (see ToyDeviceSelector) picks the toys; leave it out for every toy on every connected phone.
 * vibrate and pattern return straight away: they run on the phone, keep playing after your action
 * ends, stop on their own when their time is up, and stop at once if the phone loses the desktop.
 * A new vibrate or pattern on a toy replaces whatever was playing on it.
 * The user can stop everything at any time: the tray, Settings, or the phone's Stop button.
 * While the phone says the user is driving, vibrate and pattern are refused with
 * PERMISSION_DENIED, details.reason "driving" (stop, list and status still work).
 */
interface ToysApi {
  /**
   * The toys connected now on paired phones.
   * @param opts device: which toys (default every toy on every connected phone).
   * @example const toys = await sdk.toys.list(); return toys.map((t) => t.name);
   */
  list(opts?: { device?: ToyDeviceSelector }): Promise<ToyDevice[]>;
  /**
   * Vibrate for a while, then stop.
   * @param opts strength 0..1 (lowered to each toy's cap); durationMs (shortened to each toy's cap);
   *   device: which toys (default every toy that can vibrate).
   * @returns What runs: the toys with their caps, the real duration and strength (the highest any
   *   toy runs at, when toys have different caps), and clamped when a cap changed it on any toy.
   * @example await sdk.toys.vibrate({ strength: 0.4, durationMs: 3000 });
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
   * Stop some toys, or every toy on every connected phone when device is left out, and cancel what was playing on them.
   * stop("phone:<id>") or stop({ device: "phone" }) stops the matching toys.
   * @returns The toys that were stopped.
   * @example await sdk.toys.stop();
   */
  stop(device?: ToyDeviceSelector | { device?: ToyDeviceSelector }): Promise<{ stopped: Array<{ id: string; name: string; transport: ToyTransport; device?: string }> }>;
  /**
   * Whether a phone with toys enabled is connected, the caps and the toys (or one phone, with
   * device). Never fails, so it is safe to call first.
   * @example const s = await sdk.toys.status(); if (!s.connected) return "No toys right now.";
   */
  status(opts?: { device?: ToyDeviceSelector }): Promise<ToysStatusInfo>;
}`,
  docs: `The user's sex toys, paired over Bluetooth through the phone companion app (Toys screen, with its own switch to allow desktop control).

- Use it only inside play the user has agreed to. Ask before the first buzz of a session, and say what you are doing.
- The user's caps always win (the strictest of Settings → Toys, the phone's global caps, and each toy's own caps). \`strength\` and \`durationMs\` are lowered to them; the result says what really ran (\`clamped\`).
- Each toy may have lower caps of its own: \`list()\` and \`status().devices\` give every toy's \`caps\` (\`{ maxStrength, maxDurationMs }\`, what really applies to it). A pattern on several toys stops on each one at its own cap.
- \`vibrate\` and \`pattern\` return at once and play on the phone. A new one on a toy replaces the old one. \`stop()\` ends everything.
- \`device\`: leave it out for every toy on every connected phone; \`"phone"\` (or a paired phone's id or name), an id from \`list()\` (\`phone:…\`), or part of a toy's name.
- Call \`status()\` first: it never fails. Off or offline, the other calls throw CAPABILITY_FAILED; tell the user, do not retry in a loop.
- While the user is driving, phone toys refuse \`vibrate\`/\`pattern\` (PERMISSION_DENIED, \`reason: "driving"\`).
- Events: \`toy-connected\` and \`toy-disconnected\`, with \`transport: "phone"\` and \`device\` (the phone's name). Patterns stop when the link drops; a phone that goes offline gives \`toy-disconnected\` with \`reason: "phone-offline"\`.

\`\`\`ts
const s = await sdk.toys.status();
if (!s.connected) return "toys offline";
await sdk.toys.pattern([{ strength: 0.6, durationMs: 500 }, { strength: 0, durationMs: 500 }], { repeat: 6 });
return { max: s.maxStrength, toys: s.devices.map((d) => d.name) };
\`\`\``,
  methods: {
    list: { description: "List the user's toys." },
    vibrate: { description: "Vibrate the user's toys for a while.", dangerous: true },
    pattern: { description: "Play a vibration pattern on the user's toys.", dangerous: true },
    stop: { description: "Stop the user's toys." },
    status: { description: 'Whether phone toys are connected, and the user caps.' },
  },
};
