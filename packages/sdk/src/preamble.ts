/**
 * Helper types shared by every module's typings. Declared once, before the
 * `Sdk` interface, in the generated `sdk.d.ts`. Module `typings` may reference
 * these names freely but must not redeclare them.
 *
 * The media/overlay option interfaces mirror `@rp/shared/media`, and the presence,
 * calendar, event, mood and routine types mirror `@rp/shared/senses` exactly (a test
 * enforces it); `Json` mirrors `@rp/shared/ids`.
 */
export const SDK_PREAMBLE_TYPINGS = `/** Any JSON-serialisable value. Everything passed to or returned from the sdk must be Json. */
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A file the character can name: a pack asset from sdk.pack.asset() / sdk.pack.listAssets()
 * (source 'pack'), or a file in the character's own home folder, e.g. an sdk.webcam capture
 * (source 'home'), or an item of a remote media source from sdk.mediaSources.search() (source
 * 'remote'). sdk.media.* takes any of them (a home file also as the string "home:<path>", a remote
 * item as "remote:<path>"); sdk.wallpaper.set takes pack assets only, and sdk.files.* reads and
 * opens home files.
 */
interface AssetRef {
  /** Where the path below is relative to. Absent means 'pack'. */
  readonly source?: 'pack' | 'home' | 'remote';
  /** Path relative to the pack root (or to the character home for source 'home'), forward slashes; "<source id>/<item id>" for source 'remote'. */
  readonly path: string;
  /** Detected from the file extension (reported by the source for 'remote'). */
  readonly kind: 'image' | 'video' | 'audio' | 'text' | 'other';
  /** MIME type, e.g. "image/png". */
  readonly mime: string;
  /** File size in bytes (0 when a remote source does not say). */
  readonly bytes: number;
  /** Lower-case tags describing the asset: its folder names plus the pack author's tags from media.json. */
  readonly tags: readonly string[];
  /** The pack author's (or the remote source's) one-line description of this asset, if any. */
  readonly description?: string;
  /** Tempo in beats per minute, when the pack author set one in media.json (pack audio/video only). */
  readonly bpm?: number;
  /** Pixel width, when readable from the file (images and videos). */
  readonly width?: number;
  /** Pixel height, when readable from the file (images and videos). */
  readonly height?: number;
  /** Length in milliseconds, when readable from the file (videos and audio). */
  readonly durationMs?: number;
  /** Remote items only, when the source knows them: file path, title, longer details, studio and performers. */
  readonly file?: string;
  readonly title?: string;
  readonly details?: string;
  readonly studio?: string;
  readonly performers?: readonly string[];
}

/** A tag in use in the pack, with how many assets carry it and what the author says it means. */
interface AssetTag {
  tag: string;
  count: number;
  description?: string;
}

/** Anchor preset on the chosen monitor. */
type MediaPosition = 'random' | 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/**
 * Stacking layer of an overlay (wlr-layer-shell naming): 'background' and 'bottom' sit
 * under normal windows, 'top' and 'overlay' float above them. Check
 * sdk.display.backend() for the layers the current desktop actually supports; unsupported
 * layers fall back to the nearest supported one.
 */
type OverlayLayer = 'background' | 'bottom' | 'top' | 'overlay';

/** 'primary', 'cursor' (monitor under the pointer), a zero-based index, or a monitor name such as 'DP-1'. */
type MonitorSelector = 'random' | 'primary' | 'cursor' | number | string;

/** 'auto' (default: the device the user is on), "desktop", "phone", or a device id or name. */
type DeviceTarget = 'auto' | 'desktop' | 'phone' | string;

interface OverlayPlacement {
  /** Which monitor to use (see sdk.display.monitors()). Default 'primary'. */
  monitor?: MonitorSelector;
  /** Anchor preset on that monitor. Default 'random': a spot chosen once per window, fully on screen. Ignored when x/y are given. */
  position?: MediaPosition;
  /** Explicit left offset from the monitor's left edge: 0..1 = fraction of its width, > 1 = logical px. */
  x?: number;
  /** Explicit top offset from the monitor's top edge: 0..1 = fraction of its height, > 1 = logical px. */
  y?: number;
  /** Gap kept from the monitor edges for anchor presets, in px. Default 24. */
  marginPx?: number;
}

interface OverlayOptions extends OverlayPlacement {
  /** Stacking layer. Default 'top'. */
  layer?: OverlayLayer;
  /** Window opacity 0..1 (1 = fully opaque). Default 1. */
  opacity?: number;
  /** When true, clicks pass through the overlay to whatever is underneath and it never takes focus. Default false. */
  clickThrough?: boolean;
  /** Max width in CSS px. Default 480. */
  width?: number;
  /** Max height in CSS px. Default: fit content. */
  height?: number;
}

interface ShowImageOptions extends OverlayOptions {
  /** Auto-close after this many milliseconds. Omit to keep the image open until closed. */
  durationMs?: number;
  /** Caption rendered under the image. */
  caption?: string;
  /**
   * Whether a click closes the image. Default: true, except for a timed image (durationMs), which
   * closes by itself. Either way a click raises the 'media-clicked' host event.
   */
  closeOnClick?: boolean;
  /**
   * Where to show it (default 'auto'). On a phone it is a window above other apps. Without a
   * position, x/y or width it is the flash: the whole screen for at most 5 s (default 1.5 s). With
   * one it is placed (x/y and width: up to 1 a fraction of the screen, more dp) and stays up to 60 s
   * (default 5 s); several stack (see sdk.phone.flood). Opacity at most 0.8 (click-through); the
   * handle says device and clamped: true when a value was cut down.
   */
  device?: DeviceTarget;
  /** Phone only: the window takes a tap, which closes it (media-closed reason "click"), instead of letting touches through. Opacity may then go up to 1. */
  tapToClose?: boolean;
}

interface PlayVideoOptions extends OverlayOptions {
  /** 0..1, default 1. */
  volume?: number;
  /** Restart when playback ends. Default false. */
  loop?: boolean;
  /** Close the window automatically when playback ends. Default true. */
  closeOnEnd?: boolean;
  /** Start muted. Default false. */
  muted?: boolean;
  /**
   * Stop the video and close its window after this many milliseconds, even if it is still playing.
   * Omit to let it run to its end (or forever with loop). Combine with loop to fill the whole time.
   */
  durationMs?: number;
  /**
   * Where to play it (default 'auto'). On a phone it is a muted window above other apps, placed like
   * showImage's (position, x/y, width; default: centred, full width), at most 60 s; several stack.
   * For a clip with sound that the user can drag and close, use sdk.phone.pip.
   */
  device?: DeviceTarget;
  /** Phone only: a tap on the window closes it (media-closed reason "click"). */
  tapToClose?: boolean;
}

/**
 * Options for sdk.media.overlay(): one image or video washed over whole screens. Placement, size,
 * layer and click-through are fixed — the overlay covers each screen it is given, floats on the
 * 'overlay' layer and always lets clicks through.
 */
interface MediaOverlayOptions {
  /** Which screen to cover: 'all' (the default) for every connected monitor, or one MonitorSelector. */
  monitor?: MonitorSelector | 'all';
  /** 0..1, default 0.25. Over 0.5 the screen is mostly the overlay: keep it low unless the user asked for more. */
  opacity?: number;
  /** Auto-close after this many milliseconds. Omit to keep it up until close(). */
  durationMs?: number;
  /** Video volume 0..1, default 0.5. With several screens covered only one of them plays sound. */
  volume?: number;
  /** Restart the video when it ends. Default: true with durationMs, false without. */
  loop?: boolean;
  /** Start the video muted. Default false. */
  muted?: boolean;
  /**
   * Where to show it (default 'auto'). On a phone it is the phone's overlay, images only: at most 5 s
   * (default 1.5 s), opacity at most 0.8; the handle says device and clamped: true when a value was cut down.
   */
  device?: DeviceTarget;
}

interface PlayAudioOptions {
  /** 0..1, default 1. */
  volume?: number;
  /** Restart when playback ends. Default false. */
  loop?: boolean;
  /**
   * Stop the sound after this many milliseconds, even if it is still playing. Omit to let it run to
   * its end (or forever with loop). Combine with loop to fill the whole time.
   */
  durationMs?: number;
  /** Fade to silence over the last this-many ms of the sound (on a phone: of durationMs when set). Up to 30000. */
  fadeOutMs?: number;
  /**
   * Where to play it (default 'auto'). On a phone (the rpchat companion app) it plays headphones only
   * unless the user allows the speaker; the phone refuses with PERMISSION_DENIED or CAPABILITY_FAILED
   * (details.reason: "headphones", "silent", "driving", …).
   */
  device?: DeviceTarget;
}

/** Live changes to an open overlay, for sdk.media.update(). Only the given fields change. */
interface OverlayUpdate extends OverlayPlacement {
  layer?: OverlayLayer;
  opacity?: number;
  clickThrough?: boolean;
  width?: number;
  height?: number;
}

/** One monitor as reported by sdk.display.monitors(). Geometry is in logical pixels. */
interface MonitorInfo {
  /** Stable id; pass it (or name/index) as a MonitorSelector. */
  id: string;
  /** Connector or display name, e.g. 'DP-1'. */
  name: string;
  /** Zero-based index. */
  index: number;
  primary: boolean;
  /** Work-area geometry in the global coordinate space. */
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  /** Whether the mouse pointer is currently on this monitor. */
  hasCursor: boolean;
}

/** What the active display backend can do, from sdk.display.backend(). */
interface DisplayBackendInfo {
  /** 'electron' (generic), 'hyprland' (Hyprland IPC), or a plugin name. */
  name: string;
  platform: 'linux' | 'win32' | 'darwin' | string;
  windowSystem: 'wayland' | 'x11' | 'native' | 'unknown';
  supports: {
    /** Layers that are honoured (others fall back). */
    layers: OverlayLayer[];
    opacity: boolean;
    clickThrough: boolean;
    monitorSelection: boolean;
    /** Whether explicit x/y placement works (false when the compositor forbids client positioning). */
    exactPosition: boolean;
  };
}

/** A media item currently shown/playing, or waiting its turn. Returned by sdk.media.* and accepted by sdk.media.close(). */
interface MediaHandle {
  /** Opaque id of the media item. */
  readonly id: string;
  readonly kind: 'image' | 'video' | 'audio';
  /** Pack-relative path of the asset being shown. */
  readonly asset: string;
  /**
   * 'open' = on screen or playing. 'queued' = the user's settings cap how many of this kind may run
   * at once, so it is waiting behind them; it opens by itself when one closes (raising
   * 'media-started'), and close() takes it out of the queue.
   */
  readonly state: 'open' | 'queued';
  /** The device it runs on, when it went to a phone. */
  readonly device?: string;
  /** On a phone overlay: true when durationMs, opacity or text were cut down to the phone's limits. */
  readonly clamped?: boolean;
}

/** A long-term memory as returned by sdk.memory.*. */
interface MemoryEntry {
  id: string;
  /** The remembered note, in your voice. */
  text: string;
  tags: string[];
  /** 1 (trivia) .. 5 (defining). */
  importance: 1 | 2 | 3 | 4 | 5;
  /** 'character' = you stored it; 'consolidation' = the app distilled it from a conversation; 'user' = the user wrote it. */
  source: 'character' | 'consolidation' | 'user';
  /** ISO-8601 timestamps. */
  createdAt: string;
  updatedAt: string;
}

/** One transcript message as returned by sdk.chat.history(). */
interface HistoryMessage {
  /** 'user' is the human; 'assistant' is you (the character). */
  role: 'user' | 'assistant';
  /** Plain text of the message (action code and results are not included). */
  text: string;
  /** ISO-8601 timestamp. */
  at: string;
  /** In a thread with a cast: the id of the member who said it (unset: you). */
  as?: string;
}

/** A scheduled timer as returned by sdk.timers.* and sdk.llm.wake(). */
interface TimerInfo {
  /** Opaque id; pass to sdk.timers.cancel(). */
  id: string;
  /** 'wake' = onTimer behaviour or LLM wake with payload; 'code' = stored code runs; 'prompt' = you are woken with your own prompt. */
  kind: 'wake' | 'code' | 'prompt';
  /** ISO-8601 time at which the timer fires. */
  fireAt: string;
  /** The Json payload given to schedule(); handed back to you when it fires. */
  payload: unknown;
  /** Optional human-readable label (shown in the UI). */
  label?: string;
  /** What happens to firings missed while the app was closed: 'once' (default), 'all' or 'skip'. */
  catchUp?: 'once' | 'all' | 'skip';
  /** Present for repeating timers. */
  repeat?: { everyMs: number; remaining?: number };
}

/**
 * Why a device cannot run an ability right now (StatusDevice.blocked): 'driving' (a phone says the
 * user is driving), 'call' (on a call there), 'screen-share' (the desktop screen is shared or
 * recorded: others may see it), 'offline'.
 */
type DeviceBlockReason = 'driving' | 'call' | 'screen-share' | 'offline';

/** One of the user's devices: a desktop or a paired phone (from sdk.presence.status()). */
interface StatusDevice {
  id: string;
  name: string;
  kind: 'desktop' | 'phone';
  /** Connected right now. */
  online: boolean;
  /** When it was last connected (ISO), null if never. */
  lastSeen: string | null;
  /** The user is using it right now (desktop: recent keyboard/mouse input; phone: app open, screen on). */
  active: boolean;
  /** Milliseconds since the user last used it; null when unknown. */
  idleMs: number | null;
  /** 'locked' is the desktop lock screen; null when unknown (offline). */
  screen: 'on' | 'off' | 'locked' | null;
  /** Your chat is open and in front on this device. */
  chatOpen: boolean;
  /**
   * What can run here now: module names ("ui", "media", "wallpaper", "phone", "toys", "lock",
   * "location", "webcam"…) and finer abilities: "notify", "image", "overlay", "video", "audio",
   * "camera-silent" (a desktop webcam shot without the user acting), "motion" (sdk.webcam.motion),
   * "camera-ask" (sdk.camera.ask: the user takes it), "voice-ask" (sdk.voice.ask: the user records
   * it). Guards are already applied (driving, calls, screen sharing, offline); an offline phone
   * keeps "camera-ask" and "voice-ask" (delivered when it is back).
   */
  can: string[];
  /** Abilities it has but cannot use now, and why. */
  blocked?: Record<string, DeviceBlockReason>;
  /** Desktop detail (null fields while offline or unknown). Window titles are private: never quote them back. */
  desktop?: {
    activeWindow: { title: string; app: string; class?: string } | null;
    screenSharing: boolean | null;
    cameraInUseBy: string | null;
    inCall: boolean | null;
    battery: { percent: number; charging: boolean } | null;
    nowPlaying: NowPlaying | null;
    /** Milliseconds since the user last did something in rpchat on this desktop. */
    appIdleMs: number | null;
  };
  /** Phone detail (null fields while offline or unknown). driving is null unless the user switched detection on: treat null as not driving. */
  phone?: {
    foreground: boolean | null;
    headphones: boolean | null;
    driving: boolean | null;
    onCall: boolean | null;
    nowPlaying: NowPlaying | null;
    /** Charge 0..1. */
    battery: { level: number; charging: boolean } | null;
  };
}

/** The person and each of their devices (from sdk.presence.status()). */
interface PresenceStatus {
  user: {
    /** Using any device right now. */
    active: boolean;
    /** The device id of their most recent input, or null when none was ever seen. */
    activeOn: string | null;
    /** Milliseconds since their last input on any device. */
    idleMs: number;
    /** The device showing your chat in front, or null. */
    chatOpenOn: string | null;
    /** On a call on any device (another app using the desktop mic or camera, or a phone call). */
    onCall: boolean;
    /** A phone says they are driving (or on a bus or a bike). */
    driving: boolean;
    /** Their local wall-clock time, e.g. "22:41". */
    localTime: string;
    dayPart: 'night' | 'early-morning' | 'morning' | 'afternoon' | 'evening' | 'late-evening';
  };
  devices: StatusDevice[];
}

/** The device device: 'auto' would use (from sdk.presence.where()). */
interface DevicePick {
  id: string;
  name: string;
  kind: 'desktop' | 'phone';
}

/** The media the user's player reports (from sdk.presence.nowPlaying()). */
interface NowPlaying {
  title: string;
  artist?: string;
  album?: string;
  /** Player application name, e.g. "spotify". */
  app?: string;
  status: 'playing' | 'paused' | 'stopped';
  positionMs?: number;
  durationMs?: number;
}

/** One calendar entry (from sdk.calendar.*). Times are ISO-8601 in the user's local zone. */
interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  location?: string;
  description?: string;
  /** Name of the source calendar. */
  calendar: string;
  /** Your own calendar only: kept for you, never shown anywhere. */
  hidden?: boolean;
  /** Your own calendar only: the title the feed and the phone's own calendar show. */
  discreetTitle?: string;
  /** Your own calendar only: the buttons the phone shows on the event. */
  answers?: Array<{ id: string; label: string }>;
  /** Your own calendar only: the device whose own calendar has a copy ("phone", an id or a name). */
  device?: string;
}

/**
 * Host events you can subscribe to with sdk.events.on(). The data your code receives:
 * 'user-idle' { idleMs, device } (fires once when idle crosses filter.idleMs, default 5 min; device is the desktop's id);
 * 'user-back' { idleMs, device } (first input after user-idle);
 * 'user-active-on' { from: string | null, to } (the device the user is on changed, e.g. from the PC to the phone; device ids);
 * 'app-idle' { appIdleMs, device } (the user stopped using rpchat on that desktop — they may still be busy in another window;
 * fires once when it crosses filter.appIdleMs, then repeats with the grown number) and
 * 'app-back' { appIdleMs, device } (their first interaction with rpchat after that);
 * 'window-changed' { title, app, class?, workspace?, own, kind, widgetId?, packId?, characterId? } — own is true for
 * rpchat's own windows, kind says which: 'chat' (the main window), 'dialog' (a question it opened),
 * 'widget' (a widget window, with widgetId and its owner) or 'other'; overlays never take focus;
 * 'app-launched' { app }; 'file-added' { path, dir, name } (watched directories);
 * 'battery-low' { percent } (crosses below filter.percent, default 20); 'screen-locked' {};
 * 'screen-unlocked' {}; 'song-changed' NowPlaying & { device?: string } (device is the phone's name when it came from a paired phone); 'time' { hour, minute, weekday, iso }
 * (filter { hour?, minute?, weekday? }, checked every minute); 'widget-message' { widgetId, message, by: 'desktop' | 'phone', device? } (device: the phone's name);
 * 'avatar-clicked' {}; 'chat-shown' { device, hiddenMs?, sessionId? } and 'chat-hidden' { device, shownMs?, reason, sessionId? }
 * (on a desktop: the rpchat window itself became visible or went away; on a phone: a chat came in front or left it,
 * sessionId says which, reason 'hidden' or 'switched'. On a desktop: the tray, close-to-tray, minimising, a notification click; reason is 'hidden',
 * 'minimized' or 'closed'; the number says how long it had been away or up, and is missing for the first one
 * after a start);
 * 'routine-changed' { from, to, label? }; 'browser-navigated' { tabId, url, title }
 * (a browser tab finished loading; filter { url?, title? } substrings; needs the browser extension);
 * 'browser-message' { tabId, url, message } (code you injected with the browser eval() called
 * window.__rpchat.post(message); filter { kind? } matches message.kind exactly, { url? } is a substring);
 * 'media-clicked' { mediaId, asset, packId, kind } (the user clicked an image/video you showed;
 * filter { mediaId? } or { asset? }); 'media-started' { mediaId, asset, packId, kind } (a call that had to
 * wait its turn reached the front of its queue and opened; filter { mediaId?, asset? });
 * 'media-closed' { mediaId, asset, packId, kind, reason, device? } (an item
 * went away: reason 'click' | 'timeout' | 'ended' | 'api' | 'error'; device is the phone's name for audio on a phone,
 * with cause: 'headphones' when it stopped because the headphones went away; filter { mediaId?, asset?, reason? });
 * 'media-track' { playlistId, index, asset, mediaId, count, device? } (a track of your sdk.media playlist started;
 * filter { playlistId?, index?, asset? }); 'media-playlist-ended' { playlistId, reason, device? } (your playlist is over:
 * reason 'ended' | 'stopped' | 'error'; filter { playlistId?, reason? });
 * 'guard-attempt' { kind: 'ipc' | 'config' | 'signal' | 'ptrace' | 'exec', target, command, pid, blocked } (the
 * session guard on Linux saw the user's own terminal, keybind or picker try to reach the compositor/shell IPC,
 * edit the wallpaper config or kill/trace rpchat; blocked only in enforce mode; filter { kind?, target?, command?, blocked? });
 * 'vt-changed' { vt, previous, ourVt, ours } (the user pressed ctrl+alt+F<n> and the machine switched virtual
 * terminal — ours says whether the console rpchat is on is the one in front now, so { ours: false } is "they left
 * for a text console" and { ours: true } is "they came back"; Linux, filter { ours?, vt? });
 * 'message-received' { characterRef, channel, kind, text, photos: Array<{ path, mime, bytes, asFile, caption?, capture? }>,
 * location?: { lat, lon, accuracyM?, live }, voice?: { path, mime, bytes, durationMs?, transcript? } } (the user wrote to
 * you from the rpchat companion app on their phone (kind 'companion'); each photo's path is in your home folder
 * ("companion/….jpg"), for sdk.vision.look()/meta(); a photo taken in the app's own camera
 * has capture { takenAt, location?, device, verified: true }; a voice message is saved as "companion/….m4a" and
 * the chat text is "[voice: companion/….m4a]" plus the transcript, or "(not transcribed)" when it could not be; a shared location's coordinates are only here — the chat says "[location shared]"; raised before the message is queued, but its
 * handler runs on its own, so it may finish before or after onUserMessage, whose input carries the same origin as source; it also reaches your chat as an ordinary user message, and the
 * phone shows your answer there, so do not notify() in reply; filter { channel? });
 * 'app-started' { downSince: string | null, downMs: number | null } (the app just started; downSince is when it was last
 * seen running, null the very first time — settle what should have happened while it was off),
 * 'message-button' { characterRef, channel, kind, id, label, messageId, threadId?, by?, device?, open?, opened? } (the user tapped a button you put under a
 * message with sdk.messaging notify()/send() buttons (kind 'companion', on the phone) or sdk.chat.say() buttons (kind
 * 'chat' in the app, 'companion' on the phone); messageId matches what that call returned; threadId is the chat thread of a chat
 * message (null: the main conversation); no model turn runs; filter { id?, channel?, messageId? });
 * 'notify-action' { characterRef, id, label, notificationId, by?: 'phone', device? } (the user clicked an action button on
 * a notification you showed with sdk.ui.notify(..., { actions }); by: 'phone' when it was on their phone; filter { id?, notificationId? });
 * 'tray-action' { characterRef, id, label } (the user picked one of your items in the app's tray menu, set with
 * sdk.ui.tray.setMenu(); filter { id? });
 * 'call-started' { apps, mic, camera } and 'call-ended' { durationMs? } (another app started or stopped using the
 * microphone or camera — a call, a voice message, a recording; apps names them; it ends after two quiet samples);
 * 'screen-share-started' { apps } and 'screen-share-ended' { durationMs? } (another app started or stopped sharing or
 * recording the screen through the desktop portal); 'camera-started' { app, previous? } and 'camera-ended'
 * { app, durationMs? } (the camera was taken, passed to another app, or freed). rpchat's own captures never raise
 * these. Linux with PipeWire, or a command in Settings → Commands;
 * 'web-callback' { characterRef, id, method: 'GET' | 'POST' | 'PUT', path, query, headers, body } (something on the
 * internet called the URL sdk.web.callbackUrl(id) gave you; path is what followed the URL ("/" when nothing did),
 * query and headers are flat string maps (header names lower-case), body is the text (at most 64 KiB); anyone with the
 * URL can send it, so check it before acting; filter { id?, method? } exact);
 * 'todo-done' { characterRef, id, by: 'desktop' | 'phone' | 'pack', device?, proof?: { source: 'home', path }, proofPending?, progress? }
 * (the user ticked one of your sdk.todo items; for a 'photo' (or 'webcam') item proofPending is true: the photo is
 * asked on the device they ticked it on and arrives as 'todo-proof' { characterRef, id, proof, device } (stays pending
 * if they never take it; sdk.todo.list shows it); filter { id?, by? });
 * 'camera-taken' { characterRef, id, requestId, asset, kind, device, capture?, takenAt } (they took what your
 * sdk.camera.ask asked for; capture is the phone's signed facts { takenAt, location?, device, verified }),
 * 'camera-declined' { characterRef, id, requestId, device } (they said not now) and 'camera-expired' { characterRef,
 * id, requestId } (not answered in time); only the asking character gets them, filter { id? };
 * 'image-ready' { characterRef, id, requestId, image: { file, prompt, seed, width, height, durationMs } } (a picture
 * sdk.images.generate({ wait: false }) asked for is drawn; file is in your home) and 'image-failed' { characterRef, id,
 * requestId, error }; only the asking character gets them, filter { id? };
 * 'video-ready' { characterRef, id, requestId, file, seconds, prompt, seed, width?, height?, fromImage, toImage, frames, durationMs,
 * usedToday, dailyLimit, budget? } (a clip sdk.videos.generate({ wait: false }) asked for is made; file is the MP4 in your
 * home: send it with sdk.chat.say(text, { attach: [file] })) and 'video-failed' { characterRef, id, requestId, error,
 * reason, usedToday, dailyLimit, budget? } (the counts are those of the clip's budget, or of your main count; dailyLimit null: no daily limit);
 * only the asking character gets them, filter { id? };
 * 'voice-recorded' { characterRef, id, requestId, asset, durationMs, device, text, language?, transcribeError?, capture?,
 * recordedAt } (they recorded what your sdk.voice.ask asked for; text is the server's transcript, '' with
 * transcribeError when it could not be made; capture is a phone's signed facts), 'voice-declined' { characterRef, id,
 * requestId, device } and 'voice-expired' { characterRef, id, requestId }; only the asking character gets them, filter { id? }; 'voice-call-answered' / -declined { reason } / -ended { seconds, transcript, reason } (your sdk.voice.call; filter { callId? }); 'todo-snoozed' { characterRef, id, by, device?,
 * until, times } (they pushed it back, within your snooze rule); 'todo-declined' { characterRef, id, by, device? } (they
 * said they can't do it); 'todo-opened' { characterRef, id, by, device? } (they opened it). Only you get them; no model turn;
 * 'toy-connected' { server, devices: Array<{ id, name, features, transport }>, transport: 'phone', device } (a toy
 * connected to a paired phone over Bluetooth; device and server are the phone's name, devices[0] is the toy with its
 * phone: id; sdk.toys works now);
 * 'toy-disconnected' { reason, transport: 'phone', device, devices } (a phone toy went away (reason 'lost',
 * 'forgotten', 'bluetooth-off', 'switched-off'), or the phone itself went offline (reason 'phone-offline', devices
 * lists its toys); whatever was playing there was stopped);
 * 'geofence' { characterRef, id, transition: 'enter' | 'exit' | 'dwell', at, device } (the phone crossed one of your
 * geofences from sdk.location.geofence.add; id is your own id; no coordinates; late when the phone was offline, at is
 * when it happened; only you get it; filter { id?, transition? } exact);
 * 'phone-driving-started' { device, source: 'activity' | 'speed' } and 'phone-driving-ended' { device, source } (a paired
 * phone says the user started or stopped driving, riding a bus or a bike; every character gets them. While driving,
 * phone toys, vibration, overlays and audio are refused, so keep it to words);
 * 'phone-notification' { id?, packageName, app?, title?, text?, subText?, category?, postedAt, device } (another app posted a
 * notification on a paired phone when notification forwarding is switched on in the app; postedAt is ISO; every character
 * gets it; filter { app?, packageName?, title?, text? } case-insensitive substrings, { id?, category?, device? } exact);
 * 'phone-notification-removed' { id, packageName, app?, title?, text?, category?, reason: 'click' | 'dismissed' | 'app-cancel' | 'timeout' | 'other', postedAt?, removedAt, device }
 * (a notification disappeared from a paired phone — tapped, dismissed, or cancelled by its app when read; id matches the
 * earlier phone-notification event or sdk.phone.notifications(); times are ISO; every character gets it; filter
 * { app?, packageName?, title?, text? } case-insensitive substrings, { id?, reason?, category?, device? } exact);
 * 'phone-app-opened' { characterRef, package, app, device } (an app on your sdk.phone.watchApps list came to the front;
 * only you get it; filter { package? }); 'phone-app-blocked' { characterRef, package, app, device } (the user opened an
 * app you blocked with sdk.phone.blockApps and was sent home); 'phone-apps-unblocked' { characterRef, reason: 'time' |
 * 'stopped' | 'safe-stop' | 'driving' | 'switched-off', device } (your block ended). Only you get them;
 * 'calendar-edit' { characterRef, kind: 'block' | 'override', id?, change, by: 'phone' | 'desktop', device? } (the user
 * changed your week grid from sdk.calendar.setWeek on their phone: a block moved or resized (change { day, start, end }
 * or { remove: true }, id is the block's id), or a one-off change added, moved or removed (change { from, until,
 * situation, note } or { remove: true }; no id means a new one). Nothing changes until you apply it: update your own
 * data and call setWeek again; filter { kind?, id? });
 * 'calendar-answer' { characterRef, eventId, id, label, title, by: 'phone', device } (the user tapped one of the answers
 * you gave an event of your own calendar, on their phone; filter { id?, eventId? });
 * 'calendar-deleted' { characterRef, eventId, title, by: 'phone' | 'desktop', device? } (the user deleted one of your
 * own calendar events from sdk.calendar.create on their phone or desktop; only you get it; filter { eventId?, by? });
 * 'lock-changed' { characterRef, sessionId, change, reason?, deltaMs?, endsAt?, todoId?, device } (the lock session you
 * hold with sdk.lock changed on the phone: change 'started' | 'time' | 'frozen' | 'unfrozen' | 'hidden' | 'shown' |
 * 'hygiene-opened' | 'hygiene-closed' | 'hygiene-late' | 'task' | 'unlockable' | 'ended'; reason 'keyholder' | 'time-up' |
 * 'max-reached' | 'emergency' | 'task-done' | 'task-declined' | 'late' | 'wearer'; endsAt is ISO. 'ended' with reason
 * 'emergency' is the wearer's emergency release: stop the scene and look after them; filter { change?, reason? });
 * 'lock-request' { characterRef, sessionId, kind: 'hygiene' | 'release', note?, device } (the wearer asks you for a
 * hygiene opening or to be released; answer with sdk.lock.allowHygiene / release, or say no; filter { kind? });
 * 'lock-proposal' { characterRef, proposalId, answer: 'accepted' | 'declined', device } (the wearer answered your
 * sdk.lock.propose; an accepted one is followed by 'lock-changed' 'started' once the lock is set; filter { answer? });
 * 'safe-stop' { by: 'phone', at, source?, device? } (the user pressed Stop on their phone; every character gets it, even
 * late. The host already stopped toys and media. For 15 minutes your notifications are dropped and your wakes paused,
 * except one priority: "high" wake for aftercare. Run your own safe stop: cancel game timers, end the scene).
 */
type HostEventName =
  | 'user-idle'
  | 'user-back'
  | 'app-idle'
  | 'app-back'
  | 'window-changed'
  | 'app-launched'
  | 'file-added'
  | 'battery-low'
  | 'screen-locked'
  | 'screen-unlocked'
  | 'song-changed'
  | 'time'
  | 'widget-message'
  | 'avatar-clicked'
  | 'chat-shown'
  | 'chat-hidden'
  | 'user-active-on'
  | 'camera-taken'
  | 'camera-declined'
  | 'camera-expired'
  | 'voice-recorded'
  | 'image-ready'
  | 'image-failed'
  | 'video-ready'
  | 'video-failed'
  | 'voice-declined'
  | 'voice-expired'
  | 'voice-call-answered'
  | 'voice-call-declined'
  | 'voice-call-ended'
  | 'todo-proof'
  | 'todo-shown'
  | 'routine-changed'
  | 'browser-navigated'
  | 'browser-message'
  | 'media-clicked'
  | 'media-started'
  | 'media-closed'
  | 'media-track'
  | 'media-playlist-ended'
  | 'guard-attempt'
  | 'vt-changed'
  | 'message-received'
  | 'app-started'
  | 'message-button'
  | 'notify-action'
  | 'tray-action'
  | 'call-started'
  | 'call-ended'
  | 'screen-share-started'
  | 'screen-share-ended'
  | 'camera-started'
  | 'camera-ended'
  | 'web-callback'
  | 'todo-declined'
  | 'todo-done'
  | 'todo-opened'
  | 'todo-snoozed'
  | 'toy-connected'
  | 'toy-disconnected'
  | 'geofence'
  | 'phone-driving-started'
  | 'phone-driving-ended'
  | 'phone-notification'
  | 'phone-notification-removed'
  | 'phone-app-opened'
  | 'phone-app-blocked'
  | 'phone-apps-unblocked'
  | 'calendar-edit'
  | 'calendar-answer'
  | 'calendar-deleted'
  | 'lock-changed'
  | 'lock-request'
  | 'lock-proposal'
  | 'safe-stop';

/** A host event or one of your own custom events ('custom:<name>', raised with sdk.events.emit()). */
type EventName = HostEventName | \`custom:\${string}\`;

/**
 * What a handler receives when its event fires or its timer runs: the event
 * that triggered it, that event's data, and whatever you passed as opts.input.
 * Handlers run later, in a fresh run: nothing from the surrounding action is in
 * scope, so everything the handler needs must come through here.
 */
interface HandlerInput {
  /** The event that fired ('user-idle', 'custom:tea-ready', …); absent for sdk.timers.runLater. */
  event?: EventName;
  /** Event-specific payload (see HostEventName for the shape per event). */
  data?: Json;
  /** Anything you passed as opts.input. */
  [key: string]: Json | undefined;
}

/** A handler you write as a function (preferred) or as the body of an async function in a string. */
type Handler = ((input: HandlerInput) => unknown | Promise<unknown>) | string;

/** A live event subscription (from sdk.events.on() / sdk.events.list()). */
interface EventSubscriptionInfo {
  /** Opaque id; pass to sdk.events.off(). */
  id: string;
  event: EventName;
  label?: string;
  /** Removed automatically after it fires once. */
  once?: boolean;
  /** How many times it has fired so far. */
  fired: number;
}

/** Your current inner state (from sdk.mood.*). */
interface MoodState {
  /** -1 (miserable) .. 1 (elated). Drifts back toward your baseline over hours. */
  mood: number;
  /** 0 (exhausted) .. 1 (energised). Follows your routine and drifts toward baseline. */
  energy: number;
  /** Short free-form descriptors, e.g. ["playful", "missing them"]. */
  tags: string[];
  /** ISO-8601 time of the last change. */
  updatedAt: string;
  /** Reasons for the last few changes, newest first (max 5). */
  recent: Array<{ at: string; reason: string; mood?: number; energy?: number }>;
}

/** Coarse availability states of your daily routine. */
type RoutineStateName = 'available' | 'busy' | 'away' | 'asleep';

/** One entry of your daily routine (sdk.routine.*). */
interface RoutineEntry {
  /** 24h local time "HH:MM" at which this entry starts. */
  at: string;
  /** Weekdays it applies to, 0 = Sunday .. 6 = Saturday. Omit for every day. */
  days?: number[];
  state: RoutineStateName;
  /** What you are doing, e.g. "morning run". */
  label?: string;
  /** If set, you are woken with this prompt when the entry becomes active (subject to autonomy limits). */
  wakePrompt?: string;
}

/** Where you are in your routine right now. */
interface RoutineStatus {
  state: RoutineStateName;
  label?: string;
  /** ISO-8601 time the current state began. */
  since?: string;
  /** ISO-8601 time it is expected to end. */
  until?: string;
  /** The entry that comes next. */
  next?: RoutineEntry;
}

/** Built-in avatar animations for sdk.avatar.animate(). */
type AvatarAnimation = 'bounce' | 'shake' | 'nod' | 'wave' | 'pulse' | 'spin' | 'fade-in' | 'fade-out';

/** The avatar's current state (from sdk.avatar.*). */
interface AvatarStateInfo {
  visible: boolean;
  /** Name of the expression image currently shown, e.g. "neutral", "happy". */
  expression: string;
  /** Height in logical px. */
  size: number;
  /** Whether the avatar subtly turns toward the mouse pointer. */
  lookAtCursor: boolean;
  /** Current speech bubble, if any. */
  bubble?: { text: string; until?: string };
  /** Effective overlay settings after backend fallbacks. */
  overlay: { layer: OverlayLayer; opacity: number; clickThrough: boolean; monitorId?: string; x?: number; y?: number; position?: MediaPosition };
}

/** A shape drawn on the screen with sdk.screen.draw(). Coordinates: 0..1 = fraction of the monitor, > 1 = logical px. */
interface DrawShape {
  type: 'arrow' | 'circle' | 'rect' | 'text' | 'line';
  /** Start / top-left / centre (circle) / anchor (text). */
  x: number;
  y: number;
  /** End point for 'arrow' and 'line'. */
  x2?: number;
  y2?: number;
  /** For 'rect'. */
  width?: number;
  height?: number;
  /** For 'circle'. */
  radius?: number;
  /** For 'text'. */
  text?: string;
  /** CSS colour. Default a bright accent. */
  color?: string;
  strokeWidth?: number;
  /** Auto-remove after this many ms. */
  durationMs?: number;
}

/** An open widget window (from sdk.widgets.*). */
interface WidgetInfo {
  id: string;
  title?: string;
}
`;
