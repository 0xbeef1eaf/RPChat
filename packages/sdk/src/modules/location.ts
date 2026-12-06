import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.location`: the paired phone's location (the rpchat companion app), and geofences the phone
 * watches itself. Permission `pack`, like `presence` and `webcam`: it reads a sensor outside the
 * app, and nothing about it needs a click per call. The phone adds its own gates on top: a switch
 * in its settings and Android's location permission, and with either off the ability is not
 * offered at all. Coordinates are rounded on the phone and only `current()` ever returns any.
 */
export const locationModule: CapabilityModuleSpec = {
  id: 'location',
  version: '1.0.0',
  title: 'Location',
  summary: "The user's phone location (rounded on the phone), the distance from home or a fence, and geofences the phone watches for you.",
  permission: 'pack',
  apiTypeName: 'LocationApi',
  typings: `/** Where the phone is, rounded on the phone before it leaves it. */
interface LocationFix {
  /** Degrees, rounded to round decimals (3 by default: about 100 m). */
  lat: number;
  lon: number;
  /** Metres: the phone's own accuracy or the rounding, whichever is coarser. */
  accuracyM: number;
  /** When the phone took the fix (ISO). */
  at: string;
}

/** One of your geofences, as the phone keeps it. */
interface LocationFence {
  /** Your id, as you gave it to add(). */
  id: string;
  /** "home" and "here" stay names: their coordinates never leave the phone. */
  center: "home" | "here" | { lat: number; lon: number };
  radiusM: number;
  on: Array<"enter" | "exit" | "dwell">;
  dwellMs: number | null;
  expiresAt: string | null;
  addedAt: string;
}

/**
 * The user's phone location, through the paired rpchat companion app. device is "phone" (the
 * default: the phone seen last) or a paired device id or name. An offline phone fails at once
 * with CAPABILITY_FAILED, details { reason: "device-offline", lastSeen }; nothing is queued. With
 * location switched off on the phone, calls fail with PERMISSION_DENIED.
 */
interface LocationApi {
  /**
   * Where the phone is now. The phone rounds before sending: round is the number of decimals
   * (0..5, default 3 = about 100 m). The coordinates come to your code only; never put them in
   * the chat.
   * @example const here = await sdk.location.current(); return { accuracyM: here.accuracyM };
   */
  current(opts?: { device?: string; round?: number }): Promise<LocationFix>;
  /**
   * Kilometres from the phone to "home" (set by the user in the app), to "here" (the centre of
   * your newest "here" fence) or to the centre of one of your fences, by id. Worked out on the
   * phone; rounded to 0.1 km.
   * @example const km = await sdk.location.distanceFrom("home"); if (km > 5) return "far from home";
   */
  distanceFrom(from: "home" | "here" | string, opts?: { device?: string }): Promise<number>;
  geofence: {
    /**
     * Ask the phone to watch a circle and tell you when it is crossed: 'geofence' { id,
     * transition, at, device } reaches you (and only you), late when the phone was offline. The
     * OS watches it, so it costs no battery. "here" is the phone's position now, kept on the
     * phone. radiusM is at least 150. dwell fires after dwellMs inside (default 5 minutes).
     * Adding an id you already have replaces it. The phone keeps about 90 fences across all
     * characters and drops the oldest first; expired ones go on their own.
     * @returns The fence as stored, and the ids of your fences the phone dropped to make room.
     * @example await sdk.location.geofence.add({ id: "tether", center: "here", radiusM: 300, on: ["exit"] });
     */
    add(fence: { id: string; center: "home" | "here" | { lat: number; lon: number }; radiusM: number; on: Array<"enter" | "exit" | "dwell">; dwellMs?: number; expiresAt?: string | number }, opts?: { device?: string }): Promise<{ fence: LocationFence; evicted: string[] }>;
    /**
     * Stop watching one of your fences.
     * @returns removed: false when there was no such fence.
     */
    remove(id: string, opts?: { device?: string }): Promise<{ removed: boolean }>;
    /** Your fences on the phone (never other characters'). */
    list(opts?: { device?: string }): Promise<LocationFence[]>;
  };
}`,
  docs: `The user's phone location, from the rpchat companion app. Ask before you start a location game, and say what you watch.

- \`current()\` is rounded on the phone (3 decimals by default, about 100 m). The coordinates are for your code: never write them in the chat or in memories.
- \`distanceFrom("home" | "here" | fenceId)\` gives km to 0.1, worked out on the phone. "home" is set by the user in the app; it fails with \`details.reason: "no-home"\` until they do.
- \`geofence.add\` lets the phone's OS watch a circle. A crossing raises \`geofence\` \`{ id, transition, at, device }\` for you only, with no model turn and no coordinates. Handle it in \`onEvent\` or \`sdk.events.on("geofence", …, { filter: { id } })\`.
- Radii under 150 m are refused. Several fences on one centre (3–5 rings) make a distance pull. Fence ids are yours alone; other characters cannot see or clash with them.
- An offline phone fails at once (\`device-offline\`); crossings that happened offline still arrive later, with their real \`at\`.
- The user sees your fences in the app and can clear them or switch location off at any time.

\`\`\`ts
await sdk.location.geofence.add({ id: "tether", center: "here", radiusM: 500, on: ["exit"], expiresAt: Date.now() + 3 * 3600_000 });
await sdk.events.on("geofence", async (input) => {
  await sdk.ui.notify("Luna", "You left. Come back.", { device: "phone" });
}, { filter: { id: "tether", transition: "exit" } });
\`\`\``,
  methods: {
    current: { description: "Read the phone's location, rounded on the phone.", dangerous: true },
    distanceFrom: { description: 'Read the distance in km from home, "here" or a fence, worked out on the phone.' },
    'geofence.add': { description: 'Ask the phone to watch a circle and report crossings.' },
    'geofence.remove': { description: "Remove one of the character's geofences." },
    'geofence.list': { description: "List the character's geofences." },
  },
};
