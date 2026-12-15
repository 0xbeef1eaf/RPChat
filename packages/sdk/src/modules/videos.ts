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
  /** True when it was made towards an end frame (lastImage). */
  toImage: boolean;
  /** Its frame count as asked: frames, or seconds × your workflow's fps (character.json videos.fps, default 24). */
  frames: number;
  /** How long it took to make, ms (from the moment it started, not counting the queue). */
  durationMs: number;
  /** Clips made today in the clip's budget (or your main count), this one included, and how many it may make a day (null: no daily limit). */
  usedToday: number;
  dailyLimit: number | null;
  /** The budget it counted against, when you named one. */
  budget?: string;
  /**
   * The clip's last frame, a PNG in your home ("images/…-last.png"), when your video workflow has a
   * SaveImage node titled "Last frame" (e.g. ImageFromBatch of the decoded frames, batch_index 4095,
   * length 1). Chain clips by passing it as the next clip's image: generate({ image: clip.lastFrame, … }).
   * Absent when the workflow has no such node (or it could not be fetched).
   */
  lastFrame?: AssetRef;
}

/** One daily count's state: your main one, or a budget's. */
interface VideoBudgetStatus {
  /** Whether a clip of this count can start now; reason says why not. */
  available: boolean;
  reason?: string;
  /** Jobs (pictures or clips, anyone's) waiting on the GPU. */
  queued: number;
  /** This count's clips in line (made or waiting) and how many it may have. */
  inLine: number;
  maxInLine: number;
  usedToday: number;
  /** How many clips this count may make a day; null when there is no daily limit. */
  dailyLimit: number | null;
  /** The budget reported, when you asked for one. */
  budget?: string;
}

/**
 * Short videos with sound made by the server's video generator (ComfyUI, from your character.json
 * videos.workflow). A clip takes minutes (about 2 for 4 seconds, 3 for 6), the GPU makes one thing
 * at a time (pictures wait behind a clip), and there is a daily limit, so make them sparingly: start
 * one with wait: false, keep talking, and send it from your 'video-ready' handler. Nothing fails
 * silently: the call throws CAPABILITY_FAILED naming why.
 *
 * Budgets: your character.json may declare named counts beside the main one, e.g.
 * "videos": { "workflow": "…", "budgets": { "feed": { "perDay": 12, "queued": 2 } } } (up to 4 names
 * of lowercase letters, digits and dashes; perDay 1..50, or left out / 0 for no cap of its own;
 * queued 1..3, default 1). generate({ budget: "feed" }) counts against that budget's own day and
 * line, not the main ones; the user's server setting caps every perDay, unless the user turned the
 * server's daily limit off. Where there is no daily limit, dailyLimit is null (in answers, status and
 * events): check available, or dailyLimit === null || usedToday < dailyLimit. All clips still share
 * the one GPU, and the in-line caps (maxInLine / queued) always apply.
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
   *   'video-ready' event { id, requestId, file, seconds, lastFrame?, … } (or 'video-failed' { id, requestId,
   *   error, reason }); id is your own name for it (default "video"). budget: one of your
   *   character.json videos.budgets to count against instead of your main daily count.
   *   lastImage: an end frame (keyframe), an AssetRef or path like image: the clip is made to end on
   *   it, so parts drawn from keyframes meet at the seams (your workflow gets {{lastImage}}, a file
   *   name, and {{hasLastImage}}, a boolean, to switch its last-frame input on). frames: an exact
   *   frame count, 1..600, instead of seconds ({{frames}}; {{fps}} is character.json videos.fps,
   *   default 24; without frames, {{frames}} is seconds × fps). A part made from keyframes A → B
   *   starts on A and ends on (about) B: join the parts with trimSeams: true so B is not shown twice.
   * @returns The clip (with wait: false, { id, requestId, queued, usedToday, dailyLimit, budget? }:
   *   queued is how many jobs (pictures or clips) run before it).
   * @throws CAPABILITY_FAILED { reason: 'not-configured' } when no generator is set up or your
   *   character.json has no videos.workflow, { reason: 'unreachable' } when it cannot be reached,
   *   { reason: 'failed' } when it could not make the clip (or took longer than the server's
   *   videos.timeoutMinutes setting, default 15, once it started),
   *   { reason: 'busy' } when this count's clips are already in line, { reason: 'daily-limit', used,
   *   limit, budget? } when you made its clips for today. INVALID_ARGUMENT when budget is not one
   *   your character.json declares (the message lists them).
   * @example const pic = await sdk.images.generate({ prompt: "selfie, cafe, waving at the camera", outfit: "leather jacket" });
   *   await sdk.videos.generate({ image: pic.file, seconds: 4, wait: false, id: "wave",
   *     prompt: "An adult woman with long pink hair in a black leather jacket smiles, lifts her hand and waves at the viewer, then giggles. Soft daylight, handheld camera. Audio: quiet cafe ambience, a soft giggle." });
   * @example // in your 'video-ready' handler:
   *   await sdk.chat.say("and moving ♡", { attach: [event.data.file] });
   */
  generate(req: { prompt: string; seconds?: number; frames?: number; image?: AssetRef | string; lastImage?: AssetRef | string; seed?: number; width?: number; height?: number; wait?: boolean; id?: string; budget?: string }): Promise<GeneratedVideo | { id: string; requestId: string; queued: number; usedToday: number; dailyLimit: number | null; budget?: string }>;
  /**
   * Put clips you made end to end as one MP4 in your home (videos/), sound included: chained parts
   * (each started on the last one's lastFrame) reach the user as one video. Lossless when the parts
   * match (they do when one workflow made them), else re-encoded at the first part's size. Takes
   * seconds, runs beside the GPU, and counts against no daily limit or budget.
   * @param parts 2..12 clips: their GeneratedVideo.file (or "videos/….mp4" paths in your home), in order.
   * @param opts id: a word for the file name (default "joined"). trimSeams: true drops the first
   *   frame (and as much sound) of every part after the first: for parts that start on the frame the
   *   one before ended on (keyframes, or lastFrame chains). It always re-encodes.
   * @returns The joined clip: send it with sdk.chat.say(text, { attach: [file] }).
   * @throws INVALID_ARGUMENT when a part is not a clip in your home's videos/ (or was pruned).
   *   CAPABILITY_FAILED { reason: 'no-ffmpeg' } when the server has no ffmpeg, { reason: 'failed' }
   *   when ffmpeg could not join them, { reason: 'too-large' } past 50 MB.
   * @example const a = (await sdk.videos.generate({ image: still, seconds: 7, prompt: "…part 1…" })) as GeneratedVideo;
   *   const b = (await sdk.videos.generate({ image: a.lastFrame!, seconds: 7, prompt: "…part 2…" })) as GeneratedVideo;
   *   const whole = await sdk.videos.join([a.file, b.file], { id: "beach-walk" });
   *   await sdk.chat.say("the whole thing ♡", { attach: [whole] });
   */
  join(parts: Array<AssetRef | string>, opts?: { id?: string; trimSeams?: boolean }): Promise<AssetRef>;
  /**
   * Whether a clip can be made now (and why not), how many jobs wait, and the day's count: of
   * budget when given, else of your main count plus budgets, each declared budget's
   * { usedToday, dailyLimit, queued (its clips in line), maxQueued }.
   * @throws INVALID_ARGUMENT when budget is not one your character.json declares.
   */
  status(req?: { budget?: string }): Promise<VideoBudgetStatus & { budgets?: Record<string, { usedToday: number; dailyLimit: number | null; queued: number; maxQueued: number }> }>;
}`,
  docs: `Make short video clips with sound with the server's video generator. Requires a \`videos.workflow\` in your character.json.

- \`generate({ prompt, image, seconds })\` animates a still (a picture you just made with \`sdk.images.generate\`: pass its \`file\`); without \`image\` it is text to video.
- Write the prompt as a short scene in plain sentences: who is in shot and how they look (restate it, even when animating a picture), what happens in order, the camera, the light, then "Audio: …". One or two actions fit in a few seconds. Adults only.
- It is slow: about 2 minutes for 4 seconds. Start it with \`wait: false\` and send the clip from your \`video-ready\` handler with \`sdk.chat.say(text, { attach: [event.data.file] })\` (it plays inline in the app and on the phone). One clip is made at a time and pictures wait behind it.
- There is usually a daily limit per character (\`usedToday\` / \`dailyLimit\` in every answer; \`dailyLimit\` is \`null\` when the user turned it off); a call past it throws CAPABILITY_FAILED with \`reason: 'daily-limit'\`. Keep clips for moments that matter.
- Regular work (a feed) can get its own count: declare \`"budgets": { "feed": { "perDay": 12 } }\` under \`videos\` in character.json and pass \`budget: "feed"\`; \`status({ budget })\` reports it. Leave \`perDay\` out for a budget with no cap of its own (the server's setting still applies).
- Longer scenes: make ~7 s parts and chain them. Give your workflow a SaveImage node titled "Last frame" and every clip (and \`video-ready\`) carries \`lastFrame\`, a PNG in your home; pass it as the next part's \`image\`. Then \`join([a.file, b.file, …])\` puts the parts together as one clip to send.
- A CAPABILITY_FAILED names what is missing or went wrong. Tell the user rather than retrying in a loop.

\`\`\`ts
const pic = await sdk.images.generate({ prompt: "mirror selfie, bedroom, soft lamp light, smiling", outfit: "oversized band t-shirt" });
await sdk.videos.generate({ image: pic.file, seconds: 4, wait: false, id: "wave", prompt: "An adult woman … waves at the camera and giggles. Audio: a soft giggle, room tone." });
\`\`\``,
  methods: {
    generate: { description: 'Make a short video clip with the video generator.' },
    join: { description: 'Join clips you made into one MP4, sound included (ffmpeg on the server).' },
    status: { description: 'Whether clips can be made now, and the daily count (of a budget, or the main one and every budget).' },
  },
};
