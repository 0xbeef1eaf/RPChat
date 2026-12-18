import type { BehaviourHook } from './capability.js';
import type { CharacterId, PackId } from './ids.js';
import type { CharacterLibrary } from './library.js';

export const PACK_FORMAT_VERSION = 1 as const;
export const PACK_MANIFEST_FILENAME = 'pack.json';
export const CHARACTER_MANIFEST_FILENAME = 'character.json';
export const PACK_FILE_EXTENSION = '.rppack';

export interface PackAuthor {
  name: string;
  url?: string;
  email?: string;
}

/** Contents of `pack.json`. Validated by `@rp/pack` (zod). */
export interface PackManifest {
  formatVersion: typeof PACK_FORMAT_VERSION;
  id: PackId;
  name: string;
  version: string;
  description?: string;
  author?: PackAuthor;
  license?: string;
  homepage?: string;
  tags?: string[];
  /**
   * The directory (relative to the pack root) containing the pack's `character.json`.
   * A pack has exactly one character, so this array always holds exactly one entry; it stays an
   * array for format compatibility (`packId/characterId` refs, `characters/<id>/…` layout).
   */
  characters: string[];
  /** Directory (relative to pack root) that holds media assets. Default `media`. */
  mediaRoot?: string;
  minAppVersion?: string;
}

export interface ExampleDialogueTurn {
  user: string;
  character: string;
}

/**
 * How a character sounds in `sdk.voice.speak()`, which the server makes with Chatterbox Turbo,
 * cloning the voice from `reference`. Without a `reference` the character cannot speak.
 */
/**
 * `character.json` `images`: what the server's image generator (ComfyUI) needs to draw this
 * character. `sdk.images.generate({ kind: "selfie" })` puts `prompt` in front of what the
 * character asks for, so every picture has the same face; `kind: "picture"` leaves it out.
 */
export interface CharacterImages {
  /** The character's look, as the checkpoint understands it (tags or a sentence): hair, eyes, face, build, style. */
  prompt: string;
  /** Always kept out of the character's pictures (added to the server's own negative prompt). */
  negative?: string;
  /** A checkpoint file name as ComfyUI lists it, instead of the server's default (Settings → Images). */
  checkpoint?: string;
  /**
   * A ComfyUI workflow in API format (.json, "Save (API)"), instead of the server's plain
   * text-to-image graph. String values that are exactly "{{prompt}}", "{{negative}}", "{{seed}}",
   * "{{width}}", "{{height}}", "{{steps}}", "{{cfg}}", "{{checkpoint}}" or "{{reference}}" are filled in
   * (numbers as numbers); its first SaveImage output is the picture.
   */
  workflow?: string;
  /** An image of the character for a workflow's "{{reference}}" (uploaded to ComfyUI), e.g. an expression. */
  reference?: string;
  /** Default size of a picture, 256..2048 px, multiples of 8 (default 832 × 1216, portrait). */
  width?: number;
  height?: number;
}

/**
 * `character.json` `videos`: what `sdk.videos.generate()` needs to make short clips of this
 * character on the server's ComfyUI (the same one that draws pictures). There is no built-in video
 * graph: without `workflow` the call fails.
 */
export interface CharacterVideos {
  /**
   * A ComfyUI video workflow in API format (.json). String values that are exactly "{{prompt}}",
   * "{{seed}}", "{{seconds}}", "{{fromImage}}", "{{image}}", "{{width}}" or "{{height}}" are filled in
   * (numbers and booleans as such; "{{prompt}}" inside a longer string as text). "{{image}}" is the
   * start image uploaded to ComfyUI's input folder (a blank picture for text to video, so it always
   * names a file). Its MP4 output (a SaveVideo node, ideally titled "Save MP4") is the video.
   */
  workflow: string;
  /** The character's look as a sentence, put in front of every prompt. Optional: leave it out when the prompts restate it. */
  prompt?: string;
  /** Default size for text to video, 256..1280 px, multiples of 32 (default 512 × 768, portrait). */
  width?: number;
  height?: number;
  /**
   * The workflow's frame rate, 1..60 (default 24): "{{fps}}", and "{{frames}}" (a clip's frame
   * count) is worked out from it when a call gives seconds rather than frames.
   */
  fps?: number;
  /**
   * Named daily counts beside the character's main one, e.g. `{ "feed": { "perDay": 12 } }`:
   * `sdk.videos.generate({ budget: "feed" })` counts against that bucket only. At most
   * `VIDEO_BUDGETS_MAX` names matching `VIDEO_BUDGET_NAME_PATTERN`. The server setting
   * `videos.budgetMaxPerDay` caps every `perDay` (unless the server's `videos.unlimited` is on).
   * A budget without perDay (or with 0) has no cap of its own.
   */
  budgets?: Record<string, CharacterVideoBudget>;
}

/** Names a `videos.budgets` entry may have. */
export const VIDEO_BUDGET_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
/** The most budgets one character may declare. */
export const VIDEO_BUDGETS_MAX = 4;
export const VIDEO_BUDGET_PER_DAY_MAX = 50;
export const VIDEO_BUDGET_QUEUED_MAX = 3;

/** One `videos.budgets` bucket. */
export interface CharacterVideoBudget {
  /**
   * Clips this bucket may make a day, 1..50 (the server setting `videos.budgetMaxPerDay` caps it).
   * Leave it out, or 0, for no cap of its own: then only the server's setting limits it.
   */
  perDay?: number;
  /** Clips of this bucket that may be in line at once (the one being made included), 1..3. Default 1. */
  queued?: number;
}

export interface CharacterVoice {
  /** @deprecated Ignored: a model of the removed desktop voice engine. Still accepted so older packs load. */
  model?: string;
  /**
   * The recording the server's Chatterbox voice clones: 5 to 10 seconds of clean speech by one
   * speaker (only the first 10 s are used), relative to the character directory. A 16-bit PCM wav
   * (the server also reads flac, mp3, m4a and ogg, but the pack format takes wav). This is what makes
   * the character sound like itself. A legacy `.qvoice` profile is still accepted but not spoken with.
   */
  reference?: string;
  /**
   * Moods of the same voice, for the server's Chatterbox voice: mood name (a lower-case slug such as
   * `happy`, `sad`, `teasing`) → a .wav of the same speaker saying something in that mood, 5 to 10 s,
   * relative to the character directory. Chatterbox copies the delivery of its clip as well as the
   * voice, so these are how a character sounds happy or sad and still like itself.
   * `sdk.voice.speak(text, { emotion })` and `[emotion: name]` markers in the text pick one; anything
   * else (and `[emotion: default]`) is said with `reference`, which these need.
   */
  emotions?: Record<string, string>;
  /** @deprecated Ignored: the transcript of `reference` for the removed desktop voice engine. */
  referenceText?: string;
  /**
   * Where `reference` came from, for authors who want the provenance recorded alongside the clip.
   * Never set by the app; purely informational.
   */
  referenceSource?: string;
  /** Credit line for `reference`, when its licence asks for attribution. */
  attribution?: string;
  /** @deprecated Ignored: a speaker id of the removed desktop voice engine. */
  speaker?: number;
  /** @deprecated Ignored: a speed of the removed desktop voice engine. */
  rate?: number;
  /** @deprecated Ignored: flow-matching steps of the removed desktop voice engine. */
  steps?: number;
  /**
   * Sampling seed for the server's voice. Unset (or any seed) says a line with the same delivery
   * every time it is spoken; -1 lets every utterance vary.
   */
  seed?: number;
  /**
   * Sampling temperature for the server's voice (default 0.8). Lower is steadier and flatter,
   * higher is more expressive and less predictable.
   */
  temperature?: number;
}

export interface ModelHints {
  temperature?: number;
  maxTokens?: number;
  /** Preferred provider model id; the user's settings may override. */
  model?: string;
}

/** Contents of `character.json`. Paths are relative to the character directory. */
export interface CharacterDefinition {
  id: CharacterId;
  name: string;
  tagline?: string;
  /** Image, or a `.webm` animation (muted, looping) — shown in the chat, sidebar and pack list. */
  avatar?: string;
  /** Markdown file containing the persona / system prompt body. */
  persona: string;
  greeting?: string;
  exampleDialogue?: ExampleDialogueTurn[];
  /** Hook → TypeScript file (relative to character dir) executed in the sandbox. */
  behaviours?: Partial<Record<BehaviourHook, string>>;
  /** Persistent on-screen avatar (used by `sdk.avatar`). Paths are relative to the character directory. */
  avatarSet?: {
    /** Expression name → image (png/gif/webp/apng) or short video (webm). Should include `neutral`. */
    expressions: Record<string, string>;
    defaultExpression?: string;
    /** Rendered width in CSS px. Default 240. */
    size?: number;
  };
  /**
   * Which SDK functions the character's prompt describes. Entries are a module id (`avatar`, the
   * whole module) or one function (`avatar.show`); omit the key for "everything the user allows".
   *
   * This trims the prompt, not the permissions: code still reaches every function the user allows,
   * so a pack may keep `wallpaper` out of the character's reference while a `lib` function of its
   * own calls `sdk.wallpaper.set`. The prompt lists this selection intersected with the user's
   * permissions — showing the character a function it would be denied helps nobody. `lib` is
   * always in the prompt.
   */
  promptFunctions?: string[];
  /**
   * Which of the character's own `lib` functions the prompt lists under `<library>`, by name; omit
   * the key to list every export not marked `@internal`. Like `promptFunctions` it trims the prompt
   * only: an unlisted function is still `lib.<name>(...)` in every run, model-written actions
   * included (unlike `@internal`, which also keeps the model's own code from calling it).
   */
  promptLibrary?: string[];
  /** Baselines for the mood model (`sdk.mood`). */
  mood?: { baseline?: number; energyBaseline?: number };
  /** How the character sounds in `sdk.voice.speak()`. Paths are relative to the character directory. */
  voice?: CharacterVoice;
  /** How the character looks in pictures made with `sdk.images.generate()`. Paths are relative to the character directory. */
  images?: CharacterImages;
  /** The video workflow `sdk.videos.generate()` runs. Paths are relative to the character directory. */
  videos?: CharacterVideos;
  modelHints?: ModelHints;
}

export type AssetKind = 'image' | 'video' | 'audio' | 'text' | 'other';

export interface AssetEntry {
  /** Path relative to the pack root, forward slashes. */
  path: string;
  kind: AssetKind;
  bytes: number;
  mime: string;
  /**
   * Lower-case tags: the asset's folder names (implicit) plus whatever `media.json` assigns.
   * Sorted, deduplicated. Empty when neither applies.
   */
  tags: string[];
  /** Author-written one-liner from `media.json`, if any. */
  description?: string;
  /** Tempo in beats per minute from `media.json`, if the author gave one (audio and video). */
  bpm?: number;
  /** Pixel width of an image or video asset, when readable from its headers. */
  width?: number;
  /** Pixel height of an image or video asset, when readable from its headers. */
  height?: number;
  /** Length in milliseconds of a video or audio asset, when readable from its headers. */
  durationMs?: number;
  /**
   * `avatar` for a character's card avatar and `avatarSet` expression frames; `voice` for a
   * `.qvoice` speaker profile (`voice.reference`). They stay resolvable by path (the avatar overlay,
   * the voice engine and the editor need them) but `sdk.pack` listings, searches and tag summaries
   * leave them out: they are the character's face and voice, not media to show.
   */
  role?: 'avatar' | 'voice';
}

export const MEDIA_MANIFEST_FILENAME = 'media.json';

/** One rule in `media.json`: applies tags/description to every asset matching `match`. */
export interface MediaManifestEntry {
  /** Pack-relative path or glob (`*`, `**`, `?`; a bare directory matches everything under it). */
  match: string;
  tags?: string[];
  description?: string;
  /** Tempo in beats per minute for matching audio/video, so a character can time things to it. */
  bpm?: number;
}

/**
 * Optional `media.json` at the pack root describing the media so a character can pick assets
 * by meaning. Tags from all matching entries and from the asset's folder names are merged.
 */
export interface MediaManifest {
  entries: MediaManifestEntry[];
  /** Tag vocabulary: tag → short meaning, shown to the model. */
  tags?: Record<string, string>;
  /** When false, folder names are not turned into tags. Default true. */
  folderTags?: boolean;
}

/** A tag as summarised for the prompt and `sdk.pack.tags()`. */
export interface TagSummary {
  tag: string;
  count: number;
  description?: string;
}

/** A fully loaded, validated pack (manifest + its character + resolved persona text + asset index). */
export interface LoadedPack {
  root: string;
  manifest: PackManifest;
  /** The pack's one character (the same object as `characters[0]`). */
  character: LoadedCharacter;
  /** Kept for compatibility: always exactly one entry, `character`. */
  characters: LoadedCharacter[];
  assets: AssetEntry[];
  /** Tag vocabulary from `media.json`, if present. */
  tagDescriptions?: Record<string, string>;
  readme?: string;
}

export interface LoadedCharacter {
  /** Directory relative to pack root. */
  dir: string;
  definition: CharacterDefinition;
  personaText: string;
  /** Hook → script source text. */
  behaviourSources: Partial<Record<BehaviourHook, string>>;
  /** The character's function library (the `lib` global): the files of `characters/<id>/lib/`, bundled. */
  library: CharacterLibrary;
  /** Avatar path relative to the pack root, if any. */
  avatarPath?: string;
}

/**
 * What a thin desktop client needs of a server-installed pack (`packs:clientView`): the manifest,
 * the character definitions (avatar sets, voice, …) and the asset index, but not the persona,
 * scripts or library. The desktop caches it beside the pack's lazily fetched assets so its local
 * capability handlers (`avatar`, `media`, `widgets`, …) can resolve paths as they did in-process.
 */
export interface ClientPackView {
  packId: PackId;
  manifest: PackManifest;
  characters: Array<{ dir: string; definition: CharacterDefinition; avatarPath?: string }>;
  assets: AssetEntry[];
  tagDescriptions?: Record<string, string>;
}

/** Record kept by the app for an installed pack. */
export interface InstalledPackRecord {
  packId: PackId;
  version: string;
  name: string;
  root: string;
  installedAt: string;
  characterIds: CharacterId[];
  /**
   * Switched off without being removed: the files, sessions, memories, state, secrets, to-dos and
   * calendars all stay, but the pack is not loaded. Its characters are not listed, cannot be
   * chatted with and run nothing; their timers wait until it is switched back on. Absent = on.
   */
  disabled?: true;
}

/** What the renderer needs to list characters. */
export interface CharacterSummary {
  ref: string;
  packId: PackId;
  packName: string;
  characterId: CharacterId;
  name: string;
  tagline?: string;
  /** `rp-asset://` URL, if the character has an avatar. */
  avatarUrl?: string;
}
