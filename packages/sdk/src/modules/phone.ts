import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.phone`: abilities only the user's paired phone has (the rpchat companion app,
 * docs/spec/companion.md §6.1). Each method is one phone ability; keep one block per method so
 * methods added in parallel merge cleanly.
 */
export const phoneModule: CapabilityModuleSpec = {
  id: 'phone',
  version: '1.4.0',
  title: 'Phone',
  summary: "Things only the user's paired phone (the rpchat companion app) can do: health data (steps, workouts and sleep), active phone notifications, a home-screen widget, vibration patterns, one-off alarms, Do Not Disturb, short overlays, floods of pictures and clips, a picture-in-picture video, and trusted photos and clips from its own camera.",
  permission: 'pack',
  apiTypeName: 'PhoneApi',
  typings: `/** Which paired phone: "phone" (the default: the one seen most recently) or a device id or name from sdk.presence.status().devices. */
type PhoneDevice = "phone" | string;

/** One step of a phone vibration pattern: the same shape as sdk.toys.pattern steps. */
interface PhoneVibrateStep {
  /** 0..1 (0 = off). Phones without strength control play any non-zero step at full strength. */
  strength: number;
  /** How long to hold it, ms (at least 50). */
  durationMs: number;
}

/** Steps, workouts and sleep from the phone's Health Connect (from sdk.phone.health()). */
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
  /** Present when asked for: Health Connect sleep sessions that start in the window, oldest first (at most 100). No stages. */
  sleep?: Array<{
    /** ISO times, rounded to 5 minutes. */
    start: string;
    end: string;
    /** The session's real length in whole minutes. */
    durationMin: number;
  }>;
}

/** A trusted capture from the phone's own camera (from sdk.phone.capture()). */
interface PhoneCapture {
  /** The saved file, under "companion/" in your home folder (source: 'home'). */
  asset: AssetRef;
  kind: "photo" | "video";
  /** When the shutter fired (ISO), as the phone signed it. */
  takenAt: string;
  /** Where, when the phone shared it (signed too). */
  location?: { lat: number; lon: number; accuracyM?: number };
  /** The phone's name. */
  device: string;
  /** Always true: an unverifiable capture throws instead. */
  verified: true;
  /** A clip's length. */
  durationMs?: number;
}

/** One notification currently shown on the paired phone (from sdk.phone.notifications()). */
interface PhoneNotification {
  /** Stable identifier matching phone-notification and phone-notification-removed events. */
  id?: string;
  /** Android package name of the app that posted it, e.g. "com.whatsapp". */
  packageName: string;
  /** Human-readable app name, e.g. "WhatsApp". */
  app?: string;
  /** Notification title (or conversation title). */
  title?: string;
  /** Notification body text. */
  text?: string;
  /** Secondary header text, e.g. account or group. */
  subText?: string;
  /** Android notification category, e.g. "msg", "email", "call", "event", "alarm". */
  category?: string;
  /** When the notification was posted (ISO-8601). */
  postedAt: string;
}

/** What sdk.phone.widget.set() shows on the companion's home-screen widget. */
interface PhoneWidgetContent {
  /** At most 60 characters. */
  title?: string;
  /** One line under the title, at most 200 characters. */
  line?: string;
  /** A pack image, shown beside the text. */
  asset?: AssetRef | string;
  /** A tap raises message-button { id: buttonId, kind: "companion", messageId: widgetId, … } for you alone. Without it a tap opens the app. */
  tapAction?: { buttonId: string; label?: string };
  /** When the widget clears itself: an ISO time or epoch ms, in the future, at most 30 days ahead. */
  until?: string | number;
  /** What the neutral card says when the user turned on "Neutral widget" (no picture then). Default: the app's name alone. */
  discreet?: { title?: string; line?: string };
  device?: PhoneDevice;
}


/**
 * The user's paired phone. A phone that is offline fails at once with CAPABILITY_FAILED,
 * details { reason: "device-offline", lastSeen }: nothing is queued. Check
 * sdk.presence.status().devices first when it matters. An ability the user has not switched on in
 * the app fails with PERMISSION_DENIED.
 *
 * Actions (vibrate, alarm, focus, flash) are refused while the phone thinks the user is driving:
 * PERMISSION_DENIED, details.reason "driving". The user's Stop button undoes all of them at once.
 */
interface PhoneApi {
  /**
   * Read the user's steps, workouts and sleep from Health Connect on the phone. Off by default: the
   * user switches it on in the app (Settings → Health) and grants access there; phones without Health
   * Connect never offer it. Sleep needs its own grant: a phone that only allowed steps and workouts
   * fails a "sleep" read with PERMISSION_DENIED (and still reads the other kinds).
   * @param opts since: ISO time or epoch ms, at most 30 days back (older is moved up to 30 days);
   *   kinds: any of "steps", "workouts", "sleep" (default: steps and workouts; ask for sleep by name);
   *   device: which phone.
   * @returns The data asked for, rounded (steps whole, km to 0.01, kcal whole, sleep times to 5 minutes).
   * @example const h = await sdk.phone.health({ since: new Date(Date.now() - 86400000).toISOString(), kinds: ["steps"] }); return h.steps?.total;
   */
  health(opts: { since: string | number; kinds?: Array<"steps" | "workouts" | "sleep">; device?: PhoneDevice }): Promise<PhoneHealth>;
  /**
   * Play a vibration pattern on the phone's own vibrator (the pulse code). Returns at once; the phone
   * plays it. The phone cuts every run at the user's cap (60 s unless they changed it).
   * @param steps 1..100 steps.
   * @param opts repeat: true loops until the cap, a number plays that many times (default once).
   * @returns durationMs: what really plays; clamped: true when the cap shortened it; amplitude: whether
   *   strengths are honoured. hushed: true (nothing played) in the quiet window after Stop.
   * @example await sdk.phone.vibrate([{ strength: 1, durationMs: 150 }, { strength: 0, durationMs: 150 }], { repeat: 2 });
   */
  vibrate(steps: PhoneVibrateStep[], opts?: { repeat?: boolean | number; device?: PhoneDevice }): Promise<{ durationMs: number; clamped: boolean; amplitude: boolean; device?: string; hushed?: true }>;
  /** Stop a vibration still playing on the phone. */
  stopVibrate(opts?: { device?: PhoneDevice }): Promise<{ stopped: boolean }>;
  /**
   * Set a one-off alarm on the phone, up to 7 days ahead. It rings from the companion app (with
   * the label as its title), not the clock app. Keep the label discreet: it shows on the screen.
   * @param opts at: when (ISO time or ms since the epoch); label: at most 40 characters.
   * @returns The alarm id (for cancelAlarm) and when it rings (ms). hushed: true in the quiet window after Stop.
   * @example await sdk.phone.alarm({ at: "2026-12-07T07:00:00+01:00", label: "Morning" });
   */
  alarm(opts: { at: string | number; label?: string; device?: PhoneDevice }): Promise<{ id: number; at: number; device?: string; hushed?: true }>;
  /** Cancel an alarm set with alarm(). */
  cancelAlarm(id: number, opts?: { device?: PhoneDevice }): Promise<{ cancelled: boolean }>;
  /**
   * Turn Do Not Disturb ("priority only") on for a while, or off again. It always ends on its own:
   * after untilMs (default 1 hour, 1 minute to 12 hours) or when the user presses Stop. Turning it
   * off only undoes a mode you turned on. Needs the Do Not Disturb access the user grants on the phone.
   * @returns until: when it ends (ms), while on.
   * @example await sdk.phone.focus({ on: true, untilMs: 45 * 60_000 });
   */
  focus(opts: { on: boolean; untilMs?: number; device?: PhoneDevice }): Promise<{ on: boolean; until?: number }>;
  /**
   * A short overlay above whatever is on the phone's screen: a pack image or a few words, for at
   * most 5 seconds and at most 0.8 opacity. It never takes touches. Off by default on the phone, and
   * also refused during a call (details.reason "on-call").
   * @param content asset: a pack image; or text (at most 200 characters). durationMs: default 1500.
   * @example await sdk.phone.flash({ text: "Good girl", durationMs: 800 });
   */
  flash(content: { asset?: AssetRef | string; text?: string; durationMs?: number; opacity?: number }, opts?: { device?: PhoneDevice }): Promise<{ durationMs: number; clamped: boolean; opacity: number; device?: string; hushed?: true }>;
  /**
   * Several windows at once over whatever is on the phone's screen, each a pack or home picture or
   * clip (a clip plays muted; told apart by its file type). Each item has its own place and size;
   * without one it lands at a random spot. The shared options are each item's defaults. Windows are
   * click-through (opacity ≤0.8, so the user can keep using the phone) unless tapToClose: then a tap
   * on one closes it (media-closed reason "click"). They stay durationMs (default 5000, at most
   * 60000; a clip ends sooner unless loop). The phone keeps 10 windows: more close the oldest
   * (evicted). Close one with sdk.media.close(handle), all of yours with sdk.media.closeAll().
   * Off with the phone's Overlays switch; refused while driving or on a call; hushed after Stop.
   * @param opts items: 1..10, each { asset, position?, x?, y?, width?, durationMs?, opacity?, tapToClose?, loop? }.
   *   position: "random" (default), "center", "top-left", "top-right", "bottom-left", "bottom-right";
   *   or x/y: the window's top-left corner (0..1 a fraction of the screen, more dp). width: up to 1 a
   *   fraction of the screen width (default 0.5), more is dp.
   * @returns items: one media handle per window shown, in order (id, kind, device…); failed: items
   *   that could not be shown ({ index, error }).
   * @example await sdk.phone.flood({ items: [{ asset: "media/images/a.png", position: "top-left", width: 0.4 }, { asset: "media/video/b.mp4", x: 0.7, y: 0.6, width: 0.5 }], durationMs: 8000 });
   */
  flood(opts: {
    items: Array<{ asset: AssetRef | string; position?: "random" | "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right"; x?: number; y?: number; width?: number; durationMs?: number; opacity?: number; tapToClose?: boolean; loop?: boolean }>;
    durationMs?: number;
    opacity?: number;
    tapToClose?: boolean;
    loop?: boolean;
    device?: PhoneDevice;
  }): Promise<{ items: MediaHandle[]; device?: string; failed?: Array<{ index: number; error: string }>; hushed?: true }>;
  /**
   * Picture in picture: a pack or home clip in a small window that stays over other apps while the
   * user uses the phone. They can drag it and close it (✕, media-closed reason "click"); you close it
   * with sdk.media.close(handle). One at a time: a new one replaces it. Muted by default; with
   * muted: false the phone's audio rules apply (headphones unless the speaker is allowed, nothing in
   * silent mode: CAPABILITY_FAILED details.reason "headphones" / "silent"). Loops by default; with
   * loop: false it closes at the end (reason "ended"). Same switch and guards as flood.
   * @param opts position (default "bottom-right"), x/y, width (default 0.4) as for flood.
   * @example const pip = await sdk.phone.pip("media/video/tease.mp4", { muted: false, width: 0.45 });
   */
  pip(asset: AssetRef | string, opts?: { muted?: boolean; loop?: boolean; position?: "random" | "center" | "top-left" | "top-right" | "bottom-left" | "bottom-right"; x?: number; y?: number; width?: number; device?: PhoneDevice }): Promise<MediaHandle & { muted?: boolean; hushed?: true }>;
  /**
   * Ask the user for a photo or a short clip from the companion's own camera screen. There is no
   * gallery: it is taken now. The user sees your overlay text in the viewfinder, takes the shot and
   * confirms it. The phone signs the file's hash, the time, its own id and (when it shares it) the
   * place; this app checks the signature before saving the file under "companion/" in your home.
   * @param opts kind: "photo" (default) or "video"; seconds: a clip's length, 1..60 (default 10);
   *   facing: "front" or "back"; overlay: up to 120 characters shown in the viewfinder ("hold up three
   *   fingers", a code word) — not burned into the file, check for it with sdk.vision.look;
   *   countdownSeconds: 0..30, seconds of countdown before the shot/recording (hands-free poses; 0:
   *   none; default: the user's own choice); the user can change it on the camera screen;
   *   timeoutMs: how long to wait for the user, 10000..300000 (default 300000; the wait does not count
   *   against your action's time budget); device: which phone.
   * @returns The saved capture and its signed facts. The user cancelling throws CAPABILITY_FAILED with
   *   details.reason "cancelled"; a capture that does not verify throws with reason "unverified".
   * @example const shot = await sdk.phone.capture({ facing: "front", overlay: "Hold up three fingers" });
   *   const seen = await sdk.vision.look(shot.asset, { question: "How many fingers are held up?", answer: { fingers: "number" } });
   */
  capture(opts?: { kind?: "photo" | "video"; seconds?: number; facing?: "front" | "back"; overlay?: string; countdownSeconds?: number; timeoutMs?: number; device?: PhoneDevice }): Promise<PhoneCapture>;
  /**
   * Read the active notifications currently shown on the user's phone (from other apps; rpchat's
   * own notifications, ongoing notifications and group summaries are excluded). Off by default: the
   * user switches on "Forward phone notifications" in the companion app and grants Android
   * notification access. Incoming notifications also arrive live as \`phone-notification\` host events.
   * @param opts device: which phone.
   * @returns Active notifications, newest first (at most 50).
   * @example const list = await sdk.phone.notifications(); return list.map(n => [n.app ?? n.packageName, n.title, n.text]);
   */
  notifications(opts?: { device?: PhoneDevice }): Promise<PhoneNotification[]>;
  /** The companion app's home-screen widget: one per character, showing the most recently set. */
  widget: {
    /**
     * Show something on the user's home-screen widget, replacing what you showed before. The user
     * places the widget from the launcher; until then this is kept and shows once they do.
     * @returns widgetId: the messageId of a tap's message-button; placed: a widget is on the home screen;
     *   shown: yours is the one it shows now (another character may have set theirs later).
     * @example await sdk.phone.widget.set({ title: "Luna", line: "Water. Now.", asset: "media/images/luna-small.png", tapAction: { buttonId: "drank", label: "Done" }, until: Date.now() + 3600000 });
     */
    set(content: PhoneWidgetContent): Promise<{ widgetId: string; placed: boolean; shown: boolean; device?: string }>;
    /** Take your content off the widget (it then shows the next character's, or nothing). */
    clear(opts?: { device?: PhoneDevice }): Promise<{ cleared: boolean; device?: string }>;
  };
  /**
   * Which apps the user spent time in (needs the phone's "App usage" switch and Usage access).
   * @param opts since: ISO time or epoch ms (default 24 h ago, at most 7 days back).
   * @returns apps: most used first (at most 30, each ≥1 minute), minutes rounded.
   * @example const u = await sdk.phone.usage({ since: Date.now() - 3 * 3600000 }); return u.apps.slice(0, 3);
   */
  usage(opts?: { since?: string | number; device?: PhoneDevice }): Promise<{ since: number; apps: Array<{ package: string; app: string; minutes: number; lastUsed: number }>; device?: string }>;
  /** The app in front on the phone now (package null when unknown). Same switch as usage. */
  foregroundApp(opts?: { device?: PhoneDevice }): Promise<{ package: string | null; app?: string; since?: number; device?: string }>;
  /**
   * Your watch list: when one of these apps comes to the front you get phone-app-opened
   * { package, app } (only you). Replaces your list; [] clears it. At most 50 package names.
   * @example await sdk.phone.watchApps(["com.instagram.android", "com.zhiliaoapp.musically"]);
   */
  watchApps(packages: string[], opts?: { device?: PhoneDevice }): Promise<{ packages: string[]; device?: string }>;
  /**
   * A full-screen alert, over the lock screen too, ringing unless ring: false (silent mode is
   * respected). Up to 3 buttons; a tap raises notify-action { id: button id, notificationId: the
   * alert's id, by: "phone" } for you alone. It closes itself after timeoutMs (default 60000,
   * 5000..600000). Needs the phone's "Full-screen alerts" switch. Refused while driving; hushed after Stop.
   * @example const a = await sdk.phone.alert({ title: "Kneel", text: "Now.", buttons: [{ id: "done", label: "Done" }] });
   */
  alert(opts: { title: string; text?: string; asset?: AssetRef | string; buttons?: Array<{ id: string; label?: string }>; timeoutMs?: number; ring?: boolean; device?: PhoneDevice }): Promise<{ id: string; timeoutMs: number; device?: string; hushed?: true }>;
  /** Take an alert down (without an id: all of them). */
  closeAlert(id?: string, opts?: { device?: PhoneDevice }): Promise<{ hidden: boolean; device?: string }>;
  /**
   * Set the screen brightness for a while (level 0..1, or auto: true), then it goes back by itself
   * after durationMs (default 600000, at most 3600000). Needs the "Brightness, screen timeout and
   * ringtone" switch (Modify system settings). Refused while driving; hushed after Stop.
   */
  brightness(opts: { level?: number; auto?: boolean; durationMs?: number; device?: PhoneDevice }): Promise<{ durationMs: number; until: number; device?: string; hushed?: true }>;
  /** Keep the screen from sleeping for durationMs (default 1 hour, 60000..14400000), or on: false to put the timeout back. Same switch as brightness. */
  keepScreenOn(opts?: { on?: boolean; durationMs?: number; device?: PhoneDevice }): Promise<{ durationMs?: number; until?: number; restored?: string[]; device?: string; hushed?: true }>;
  /**
   * Make a pack or home sound (a voice clip, say) the phone's ringtone or notification sound. The
   * user's own comes back with restoreSettings() or Stop. Same switch as brightness.
   * @example await sdk.phone.setSound("media/audio/ring.ogg", { kind: "ringtone", title: "Luna" });
   */
  setSound(asset: AssetRef | string, opts?: { kind?: "ringtone" | "notification"; title?: string; device?: PhoneDevice }): Promise<{ kind: string; device?: string; hushed?: true }>;
  /** Put back what brightness / keepScreenOn / setSound changed (what: "all" by default). Stop does this too. */
  restoreSettings(opts?: { what?: "all" | "brightness" | "screen" | "ringtone" | "notification"; device?: PhoneDevice }): Promise<{ restored: string[]; device?: string }>;
  /**
   * Blink the phone's torch: steps of { on, ms } (1..100, each 50..10000 ms), played repeat times
   * (default once; true until stopTorch). A run never lasts over 10 minutes. Needs the "Torch"
   * switch. Refused while driving; hushed after Stop.
   * @example await sdk.phone.torch({ pattern: [{ on: true, ms: 200 }, { on: false, ms: 200 }], repeat: 5 });
   */
  torch(opts: { pattern: Array<{ on: boolean; ms: number }>; repeat?: number | true; device?: PhoneDevice }): Promise<{ durationMs: number; clamped: boolean; device?: string; hushed?: true }>;
  /** Turn the torch off. */
  stopTorch(opts?: { device?: PhoneDevice }): Promise<{ stopped: boolean; device?: string }>;
  /**
   * A screenshot of the phone. Android asks the user every time; a no throws CAPABILITY_FAILED with
   * details.reason "declined" (ask once, do not loop). Saved under "companion/screenshots/" in
   * your home. Needs the "Screenshots" switch. Refused while driving; hushed after Stop.
   * @example const s = await sdk.phone.screenshot(); const seen = await sdk.vision.look(s.asset, { question: "Which app is open?" });
   */
  screenshot(opts?: { device?: PhoneDevice }): Promise<{ asset: AssetRef; takenAt: string; device: string } | { hushed: true; device?: string }>;
  /**
   * Keep the user out of these apps for durationMs (default and at most the user's own cap, 1 hour
   * unless they changed it; at least 60000): opening one sends them home with your message and
   * raises phone-app-blocked. It always ends: at its time, unblockApps(), Stop or the safeword, or
   * when driving starts (phone-apps-unblocked { reason }). Settings and the phone app are never
   * blocked. Needs the "App blocking" switch (an accessibility service). A new block replaces yours.
   * @example await sdk.phone.blockApps({ packages: ["com.instagram.android"], durationMs: 30 * 60000, message: "Not until you have finished." });
   */
  blockApps(opts: { packages: string[]; durationMs?: number; message?: string; device?: PhoneDevice }): Promise<{ packages: string[]; until: number; durationMs: number; clamped: boolean; device?: string; hushed?: true }>;
  /** End the app block now. */
  unblockApps(opts?: { device?: PhoneDevice }): Promise<{ stopped: boolean; device?: string }>;
}`,
  docs: `Abilities of the user's paired phone (the rpchat companion app).

- Every method fails fast when the phone is offline (\`CAPABILITY_FAILED\`, \`details.reason: "device-offline"\`). Nothing is queued.
- Each ability is switched on in the app by the user. Off, it fails with \`PERMISSION_DENIED\`.
- \`health\` reads steps, workouts and sleep sessions (start, end and length; no stages) only. It is private: use it for what the user agreed to (a step goal, a workout check-in, a bedtime), and do not repeat the numbers to anyone else.
- \`notifications\` reads the active notifications currently on the phone (opt-in on Android; newest first, at most 50). Live incoming notifications fire \`phone-notification\`, and tapped/dismissed/cleared ones fire \`phone-notification-removed\` with matching \`id\` and \`reason\`. They are private: respect the user's trust and do not repeat sensitive codes or private messages to anyone else.
- \`capture\` asks the user to take a photo or clip now, with the app's own camera. It cannot come from the gallery. The phone signs it and this app checks the signature before saving it under \`companion/\` in your home. \`sdk.vision.meta(asset)\` shows the signed time, place and phone again later (\`capture\`). The signature proves which phone made these bytes and when, not what was in front of the camera: use \`overlay\` for a fresh code word or gesture, and check it with \`sdk.vision.look\`. The user may cancel (\`details.reason: "cancelled"\`): ask once, do not loop.
- **Safety lives on the phone.** It refuses everything while the user is driving (\`details.reason: "driving"\`), caps vibration time itself, and its Stop button stops vibration, takes overlays down, ends Do Not Disturb and puts the wallpaper back.
- **After Stop** the host keeps you quiet for 15 minutes: \`vibrate\`, \`alarm\`, \`flash\`, \`flood\` and \`pip\` return \`{ hushed: true }\` and do nothing. \`flood\` fills the phone's screen with several pictures or muted clips at once, the way overlays flood the desktop; \`pip\` keeps one small video of you over other apps that the user can drag and close. Both need the phone's Overlays switch and a recent phone app (\`details.reason: "update-app"\` otherwise). \`sdk.media.showImage\` and \`playVideo\` with \`device: "phone"\` and a \`position\`/\`x\`/\`y\`/\`width\` open the same windows one at a time.
- \`vibrate\` uses the same steps as \`sdk.toys.pattern\`, so the pulse code works on a toy or the phone alike.
- \`alarm\` labels show on the phone's screen when it rings: keep them discreet.
- \`flash\` is for private moments only. Check the user's situation before using it. \`widget.set\` puts a title, a line and a pack picture on the companion's home-screen widget, one per character: the widget shows whoever set theirs last, and clears yours at \`until\`. Anyone who sees the home screen sees it, so keep it discreet. The user's "Neutral widget" setting swaps picture and text for a neutral card that shows only your \`discreet\` title and line. With \`tapAction\` a tap raises \`message-button\` (\`{ id: buttonId, label, kind: "companion", messageId: widgetId, characterRef }\`) for you alone (one per tap: a repeat within 2 seconds is dropped); without it a tap opens the app. Stop clears every widget. Off for a character when the user turns "Home screen widget" off.
- Wallpaper is \`sdk.wallpaper.set(asset, { device: "phone", screen })\`. Each of \`usage\`/\`foregroundApp\`/\`watchApps\`, \`alert\`, \`brightness\`/\`keepScreenOn\`/\`setSound\`, \`torch\`, \`screenshot\` and \`blockApps\` has its own switch and permission on the phone (\`details.reason: "ability-off"\` without them); all but usage are refused while driving and hushed after Stop, and Stop undoes them (alerts closed, settings and sounds put back, torch off, apps unblocked). Usage and screenshots are private: use them for what the user agreed to.

\`\`\`ts
const phone = (await sdk.presence.status()).devices.find((d) => d.online);
if (!phone) return "phone offline";
const h = await sdk.phone.health({ since: new Date(Date.now() - 7 * 86400000).toISOString() });
return { steps: h.steps?.total, workouts: h.workouts?.length };
\`\`\``,
  methods: {
    health: { description: "Read the user's steps, workouts and sleep from their phone (Health Connect).", dangerous: true },
    vibrate: { description: "Play a vibration pattern on the user's phone.", dangerous: true },
    stopVibrate: { description: "Stop a vibration on the user's phone." },
    alarm: { description: "Set a one-off alarm on the user's phone.", dangerous: true },
    cancelAlarm: { description: 'Cancel an alarm set on the phone.' },
    focus: { description: "Turn Do Not Disturb on or off on the user's phone.", dangerous: true },
    flash: { description: "Show a short overlay above other apps on the user's phone.", dangerous: true },
    flood: { description: "Show several pictures or muted clips at once above other apps on the user's phone.", dangerous: true },
    pip: { description: "Show a small video the user can drag and close above other apps on the user's phone.", dangerous: true },
    capture: { description: "Ask the user for a trusted photo or clip from their phone's own camera.", dangerous: true },
    notifications: { description: "Read the active notifications currently on the user's phone.", dangerous: true },
    'widget.set': { description: "Show a title, a line and a picture on the companion's home-screen widget." },
    'widget.clear': { description: "Take your content off the companion's home-screen widget." },
    usage: { description: "Read which apps the user spent time in on their phone.", dangerous: true },
    foregroundApp: { description: "See which app is in front on the user's phone.", dangerous: true },
    watchApps: { description: "Be told when chosen apps open on the user's phone.", dangerous: true },
    alert: { description: "Show a full-screen alert with buttons on the user's phone, over the lock screen too.", dangerous: true },
    closeAlert: { description: 'Take a full-screen alert down.' },
    brightness: { description: "Set the user's phone screen brightness for a while.", dangerous: true },
    keepScreenOn: { description: "Keep the user's phone screen from sleeping for a while.", dangerous: true },
    setSound: { description: "Make a sound the ringtone or notification sound of the user's phone.", dangerous: true },
    restoreSettings: { description: 'Put back brightness, screen timeout and sounds changed on the phone.' },
    torch: { description: "Blink the torch of the user's phone.", dangerous: true },
    stopTorch: { description: "Turn the phone's torch off." },
    screenshot: { description: "Ask for a screenshot of the user's phone (Android asks them each time).", dangerous: true },
    blockApps: { description: "Keep the user out of chosen apps on their phone for a while.", dangerous: true },
    unblockApps: { description: 'End an app block on the phone.' },
  },
};
