import type { CapabilityModuleSpec } from '@rp/shared';

export const presenceModule: CapabilityModuleSpec = {
  id: 'presence',
  version: '2.0.0',
  title: 'Presence',
  summary: "Sense the user and their devices: whether they are active and on which device (desktops and paired phones), idle time, whether your chat is open, calls, driving, and per device what can run there now (can / blocked) — plus where('ability') for the device a call would go to.",
  permission: 'pack',
  apiTypeName: 'PresenceApi',
  typings: `/**
 * What the host can tell about the user right now, and about each of their devices. A summary is
 * already in the <senses> line of your prompt; call these only when you need fresh numbers inside
 * an action. Read-only: nothing here changes anything.
 */
interface PresenceApi {
  /**
   * The person (user) and each device (devices: desktops and paired phones, told apart by kind).
   * user: { active, activeOn (device id of the latest input), idleMs, chatOpenOn (device id showing
   * your chat, or null), onCall, driving, localTime, dayPart }. Each device: { id, name, kind,
   * online, lastSeen, active, idleMs, screen, chatOpen, can, blocked?, desktop?, phone? }. can lists
   * what runs there now with the guards applied (driving, calls, screen sharing, offline): ask
   * what you can do, not which kind of device it is. Never throws for offline devices.
   * @example const p = await sdk.presence.status(); if (!p.user.active) return { skip: "away" };
   * @example const p = await sdk.presence.status(); const pc = p.devices.find((d) => d.kind === "desktop" && d.active); if (!pc) return { skip: "not at the PC" };
   * @example const p = await sdk.presence.status(); if (p.devices.some((d) => d.can.includes("motion"))) await sdk.webcam.motion({ durationMs: 10000 });
   * @example const p = await sdk.presence.status(); if (p.user.driving) return { skip: "driving" };
   */
  status(): Promise<PresenceStatus>;
  /**
   * The device a call needing ability would go to with device: 'auto' right now (the device the
   * user is on, else the best one that can), or null when none can.
   * @example const d = await sdk.presence.where("overlay"); if (!d) return { skip: "nothing can show it" };
   * @example if ((await sdk.presence.where("notify"))?.kind === "phone") await sdk.ui.notify("Luna", "Look at your phone");
   */
  where(ability: string): Promise<DevicePick | null>;
  /**
   * What is playing, or null. Default: the device the user is on first, then any that plays
   * something. Pass { device: "desktop" | "phone" | id | name } for one device.
   * @example const np = await sdk.presence.nowPlaying(); return np?.status === "playing" ? { track: np.title } : {};
   */
  nowPlaying(options?: { device?: 'auto' | 'desktop' | 'phone' | string }): Promise<NowPlaying | null>;
  /**
   * The focused window on the desktop the user is on (or any online desktop), or null. Titles can
   * contain private information: refer to them tactfully and never quote them back verbatim.
   */
  activeWindow(): Promise<{ title: string; app: string; class?: string } | null>;
  /** Milliseconds since the user's last input on any device (status().user.idleMs). */
  idleMs(): Promise<number>;
  /**
   * Milliseconds since the user was last with rpchat: 0 while your chat is open on a device, else
   * the least app-idle time of the online desktops (else idleMs()).
   */
  appIdleMs(): Promise<number>;
}`,
  docs: `Sense the user and their devices. Requires the \`presence\` capability.

- **Prefer the \`<senses>\` line already in your prompt**; call \`status()\` only for fresh numbers inside an action.
- **The person and the devices.** \`status().user\` is the person: \`active\` (using any device now), \`activeOn\` (the device id of their latest input), \`idleMs\` (since their last input anywhere), \`chatOpenOn\` (the device showing your chat), \`onCall\`, \`driving\`, \`localTime\`, \`dayPart\`. \`status().devices\` lists every desktop and paired phone (\`kind\` tells them apart), each with \`active\`, \`idleMs\`, \`screen\` ('on' | 'off' | 'locked' | null), \`chatOpen\`, and \`desktop\` / \`phone\` detail (active window, screen sharing, camera in use, call, battery, now playing; foreground, headphones, driving, call, battery).
- **\`can\` and \`blocked\`.** \`can\` is what runs on that device now: module names (\`ui\`, \`media\`, \`wallpaper\`, \`phone\`, \`toys\`, \`lock\`, \`location\`, \`webcam\`…) and finer abilities (\`notify\`, \`image\`, \`overlay\`, \`video\`, \`audio\`, \`camera-silent\`, \`motion\`, \`camera-ask\`, \`voice-ask\`). The guards are folded in: a driving phone drops \`audio\`, \`overlay\`, \`image\`, \`toys\`, \`vibrate\`, \`wallpaper\`; a call drops overlays on the phone and audio and the webcam on the desktop; a shared desktop screen drops images, overlays, video, widgets, the avatar and the webcam; an offline device drops everything except \`camera-ask\` and \`voice-ask\` on a phone (they wait for the phone). \`blocked\` says why for each one dropped: \`'driving' | 'call' | 'screen-share' | 'offline'\`. Ask what you can do, not which device it is.
- **Calls route themselves.** \`sdk.ui.notify\`, \`sdk.media.showImage\`, \`sdk.media.overlay\`, \`sdk.media.playAudio\` and \`sdk.wallpaper.set\`/\`restore\` default to \`device: 'auto'\`: the device the user is on, else the best one that can. Pass \`device\` (\`"desktop"\`, \`"phone"\`, an id or a name) to pin it. \`where(ability)\` tells you in advance where \`'auto'\` would go. When nothing can, the call fails with \`CAPABILITY_FAILED\`, \`details: { reason: 'no-device', ability, devices: [{ id, why }] }\`. Desktop-only modules (widgets, avatar, browser, display, input…) go to the desktop the user is on.
- **Device events.** \`user-idle\`, \`user-back\`, \`app-idle\`, \`app-back\`, \`chat-shown\` and \`chat-hidden\` carry \`device\` (an id); a phone raises \`chat-shown\`/\`chat-hidden\` with \`sessionId\` when a chat comes in front or leaves. \`user-active-on { from, to }\` fires when the user moves between devices (PC → phone and back).
- **Two idle timers, on purpose.** \`idleMs\` / \`user.idleMs\` is the person: no input on any device. \`appIdleMs\` is rpchat itself: they can be busy in their editor for an hour with the conversation untouched. "They left" is \`!user.active\`; "they are here but not with me" is \`user.active && !user.chatOpenOn\`.
- **Driving.** \`user.driving\` is true while a phone says they are in a car, on a bus or on a bike (only when they switched detection on in the app). Keep to short words then. \`phone-driving-started\` / \`phone-driving-ended\` say when it changes.
- Window titles may reveal private things: be discreet, do not read them back word for word.

\`\`\`ts
const p = await sdk.presence.status();
const here = p.devices.find((d) => d.id === p.user.activeOn);
if (!p.user.active) return { note: "user away for " + Math.round(p.user.idleMs / 60000) + " min" };
return { on: here?.kind ?? null, canShow: here?.can.includes("overlay") ?? false };
\`\`\``,
  methods: {
    status: { description: 'Read the user and each of their devices.' },
    where: { description: 'Read the device a call needing an ability would go to.' },
    nowPlaying: { description: 'Read what is playing.' },
    activeWindow: { description: 'Read the focused window title and app on the desktop the user is on.' },
    idleMs: { description: "Read milliseconds since the user's last input on any device." },
    appIdleMs: { description: 'Read milliseconds since the user was last with rpchat.' },
  },
};
