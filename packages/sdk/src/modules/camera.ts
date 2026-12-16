import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.camera`: ask the user for a photo or clip on whichever device they have, and hear back
 * later through events, or wait for it (`capture`). The silent desktop camera stays in
 * `sdk.webcam`; the synchronous phone capture stays in `sdk.phone.capture`.
 */
export const cameraModule: CapabilityModuleSpec = {
  id: 'camera',
  version: '1.2.0',
  title: 'Camera',
  summary: "Ask the user for a photo or a short clip on their phone or desktop: ask returns at once and the answer arrives later as a camera-taken, camera-declined or camera-expired event; capture waits for it.",
  permission: 'pack',
  apiTypeName: 'CameraApi',
  typings: `/** One open camera request, as sdk.camera.pending() lists it. */
interface CameraRequest {
  requestId: string;
  /** Your own id, as passed to ask. */
  id: string;
  kind: 'photo' | 'video';
  reason: string;
  /** The device it went (or goes) to. */
  device: string;
  /** What you asked for: "auto", "phone", "desktop", an id or a name. */
  asked: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Ask the user to take a photo or clip. Nothing is captured without them: on a phone it is a
 * notification that opens the camera, on a desktop (only while they are at it) a prompt that uses
 * the webcam. Requires the 'camera' capability.
 */
interface CameraApi {
  /**
   * Ask for one photo or clip. Returns at once; listen for 'camera-taken' { id, requestId, asset,
   * kind, device, capture?, takenAt }, 'camera-declined' { id, requestId, device } or
   * 'camera-expired' { id, requestId }. An offline phone gets the request when it comes back,
   * until it expires.
   * @param req id: your own name for it (one open request per id); reason: shown to the user, up
   *   to 200 characters; overlay: a short line shown over the viewfinder on a phone (120 max);
   *   kind: 'photo' (default) or 'video' with seconds 1..60; facing: 'front' | 'back' (phone);
   *   countdownSeconds: 0..30, seconds of countdown before the shot/recording on a phone (hands-free
   *   poses; 0: none; default: the user's own choice); the user can change it on the camera screen;
   *   device: 'auto' (default: the device the user is on, else a phone), "phone", "desktop", an id
   *   or a name; expiresInMs: 60000..21600000 (default 30 minutes).
   * @returns requestId, the device it went to, and whether that device is online now.
   * @throws CAPABILITY_FAILED { reason: 'no-device', ability: 'camera-ask', devices } when no device can.
   * @example const r = await sdk.camera.ask({ id: "outfit", reason: "Show me what you're wearing today" }); return { asked: r.device };
   * @example await sdk.camera.ask({ id: "proof", reason: "Proof you made the bed", facing: "back", device: "phone", expiresInMs: 600000 });
   */
  ask(req: { id: string; reason: string; overlay?: string; kind?: 'photo' | 'video'; seconds?: number; facing?: 'front' | 'back'; countdownSeconds?: number; device?: 'auto' | 'phone' | 'desktop' | string; expiresInMs?: number }): Promise<{ requestId: string; device: string; online: boolean }>;
  /**
   * Ask for a photo or clip and wait for it, as ask does (the camera-* event still fires, with an id of its own).
   * @param req as ask, without id and expiresInMs; device defaults to the one whose event started this run
   *   (a ticked to-do), else 'auto'; timeoutMs: 60000..540000 (default 300000), then { expired: true }.
   * @example const r = await sdk.camera.capture({ reason: "Show me the made bed", facing: "back" }); if (!("asset" in r)) return { ok: false };
   */
  capture(req: { reason: string; overlay?: string; kind?: 'photo' | 'video'; seconds?: number; facing?: 'front' | 'back'; countdownSeconds?: number; device?: 'auto' | 'phone' | 'desktop' | string; timeoutMs?: number }): Promise<{ asset: AssetRef; kind: 'photo' | 'video'; device: string; capture?: { takenAt: string; location?: { lat: number; lon: number; accuracyM?: number }; device: string; verified: true }; takenAt: string } | { declined: true } | { expired: true }>;
  /** Your open requests, oldest first. */
  pending(): Promise<CameraRequest[]>;
  /**
   * Withdraw an open request (by the id you gave ask). Returns false when there was none.
   * @example await sdk.camera.cancel("outfit");
   */
  cancel(id: string): Promise<boolean>;
}`,
  docs: `Ask the user for a photo or clip. Requires the \`camera\` capability.

- **Asking, not peeking.** The user takes it themselves, or says no. Say in chat why you want it, and make \`reason\` say the same.
- **Returns at once.** Do the rest in an \`sdk.events.on('camera-taken', …)\` handler (and \`camera-declined\`, \`camera-expired\`) with \`filter: { id }\`. Only the asking character gets them. \`asset\` is saved in your home folder and works with \`sdk.media\` and \`sdk.files\`; a phone photo also has \`capture\`, the phone's signed facts (\`takenAt\`, \`location?\`, \`device\`, \`verified\`).
- **Where it goes.** \`device: 'auto'\` picks the device the user is on, else a phone. \`sdk.presence.where('camera-ask')\` says which in advance. An offline phone still counts: it gets the request when it reconnects, until \`expiresInMs\` runs out.
- **Countdown.** \`countdownSeconds\` (0..30) suggests a countdown before the shot or recording on a phone, for hands-free poses; the user can change it on the camera screen, and the volume keys or a Bluetooth selfie remote work as the shutter. Without it the user's own choice applies.
- One open request per \`id\`, at most 10 open at once. \`pending()\` lists them; \`cancel(id)\` withdraws one.
- To take a picture without asking (the desktop webcam, only where the user allowed it) use \`sdk.webcam\`. To wait for it inside one action use \`capture({ reason })\`: the photo, \`{ declined: true }\` or \`{ expired: true }\` (\`timeoutMs\`, default 5 min, max 9).

\`\`\`ts
await sdk.camera.ask({ id: "outfit", reason: "Show me what you're wearing today" });
await sdk.events.on("camera-taken", async (input) => { await sdk.media.showImage(input.data.asset, { durationMs: 6000 }); }, { filter: { id: "outfit" }, once: true });
return { asked: true };
\`\`\``,
  methods: {
    ask: { description: 'Ask the user for a photo or clip on one of their devices.', dangerous: true },
    capture: { description: 'Ask the user for a photo or clip and wait for it.', dangerous: true },
    pending: { description: 'Read your open camera requests.' },
    cancel: { description: 'Withdraw an open camera request.' },
  },
};
