import type { CapabilityModuleSpec } from '@rp/shared';

export const webcamModule: CapabilityModuleSpec = {
  id: 'webcam',
  version: '1.3.0',
  title: 'Webcam',
  summary: "Take a photo or a short clip with the user's camera, saved into your own home folder, or measure how much the user moves.",
  permission: 'pack',
  apiTypeName: 'WebcamApi',
  typings: `/**
 * The user's camera. Both calls record, save the file under "webcam/" in your home folder
 * (the same folder as sdk.files — the user can browse and delete it) and hand back an AssetRef
 * with source: 'home', which sdk.media can show. Requires the 'webcam' capability; the user can switch it off entirely
 * under Settings → Permissions, and both calls are marked as acting outside the app.
 */
interface WebcamApi {
  /**
   * Take one photo.
   * @returns The saved file: home-relative path, mime and size.
   * @example const shot = await sdk.webcam.takeImage(); return { saved: shot.path, kb: Math.round(shot.bytes / 1024) };
   */
  takeImage(): Promise<AssetRef>;
  /**
   * Record a short clip, optionally with a transcript of what was said in it.
   * @param seconds How long to record, 1..60. The call returns once the clip is saved; the wait
   *   does not count against your action's time budget (only your own code's running time does).
   * @param opts transcribe: also transcribe the clip's audio (needs the user's "Transcribe file"
   *   command, Settings → Commands); expect: a phrase the user should have said — implies transcribe
   *   and adds matched, a forgiving compare (word order kept, small STT mistakes and extra words
   *   around it tolerated; matchScore 0..1 is the share of expected words heard).
   * @returns The saved file: home-relative path, mime and size; with transcribe/expect also transcript
   *   and matched/matchScore — or transcribeError (and neither) when transcription is unavailable or failed.
   * @example const clip = await sdk.webcam.takeVideo(5); await sdk.files.open(clip.path);
   * @example const said = await sdk.webcam.takeVideo(8, { expect: "I agree to every term" });
   *   const ok = said.matched ?? (await sdk.ui.ask("Type it instead: I agree to every term")) === "I agree to every term";
   */
  takeVideo(seconds: number, opts?: { transcribe?: boolean; expect?: string }): Promise<AssetRef & { transcript?: string; matched?: boolean; matchScore?: number; transcribeError?: string }>;
  /**
   * Watch the camera for a while and measure how much the picture moves, second by second. It is
   * worked out on this computer by comparing frames: no model sees anything and it costs nothing.
   * Use it for "hold still" and "freeze" games; use sdk.vision for anything that needs judgement.
   * @param opts durationMs: how long to watch, 1000..300000 (default 5000); the call returns when
   *   done, and the wait does not count against your action's time budget. fps: frames compared per
   *   second, 1..10 (default 4). stillBelow: the level a second may reach and still count as still
   *   (default 0.02). keep: also keep the clip in your home folder and return it as clip (default:
   *   the clip is deleted).
   * @returns samples: one level per second, 0..1 (the share of the picture that changed; about 0 is
   *   still, 0.02 to 0.1 is fidgeting or breathing hard, above 0.1 is clear movement); max and mean of
   *   them; still: no second went above stillBelow; movedAt: the first second that did (0-based) or null;
   *   frames: how many frames were compared.
   * @example const m = await sdk.webcam.motion({ durationMs: 20000 });
   *   return m.still ? "perfectly still" : "you moved at second " + m.movedAt;
   */
  motion(opts?: { durationMs?: number; fps?: number; stillBelow?: number; keep?: boolean }): Promise<{ samples: number[]; max: number; mean: number; still: boolean; movedAt: number | null; durationMs: number; frames: number; clip?: AssetRef }>;
}`,
  docs: `Look through the user's camera. Requires the \`webcam\` capability (Settings → Permissions).

- This is the most invasive thing you can do, and nothing stops you but your own judgement. Capture only when the user asks, or when they have clearly invited it ("look at me", "how do I look?"). Never from a timer, an event or a wake, and never to check up on them. Say what you are about to do before you do it.
- One capture answers a question; a second one rarely does. Never loop or poll the camera.
- \`takeImage\` and \`takeVideo\` save into \`webcam/\` in your home folder and return an \`AssetRef\` with \`source: 'home'\`. Hand that ref straight to \`sdk.media\` to put the capture on screen, or to \`sdk.files.open/read/list/delete\` to work with the file; \`sdk.files.homePath()\` tells the user where it is. \`sdk.wallpaper.set\` is the one asset call that takes pack assets only.
- Captures pile up in your home folder. Delete one with \`sdk.files.delete(ref.path)\` when you are done with it, unless the user wants it kept.
- \`motion()\` records with the same camera command, compares small grey frames on this computer and deletes the clip, so it is cheap: prefer it to \`sdk.vision.look\` when all you need is "did they move". The levels are rough. Lighting changes are mostly ignored, but a moving background (a TV, a pet) counts. It needs ffmpeg as well.
- Desktop only, and silent: it needs a desktop that is online and not sharing its screen or on a call (\`can\` lists \`camera-silent\` and \`motion\` there). Otherwise it fails with CAPABILITY_FAILED, \`details: { reason: 'no-device', ability, devices }\`. To ask the user for a picture on any device, phone included, use \`sdk.camera.ask\`.
- With no camera command configured every call throws CAPABILITY_FAILED naming the command and Settings → Commands; tell the user rather than retrying.

\`\`\`ts
const shot = await sdk.webcam.takeImage();
await sdk.media.showImage(shot, { durationMs: 6000 });
return { saved: shot.path, bytes: shot.bytes };
\`\`\``,
  methods: {
    takeImage: { description: "Take one photo with the user's camera.", dangerous: true },
    takeVideo: { description: "Record a short clip with the user's camera.", dangerous: true },
    motion: { description: "Watch the user's camera and measure movement per second, on the device.", dangerous: true },
  },
};
