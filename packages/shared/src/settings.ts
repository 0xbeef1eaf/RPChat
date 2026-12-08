import type { RunLimits } from './action.js';
import type { ProviderConfig } from './llm.js';
import type { BrowserFetchOrigin } from './browser.js';
import { DEFAULT_MEMORY_SETTINGS, type MemorySettings } from './memory.js';

/**
 * Keeping a long conversation inside the context window: the oldest messages are replaced by a
 * rolling summary written in the background, and the code and results of past actions are dropped
 * from the transcript (they are still shown in the app and kept in storage).
 */
export interface HistorySettings {
  /** Master switch for background summarisation. Default true. */
  compress: boolean;
  /**
   * Start summarising once the transcript is estimated above this many tokens. Default 0: derive
   * it from the room the transcript actually has (`contextTokenBudget` minus the system prompt),
   * so raising the budget or switching to a larger model moves the threshold with it. A fixed
   * number here overrides that.
   */
  compressAboveTokens: number;
  /** Messages at the end of the transcript that are never summarised. Default 16. */
  keepRecentMessages: number;
  /** Approximate token budget for the summary itself. Default 700. */
  summaryBudgetTokens: number;
  /**
   * How many of the most recent assistant messages keep the code and results of their actions.
   * Older ones keep only their visible text. Default 0: past tool calls are never re-sent (the
   * current turn's calls and results always are, inside the turn).
   */
  keepActionDetailFor: number;
}

export const DEFAULT_HISTORY_SETTINGS: HistorySettings = {
  compress: true,
  compressAboveTokens: 0,
  keepRecentMessages: 16,
  summaryBudgetTokens: 700,
  keepActionDetailFor: 0,
};

/**
 * A cap of `-1` means no cap: the value a policy (or a setting) writes for "unlimited" in any
 * `max*` number, a count or a duration alike. JSON has no infinity, so the sentinel is stored as is
 * and turned into one only where it is compared.
 */
export const UNLIMITED = -1;

/** `limit` as something to compare against: `Infinity` for `UNLIMITED`, the number otherwise. */
export function capOf(limit: number): number {
  return limit === UNLIMITED ? Infinity : limit;
}

/**
 * How much of the screen a character may take at once (`sdk.media`). Each media kind is counted on
 * its own: three images on screen say nothing about whether a video may start. A call over the
 * concurrency cap does not block and does not fail — it joins that kind's queue and starts as soon
 * as one of the open items goes away, which is why `showImage`/`playVideo`/`playAudio`/`overlay`
 * can return a handle whose `state` is `queued`.
 */
export interface MediaConcurrencySettings {
  /** Items of this kind that may be on screen or playing at once. `0` or `-1` = no limit. */
  maxConcurrent: MediaKindLimits;
  /**
   * Items of this kind that may wait for a slot. `0` means nothing waits: a call over the
   * concurrency cap is refused with `CAPABILITY_FAILED` instead of being queued; `-1` lets any
   * number wait. Ignored while the matching `maxConcurrent` is unlimited, since nothing ever
   * queues then.
   */
  maxQueued: MediaKindLimits;
}

/** One number per `MediaKind`. */
export interface MediaKindLimits {
  image: number;
  video: number;
  audio: number;
}

/**
 * Permissive by default, the way the `app` restrictions are: no concurrency cap at all, so a pack
 * that shows six cards at once keeps working until someone sets a limit. The queue lengths only
 * come into play once a cap is set.
 */
export const DEFAULT_MEDIA_SETTINGS: MediaConcurrencySettings = {
  maxConcurrent: { image: 0, video: 0, audio: 0 },
  maxQueued: { image: 8, video: 8, audio: 8 },
};
import type { MessagingChannel } from './senses.js';

/**
 * A user-editable external command. `command` is tokenised like a shell command line
 * (quotes respected) and executed WITHOUT a shell; placeholders such as `{file}`, `{url}`,
 * `{seconds}`, `{text}`, `{monitor}` are substituted inside tokens with the raw value
 * (never re-tokenised, so values cannot inject extra arguments). Set `shell: true` to run
 * the substituted line through the platform shell instead (values are then shell-quoted).
 * An empty `command` means "use the platform default" or, when there is none, "not configured".
 */
export interface CommandTemplate {
  command: string;
  shell?: boolean;
  /** Working directory; defaults to the user's home. */
  cwd?: string;
  /** Kill the process after this many ms. Default 30_000. */
  timeoutMs?: number;
}

/**
 * External commands the app runs on the character's behalf. Input locking and injection
 * (`sdk.input`) are not here: they go through the rpchatd system daemon only.
 */
export interface CommandTemplates {
  /** Set the desktop wallpaper. Placeholders: {file} (absolute path), {monitor} (name or empty). */
  wallpaper: CommandTemplate;
  /** Print the current wallpaper path (optionally of {monitor}) on stdout; captured before the first `set` so `restore` works without a configured file. */
  wallpaperGet: CommandTemplate;
  /** Open a browser window. Placeholders: {url}. */
  browser: CommandTemplate;
  /** Print the active window as JSON `{title, app, class?}` or `title\tapp` on stdout. Not needed on Hyprland. */
  activeWindow: CommandTemplate;
  /** Print now-playing info as JSON `{title, artist, album, app, status}` (default: playerctl). */
  nowPlaying: CommandTemplate;
  /**
   * Print who is using the microphone, camera and screen as JSON `{inCall, screenSharing, cameraInUseBy}`;
   * a missing key is unknown. Empty: built in on Linux (PipeWire and `/proc`).
   */
  callState: CommandTemplate;
  /** Control the system media player: `{action}` (play, pause, play-pause, next, previous, volume) and `{value}` (volume 0.0..1.0, else empty). Default: playerctl. */
  mediaControl: CommandTemplate;
  /** Screenshot to `{file}` (png). Hyprland default: grim. Optional `{monitor}`. */
  screenshot: CommandTemplate;
  /** Text to speech. `{text}`; may write audio to `{file}` (wav) instead of playing. */
  tts: CommandTemplate;
  /** Speech to text: record for `{seconds}` and print the transcript on stdout. */
  stt: CommandTemplate;
  /** Speech to text from a recording: transcribe the audio of `{file}` (wav, mp3, mp4…) and print the transcript on stdout. */
  sttFile: CommandTemplate;
  /** Launch an application: `{app}` `{args}`. Default: direct spawn. */
  launch: CommandTemplate;
  /** Set output volume 0..100: `{level}`. */
  volumeSet: CommandTemplate;
  /** Print output volume 0..100. */
  volumeGet: CommandTemplate;
  /** Set screen brightness 0..100: `{level}`. */
  brightness: CommandTemplate;
  /** Take one photo from the camera and write it to `{file}` (jpg). */
  webcamImage: CommandTemplate;
  /** Record `{seconds}` of camera video and write it to `{file}` (mp4). */
  webcamVideo: CommandTemplate;
}

/** What a command template is for: which SDK methods run it and how the platform default is chosen. */
export interface CommandTemplateInfo {
  /** Label used in Settings → Commands and in error messages. */
  label: string;
  /** SDK methods that run this template, e.g. "sdk.wallpaper.set / restore". */
  usedBy: string;
  /** How the platform default is picked when the command is empty (what is probed for on PATH). */
  defaults: string;
}

/**
 * One entry per `CommandTemplates` key. Shared by the Settings UI (help text) and the host
 * handlers (error messages), so a "not configured" error names the same place the user sees.
 */
export const COMMAND_TEMPLATE_INFO: Record<keyof CommandTemplates, CommandTemplateInfo> = {
  wallpaper: { label: 'Set wallpaper', usedBy: 'sdk.wallpaper.set / restore', defaults: 'noctalia msg wallpaper-set on Wayland with Noctalia, swww or hyprpaper on Hyprland, gsettings or feh on other Linux desktops, built in on Windows and macOS' },
  wallpaperGet: { label: 'Read wallpaper', usedBy: 'sdk.wallpaper.set (remembers the wallpaper to restore) / restore', defaults: 'noctalia msg wallpaper-get with Noctalia, gsettings on GNOME; otherwise the restore file from Settings → Commands' },
  browser: { label: 'Open browser', usedBy: 'sdk.browser.open', defaults: 'xdg-open on Linux, the system default browser on Windows and macOS' },
  activeWindow: { label: 'Active window', usedBy: 'sdk.presence.activeWindow / status and the <senses> prompt line', defaults: 'none (Hyprland IPC is used directly; elsewhere the window is unknown until you set a command)' },
  nowPlaying: { label: 'Now playing', usedBy: 'sdk.presence.nowPlaying / status and the <senses> prompt line', defaults: 'playerctl when installed' },
  callState: { label: 'Calls and screen sharing', usedBy: 'sdk.presence.status (inCall, screenSharing, cameraInUseBy), the call-*/screen-share-*/camera-* events and the <senses> prompt line', defaults: 'built in on Linux: PipeWire (pw-dump) and the processes holding /dev/video*; elsewhere unknown until you set a command' },
  mediaControl: { label: 'Media control', usedBy: 'sdk.media.control', defaults: 'playerctl when installed' },
  screenshot: { label: 'Screenshot', usedBy: 'sdk.screen.look', defaults: 'grim on Hyprland/Wayland, grim/scrot/import on other Linux desktops, screencapture on macOS; not needed where Electron can capture the screen' },
  tts: { label: 'Speak', usedBy: 'sdk.voice.speak', defaults: 'espeak-ng, espeak or spd-say on Linux, say on macOS, PowerShell speech on Windows; otherwise the built-in speech synthesis' },
  stt: { label: 'Listen', usedBy: 'sdk.voice.listen', defaults: 'none (no platform default; a recorder/transcriber command is required)' },
  sttFile: { label: 'Transcribe file', usedBy: 'sdk.webcam.takeVideo with transcribe', defaults: 'none (no platform default; a transcriber that reads {file} is required, e.g. whisper-cli)' },
  launch: { label: 'Launch app', usedBy: 'sdk.desktop.launch', defaults: 'none needed: the app is spawned directly when empty' },
  volumeSet: { label: 'Set volume', usedBy: 'sdk.desktop.setVolume', defaults: 'wpctl or pactl on Linux, osascript on macOS' },
  volumeGet: { label: 'Get volume', usedBy: 'sdk.desktop.getVolume', defaults: 'wpctl or pactl on Linux, osascript on macOS' },
  brightness: { label: 'Brightness', usedBy: 'sdk.desktop.setBrightness', defaults: 'brightnessctl on Linux' },
  webcamImage: { label: 'Camera photo', usedBy: 'sdk.webcam.takeImage', defaults: 'fswebcam, else ffmpeg with v4l2, on Linux; ffmpeg with avfoundation on macOS' },
  webcamVideo: { label: 'Camera video', usedBy: 'sdk.webcam.takeVideo', defaults: 'ffmpeg with v4l2 on Linux, ffmpeg with avfoundation on macOS' },
};

/**
 * Neural text-to-speech through sherpa-onnx, used by `sdk.voice.speak` when no `tts` command
 * template is set. Models are directories unpacked under `<userData>/voices/`; a character picks
 * one with `voice.model` in its `character.json` and falls back to `defaultModel` here.
 */
export interface VoiceSettings {
  /** Voice model directory used by characters that name none. Empty = the only installed model, if there is exactly one. */
  defaultModel: string;
  /** onnxruntime threads per utterance. Kept low by default so text generation keeps the machine. */
  numThreads: number;
  /**
   * Flow-matching steps for models that take them (Pocket TTS). Fewer is faster and flatter; the
   * default is the model's own, which is what the upstream demos use.
   */
  steps?: number;
  /** Turn the neural path off and fall back to the platform `tts` command even when a model is installed. */
  disabled: boolean;
  /**
   * Fetch the speech engine (`sherpa-onnx-offline-tts`, ~25 MB) in the background on first start, so
   * voices work without the user installing anything. Off means neural voices need an engine the
   * user provides through `RP_SHERPA_TTS`, the app's `resources/bin`, or PATH. Nothing is fetched
   * when one of those already has it. Default true.
   */
  autoDownload: boolean;
}

/**
 * The model that looks at images for `sdk.vision.look` and `sdk.screen.look`. With no provider set,
 * the session's own provider and model are used (they must be marked "supports vision").
 */
export interface VisionSettings {
  /** Provider used for every image description; unset = the session's provider. */
  providerId?: string;
  /** Model on that provider; unset = the provider's default model (or the session's model when `providerId` is unset). */
  model?: string;
  /**
   * Only ever send images to a model on this machine or the local network (a loopback, private or
   * `.local` address; the mock provider). A cloud provider is then refused with
   * `CAPABILITY_FAILED` (`details.reason: "not-local"`) instead of being sent the picture. Default false.
   */
  localOnly: boolean;
  /**
   * Longest side, in pixels, of every picture sent to the vision model (stills, video frames,
   * screenshots); larger ones are scaled down, smaller ones are never scaled up. Lower is faster
   * and lighter on a local GPU; higher reads small text better. Clamped to
   * [`VISION_MAX_IMAGE_PX_MIN`, `VISION_MAX_IMAGE_PX_MAX`]. Default 1024.
   */
  maxImagePx: number;
}

export const VISION_MAX_IMAGE_PX_MIN = 512;
export const VISION_MAX_IMAGE_PX_MAX = 2048;
export const DEFAULT_VISION_SETTINGS: VisionSettings = { localOnly: false, maxImagePx: 1024 };

/** `maxImagePx` as used: a whole number in range, the default for anything else. */
export function clampVisionMaxImagePx(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_VISION_SETTINGS.maxImagePx;
  return Math.min(VISION_MAX_IMAGE_PX_MAX, Math.max(VISION_MAX_IMAGE_PX_MIN, Math.round(value)));
}

/**
 * How rpchat reaches the toys: `builtin` runs the bundled Intiface Engine itself (Bluetooth, USB
 * serial and the Lovense dongle, on a loopback-only port); `external` connects to a Buttplug server
 * the user runs (Intiface Central, or an engine on another device) at `serverUrl`.
 */
export type ToysConnection = 'builtin' | 'external';

/**
 * `sdk.toys`: sex toys over the Buttplug protocol, through the engine rpchat bundles or an Intiface
 * server the user runs. Off until the user switches it on. The caps are enforced by the host on
 * every command a character sends; a character cannot raise them.
 */
export interface ToysSettings {
  /** Connect and accept `sdk.toys` commands. Default false. */
  enabled: boolean;
  /** Built-in engine (default for new setups) or an external server. Settings saved before this existed migrate to `external` when they had the module on or a non-default address. */
  connection: ToysConnection;
  /** WebSocket address of the external Intiface server (`connection: 'external'`). Default `ws://127.0.0.1:12345`; a remote one (another device over a VPN) works too. */
  serverUrl: string;
  /**
   * Built-in connection only: the toys the user paired in Settings → Toys, by their Buttplug device
   * name. Only these can be driven by characters; anything else the engine finds nearby is listed
   * in Settings and left alone. (With an external server, Intiface Central decides which toys connect.)
   * Each entry may carry the toy's own caps; what applies is the stricter of those and the global
   * ones below. Settings saved before per-toy caps stored bare names; they load as `{ name }`.
   */
  pairedDevices: PairedToy[];
  /** Strongest output a command may ask for, 0..1. Stronger requests are lowered to this. Default 0.5. */
  maxStrength: number;
  /** Longest one vibrate or one pattern (all its repeats together) may run, ms. Longer ones stop at this. Default 60 s. */
  maxDurationMs: number;
}

/**
 * A toy paired in Settings → Toys. `maxStrength` / `maxDurationMs` are its own caps: left out, the
 * global cap applies; set, the stricter of the two does (a toy cap can only lower, never raise).
 */
export interface PairedToy {
  /** The Buttplug device name the toy is recognised by. */
  name: string;
  /** 0..1. */
  maxStrength?: number;
  /** ms, `TOYS_MAX_DURATION_MIN_MS`..`TOYS_MAX_DURATION_MAX_MS`. */
  maxDurationMs?: number;
}

/** The caps that apply to one toy, or the global ones. */
export interface ToyCaps {
  maxStrength: number;
  maxDurationMs: number;
}

export const DEFAULT_TOYS_SERVER_URL = 'ws://127.0.0.1:12345';
export const DEFAULT_TOYS_SETTINGS: ToysSettings = { enabled: false, connection: 'builtin', serverUrl: DEFAULT_TOYS_SERVER_URL, pairedDevices: [], maxStrength: 0.5, maxDurationMs: 60_000 };

/**
 * Pure: a stored `toys` block (or a patch of one) merged over `base` as it is used now.
 *
 * A block saved before the built-in engine existed has `serverUrl` but neither `connection` nor
 * `pairedDevices`. Anyone who had switched toys on or typed their own address was using Intiface, so
 * they keep it (`external`); an untouched default block becomes `builtin`. Anything else without a
 * valid `connection` (a partial patch such as `{ enabled: true }`) keeps `base.connection`.
 */
export function migrateToysSettings(stored: StoredToysSettings, base: ToysSettings = DEFAULT_TOYS_SETTINGS): ToysSettings {
  const merged = { ...base, ...stored } as ToysSettings;
  if (stored.connection !== 'builtin' && stored.connection !== 'external') {
    const legacy = stored.pairedDevices === undefined && typeof stored.serverUrl === 'string';
    if (legacy) {
      const customUrl = stored.serverUrl!.trim() !== '' && stored.serverUrl !== DEFAULT_TOYS_SERVER_URL;
      merged.connection = stored.enabled === true || customUrl ? 'external' : 'builtin';
    } else merged.connection = base.connection === 'external' ? 'external' : 'builtin';
  }
  if (typeof merged.serverUrl !== 'string' || merged.serverUrl.trim() === '') merged.serverUrl = base.serverUrl || DEFAULT_TOYS_SERVER_URL;
  const paired: unknown[] = Array.isArray(merged.pairedDevices) ? merged.pairedDevices : [];
  const byName = new Map<string, PairedToy>();
  for (const raw of paired) {
    const toy = normalizePairedToy(raw);
    if (toy && !byName.has(toy.name)) byName.set(toy.name, toy);
  }
  merged.pairedDevices = [...byName.values()];
  merged.enabled = merged.enabled === true;
  return merged;
}

/** A `toys` block as it may be stored or patched: paired toys may still be bare names (before per-toy caps). */
export type StoredToysSettings = Partial<Omit<ToysSettings, 'pairedDevices'>> & { pairedDevices?: Array<PairedToy | string> };

/**
 * Pure: one stored paired-toy entry as used now. A bare name (settings saved before per-toy caps)
 * becomes `{ name }`, which behaves exactly as before; a cap that is not a number is dropped (the
 * global one applies) and one out of range is held to range. Anything without a name is dropped.
 */
export function normalizePairedToy(raw: unknown): PairedToy | undefined {
  if (typeof raw === 'string') return raw.trim() !== '' ? { name: raw } : undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r['name'] !== 'string' || r['name'].trim() === '') return undefined;
  const toy: PairedToy = { name: r['name'] };
  if (typeof r['maxStrength'] === 'number' && Number.isFinite(r['maxStrength'])) toy.maxStrength = clampToyMaxStrength(r['maxStrength']);
  if (typeof r['maxDurationMs'] === 'number' && Number.isFinite(r['maxDurationMs'])) toy.maxDurationMs = clampToyMaxDuration(r['maxDurationMs']);
  return toy;
}

/** The names of the paired toys, in order. */
export function pairedToyNames(settings: Pick<ToysSettings, 'pairedDevices'>): string[] {
  return (settings.pairedDevices ?? []).map((t) => (typeof t === 'string' ? t : t.name));
}

/** The global caps as used (held to range). */
export function globalToyCaps(settings: Pick<ToysSettings, 'maxStrength' | 'maxDurationMs'>): ToyCaps {
  return { maxStrength: clampToyMaxStrength(settings.maxStrength), maxDurationMs: clampToyMaxDuration(settings.maxDurationMs) };
}

/** Pure: the stricter of two caps. */
export function stricterToyCaps(a: ToyCaps, b: Partial<ToyCaps> | undefined): ToyCaps {
  return {
    maxStrength: typeof b?.maxStrength === 'number' && Number.isFinite(b.maxStrength) ? Math.min(a.maxStrength, b.maxStrength) : a.maxStrength,
    maxDurationMs: typeof b?.maxDurationMs === 'number' && Number.isFinite(b.maxDurationMs) ? Math.min(a.maxDurationMs, b.maxDurationMs) : a.maxDurationMs,
  };
}

/**
 * Pure: the caps that apply to the toy called `name`: the global ones, lowered by that toy's own
 * when it is paired with caps. A toy with no entry (or no name) gets the global caps.
 */
export function effectiveToyCaps(settings: Pick<ToysSettings, 'maxStrength' | 'maxDurationMs' | 'pairedDevices'>, name: string | undefined): ToyCaps {
  const global = globalToyCaps(settings);
  if (name === undefined) return global;
  const entry = (settings.pairedDevices ?? []).map(normalizePairedToy).find((t) => t?.name === name);
  return entry ? stricterToyCaps(global, { maxStrength: entry.maxStrength, maxDurationMs: entry.maxDurationMs }) : global;
}

/** One toy as `sdk.toys.list()` and Settings → Toys show it. */
export interface ToyDeviceView {
  /** `bp:<device index>` (stable while the connection lasts), or `phone:<id>` for a toy on a paired phone. */
  id: string;
  name: string;
  /** Lower-case Buttplug actuator types (`vibrate`, `rotate`, …). */
  features: string[];
  /** Where the toy is connected: the desktop (Intiface) or a paired phone's Bluetooth (the companion app). */
  transport?: 'desktop' | 'phone';
  /** The phone's name, for a phone toy. */
  device?: string;
  /** Battery percent, when the phone knows it. */
  battery?: number;
  /** The caps that really apply to this toy: the global ones, lowered by the toy's own (and, for a phone toy, the phone's). */
  caps?: ToyCaps;
}

/** The bundled engine's state (`connection: 'builtin'`), in Settings → Toys. */
export type ToyEngineState = 'stopped' | 'starting' | 'running' | 'failed' | 'missing';

/** A toy the built-in engine found, paired or not (Settings → Toys only). */
export interface ToyFoundDevice extends ToyDeviceView {
  /** The user paired it: characters can drive it. */
  paired: boolean;
}

/** `sdk.toys.status()` and the Settings card. */
export interface ToysStatus {
  enabled: boolean;
  connected: boolean;
  serverName: string | null;
  serverUrl: string;
  maxStrength: number;
  maxDurationMs: number;
  /** The toys characters can drive (with the built-in connection: the paired ones that are connected). */
  devices: ToyDeviceView[];
  /** Vibrates and patterns running now. */
  playing: number;
  /** Why the last connection attempt or connection failed, when it did. */
  lastError?: string;
  /** Which connection is in use. */
  connection?: ToysConnection;
  /** Built-in connection: the bundled engine's state, and why it failed when it did. */
  engine?: { state: ToyEngineState; error?: string };
  /** Built-in connection: looking for toys right now. */
  scanning?: boolean;
  /** Built-in connection: every toy the engine has found, paired or not. */
  found?: ToyFoundDevice[];
}

/** Shortest and longest duration cap the user can set. */
export const TOYS_MAX_DURATION_MIN_MS = 1000;
export const TOYS_MAX_DURATION_MAX_MS = 60 * 60_000;

/** `maxStrength` as used: 0..1, the default for anything that is not a number. */
export function clampToyMaxStrength(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TOYS_SETTINGS.maxStrength;
  return Math.min(1, Math.max(0, value));
}

/** `maxDurationMs` as used: a whole number of ms in range, the default for anything else. */
export function clampToyMaxDuration(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_TOYS_SETTINGS.maxDurationMs;
  return Math.min(TOYS_MAX_DURATION_MAX_MS, Math.max(TOYS_MAX_DURATION_MIN_MS, Math.round(value)));
}

/** Settings → Companion: the phone app's gateway (docs/spec/companion.md). */
export interface CompanionSettings {
  /** Run the gateway at all. Off by default. */
  enabled: boolean;
  /** Port of the gateway's own server (Tailscale address, else 127.0.0.1). Default 47841. */
  port: number;
  /**
   * Public https base URL of the user's own tunnel to this gateway port, advertised as
   * `wss://<host>/companion`. Empty: `web.callbackBaseUrl` is used when set (its tunnel reaches
   * the gateway through the callback server's `/companion` path).
   */
  publicUrl: string;
  /** A paired phone not seen for this many days is forgotten. Default 30. */
  pairingExpiryDays: number;
  /**
   * How phones reach the gateway (docs/spec/companion.md §2.1). `auto` (the default): a Cloudflare
   * named tunnel when cloudflared is authorised (a tunnel token is stored, or cloudflared is logged
   * in), else Tailscale. Tailscale is always advertised as a fallback when it is up.
   */
  connection: CompanionConnection;
  /** Pasted-token named tunnel: the public hostname set for it in the Cloudflare dashboard. */
  cloudflareHostname: string;
  /** Logged-in cloudflared: id of the `rpchat-companion` tunnel the app created or reused. */
  cloudflareTunnelId: string;
  /** Logged-in cloudflared: the random, stable DNS label (`rp-…`); changed only by "New address". */
  cloudflareLabel: string;
  /** Logged-in cloudflared: the zone picked at `cloudflared tunnel login` (looked up, or typed once). */
  cloudflareZone: string;
}

/** Settings → Companion → Connection. */
export type CompanionConnection = 'auto' | 'tailscale' | 'cloudflare' | 'quick-tunnel' | 'own-url';
export const COMPANION_CONNECTIONS: readonly CompanionConnection[] = ['auto', 'tailscale', 'cloudflare', 'quick-tunnel', 'own-url'];

export const DEFAULT_COMPANION_SETTINGS: CompanionSettings = {
  enabled: false,
  port: 47841,
  publicUrl: '',
  pairingExpiryDays: 30,
  connection: 'auto',
  cloudflareHostname: '',
  cloudflareTunnelId: '',
  cloudflareLabel: '',
  cloudflareZone: '',
};

export interface AppSettings {
  providers: ProviderConfig[];
  /** Id of the provider used when a session has no override. */
  defaultProviderId?: string;
  /** Which model describes images (`sdk.vision`, `sdk.screen.look`), and whether it must be local. */
  vision: VisionSettings;
  /** Max LLM ⇄ action rounds per user message. Default 4. */
  maxActionRounds: number;
  /**
   * Extra action rounds granted, over `maxActionRounds`, to a round that failed in a way the
   * character could fix by writing the code differently (a compile error, a wrong argument, a
   * method that does not exist). Each one carries the failure and how to correct it back to the
   * model. Failures a rewrite cannot fix — a permission the user switched off, a command the user
   * has not configured — buy nothing. `0` = none, `-1` = as many as it takes. Default 2.
   */
  maxActionRepairs: number;
  /** Approximate token budget for the whole request (system prompt + transcript window). Default 64_000. */
  contextTokenBudget: number;
  runLimits: RunLimits;
  /** Prefer native tool calling when the provider supports it. Default true. */
  useToolCalling: boolean;
  userDisplayName: string;
  theme: 'system' | 'light' | 'dark';
  /** Closing the main window hides it to the tray instead of quitting (the tray menu quits). Default true. */
  closeToTray: boolean;
  /**
   * Text scale of the chat transcript and composer; 1 = 100%. Clamped to
   * [`CHAT_ZOOM_MIN`, `CHAT_ZOOM_MAX`] on save. Nothing else in the app scales with it.
   */
  chatZoom: number;
  /** Whether media windows stay above other windows (used as the default layer: true → `top`, false → `bottom`). */
  mediaAlwaysOnTop: boolean;
  /** How many images/videos/audio tracks `sdk.media` may have running at once, and how many may wait. */
  media: MediaConcurrencySettings;
  /** Display backend: `auto` picks `hyprland` when running under Hyprland, else `electron`. */
  displayBackend: 'auto' | 'electron' | 'hyprland';
  commandTemplates: CommandTemplates;
  voice: VoiceSettings;
  /** Hard cap for `sdk.input.lock` durations. Default 5 minutes. */
  maxInputLockMs: number;
  /** Wallpaper file to restore with `sdk.wallpaper.restore()`; empty = unknown. */
  wallpaperRestoreFile: string;
  /** `sdk.toys` (Buttplug: the bundled engine or an Intiface server): off by default, with the user's strength and duration caps. */
  toys: ToysSettings;
  /** The phone companion's gateway: off by default. */
  companion: CompanionSettings;
  memory: MemorySettings;
  history: HistorySettings;
  senses: {
    /** Add a one-line presence summary (idle, active window, now playing, battery) to every prompt when the pack has `presence`. Default true. */
    includeInPrompt: boolean;
    /** How often the host samples presence, ms. Default 5000. */
    pollMs: number;
    /** idleMs at or above which the user counts as away from the machine. Default 120_000. */
    idleThresholdMs: number;
    /**
     * appIdleMs at or above which the user counts as away from rpchat itself — they may still be
     * busy in another window (`app-idle` / `app-back` events). Longer than `idleThresholdMs` by
     * default: glancing at another app for a minute is not leaving the conversation. Default 300_000.
     */
    appIdleThresholdMs: number;
    /** ICS files or http(s) URLs read by `sdk.calendar`. */
    calendarSources: string[];
    /** Directories watched for `file-added` events (e.g. ~/Downloads). */
    watchDirs: string[];
    /** Keep the Settings → Senses "Live snapshot" card refreshing itself. Default false. */
    liveSnapshotAutoRefresh: boolean;
  };
  web: {
    /** Hostname patterns (`example.com`, `*.example.com`) `sdk.web` may fetch. Empty = any http(s) host. */
    allowlist: string[];
    /** Max response bytes. Default 512 KiB. */
    maxBytes: number;
    /**
     * Public https base URL of the user's own tunnel (Tailscale Funnel, ngrok, a Cloudflare named
     * tunnel) that forwards to `callbackPort`. `sdk.web.callbackUrl` hands out `<base>/cb/<token>`.
     * Empty: a Cloudflare quick tunnel is started when `cloudflared` is installed.
     */
    callbackBaseUrl: string;
    /** Local port of the callback server (127.0.0.1, serves only `/cb/<token>`). Default 47831. */
    callbackPort: number;
  };
  desktop: {
    /** Apps `sdk.desktop.launch` may start (executable names). Empty = any app. */
    launchAllowlist: string[];
  };
  /** Browser extension bridge (`sdk.browser` beyond `open`; docs/browser-extension.md). */
  browser: {
    /** Port of the loopback server the extension connects to. Default 47821; needs the extension policy to match. */
    bridgePort: number;
    /** Extension ids the user allowed to connect (asked once per id when it first says hello). */
    trustedExtensionIds: string[];
    /** Let characters block pages (`sdk.browser.block`). Default true. */
    allowBlocking: boolean;
    /** Longest a single block may last, ms (`durationMs` is capped to this). Default 4 h. */
    /** Let characters run JavaScript in pages (`sdk.browser.eval`). Default true. */
    allowEval: boolean;
    /** Let characters read the browser history (`sdk.browser.history` and friends). Default true. */
    allowHistory: boolean;
    /**
     * Start the browser when a character reaches for it and the extension is not connected (the
     * browser command from Settings → Commands, opening the app's start page), instead of failing.
     * Default true.
     */
    autoLaunch: boolean;
    /**
     * Home page the extension's new-tab override opens (http(s); empty = the plain new-tab page).
     * Only `sdk.browser.setHomePage` writes it: there is no field for it in Settings and no policy
     * key, and it is not part of the browser policy either.
     */
    homePage: string;
    /** Extra managed-policy directories the installer writes the per-user `rpchat-<user>.json` into (Chromium forks not in the built-in list). */
    extraPolicyDirs: string[];
    /**
     * Sites each pack may read in the background with the user's browser sign-in
     * (`sdk.browser.fetchAs`). Added when the user says yes to the first request; removed in Settings → Browser.
     */
    fetchOrigins?: BrowserFetchOrigin[];
  };
  messaging: {
    channels: MessagingChannel[];
  };
  /**
   * Global permission policy: which SDK functions every installed character may call. Keys are a
   * module id (`avatar`) or one function of it (`avatar.show`); a function entry wins over its
   * module's, and anything the map does not mention is allowed, so functions added by a later
   * version or by a plugin arrive switched on. The `lib` module is never listed — `sdk.lib` is the
   * character's own function library and is always available. See `./permissions.ts`.
   *
   * A settings patch replaces this map instead of merging into it, so switching a function back on
   * can take its key out again; send the whole map.
   */
  permissions: {
    functionAllow: Record<string, boolean>;
    /** Optional per-character overrides (`characterRef` -> `module` or `module.method` -> boolean). */
    characterAllow?: Record<string, Record<string, boolean>>;
  };
  /** In-place application updates (docs: README "Updating"). */
  updates: {
    /** Check the release feed on a schedule and download AppImage updates in the background. Default true. */
    automatic: boolean;
    /** Hours between automatic checks. Default 6. */
    checkIntervalHours: number;
    /**
     * Restart into a downloaded update without asking: a countdown window announces it and the app
     * restarts when it runs out (or when "Restart now" is pressed). Off (the default) asks with
     * "Restart now / Later" instead. What was on screen comes back after the restart either way.
     */
    forceRestart: boolean;
    /** Seconds the forced-restart countdown runs before the app restarts. Default 60, 10..3600. */
    restartCountdownSeconds: number;
  };
  /**
   * Limits on autonomous activity (self-wakes, code timers, prompt timers) so a character
   * cannot run away. Consecutive = turns not separated by a user message.
   */
  autonomy: {
    /** Max self-triggered LLM turns per session per hour. Default 30. */
    maxSelfWakesPerHour: number;
    /** Max consecutive self-triggered turns without a user message. Default 10. */
    maxConsecutiveSelfWakes: number;
    /** Max pending timers per session. Default 20. */
    maxTimersPerSession: number;
    /** Shortest repeat interval for repeating timers, ms. Default 60_000. */
    minRepeatIntervalMs: number;
    /**
     * Shortest delay for sdk.timers.schedule / runLater and a delayed sdk.llm.wake, ms. Shorter
     * values are raised to this (never rejected), so a character cannot pepper the user with
     * near-instant follow-ups. Default 30_000.
     */
    minDelayMs: number;
  };
  /** Developer toggles; nothing here changes what the character can do. */
  debug: {
    /**
     * Capture every request sent to the model for a chat session (turn rounds, `sdk.llm.ask`,
     * memory extraction) and the response or error, as `model-exchange` chat events. Kept in
     * memory by the app only (never persisted). Default false.
     */
    showModelTraffic: boolean;
  };
}

export const DEFAULT_SETTINGS: Omit<AppSettings, 'runLimits'> & { runLimits?: RunLimits } = {
  providers: [],
  vision: DEFAULT_VISION_SETTINGS,
  maxActionRounds: 4,
  maxActionRepairs: 2,
  contextTokenBudget: 64_000,
  useToolCalling: true,
  userDisplayName: 'You',
  theme: 'system',
  closeToTray: true,
  chatZoom: 1,
  mediaAlwaysOnTop: true,
  media: DEFAULT_MEDIA_SETTINGS,
  displayBackend: 'auto',
  commandTemplates: {
    wallpaper: { command: '' },
    wallpaperGet: { command: '' },
    browser: { command: '' },
    activeWindow: { command: '' },
    nowPlaying: { command: '' },
    callState: { command: '' },
    mediaControl: { command: '' },
    screenshot: { command: '' },
    tts: { command: '' },
    stt: { command: '' },
    sttFile: { command: '' },
    launch: { command: '' },
    volumeSet: { command: '' },
    volumeGet: { command: '' },
    brightness: { command: '' },
    webcamImage: { command: '' },
    webcamVideo: { command: '' },
  },
  voice: { defaultModel: '', numThreads: 4, disabled: false, autoDownload: true },
  senses: { includeInPrompt: true, pollMs: 5000, idleThresholdMs: 120_000, appIdleThresholdMs: 300_000, calendarSources: [], watchDirs: [], liveSnapshotAutoRefresh: false },
  web: { allowlist: [], maxBytes: 512 * 1024, callbackBaseUrl: '', callbackPort: 47831 },
  desktop: { launchAllowlist: [] },
  browser: { bridgePort: 47821, trustedExtensionIds: [], allowBlocking: true, allowEval: true, allowHistory: true, autoLaunch: true, homePage: '', extraPolicyDirs: [], fetchOrigins: [] },
  messaging: { channels: [] },
  permissions: { functionAllow: {} },
  maxInputLockMs: 5 * 60_000,
  wallpaperRestoreFile: '',
  toys: DEFAULT_TOYS_SETTINGS,
  companion: DEFAULT_COMPANION_SETTINGS,
  memory: DEFAULT_MEMORY_SETTINGS,
  history: DEFAULT_HISTORY_SETTINGS,
  updates: { automatic: true, checkIntervalHours: 6, forceRestart: false, restartCountdownSeconds: 60 },
  autonomy: {
    maxSelfWakesPerHour: 30,
    maxConsecutiveSelfWakes: 10,
    maxTimersPerSession: 20,
    minRepeatIntervalMs: 60_000,
    minDelayMs: 30_000,
  },
  debug: { showModelTraffic: false },
};

/** Smallest chat text scale offered (80%). */
export const CHAT_ZOOM_MIN = 0.8;
/** Largest chat text scale offered (200%). */
export const CHAT_ZOOM_MAX = 2;
/** One press of "bigger"/"smaller". */
export const CHAT_ZOOM_STEP = 0.1;

/**
 * Round a chat zoom to whole percents and hold it inside the offered range, so a stored value
 * from an older build, a hand-edited settings file or a long chain of steps can never leave the
 * chat unreadable. Anything that is not a finite number falls back to 1 (100%).
 */
export function clampChatZoom(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 1;
  return Math.round(Math.min(CHAT_ZOOM_MAX, Math.max(CHAT_ZOOM_MIN, n)) * 100) / 100;
}

/** Shortest forced-restart countdown: long enough to read the window and press "Restart now". */
export const RESTART_COUNTDOWN_MIN_SECONDS = 10;
/** Longest forced-restart countdown (an hour). */
export const RESTART_COUNTDOWN_MAX_SECONDS = 3600;

/** `updates.restartCountdownSeconds` as the app uses it: whole seconds in range, 60 when it is not a number. */
export function clampRestartCountdown(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 60;
  return Math.round(Math.min(RESTART_COUNTDOWN_MAX_SECONDS, Math.max(RESTART_COUNTDOWN_MIN_SECONDS, n)));
}
