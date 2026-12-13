import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.videos`: short clips with sound made by the server's ComfyUI (Settings → Images, the same
 * one that draws pictures) from the character's own video workflow (`character.json`
 * `videos.workflow`). Text to video, or a still (a picture from `sdk.images.generate`, a pack
 * image) brought to life. Saved in the character's home under `videos/`.
 */
export const videosModule: CapabilityModuleSpec = {
  id: 'videos',
  version: '1.0.0',
  title: 'Videos',
  summary: 'Make a short video clip with sound: from a prompt, or by animating a picture (a selfie you just made). Saved in your home; send it in the chat, where it plays inline.',
  permission: 'pack',
  apiTypeName: 'VideosApi',
  typings: `/** A clip the video generator made. */
interface GeneratedVideo {
  /** The MP4 (H.264 with AAC sound) in your home ("videos/….mp4"): send it with sdk.chat.say(text, { attach: [file] }), sdk.messaging.notify, or play it with sdk.media.playVideo. */
  file: AssetRef;
  /** How long the clip is, seconds (the workflow may round the length up). */
  seconds: number;
  /** The full prompt it was made from (your look from character.json first, when it has one). */
  prompt: string;
  /** The seed: pass it again with the same prompt and image for the same clip. */
  seed: number;
  /** The clip's size, when the generator reported it. */
  width?: number;
  height?: number;
  /** True when it animated a start image, false for text to video. */
  fromImage: boolean;
  /** How long it took to make, ms (from the moment it started, not counting the queue). */
  durationMs: number;
  /** Clips made for you today, this one included, and how many you may make a day. */
  usedToday: number;
  dailyLimit: number;
}

/**
 * Short videos with sound made by the server's video generator (ComfyUI, from your character.json
 * videos.workflow). A clip takes minutes (about 2 for 4 seconds, 3 for 6), the GPU makes one thing
 * at a time (pictures wait behind a clip), and there is a daily limit, so make them sparingly: start
 * one with wait: false, keep talking, and send it from your 'video-ready' handler. Nothing fails
 * silently: the call throws CAPABILITY_FAILED naming why.
 */
interface VideosApi {
  /**
   * Make a clip. With image, it animates that still (it becomes the first frame, so the clip stays
   * on model); without, it is text to video.
   * @param req prompt: the scene in plain sentences, not tags: who is in shot and how they look,
   *   what they do in order, the camera, the light, then the sound ("Audio: soft giggle, rain on the
   *   window"); up to 1500 characters. Restate the look even when animating a picture. Adults only.
   *   seconds: 1..10 (default 4; clamped). image: the start image, an AssetRef or path (a picture
   *   sdk.images.generate made, e.g. its .file, or a pack image). seed: repeat a clip (default random).
   *   width/height: text to video only, 256..1280, multiples of 32 (default from your character, else
   *   512 × 768). wait: false returns { id, requestId } at once and the clip arrives as a
   *   'video-ready' event { id, requestId, file, seconds, … } (or 'video-failed' { id, requestId,
   *   error, reason }); id is your own name for it (default "video").
   * @returns The clip (with wait: false, { id, requestId, queued, usedToday, dailyLimit }: queued is
   *   how many jobs (pictures or clips) run before it).
   * @throws CAPABILITY_FAILED { reason: 'not-configured' } when no generator is set up or your
   *   character.json has no videos.workflow, { reason: 'unreachable' } when it cannot be reached,
   *   { reason: 'failed' } when it could not make the clip (or took longer than 6 minutes),
   *   { reason: 'busy' } when clips are already waiting, { reason: 'daily-limit', used, limit } when
   *   you made your clips for today.
   * @example const pic = await sdk.images.generate({ prompt: "selfie, cafe, waving at the camera", outfit: "leather jacket" });
   *   await sdk.videos.generate({ image: pic.file, seconds: 4, wait: false, id: "wave",
   *     prompt: "An adult woman with long pink hair in a black leather jacket smiles, lifts her hand and waves at the viewer, then giggles. Soft daylight, handheld camera. Audio: quiet cafe ambience, a soft giggle." });
   * @example // in your 'video-ready' handler:
   *   await sdk.chat.say("and moving ♡", { attach: [event.data.file] });
   */
  generate(req: { prompt: string; seconds?: number; image?: AssetRef | string; seed?: number; width?: number; height?: number; wait?: boolean; id?: string }): Promise<GeneratedVideo | { id: string; requestId: string; queued: number; usedToday: number; dailyLimit: number }>;
  /** Whether clips can be made now, and why not when they cannot; how many jobs wait, and your clips today. */
  status(): Promise<{ available: boolean; reason?: string; queued: number; usedToday: number; dailyLimit: number }>;
}`,
  docs: `Make short video clips with sound with the server's video generator. Requires a \`videos.workflow\` in your character.json.

- \`generate({ prompt, image, seconds })\` animates a still (a picture you just made with \`sdk.images.generate\`: pass its \`file\`); without \`image\` it is text to video.
- Write the prompt as a short scene in plain sentences: who is in shot and how they look (restate it, even when animating a picture), what happens in order, the camera, the light, then "Audio: …". One or two actions fit in a few seconds. Adults only.
- It is slow: about 2 minutes for 4 seconds. Start it with \`wait: false\` and send the clip from your \`video-ready\` handler with \`sdk.chat.say(text, { attach: [event.data.file] })\` (it plays inline in the app and on the phone). One clip is made at a time and pictures wait behind it.
- There is a daily limit per character (\`usedToday\` / \`dailyLimit\` in every answer); a call past it throws CAPABILITY_FAILED with \`reason: 'daily-limit'\`. Keep clips for moments that matter.
- A CAPABILITY_FAILED names what is missing or went wrong. Tell the user rather than retrying in a loop.

\`\`\`ts
const pic = await sdk.images.generate({ prompt: "mirror selfie, bedroom, soft lamp light, smiling", outfit: "oversized band t-shirt" });
await sdk.videos.generate({ image: pic.file, seconds: 4, wait: false, id: "wave", prompt: "An adult woman … waves at the camera and giggles. Audio: a soft giggle, room tone." });
\`\`\``,
  methods: {
    generate: { description: 'Make a short video clip with the video generator.' },
    status: { description: 'Whether clips can be made now, and the daily count.' },
  },
};
