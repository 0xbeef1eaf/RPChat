import type { CharacterRef, Json, SessionId } from './ids.js';

/** What the host can tell about the user right now. Fields are null/undefined when unknown on this platform. */
export interface PresenceSnapshot {
  at: string;
  /** Milliseconds since the last keyboard/mouse input anywhere on the machine. */
  idleMs: number;
  /** idleMs below the configured threshold (default 2 min). */
  atKeyboard: boolean;
  /**
   * Milliseconds since the user last did something in rpchat itself (typed, clicked, scrolled,
   * brought the window up, clicked an avatar or a widget). Counts up while they use other apps,
   * unlike `idleMs`.
   */
  appIdleMs: number;
  /** appIdleMs below the configured app threshold (default 5 min): the user is with *you*, not just awake. */
  inApp: boolean;
  activeWindow: { title: string; app: string; class?: string } | null;
  screenLocked: boolean | null;
  onBattery: boolean | null;
  batteryPercent: number | null;
  nowPlaying: NowPlaying | null;
  /** The rpchat chat window is shown and not minimised (it may still be behind other windows). null when unknown. */
  chatVisible: boolean | null;
  /** The chat window has keyboard focus. null when unknown. */
  chatFocused: boolean | null;
  /** Another app is using the microphone or the camera (rpchat's own captures do not count). null when unknown. */
  inCall: boolean | null;
  /** The screen is being shared or recorded through the desktop portal by another app. null when unknown. */
  screenSharing: boolean | null;
  /** The app using the camera, or null when nobody is (or it cannot be told). */
  cameraInUseBy: string | null;
  /** Milliseconds since the user's last chat message in this session (null if none). */
  sinceLastMessageMs: number | null;
  /** Paired companion devices (the phone app) and what they report. Empty when none is paired. */
  devices: PresenceDevice[];

  localTime: string;
  dayPart: 'night' | 'early-morning' | 'morning' | 'afternoon' | 'evening' | 'late-evening';
}

/** Why a device cannot run an ability right now (`StatusDevice.blocked`). */
export type DeviceBlockReason = 'driving' | 'call' | 'screen-share' | 'offline';

/** One device the user has: a desktop client or a paired phone (`sdk.presence.status().devices`). */
export interface StatusDevice {
  id: string;
  name: string;
  kind: 'desktop' | 'phone';
  /** Connected to the server right now. */
  online: boolean;
  /** When it was last connected (ISO), or null when never. */
  lastSeen: string | null;
  /** The user is using it right now (desktop: input within the idle threshold; phone: app open, screen on). */
  active: boolean;
  /** Milliseconds since the user last used it, or null when unknown. */
  idleMs: number | null;
  /** 'locked' is the desktop's lock screen; null when unknown (offline). */
  screen: 'on' | 'off' | 'locked' | null;
  /** This character's chat is open and in front on this device. */
  chatOpen: boolean;
  /**
   * What can run on this device now: SDK module names ("ui", "media", "audio", "wallpaper",
   * "phone", "toys", "lock", "location", "webcam"…) and finer abilities ("notify", "overlay",
   * "image", "camera-silent", "camera-ask", "voice-ask", "motion"). Empty while offline (except
   * "camera-ask" and "voice-ask" on a phone, which are delivered when it reconnects).
   */
  can: string[];
  /** Abilities the device has but cannot use now, and why. */
  blocked?: Record<string, DeviceBlockReason>;
  /** Desktop-only detail; null fields while it is offline or cannot tell. */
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
  /** Phone-only detail; null fields while it is offline or cannot tell. */
  phone?: {
    foreground: boolean | null;
    headphones: boolean | null;
    driving: boolean | null;
    onCall: boolean | null;
    nowPlaying: NowPlaying | null;
    battery: { level: number; charging: boolean } | null;
  };
}

/** `sdk.presence.status()`: the person, and each of their devices. */
export interface PresenceStatus {
  user: {
    /** Using any device right now. */
    active: boolean;
    /** The device id of the most recent input, or null when none was ever seen. */
    activeOn: string | null;
    /** Milliseconds since the last input on any device. */
    idleMs: number;
    /** The device showing this character's chat in front, or null. */
    chatOpenOn: string | null;
    /** On a call on any device (desktop microphone/camera in use, or a phone call). */
    onCall: boolean;
    /** A phone says they are driving (null-reporting phones count as not driving). */
    driving: boolean;
    /** The user's local wall-clock time, e.g. "22:41". */
    localTime: string;
    dayPart: PresenceSnapshot['dayPart'];
  };
  devices: StatusDevice[];
}

/** A device `device: 'auto'` would pick (`sdk.presence.where`). */
export interface DevicePick {
  id: string;
  name: string;
  kind: 'desktop' | 'phone';
}

/** One paired companion device, as `PresenceSnapshot.devices` lists it. */
export interface PresenceDevice {
  id: string;
  kind: 'phone';
  name: string;
  /** Connected to the desktop right now. */
  online: boolean;
  /** When it was last connected (ISO), or null when never since pairing. */
  lastSeen: string | null;
  /** A chat screen of this session is open and in the foreground on the device; null when unknown (offline). */
  chatVisible: boolean | null;
  /** The companion app is in the foreground; null when unknown. */
  foreground: boolean | null;
  /** The phone's screen is on; null when unknown. */
  screenOn: boolean | null;
  /** In a car, on a bus or on a bike (the phone's opt-in activity recognition, or its speed); null when unknown. */
  driving: boolean | null;
  /** On a phone or VoIP call; null when unknown. */
  onCall: boolean | null;
  /** Audio goes to headphones (wired, USB or Bluetooth); null when unknown. */
  headphones: boolean | null;
  /** What another app on the phone is playing (opt-in on the phone); null when nothing plays, offline or off. */
  nowPlaying: NowPlaying | null;
  battery?: { level: number; charging: boolean };
}

export interface NowPlaying {
  title: string;
  artist?: string;
  album?: string;
  app?: string;
  status: 'playing' | 'paused' | 'stopped';
  positionMs?: number;
  durationMs?: number;
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end?: string;
  allDay: boolean;
  location?: string;
  description?: string;
  calendar: string;
  /** Own calendar only: kept for the pack, never shown anywhere. */
  hidden?: boolean;
  /** Own calendar only: the title feeds and the phone's own calendar show. */
  discreetTitle?: string;
  /** Own calendar only: the buttons the phone shows on the event. */
  answers?: Array<{ id: string; label: string }>;
  /** Own calendar only: the device whose own calendar has a copy ("phone", an id or a name). */
  device?: string;
}

/** A character's own calendar (`sdk.calendar.create`), as Settings → Senses lists it for subscribing. */
export interface OwnCalendarInfo {
  packId: string;
  characterId: string;
  /** "<character> (rpchat)". */
  name: string;
  events: number;
  /** `http://127.0.0.1:<port>/calendar/<secret>.ics` (read-only, while rpchat runs). */
  url: string;
  /** The same as `webcal://…`, which calendar apps open as a subscription. */
  webcalUrl: string;
  /** The `.ics` file, kept up to date on every change. */
  file: string;
}

/** Host-level events characters can subscribe to with `sdk.events.on`. */
export type HostEventName =
  | 'user-idle'          // data: { idleMs, device }  fires once when idle crosses the subscription's idleMs (default 5 min); device: the desktop's id
  | 'user-back'          // data: { idleMs, device }  first input after user-idle
  | 'app-idle'           // data: { appIdleMs, device }  the user stopped using rpchat on that desktop (they may well still be at the machine)
  | 'app-back'           // data: { appIdleMs, device }  first interaction with rpchat after app-idle
  | 'window-changed'     // data: { title, app, class?, workspace?, own, kind: 'chat'|'dialog'|'widget'|'other', widgetId?, packId?, characterId? }
  | 'app-launched'       // data: { app }           app seen for the first time since the last window-changed sequence
  | 'file-added'         // data: { path, dir, name } in a watched directory
  | 'battery-low'        // data: { percent }       crosses below filter.percent (default 20)
  | 'screen-locked'      // data: {}
  | 'screen-unlocked'    // data: {}
  | 'song-changed'       // data: NowPlaying & { device? }  the desktop player or a paired phone (with device = the phone's name) started a new track
  | 'time'               // data: { hour, minute, weekday, iso }  matches filter { hour?, minute?, weekday? } evaluated each minute
  | 'widget-message'     // data: { widgetId, message }
  | 'avatar-clicked'     // data: {}
  | 'chat-shown'         // data: { device, hiddenMs?, sessionId? }  the rpchat window became visible on a desktop (started, tray, notification click), or a chat came in front on a phone (sessionId: which)
  | 'chat-hidden'        // data: { device, shownMs?, reason, sessionId? }  the rpchat window went away (reason: 'hidden' to the tray, 'minimized', 'closed'), or a phone's chat left the front ('hidden', 'switched')
  | 'user-active-on'     // data: { from: string | null, to }  the device the user is using changed (device ids; e.g. from the PC to the phone)
  | 'camera-taken'       // data: { characterRef, id, requestId, asset, kind, device, capture?: { takenAt, location?, device, verified }, takenAt }  the user took the photo or clip sdk.camera.ask asked for; only that character gets it
  | 'camera-declined'    // data: { characterRef, id, requestId, device }  the user said not now to an sdk.camera.ask; only that character gets it
  | 'camera-expired'     // data: { characterRef, id, requestId }  an sdk.camera.ask was not answered in time; only that character gets it
  | 'voice-recorded'     // data: { characterRef, id, requestId, asset, durationMs, device, text, language?, transcribeError?, capture?: { takenAt, location?, device, verified }, recordedAt }  the user recorded what sdk.voice.ask asked for (text: the server's transcript, '' with transcribeError when it could not be made); only that character gets it
  | 'image-ready'        // data: { characterRef, id, requestId, image: { file, prompt, seed, width, height, durationMs } }  a picture sdk.images.generate({ wait: false }) asked for is ready; only that character gets it
  | 'image-failed'       // data: { characterRef, id, requestId, error }  that picture could not be made
  | 'voice-declined'     // data: { characterRef, id, requestId, device }  the user said not now to an sdk.voice.ask; only that character gets it
  | 'voice-expired'      // data: { characterRef, id, requestId }  an sdk.voice.ask was not answered in time; only that character gets it
  | 'voice-call-answered'  // data: { characterRef, callId, device }  the user answered sdk.voice.call; only that character gets it
  | 'voice-call-declined'  // data: { characterRef, callId, device, reason: 'declined' | 'unanswered' | 'unreachable' | 'stopped' }  the call was not answered; only that character gets it
  | 'voice-call-ended'     // data: { characterRef, callId, device, seconds, transcript: Array<{ who: 'user' | 'character', text, at }>, reason }  an answered call is over; only that character gets it
  | 'todo-proof'         // data: { characterRef, id, proof: AssetRef, device }  the photo proof of a ticked to-do item arrived after todo-done; only that character gets it
  | 'routine-changed'    // data: { from, to, label? }
  | 'browser-navigated'  // data: { tabId, url, title }   a browser tab finished loading a page (needs the browser extension)
  | 'browser-message'    // data: { tabId, url, message }  code you injected with sdk.browser.eval called window.__rpchat.post(message)
  | 'media-clicked'      // data: { mediaId, asset, packId, kind }          the user clicked a shown image/video overlay
  | 'media-started'      // data: { mediaId, asset, packId, kind }          a queued media item reached the front of its queue and started
  | 'media-track'        // data: { playlistId, index, asset, mediaId, count }  a track of an sdk.media playlist started
  | 'media-playlist-ended' // data: { playlistId, reason }                  an sdk.media playlist is over (reason: ended | stopped | error)
  | 'media-closed'       // data: { mediaId, asset, packId, kind, reason }  a media item went away (reason: MediaCloseReason)
  | 'guard-attempt'      // data: GuardAttempt { kind, target, command, pid, blocked, … }  the session guard logged/blocked an attempt (Linux, rpchatd)
  | 'message-received'   // data: { characterRef, channel, kind, text, photos: Array<{ path, mime, bytes, asFile, caption?, capture?: { takenAt, location?, device, verified } }>, location?: { lat, lon, accuracyM?, live }, voice?: { path, mime, bytes, durationMs?, transcript? } }  (path relative to the character's home; capture and voice come from the companion phone (kind 'companion'); the coordinates are never in the chat text, which says "[location shared]")  the user wrote in this character's own messaging thread (a Telegram reply); it also arrives in the chat as a user message and the reply goes back to the thread
  | 'app-started'        // data: { downSince: string | null, downMs: number | null }  the app (re)started; downSince is when it was last seen running (null the first time)
  | 'message-button'     // data: { characterRef, channel, kind, id, label, messageId, threadId? }  the user tapped a button under one of this character's messages: sdk.messaging buttons in its own Telegram thread (kind 'telegram'), or sdk.chat.say buttons in the app (kind 'chat') or on the companion phone (kind 'companion'); threadId is the chat thread (null: main) for chat messages; no model turn
  | 'notify-action'      // data: { characterRef, id, label, notificationId, by?: 'phone', device? }  the user clicked an action button on a notification this character showed (sdk.ui.notify actions); by: 'phone' when it was shown on the companion phone
  | 'tray-action'        // data: { characterRef, id, label }  the user picked one of this character's items in the tray menu (sdk.ui.tray.setMenu)
  | 'vt-changed'         // data: { vt, previous, ourVt, ours }  the user switched virtual terminal (ctrl+alt+F<n>); `ours` is whether rpchat's VT is the one in front now (Linux)
  | 'call-started'       // data: { apps, mic, camera }  another app started using the microphone or camera
  | 'call-ended'         // data: { durationMs? }        no other app uses the microphone or camera any more
  | 'screen-share-started' // data: { apps }            another app started sharing or recording the screen
  | 'screen-share-ended' // data: { durationMs? }        the screen share stopped
  | 'camera-started'     // data: { app }                another app started using the camera (again when it moves to a different app)
  | 'camera-ended'      // data: { app, durationMs? }   the camera is free again
  | 'web-callback'       // data: { characterRef, id, method, path, query, headers, body }  something on the internet called the URL from sdk.web.callbackUrl(id); only that character gets it
  | 'todo-declined'      // data: { characterRef, id, by: 'desktop' | 'phone', device? }  the user said they can't do one of this character's to-do items (sdk.todo); no model turn
  | 'todo-done'          // data: { characterRef, id, by: 'desktop' | 'phone', device?, proof?: { source: 'home', path }, proofPending? }  the user ticked one of this character's to-do items; proof is the photo it asked for; no model turn
  | 'todo-opened'        // data: { characterRef, id, by: 'desktop' | 'phone', device? }  the user opened one of this character's to-do items; no model turn
  | 'todo-snoozed'       // data: { characterRef, id, by: 'desktop' | 'phone', device?, until, times }  the user snoozed one of this character's to-do items (within its snooze rule); no model turn
  | 'toy-connected'      // data: { server, devices: Array<{ id, name, features, transport }>, transport: 'phone', device }  a toy connected to a paired phone over Bluetooth (transport 'phone', device = the phone's name, ids 'phone:<id>') (sdk.toys)
  | 'toy-disconnected'   // data: { reason, transport: 'phone', device, devices }  a phone toy went away, or the phone went offline (reason 'phone-offline'); running patterns there were stopped
  | 'geofence'          // data: { characterRef, id, transition: 'enter' | 'exit' | 'dwell', at, device }  the phone crossed one of this character's geofences (sdk.location.geofence); no coordinates; only that character gets it, late if the phone was offline (at is when it happened)
  | 'phone-driving-started' // data: { device, source: 'activity' | 'speed' }  a paired phone says the user started driving (or riding a bus or a bike); every character gets it
  | 'phone-driving-ended'   // data: { device, source: 'activity' | 'speed' }  that phone says the drive is over
  | 'phone-notification'    // data: { id?, packageName, app?, title?, text?, subText?, category?, postedAt, device }  another app posted a notification on a paired phone (opt-in on the phone); postedAt is ISO; every character gets it
  | 'phone-notification-removed' // data: { id, packageName, app?, title?, text?, category?, reason: 'click' | 'dismissed' | 'app-cancel' | 'timeout' | 'other', postedAt?, removedAt, device }  a notification disappeared from a paired phone (tapped, dismissed, or cleared by its app); times are ISO; every character gets it
  | 'calendar-edit'      // data: { characterRef, kind: 'block' | 'override', id?, change: { day?, start?, end?, from?, until?, situation?, note?, remove? }, by: 'phone' | 'desktop', device? }  the user changed the character's week grid (sdk.calendar.setWeek) on the phone; the pack applies it and sends the week again
  | 'calendar-answer'    // data: { characterRef, eventId, id, label, title, by: 'phone', device }  the user tapped an answer on one of the character's own events (sdk.calendar answers) on the phone
  | 'calendar-deleted'   // data: { characterRef, eventId, title, by: 'phone' | 'desktop', device? }  the user deleted one of the character's own calendar events (sdk.calendar.create) on the phone or desktop; only that character gets it
  | 'lock-changed'       // data: { characterRef, sessionId, change, reason?, deltaMs?, endsAt?, todoId?, device }  something changed in the lock session this character holds on the phone (sdk.lock): started, time, frozen, unfrozen, hidden, shown, hygiene-opened, hygiene-closed, hygiene-late, task, unlockable, ended (reason 'emergency': the wearer's emergency release); endsAt is ISO; only the keyholder gets it, late if the phone was offline; no model turn
  | 'lock-request'       // data: { characterRef, sessionId, kind: 'hygiene' | 'release', note?, device }  the wearer asked the keyholder for a hygiene opening or to be released (sdk.lock); only the keyholder gets it; no model turn
  | 'lock-proposal'      // data: { characterRef, proposalId, answer: 'accepted' | 'declined', device }  the wearer answered this character's sdk.lock.propose; only that character gets it; no model turn
  | 'safe-stop';         // data: { by: 'phone', at, source?, device? }  the user pressed Stop (the phone companion); toys and media were stopped and every character is quiet for 15 minutes (one high-priority wake allowed); every character gets it

/** Subscribable event names: host events plus character-raised `custom:<name>` events. */
export type EventName = HostEventName | `custom:${string}`;

export interface HostEvent {
  name: EventName;
  data: Json;
  at: string;
}

export interface EventSubscription {
  id: string;
  sessionId: SessionId;
  characterRef: CharacterRef;
  event: EventName;
  /** Event-specific filter, see HostEventName comments. */
  filter?: Record<string, Json>;
  /** Action body run with `input = { event, data, ...input }`. */
  code: string;
  input?: Json;
  label?: string;
  once?: boolean;
  createdAt: string;
  fired: number;
  lastFiredAt?: string;
}

export interface MoodState {
  /** -1 (miserable) .. 1 (elated). Decays toward the character's baseline. */
  mood: number;
  /** 0 (exhausted) .. 1 (energised). Follows the routine and decays toward baseline. */
  energy: number;
  tags: string[];
  updatedAt: string;
  /** Free-text reasons for the last few changes, newest first (max 5). */
  recent: Array<{ at: string; reason: string; mood?: number; energy?: number }>;
}

export type RoutineStateName = 'available' | 'busy' | 'away' | 'asleep';

export interface RoutineEntry {
  /** 24h local time `HH:MM`. */
  at: string;
  /** 0 = Sunday .. 6. Omit for every day. */
  days?: number[];
  state: RoutineStateName;
  label?: string;
  /** Self-wake prompt when this entry becomes active (subject to autonomy limits). */
  wakePrompt?: string;
}

export interface RoutineStatus {
  state: RoutineStateName;
  label?: string;
  since?: string;
  until?: string;
  next?: RoutineEntry;
}

export interface MessagingChannel {
  name: string;
  kind: 'discord' | 'slack' | 'telegram' | 'generic-json' | 'command';
  /**
   * Webhook URL for webhook kinds. For telegram this is the older form — the whole endpoint
   * `https://api.telegram.org/bot<token>/sendMessage?chat_id=<id>`; `token`/`chatId` are read
   * first when they are set, and channels saved before them keep working.
   */
  url?: string;
  /** For telegram: the bot token from @BotFather, `<bot id>:<secret>`. */
  token?: string;
  /** For telegram: who to send to — a numeric chat id (negative for groups) or `@channelname`. */
  chatId?: string;
  /** For `command`: template with `{text}` and `{channel}` placeholders. */
  command?: { command: string; shell?: boolean; timeoutMs?: number };
  /**
   * The one character this channel belongs to, as a `CharacterRef` (`<packId>/<characterId>`).
   * Set, the channel is that character's own thread: only it sees the channel in `channels()` and
   * may send to it, so with one Telegram bot per character every character keeps its own chat,
   * name and profile picture and nobody's messages land in someone else's. Unset, the channel is
   * shared by every character.
   */
  character?: string;
  /**
   * For a telegram channel tied to a character: `false` stops the app reading the bot, so the
   * user's replies in the thread go nowhere. Unset (the default) means replies reach the
   * character's chat and its answer is sent back to the thread.
   */
  receive?: boolean;
}

/** One chat a Telegram bot has heard from, for picking a `chatId` in Settings. */
export interface TelegramChat {
  /** `chat.id` as a string: what goes in `MessagingChannel.chatId`. */
  id: string;
  /** Group title, or the person's name — whatever Telegram gave us. */
  title: string;
  /** `private`, `group`, `supergroup` or `channel`. */
  type: string;
}
