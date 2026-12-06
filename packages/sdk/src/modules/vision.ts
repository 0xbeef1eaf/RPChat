import type { CapabilityModuleSpec } from '@rp/shared';

export const visionModule: CapabilityModuleSpec = {
  id: 'vision',
  version: '1.1.0',
  title: 'Vision',
  summary: 'Look at an image or a video (a pack asset, a webcam capture, a photo in your home folder) with a vision model and get a description or a typed answer; read a photo\'s EXIF (time, GPS, camera) locally.',
  permission: 'pack',
  apiTypeName: 'VisionApi',
  typings: `/**
 * A vision model looks at a picture for you. The user picks the model under Settings → Providers →
 * Vision (by default the session's own model, when it can see), and can require a model on their own
 * machine. Pictures are turned upright, scaled down to the user's "max image size" (default 1024 px on
 * the longest side) and re-encoded without metadata before they are sent; the file itself is never changed.
 * look() failures throw CAPABILITY_FAILED with details.reason: "not-configured" (no vision model),
 * "not-local" (local only is on and the model is in the cloud), "refused" (the model declined to look),
 * "no-ffmpeg" (a video, or an image format the app cannot decode, needs ffmpeg), "decode" (the file
 * could not be read as a picture), "provider" (the model call failed) or "empty". A function the user
 * switched off under Settings → Permissions throws PERMISSION_DENIED; a missing file NOT_FOUND.
 */
interface VisionApi {
  /**
   * Describe an image (or frames of a video) with a vision model; the user picks the model in Settings.
   * @param asset An AssetRef (sdk.pack, sdk.webcam.takeImage/takeVideo, sdk.mediaSources), a pack path,
   *   "home:<path>", or a plain path that is not in the pack but is in your home folder ("proof/IMG_1.jpg").
   *   Images and videos only.
   * @param opts question: what to look for (up to 2000 characters); answer: ask for structured output,
   *   e.g. { pass: "boolean", score: "number", people: "boolean" } — each key comes back with exactly that
   *   type, and a key the model left out or answered with the wrong type is omitted (never guessed), so check
   *   it before trusting it; frames: video only, how many evenly spaced frames to send, 1..16 (default 4).
   *   All frames go to the model together and get one answer for the whole clip. maxSize: longest side in
   *   pixels for this call (256..2048), instead of the user's setting — higher for small text, lower for speed.
   * @returns description: what the model saw; answer: present exactly when opts.answer was given.
   *   Waiting for the model does not count against your action's time budget.
   * @example const r = await sdk.vision.look(await sdk.webcam.takeImage(), { question: "Is the person holding a sign that says 'day 3'?", answer: { pass: "boolean" } });
   *   return r.answer?.pass === true ? "verified" : r.answer?.pass === false ? "no sign" : "unsure: " + r.description;
   * @example const clip = await sdk.webcam.takeVideo(5); const v = await sdk.vision.look(clip, { question: "Do they wave?", answer: { waved: "boolean" }, frames: 6 });
   */
  look(asset: AssetRef | string, opts?: {
    question?: string;
    /** Ask for structured output, e.g. { pass: "boolean", score: "number", people: "boolean" }. */
    answer?: Record<string, "boolean" | "number" | "string">;
    /** Video only: how many evenly spaced frames to send (default 4). */
    frames?: number;
    /** Longest side in pixels for this call, 256..2048 (default: the user's setting, 1024 unless changed). */
    maxSize?: number;
  }): Promise<{ description: string; answer?: Record<string, Json> }>;
  /**
   * Read an image's metadata (EXIF) without running a model. Nothing is sent anywhere.
   * Reads JPEG and HEIC/HEIF, and the rare PNG/WebP that carries EXIF; others report nulls.
   * @param asset Same as look(), images only.
   * @returns width/height as displayed (rotation applied; 0 if the header is unreadable); takenAt: EXIF
   *   DateTimeOriginal as ISO 8601 — with the offset when the camera recorded one ("2026-12-05T14:03:07+01:00"),
   *   else the camera's local time with no zone; gps in decimal degrees; camera "Make Model"; stripped: no EXIF at all.
   * @example const m = await sdk.vision.meta("proof/IMG_0412.jpg"); if (m.stripped) return "send the original photo, not a screenshot";
   */
  meta(asset: AssetRef | string): Promise<{
    width: number; height: number;
    /** EXIF DateTimeOriginal as ISO (null if absent). */
    takenAt: string | null;
    /** EXIF GPS in decimal degrees (null if absent); accuracyM from GPSHPositioningError when present. */
    gps: { lat: number; lon: number; accuracyM?: number } | null;
    /** e.g. "Apple iPhone 13" (Make + Model), null if absent. */
    camera: string | null;
    /** True when the file has no EXIF at all (stripped by a messaging app, a screenshot, etc.). */
    stripped: boolean;
    /**
     * Only for a trusted capture from the phone companion (sdk.phone.capture, a photo sent from its chat):
     * the facts the phone signed. verified: the signature was checked again just now. Any other file has no capture.
     */
    capture?: { takenAt: string; location: { lat: number; lon: number; accuracyM?: number } | null; device: string; verified: boolean };
  }>;
}`,
  docs: `See a picture: a pack asset, an \`sdk.webcam\` capture, or a photo the user dropped into your home folder. Requires the \`vision\` capability (Settings → Permissions).

- Ask a precise \`question\`, and ask for an \`answer\` object when your code has to branch on the result: \`{ pass: "boolean" }\` comes back as a real boolean. A key the model could not answer is missing, not guessed — treat a missing key as "unknown".
- A video is sampled into \`frames\` evenly spaced stills (default 4) and judged as one clip; more frames see more and cost more.
- Every call sends the picture to the model the user chose, so only look when there is a reason to. A webcam capture still needs the user's invitation (see \`sdk.webcam\`).
- \`meta()\` reads date, GPS and camera from the file itself and sends nothing anywhere. Location is personal: use it only for what the user agreed to, and never put coordinates into a model prompt or a message unasked. Many apps strip EXIF (\`stripped: true\`), so treat missing data as unknown rather than as proof of anything. A trusted capture from the phone companion also has \`capture\`: the time, place and phone it signed.
- On failure, read \`err.details.reason\`: \`refused\` means the model would not look (tell the user, or fall back to asking them); \`not-configured\` / \`not-local\` mean the user has to change Settings → Providers → Vision. Do not retry those in a loop.

\`\`\`ts
const shot = await sdk.webcam.takeImage();
try {
  const r = await sdk.vision.look(shot, { question: "Is there a handwritten note with today's date?", answer: { pass: "boolean", date: "string" } });
  return r.answer?.pass === true ? "verified" : "not verified: " + r.description;
} catch (e) {
  if (e.details?.reason === "refused") return "the vision model would not look at it";
  throw e;
}
\`\`\``,
  methods: {
    look: { description: 'Describe an image or video frames with a vision model, optionally as a typed answer.' },
    meta: { description: "Read an image's EXIF (size, time taken, GPS, camera) locally, without a model." },
  },
};
