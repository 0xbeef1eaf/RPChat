import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.phone`: abilities only the user's paired phone has (the rpchat companion app,
 * docs/spec/companion.md §6.1). Each method is one phone ability; keep one block per method so
 * methods added in parallel merge cleanly.
 */
export const phoneModule: CapabilityModuleSpec = {
  id: 'phone',
  version: '1.0.0',
  title: 'Phone',
  summary: "Things only the user's paired phone (the rpchat companion app) can do: health data (steps and workouts).",
  permission: 'pack',
  apiTypeName: 'PhoneApi',
  typings: `/** Which paired phone: "phone" (the default: the one seen most recently) or a device id or name from sdk.presence.status().devices. */
type PhoneDevice = "phone" | string;

/** Steps and workouts from the phone's Health Connect (from sdk.phone.health()). */
interface PhoneHealth {
  /** Where the data starts (ISO). Never more than 30 days back. */
  since: string;
  /** Present when asked for: the total and one entry per local day, oldest first. */
  steps?: { total: number; days: Array<{ date: string; steps: number }> };
  /** Present when asked for, oldest first (at most 100). */
  workouts?: Array<{
    /** Health Connect's exercise type in lower case, e.g. "running", "walking", "biking", "strength_training", "other". */
    type: string;
    /** ISO times. */
    start: string;
    end: string;
    durationMin: number;
    energyKcal?: number;
    distanceKm?: number;
  }>;
}

/**
 * The user's paired phone. A phone that is offline fails at once with CAPABILITY_FAILED,
 * details { reason: "device-offline", lastSeen }: nothing is queued. Check
 * sdk.presence.status().devices first when it matters. An ability the user has not switched on in
 * the app fails with PERMISSION_DENIED.
 */
interface PhoneApi {
  /**
   * Read the user's steps and workouts from Health Connect on the phone. Off by default: the user
   * switches it on in the app (Settings → Health) and grants access there; phones without Health
   * Connect never offer it.
   * @param opts since: ISO time or epoch ms, at most 30 days back (older is moved up to 30 days);
   *   kinds: "steps", "workouts" or both (the default); device: which phone.
   * @returns The data asked for, rounded (steps whole, km to 0.01, kcal whole).
   * @example const h = await sdk.phone.health({ since: new Date(Date.now() - 86400000).toISOString(), kinds: ["steps"] }); return h.steps?.total;
   */
  health(opts: { since: string | number; kinds?: Array<"steps" | "workouts">; device?: PhoneDevice }): Promise<PhoneHealth>;
}`,
  docs: `Abilities of the user's paired phone (the rpchat companion app).

- Every method fails fast when the phone is offline (\`CAPABILITY_FAILED\`, \`details.reason: "device-offline"\`). Nothing is queued.
- Each ability is switched on in the app by the user. Off, it fails with \`PERMISSION_DENIED\`.
- \`health\` reads steps and workouts only. It is private: use it for what the user agreed to (a step goal, a workout check-in), and do not repeat the numbers to anyone else.

\`\`\`ts
const phone = (await sdk.presence.status()).devices.find((d) => d.online);
if (!phone) return "phone offline";
const h = await sdk.phone.health({ since: new Date(Date.now() - 7 * 86400000).toISOString() });
return { steps: h.steps?.total, workouts: h.workouts?.length };
\`\`\``,
  methods: {
    health: { description: "Read the user's steps and workouts from their phone (Health Connect).", dangerous: true },
  },
};
