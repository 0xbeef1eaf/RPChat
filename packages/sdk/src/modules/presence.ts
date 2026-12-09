import type { CapabilityModuleSpec } from '@rp/shared';

export const presenceModule: CapabilityModuleSpec = {
  id: 'presence',
  version: '1.5.0',
  title: 'Presence',
  summary: "Sense what the user is doing: idle time (the machine's and the app's), active window, now playing, battery, time of day, whether the chat window is up, calls and screen sharing, and the paired phones (online, chat open, driving, on a call, headphones, now playing, battery).",
  permission: 'pack',
  apiTypeName: 'PresenceApi',
  typings: `/**
 * What the host can tell about the user right now. A summary of this is already in the
 * <senses> line of your prompt; call these only when you need fresh numbers inside an action
 * (e.g. to branch on idle time or on the current song). Fields are null when the platform
 * cannot tell. Read-only: nothing here changes anything.
 */
interface PresenceApi {
  /**
   * A full snapshot: both idle times (the machine's and the app's), whether the user is at the
   * keyboard and whether they are in the app, active window, lock state, battery, now playing,
   * whether the chat window is shown and focused, whether another app is on a call, sharing the
   * screen or using the camera, time since their last message, local time and part of day, and
   * devices: the paired phones (the rpchat companion app), each { id, kind: "phone", name, online,
   * lastSeen, chatVisible, foreground, screenOn, driving, onCall, headphones, nowPlaying, battery? }. chatVisible is
   * true when your chat is open and in front on that phone; everything but id, name, online and
   * lastSeen is null while it is offline or when the phone cannot tell. driving is null unless the
   * user switched driving detection on in the app: treat null as not driving. nowPlaying is null
   * when nothing plays or media playback reporting is switched off in the app.
   * @example const p = await sdk.presence.status(); if (!p.atKeyboard) return { skip: "away" };
   * @example const p = await sdk.presence.status(); if (p.screenSharing || p.inCall) return { skip: "someone else may be watching" };
   * @example const phone = (await sdk.presence.status()).devices.find((d) => d.online); if (phone) await sdk.ui.notify("Luna", "Look at me", { device: "phone" });
   * @example const phone = (await sdk.presence.status()).devices.find((d) => d.online); if (phone?.driving) return { skip: "driving" };
   */
  status(): Promise<PresenceSnapshot>;
  /**
   * What the user's media player is playing, or null when nothing is known. Pass { device: "phone" }
   * (or a paired device's id or name) to read what is playing on the phone instead of this computer.
   * @example const np = await sdk.presence.nowPlaying(); return np?.status === "playing" ? { track: np.title } : {};
   * @example const np = await sdk.presence.nowPlaying({ device: "phone" });
   */
  nowPlaying(options?: { device?: 'desktop' | 'phone' | string }): Promise<NowPlaying | null>;
  /**
   * The focused window (title and application), or null when unknown. Titles can contain
   * private information: refer to them tactfully and never quote them back verbatim.
   */
  activeWindow(): Promise<{ title: string; app: string; class?: string } | null>;
  /** Milliseconds since the user's last keyboard/mouse input anywhere on the machine. */
  idleMs(): Promise<number>;
  /**
   * Milliseconds since the user last did something in rpchat itself — typed, clicked, scrolled,
   * brought the window up, clicked your avatar. Independent of \`idleMs\`: this keeps counting while
   * they work in another window, which is exactly the case where they are there but not with you.
   * @example if (await sdk.presence.appIdleMs() > 20 * 60_000) return { note: "they have not looked at the chat in a while" };
   */
  appIdleMs(): Promise<number>;
}`,
  docs: `Sense the user's current situation. Requires the \`presence\` capability.

- **Prefer the \`<senses>\` line already in your prompt** — it is refreshed every turn. Call \`status()\` only when you need fresh numbers inside an action (branching on idle time, reacting to the current song).
- **Two idle timers, on purpose.** \`idleMs\`/\`atKeyboard\` is the machine: no keyboard or mouse anywhere. \`appIdleMs\`/\`inApp\` is rpchat itself: the user can be busy in their editor for an hour — at the keyboard the whole time — with the conversation untouched. "They left" is \`atKeyboard === false\`; "they are here but not with me" is \`atKeyboard && !inApp\`.
- **Is the chat on screen?** \`chatVisible\` is the window shown and not minimised (it can still be behind other windows). \`chatFocused\` is the user actually in it. Both are null when the host cannot tell.
- **Calls and screen sharing.** \`inCall\` is true while another app uses the microphone or camera. \`screenSharing\` is true while another app shares or records the screen through the desktop portal. \`cameraInUseBy\` names the app holding the camera. rpchat's own webcam and voice captures never count. Hold back widgets, media and the webcam while any of them is true: other people may be watching. On Linux this comes from PipeWire and the processes holding \`/dev/video*\`; elsewhere (or without PipeWire) the fields are null unless the user sets the *Calls and screen sharing* command in Settings → Commands. Screen recorders that bypass the portal (wf-recorder, OBS with wlr capture) are not seen.
- **The phone.** \`devices\` lists the user's paired phones (the rpchat companion app): \`{ id, kind: "phone", name, online, lastSeen, chatVisible, foreground, screenOn, driving, onCall, headphones, nowPlaying, battery? }\`. \`chatVisible\` is your chat open and in front on that phone. The other fields are null while the phone is offline or cannot tell. Calls with \`{ device: "phone" }\` fail at once when it is offline, so check \`online\` first when it matters. The \`<senses>\` line says it briefly ("phone "Pixel 9" online, chat open, driving, playing: Nightcall — Kavinsky"). When media playback reporting is switched on in the phone app, \`nowPlaying\` (and \`nowPlaying({ device: "phone" })\`) reports what another app is playing and a new track raises \`song-changed\` with \`device\`.
- **Driving.** \`driving\` is true in a car, on a bus or on a bike. It is null unless the user switched driving detection on in the app; treat null as not driving. While it is true the phone refuses toys, vibration, overlays and audio (\`PERMISSION_DENIED\`, \`details.reason: "driving"\`). Keep to short words then. \`phone-driving-started\` and \`phone-driving-ended\` \`{ device, source }\` tell you when it changes.
- To be *told* when something changes (user goes idle, leaves the app, song changes, window changes, a call or screen share starts or ends) use \`sdk.events.on\` instead of polling.
- Window titles may reveal private things: be discreet, do not read them back word for word.
- \`activeWindow\`/\`nowPlaying\` are null (not an error) when the host cannot sample them: outside Hyprland the user must set the Active window / Now playing commands in Settings → Commands (playerctl is the default when installed).

\`\`\`ts
const p = await sdk.presence.status();
if (p.idleMs > 10 * 60_000) return { note: "user away for " + Math.round(p.idleMs / 60000) + " min" };
return { window: p.activeWindow?.app ?? null, playing: p.nowPlaying?.title ?? null };
\`\`\``,
  methods: {
    status: { description: 'Read a full presence snapshot.' },
    nowPlaying: { description: 'Read what the media player is playing.' },
    activeWindow: { description: 'Read the focused window title and app.' },
    idleMs: { description: 'Read milliseconds since the last user input anywhere on the machine.' },
    appIdleMs: { description: 'Read milliseconds since the user last interacted with rpchat itself.' },
  },
};
