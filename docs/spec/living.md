# Phase 2 — "living on the PC": senses, events, body, voice, desktop control, inner life

Contracts: `@rp/shared/senses.ts` (PresenceSnapshot, NowPlaying, CalendarEvent, HostEventName,
HostEvent, EventSubscription, MoodState, RoutineEntry/Status, MessagingChannel), `media.ts`
(OverlayKind, AvatarState, DrawShape, WidgetSpec, new MediaCommand/MediaWindowEvent members),
`settings.ts` (new command templates, `senses`, `web`, `desktop`, `messaging`, `permissions`),
`storage.ts` (`subscriptions`), `chat.ts` (new ChatEvents, origins), `capability.ts`
(`preauthorize`, `onEvent` hook, `event` trigger), `llm.ts` (image ContentPart, `supportsVision`),
`pack.ts` (`avatarSet`, `mood` in character.json), `ipc.ts` (`characters.status`, `events`,
`senses`, `packs.inspect`, `PackInspection`).

Everything below is additive. Cross-pack character messaging is explicitly out of scope.

## 1. SDK modules (`@rp/sdk`) — ids, permission, methods

Rules: every method has full TSDoc; `docs` ≤ 20 lines with one example; method-level
`permission: 'prompt'` overrides where marked (P); `dangerous: true` where marked (D).
New preamble types: `PresenceSnapshot`, `NowPlaying`, `CalendarEvent`, `HostEventName`,
`EventSubscriptionInfo { id; event; label?; once?; fired }`, `MoodState`, `RoutineEntry`,
`RoutineStatus`, `AvatarStateInfo` (= AvatarState minus imageUrl), `DrawShape`, `WidgetInfo { id; title? }`,
all mirroring `@rp/shared` (add them to the structural-identity test where they mirror exactly).

| module | perm | methods |
|---|---|---|
| `presence` | pack | `status(): PresenceSnapshot`; `nowPlaying(opts?: { device?: 'desktop' \| 'phone' \| string }): NowPlaying \| null`; `activeWindow(): {title,app,class?} \| null`; `idleMs(): number` (the machine); `appIdleMs(): number` (rpchat itself — the second idle timer, see §4). `PresenceSnapshot` also has `chatVisible` / `chatFocused` (the main window shown and not minimised / focused) and `inCall` / `screenSharing` / `cameraInUseBy` (other apps using the mic or camera, the screen, the camera; see §4), all `null` when unknown; (1.3.0) `devices`: the paired phones of the companion app, `Array<{ id, kind: 'phone', name, online, lastSeen, chatVisible, foreground, battery? }>`; (1.4.0) each device also has `screenOn`, `driving`, `onCall`, `headphones` (`boolean \| null`); (1.5.0) each device also has `nowPlaying` (`NowPlaying \| null`, opt-in on the phone; new playing tracks raise `song-changed` with `device`) (see "Phone companion" below) |
| `screen` | pack | `look(opts?: { monitor?: MonitorSelector; question?: string }): { description: string; width; height }` (D) — screenshot (scaled to `settings.vision.maxImagePx`) described by the vision model (see `vision`); `draw(shapes: DrawShape[], opts?: { monitor?; durationMs? }): { ids: string[] }`; `clear(ids?: string[]): void` |
| `vision` | pack | `look(asset: AssetRef \| string, opts?: { question?; answer?: Record<string, 'boolean' \| 'number' \| 'string'>; frames?; maxSize? }): { description: string; answer?: Record<string, Json> }` — an image, or `frames` (1..16, default 4) evenly spaced stills of a video taken with ffmpeg, described by the vision model of Settings → Providers → Vision (else the session's); `answer` keys come back held to their declared type or are omitted; pictures are turned upright (EXIF), scaled to `settings.vision.maxImagePx` (default 1024) and re-encoded without metadata; `settings.vision.localOnly` refuses cloud models; failures are `CAPABILITY_FAILED` with `details.reason` `not-configured` / `not-local` / `refused` / `no-ffmpeg` / `decode` / `provider` / `empty`. `meta(asset): { width, height, takenAt, gps, camera, stripped, capture? }` reads EXIF (JPEG, HEIC/HEIF, PNG/WebP `eXIf`/`EXIF`) locally with no model; `capture: { takenAt, location, device, verified }` is there for a trusted capture from the companion phone (looked up by the file's SHA-256 in `userData/companion/captures/`, the signature checked again). `asset` as for `sdk.media`, and a plain path the pack lacks is looked up in the character home |
| `calendar` | pack | `upcoming(hours?: number): CalendarEvent[]` (default 24 h, max 14 d); `today(): CalendarEvent[]`; (1.1) the character's own calendar: `create({ title, start, end?, allDay?, description? }): { id }`; `delete(id): { deleted }`; `list(): CalendarEvent[]`; `feed(): { name, url, webcal, file, events }` (see below); (1.2) `update(id, patch, { device? })`, `hidden` / `discreetTitle` / `answers` on events, `{ device: "phone" }` on create/update, `setWeek({ blocks, overrides, situations? })`, `week()` (companion.md §7.2) |
| `web` | pack | `fetch(url, opts?: { method?: 'GET'\|'POST'; headers?; body?: string; maxBytes? }): { status; headers; text }` (D; restricted to the allowlist when one is set); `rss(url, limit?): Array<{ title; link; published?; summary? }>` (allowlist likewise); `weather(place: string): { place; tempC; feelsLikeC; condition; windKph; humidity; forecast: Array<{ day; minC; maxC; condition }> }` (open-meteo, always allowed); `callbackUrl(id, opts?: { rotate?; reply?: string \| { body; contentType? } \| null }): string` (D; a public URL, see Callback URLs below); `revokeCallback(id): boolean`; `listCallbacks(): Array<{ id; url \| null; createdAt; lastCalledAt?; calls }>` |
| `events` | trusted | `on(event: HostEventName, handler: Handler, opts?: { filter?: Record<string, Json>; input?: Json; once?: boolean; label?: string }): EventSubscriptionInfo`; `off(id): boolean`; `list(): EventSubscriptionInfo[]`; `emit(name: string, data?: Json): void` (custom `custom:<name>` events a character can raise for its own subscriptions) |
| `avatar` | pack | `show(opts?: { expression?; size?; monitor?; position?; x?; y?; layer?; opacity?; clickThrough?; lookAtCursor? }): AvatarStateInfo`; `set(patch: { expression?; size?; lookAtCursor?; opacity?; clickThrough? }): AvatarStateInfo`; `say(text, opts?: { durationMs? }): void` (speech bubble); `animate(name: AvatarAnimation): void`; `moveTo(target: { monitor?; position?; x?; y? }, opts?: { durationMs? }): void`; `hide(): void`; `state(): AvatarStateInfo \| null`; `expressions(): string[]` |
| `widgets` | pack | `show(spec: { id?; title?; html; width?; height? } & OverlayOptions): WidgetInfo`; `update(id, patch: { html?; title?; postMessage?: Json }): void`; (1.4) `navigate(id, { html; transition?: 'fade' \| 'slide' \| 'none'; title? }): void` (docs/spec/overlay.md §7); `close(id): void`; `closeAll(): void`; `list(): WidgetInfo[]` — `html` may embed pack images as `{{asset:<path>}}` placeholders, substituted by the host (docs/spec/overlay.md §5; a bad path → INVALID_ARGUMENT) |
| `voice` | pack | Server only (§4a; the desktop has no voice capability): `speak(text, opts?: { emotion?: string; wait?: boolean; device? }): { device?; file: AssetRef; durationMs; emotions: string[]; unknownEmotions? }`; `stop(): void`; `emotions(): string[]`; `transcribe(file: AssetRef \| string, opts?: { language? }): { text; language: string \| null; durationMs }`; `ask({ id, reason, maxSeconds?, device?, expiresInMs? }): { requestId, device, online }` (D; returns at once, answered by `voice-recorded` / `voice-declined` / `voice-expired`); `pending(): VoiceRequest[]`; `cancel(id): boolean`; `listenFor(phrases, { timeoutMs?, chunkSeconds?, background?, once?, device? }): { heard, text, hits, elapsedMs, device } | { id, timeoutMs, device }` (D; §4a, a desktop's microphone, transcribed on the server; background hits raise `voice-heard`); `stopListening(id?): boolean`. Without the server's speech engine `speak`/`transcribe` fail with CAPABILITY_FAILED naming what is missing, and `voice-recorded` carries `text: ''` and `transcribeError` |
| `desktop` | pack | `launch(app: string, args?: string[]): { pid?: number }` (D; restricted to launchAllowlist when one is set); `listWindows(): Array<{ id; title; app; monitor?; workspace?; focused }>`; `focusWindow(match: { id?; title?; app? }): boolean`; `moveWindow(match, to: { monitor?; x?; y?; width?; height?; workspace? }): boolean`; `closeWindow(match): boolean` (D; a close *request*, as the close button sends — the app may prompt to save or refuse; rpchat's own windows throw PERMISSION_DENIED); `workspace(target: string \| number): void`; `currentWorkspace(): { id; name }`; `setVolume(level: number): void`; `getVolume(): number \| null`; `setBrightness(level): void` |
| `input` (v1.1) | pack | existing lock/unlock/status + `type(text)`, `key(combo)`, `click(x, y, button?)`, `moveMouse(x, y)` (all D; no per-call prompt) |
| `files` | pack | character home dir: `write(path, text): void`; `append(path, text): void`; `read(path, maxBytes?): string`; `list(prefix?): Array<{ path; bytes; modifiedAt }>`; `delete(path): boolean`; `open(path): void` (open with the default app, D); `homePath(): string` |
| `mood` | trusted | `get(): MoodState`; `nudge(delta: { mood?: number; energy?: number }, reason: string): MoodState` (deltas clamped ±0.5); `set(state: { mood?; energy?; tags? }, reason: string): MoodState` |
| `routine` | trusted | `set(entries: RoutineEntry[]): RoutineStatus`; `get(): { entries: RoutineEntry[]; status: RoutineStatus }`; `now(): RoutineStatus`; `override(state: RoutineStateName, opts?: { minutes?: number; label? }): RoutineStatus` |
| `messaging` | pack | (messaging 2.0.0) `notify(text: string, opts?: MessageOptions): MessageResult` (D); `send(channel: 'phone' \| 'desktop', text, opts?): MessageResult` (D); `channels(): Array<{ name: 'phone' \| 'desktop'; kind: 'companion' \| 'desktop' }>`. `MessageOptions { buttons?: Array<{ id; label }>; threadId?: string \| null; attach?: Array<AssetRef \| string> }` — up to 8 buttons, id `[A-Za-z0-9_.:-]{1,48}`, label ≤ 40. A message goes to the user's paired phone (the companion app) as a notification from the character, else to a desktop notification; there are no outside channels. On the phone up to 3 buttons are notification actions (`buttons: 'inline'`), and a tap raises `message-button` `{ characterRef, channel, kind: 'companion', id, label, messageId }` (no model turn); with more, or on the desktop, the labels are appended to the text (`buttons: 'text'`). `messageId` is the phone notification's id. `send` to a name that is not connected right now fails with NOT_FOUND. Messages the user writes on the phone reach the character's chat with `via: { kind: 'companion', channel: <device> }` and raise `message-received` (docs/spec/companion.md). |
| `webcam` | pack | `takeImage(): AssetRef` (D); `takeVideo(seconds: number, { transcribe?, expect? }): AssetRef & { transcript?, matched?, matchScore?, transcribeError? }` (D; 1..60; the desktop records the clip and the server transcribes it with its speech engine (`RemoteDesktopHandler.takeVideo`, which strips `transcribe`/`expect` before forwarding), `matched` is `matchTranscript` (`apps/server/src/transcript-match.ts`): the expected words in order, each ≥ 75% similar, ≥ 80% of them found; no speech engine or a failing one leaves the clip and sets `transcribeError`); `motion(opts?: { durationMs?, fps?, stillBelow?, keep? }): { samples: number[]; max; mean; still; movedAt: number \| null; durationMs; frames; clip? }` (D; `capabilities/webcam-motion.ts`: records `ceil(durationMs / 1000) + 1` s with `webcamVideo` (durationMs 1 s..5 min, default 5 s), ffmpeg decodes it from 1 s in (the camera's warm-up) to 64×48 `gray` raw frames at `fps` (1..10, default 4); a sample per second is the largest `frameDiff` of neighbouring frames in it — the share of pixels that changed by more than 24 grey levels after the mean brightness shift is taken out; `still` = no sample above `stillBelow` (default 0.02), `movedAt` the first that is; the clip and the raw frames are deleted unless `keep`, which returns the clip. No ffmpeg: CAPABILITY_FAILED before the camera is touched. No model is involved) — both write into the character home under `webcam/` and return a `source: 'home'` ref, which `sdk.media` takes as `home:<path>` |
| `crypto` | pack | `encrypt(path: string): void` (D); `decrypt(path: string): void` (D) — one of the user's own files, in place, under an app-managed AES-256-GCM key (`docs/spec/system.md` "`sdk.crypto` key storage"); paths outside the home directory or that look like a system/session file (`.service`, `.desktop`, `.conf`, ...) are refused before anything is touched |
| `todo` | pack | `add({ id?, title, notes?, due?, steps?, proof?, locked?, discreetTitle?, snooze? }): { id, created }`; `update(id, patch): TodoItem`; `complete(id): { completed }`; `remove(id): { removed }`; `list({ open? }): TodoItem[]` — a per-character to-do list the host stores (`userData/todo/<pack>-<character>.json`, 200 open items max) and shows under the character, in the tray and on the phone; the user's actions raise `todo-done` / `todo-snoozed` / `todo-declined` / `todo-opened`; see docs/spec/companion.md §7.1 |
| `phone` | pack | `health({ since, kinds?: ('steps' \| 'workouts')[], device? }): { since, steps?: { total, days: [{ date, steps }] }, workouts?: [{ type, start, end, durationMin, energyKcal?, distanceKm? }] }` (D) — Health Connect on the paired phone, off until the user switches it on in the app; `since` at most 30 days back; see "Phone companion" below |
| `toys` | pack | `list(): ToyDevice[]`; `vibrate({ strength, durationMs, device? }): ToyPlayback & { strength }` (D); `pattern(steps: Array<{ strength, durationMs }>, { device?, repeat?: boolean \| number }): ToyPlayback & { steps, plays }` (D); `stop(device?): { stopped }`; `status(): ToysStatusInfo` — Bluetooth toys paired with the phone companion app (`phone:<id>`); desktop caps (`settings.toys`) are sent with every command and combined with the phone's global and per-toy caps; patterns play on the phone; see §4b and docs/spec/companion.md |
| `location` | pack | `current({ device?, round? }): { lat, lon, accuracyM, at }` (D; rounded on the phone, `round` 0..5 decimals, default 3 ≈ 100 m); `distanceFrom('home' \| 'here' \| fenceId, { device? }): number` (km to 0.1, worked out on the phone); `geofence.add({ id, center: 'home' \| 'here' \| { lat, lon }, radiusM, on, dwellMs?, expiresAt? }, { device? }): { fence, evicted }`; `geofence.remove(id, { device? }): { removed }`; `geofence.list({ device? }): LocationFence[]` — the companion's `location` ability (docs/spec/companion.md §6.3); `device` defaults to `"phone"`; radii under 150 m refused; ids scoped per character |
| `phone` | pack | `vibrate(steps: Array<{ strength, durationMs }>, { repeat?, device? }): { durationMs, clamped, amplitude, device }` (D); `stopVibrate({ device? }): { stopped }`; `alarm({ at, label?, device? }): { id, at, device }` (D); `cancelAlarm(id, { device? }): { cancelled }`; `focus({ on, untilMs?, device? }): { on, until? }` (D); `flash({ asset? \| text?, durationMs?, opacity? }, { device? }): { durationMs, clamped, opacity }` (D) — the paired phone (companion app); `device` defaults to `"phone"`; see "Phone companion" below |
| `phone` (capture) | pack | `capture({ kind?: 'photo' \| 'video', seconds?, facing?: 'front' \| 'back', overlay?, timeoutMs?, device? }): { asset: AssetRef; kind; takenAt; location?: { lat, lon, accuracyM? }; device; verified: true; durationMs? }` (D) — a trusted capture from the companion phone's own camera screen (no gallery), signed by the phone with Ed25519 and checked before it is saved under `companion/` in the character home; waits up to 5 min (`timeoutMs` 10 s..5 min); a cancel is `CAPABILITY_FAILED` `reason: 'cancelled'`, a bad proof `reason: 'unverified'`, an offline phone `reason: 'device-offline'`; see "Phone companion" |
| `lock` | pack | `status({ device? }): { ready, lock?: { name, digits }, session, proposal? }`; `propose({ durationMs? \| minMs + maxMs, hidden?, requireKeyholder?, message?, device? }): { proposalId, state }` (D); `addTime(ms)` / `removeTime(ms)` (D); `freeze()` / `unfreeze()` (D); `setHidden(hidden)` (D); `release()` (D); `allowHygiene({ durationMs, withinMs? })` (D); `task({ title, notes?, due?, proof?, penaltyMs?, rewardMs? }): { todoId, session }` (D; an `sdk.todo` item linked as `linkTask`); `verify({ facing?, timeoutMs? }): { code, capture }` (D; a trusted phone photo with the code in the viewfinder) — keyholding of a timed session on a combination lock set up in the companion app; the phone keeps the session, the combination and the wearer's hard limit, and its emergency release always works; events `lock-changed`, `lock-request`, `lock-proposal` reach only the keyholder; see docs/spec/companion.md "Lock sessions" |
| `images` | pack | Server only (§4c): `generate({ prompt, kind?: "selfie" \| "picture", outfit?, negative?, width?, height?, seed?, image?, strength?, wait?, id? }): GeneratedImage \| { id, requestId, queued }` (a ComfyUI picture saved under `images/` in the character home; `wait: false` answers with `image-ready` / `image-failed`); `status(): { available, reason?, queued }` |
| `videos` | pack | Server only (§4c): `generate({ prompt, seconds?, image?, seed?, width?, height?, wait?, id?, budget? }): GeneratedVideo \| { id, requestId, queued, usedToday, dailyLimit, budget? }` (an MP4 clip with sound made by the same ComfyUI from the character's `videos.workflow`, saved under `videos/` in the character home; `wait: false` answers with `video-ready` / `video-failed`); `status({ budget? }): { available, reason?, queued, inLine, maxInLine, usedToday, dailyLimit, budget?, budgets? }` |
| `system` (v1.1) | pack | + `clipboardRead(): string` (D) |
| `system` (v1.2) | pack | + the virtual terminals (Linux, daemon-only except the first): `vtStatus(): { available; vt?; ourVt?; ours; locked; until? }`; `vtSwitchBack(): { vt; switched }` (D); `vtPreventSwitching(durationMs?, opts?: { reason? }): { indefinite; until?; durationMs? }` (D; no duration holds the console until `vtAllowSwitching`); `vtAllowSwitching(): void` (D) |

`presence` docs must say: prefer the `<senses>` line already in the prompt; call `status()` only for
fresh numbers inside an action.

## 2. LLM (`@rp/llm`)

Map `image` ContentParts: Anthropic `{ type: 'image', source: { type: 'base64', media_type, data } }`;
OpenAI `{ type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }`. `supportsVision`
default: true for anthropic, false for openai-compatible unless set. When a request carries images and
the provider config says no vision, replace them with a text part `[image omitted: model has no vision]`.
Tests for both mappings.

## 3. Core (`@rp/core`)

### 3.1 Host integration surface (what desktop calls / provides)

```ts
EngineOptions {
  ...,
  senses?: SensesProvider;       // host → core
}
interface SensesProvider {
  snapshot(sessionId?: string): Promise<PresenceSnapshot>;     // host samples; core adds sinceLastMessageMs/localTime/dayPart if missing
  /** Host pushes raw events (window-changed, user-idle/back, app-idle/back, battery-low, screen-locked/unlocked, song-changed, file-added, widget-message, avatar-clicked, chat-shown/chat-hidden, media-clicked, media-started, media-closed, call-started/ended, screen-share-started/ended, camera-started/ended). */
  subscribe(listener: (event: HostEvent) => void): () => void;
  /** Called with the union of event names any live subscription needs, so the host only samples what is used. */
  setInterest?(events: HostEventName[]): void;
}
engine.hostEvents.emit(event: HostEvent): void;       // alternative to subscribe(), same effect
engine.mood.get(characterRef); engine.routine.status(characterRef); engine.routine.entries(characterRef);
engine.subscriptions.list(sessionId?); engine.subscriptions.remove(id);
engine.packs.inspect(sourcePath): Promise<PackInspection>;
engine.permissions.effective(packId?): { effective: string[]; denied: Record<string, 'policy'> };  // app-wide; packId is ignored
```

### 3.2 Permission policy (app-wide)

`PermissionService.isAllowed`: the only requirement is that the function is not switched off —
`functionAllowed(settings.permissions.functionAllow, module, method)` (Settings → Permissions),
i.e. the `module.method` entry if there is one, else the `module` entry, else allowed. `sdk.lib` is
exempt and always allowed. The policy applies to every installed character alike; packs neither
request nor are granted anything, and there is no per-pack state. It is applied at check time, so a
change takes effect on the next call. The prompt's SDK reference and the sandbox surface are
filtered to the effective set; a switched-off function is absent from both and a call to it fails
with PERMISSION_DENIED, reason "switched off under Settings → Permissions". A pack's
`character.json` `promptFunctions` narrows the prompt further and the surface not at all. `prompt`-level methods: if the handler's `preauthorize(method, args, ctx)`
resolves true, skip the dialog (still audited `allowed`); otherwise the existing per-call prompt with
allow-session memory.

`packs.inspect(sourcePath)`: loads (dir or archive, without installing) → `PackInspection` with the
manifest, characters, README and asset summary (no permission information).

### 3.3 Events (`EventService`)

- `on/off/list` per session (`Storage.subscriptions`), cap 30 per session (INVALID_ARGUMENT), code ≤ 16 KiB.
- Host events arrive via `SensesProvider.subscribe` or `hostEvents.emit`; core also generates: `time`
  (evaluates every minute: filter `{ hour?, minute?, weekday? }`, missing = any; `minute` defaults to 0
  when only `hour` is given), `custom:*` (from `sdk.events.emit`), `routine-changed`.
- Matching: `user-idle` fires when `data.idleMs >= filter.idleMs ?? 0` — no filter means "as soon as
  the host says they are idle", i.e. at `settings.senses.idleThresholdMs` — and the subscription is
  not already in the idle state (per-subscription edge detection; `user-back` resets). For this to work
  for longer waits, the host repeats `user-idle` with the grown `idleMs` every `IDLE_REPEAT_MS` (30 s)
  while the user stays away; an `onEvent` behaviour is only run for the first of them. `app-idle` is
  the same rule over the app timer: `data.appIdleMs >= filter.appIdleMs ?? 0`, threshold
  `settings.senses.appIdleThresholdMs`, its **own** per-subscription edge which only `app-back` resets
  (`user-back` does not — being at the keyboard again is not being in the app again), the same 30 s
  repeats and the same one-run-per-absence rule for `onEvent`. `battery-low`:
  edge below `filter.percent ?? 20`. `window-changed` data carries `own`, `kind` (`chat | dialog | widget | other`, from `senses/window-owner.ts`: widget windows by class `rp-widget` / initial title `rp-widget:widget-<id>`, our Electron windows by title or pid), `widgetId`/`packId`/`characterId` for a widget and `workspace` on Hyprland (the `activewindow>>` event is completed with `j/activewindow`). `window-changed`/`app-launched`: optional `filter.app`/`filter.title`
  (case-insensitive substring). `file-added`: optional `filter.dir`, `filter.ext`. `song-changed`: any.
  `widget-message`: `filter.widgetId`. `media-clicked` (data `{ mediaId, asset, packId, kind }`, the user clicked an
  image/video overlay of `sdk.media`), `media-started` (the same data, a call that had to wait for a free slot under
  `settings.media` reached the front of its queue and opened — immediate starts do not raise it, since the call itself
  already resolved with `state: 'open'`) and `media-closed` (the same plus `reason: 'click' | 'timeout' | 'ended' | 'api' |
  'error'`, whenever an item goes away — including `closeAll`, app shutdown, and a queued item that was closed or could
  not start), `media-track` (data `{ playlistId, index, asset, mediaId, count }`, a track of the character's
  `sdk.media.playPlaylist` started) and `media-playlist-ended` (data `{ playlistId, reason: 'ended' | 'stopped' | 'error' }`): no special keys, so `{ mediaId }`,
  `{ asset }` or `{ reason }` match through the generic path. `chat-shown` (data `{ hiddenMs? }`) and `chat-hidden`
  (data `{ shownMs?, reason }`): the rpchat window itself became visible or went away — shown at startup, from the tray,
  a notification click, a second `rpchat` or restored from minimised; hidden to the tray (`reason: 'hidden'`),
  minimised (`'minimized'`), or closed for real with `closeToTray` off (`'closed'`). No
  filter keys; the duration says how long it had been away or up and is absent for the first transition after a
  start. `vt-changed` (data `{ vt, previous, ourVt, ours }`, the user switched virtual terminal):
  no special keys either, so `{ ours: false }` / `{ ours: true }` / `{ vt }` match through the
  generic path.
  `call-started` `{ apps, mic, camera }` / `call-ended` `{ durationMs? }`,
  `screen-share-started` `{ apps }` / `screen-share-ended` `{ durationMs? }` and `camera-started`
  `{ app, previous? }` / `camera-ended` `{ app, durationMs? }` (host-sampled, see §4): generic path too,
  e.g. `{ camera: true }` or `{ app: 'zoom' }`. Generic: any other filter key must equal `data[key]`.
- Firing: run `code` via `BehaviourRunner.runScript` with `input = { event, data, ...input }`, trigger
  `{ kind: 'event', subscriptionId, event }`; if the character has an `onEvent` behaviour it also runs
  (input `{ event, data }`) for events with no matching subscription; audit as `events.fire`.
  `Handler` is a function `(input) => …` or, as before, the body of an async function as a string:
  the isolate turns a function argument into `return await (<source>)(input);` before it crosses to
  the host (see `docs/spec/sandbox.md` §4), so the host still stores and runs a string and the model
  gets to write — and have checked — real code. A handler runs in a fresh isolate: it closes over
  nothing, and everything it needs travels in `opts.input`
  allowed/failed; `fired++`; `once` → remove. Event code runs do not count toward autonomy limits, but
  wakes they trigger do. Emit `event-fired` chat event. Debounce identical event+subscription within 2 s —
  except the interaction events (`widget-message`, `avatar-clicked`, `media-clicked`, `media-started`, `media-closed`,
  `chat-shown`, `chat-hidden`,
  `INTERACTION_EVENTS`): each of those is a distinct user action (the next card, the next click) and
  always fires. One that arrives while the same subscription's handler is still running is queued
  behind it, so a subscription handles its own events in order, one at a time.
- Handlers run **outside** the session's turn queue (`EventService.fire` starts the run and does not
  await it; `idle()` waits for the per-subscription chains). The `onEvent` behaviour fallback is
  queued the same way, per session, rather than awaited inside the dispatch — on one global dispatch
  chain, awaiting it held up the next host event for every character. `code` timers and `onTimer`
  behaviours now run off the turn queue too (docs/spec/core.md, ChatService), so this is the normal
  way the character's own code runs, not an exception for events. A slow handler therefore no longer keeps
  the character from replying, handlers for different subscriptions overlap, and a handler that raises
  a custom event of its own does not wait for a run queued behind itself — which used to deadlock the
  session until the run limit aborted the handler. Sandbox-tab runs still take
  `ChatService.runExclusive` — the user is sitting there waiting for that one, and it is meant to
  have the session to itself. What this gives up is ordering between a handler and a turn: two runs may
  now interleave their state writes, so a read-modify-write spread across both can lose an update.
- `setInterest` is called whenever the subscription set changes (union of event names + always `time`
  handled in core).

### 3.4 Senses in the prompt

When the pack has effective `presence` and `settings.senses.includeInPrompt`, the `<session>` section
gets one line built from `senses.snapshot(sessionId)`: `Right now: <localTime> (<dayPart>); user
<at keyboard|away N min>; <in the app|not in the app for N min>; active window: "<title>" (<app>);
playing: <title> — <artist>; battery N% (on battery)`. Missing parts omitted; the app-timer part is
left out while the user is away from the machine altogether, where it would only repeat the news. Also the `<mood>` block (§3.5) and `<routine>` state.

### 3.5 Mood (`MoodService`)

Per character, stored in `state` scope `char:<ref>` key `mood`. Baseline from character.json
(`mood.baseline` default 0.2, `energyBaseline` 0.7). `nudge`/`set` clamp to ranges, keep `recent` (5),
emit `mood-changed`. Decay: on every read, apply exponential decay toward baseline with half-life 6 h
for mood and 3 h for energy since `updatedAt`; energy baseline is multiplied by the routine state
(`asleep` 0.2, `away` 0.6, `busy` 0.8, `available` 1). Prompt `<mood>`: "Mood: <word> (<n>), energy:
<word>; recent: <reasons>" with words from 5 buckets each. Engine rules: let mood colour your tone; use
`sdk.mood.nudge` when something moves you.

### 3.6 Routine (`RoutineService`)

Entries in `state` scope `char:<ref>` key `routine.entries`; overrides key `routine.override`
(`{ state, label, until }`). `status(ref, now)`: latest entry at or before now (wrapping to the previous
day) unless an override is active; `next` = the following entry. Transitions are detected by the same
per-minute tick as `time` events: on change emit `routine-changed` (chat event + host event for
subscriptions) and, if the new entry has `wakePrompt`, `ChatService.selfWake` in the character's most
recent session (autonomy limits apply). While `asleep`/`away`: user messages still get a turn, but the
prompt states the routine so the character can respond in character (e.g. groggy, or a short "back
later"); timers/events still run. Prompt `<routine>`: current state, label, until, next.

### 3.7 Core-provided handlers

`events`, `mood`, `routine` (trusted; core). Everything else in §1 is a host handler.
`files`: host (needs userData path) — core exposes `engine.paths.characterHome(ref)` helper? No: host
computes `<userData>/characters/<encoded ref>/home`.

Tests: policy intersection (requested/global/per-pack matrix, prompt filtering, inspect), preauthorize
skip, event matching incl. edges and filters, subscription cap/once/debounce, time events, routine
transitions + wake, mood decay/nudge/prompt words, senses line rendering.

## 4. Desktop main (`apps/desktop`)

- **SensesProvider** (`src/main/senses/`): `presence.ts` samples every `settings.senses.pollMs` only
  while something needs it (prompt inclusion or subscriptions): idle via the compositor on Wayland and
  `powerMonitor.getSystemIdleTime()` elsewhere (see below),
  lock via `powerMonitor` `lock-screen`/`unlock-screen`, battery via `powerMonitor.isOnBatteryPower()` +
  Linux `/sys/class/power_supply/*/capacity`, skipping entries with `scope: Device` — a wireless mouse,
  keyboard or headset is a `type: Battery` too, and on a desktop it is the only one, which otherwise
  reported the peripheral's charge as the machine's and fired `battery-low` when it ran down (else null), active window via Hyprland `j/activewindow`
  (and the event socket `activewindow>>` for instant `window-changed`) or the `activeWindow` template
  (JSON or `title\tapp`), now-playing via the `nowPlaying` template (default `playerctl metadata
  --format '{"title":"{{title}}","artist":"{{artist}}","album":"{{album}}","app":"{{playerName}}","status":"{{status}}"}'`
  when `playerctl` is on PATH). Emits edge events (`user-idle`/`user-back` with the threshold
  `settings.senses.idleThresholdMs`, `app-idle`/`app-back` with `settings.senses.appIdleThresholdMs`,
  `battery-low`, `screen-*`, `song-changed`, `window-changed`,
  `app-launched`, `call-*`, `screen-share-*`, `camera-*`; `user-idle`/`app-idle` again every 30 s while the absence lasts, so a subscription asking for a
  longer idle than the threshold is reached instead of waiting for an event that never comes).
  **Chat window** (`chatVisible`, `chatFocused`): read from the main `BrowserWindow` at sample time
  (`isVisible() && !isMinimized()`, `isFocused()`; no window at all is `false`), passed in as
  `createSenses({ chatWindow })` from `engine.ts`. The `chat-shown`/`chat-hidden` events come from
  `chat-visibility.ts` (desktop.md), which also counts minimise/restore.
  **Calls** (`calls.ts`, `inCall`, `screenSharing`, `cameraInUseBy`): the `callState` command template
  when set (prints `{inCall?, screenSharing?, cameraInUseBy?}`, missing keys unknown), else on Linux
  `pw-dump` plus a `/proc/*/fd` scan for `/dev/video*` holders (at most every 15 s; browsers and Zoom
  open the camera directly, which PipeWire does not see). In the dump, a `Stream/Input/Audio` node
  linked from an `Audio/Source*` node is an app on the microphone (one linked from a sink is a monitor
  recorder and does not count); a `Stream/Input/Video` linked from a camera node (`device.api`
  v4l2/libcamera) is an app on the camera, and one linked from any other `Video/Source` (the portal's
  screencast) is a screen share. The app name comes from the node or its client (`client.id`), as does
  the pid. rpchat and its descendants (from `/proc/*/stat` parent pids, only walked when something is
  capturing) never count, nor do mixers, patchbays and always-on filters (`IGNORED_CAPTURE_APPS`:
  pavucontrol, EasyEffects, NoiseTorch, …). Without `pw-dump`, `inCall` is only ever `true` (camera) or
  `null`, and `screenSharing` is `null`; outside Linux all three are `null` without the template.
  Edges (`flagEdges`): the first known sample is the baseline, a start fires at once, an end only after
  `FLAG_END_SAMPLES` (2) quiet samples in a row so a capture that blips during a device switch does not
  end a call; `camera-started` fires again when the camera passes to another app. A
  `pushActiveWindow` reuses the last sample and leaves these edges alone. Portal-less screen
  recorders (wf-recorder, wlr-screencopy clients) are not seen.
  **Two idle timers** run side by side, each with its own threshold and its own edge state, and
  neither resets the other (`idleEdges` runs both): `idleMs`/`atKeyboard` is the machine, and
  `appIdleMs`/`inApp` is rpchat itself, from `app-activity.ts`. The app one is not derivable from the
  system one in either direction — reading a long reply without touching anything is idle to the
  compositor but present in the app, and typing in another editor for an hour is the reverse, the case
  `user-idle` can never report. `AppActivity` is a last-interaction clock fed from three places: the
  renderer's throttled `app.activity` ping (keys, pointer presses, wheel, window focus — `lib/activity.ts`,
  deliberately not mouse movement), the main-side handlers that are unmistakably the user
  (`chat.send`, `permissions.respond`, `ui.respondPrompt`, `chat-shown`), and the interaction host
  events as they pass through `PresenceProvider.push` (`APP_INTERACTION_EVENTS`: avatar clicks, widget
  messages, media clicks — never `media-started`/`media-closed`, which happen without the user).
  Nothing a character does on its own marks it.
  `watch.ts`: `fs.watch` on `settings.senses.watchDirs` → `file-added` (debounced,
  ignore dotfiles/partial downloads `.part/.crdownload`). `wayland-idle.ts`: `powerMonitor.getSystemIdleTime()`
  reads X11's screensaver extension, so under a Wayland session it never sees input and answers 0 for
  ever — `user-idle`/`user-back` never fired and the presence line always said "at keyboard". The monitor
  therefore speaks `ext-idle-notify-v1` straight over the display socket (wlroots compositors, KDE,
  recent GNOME; no native module, no dependency): bind `wl_seat` and `ext_idle_notifier_v1`, ask for a
  notification at a 1 s timeout, and derive `idleMs` from the `idled`/`resumed` events. It stays
  unavailable (and the Electron value is used) when the socket, the global or the session is missing,
  and reconnects if the compositor restarts. The poll loop captures `pollMs` when it is
  scheduled, so a `settings.senses` patch calls `senses.refresh()` → `provider.refreshSettings()`,
  which reschedules the running loop (and stays idle when nothing is interested). Widget/avatar page events → `widget-message` /
  `avatar-clicked`. `vt.ts`: `VtMonitor` reads the kernel's `/sys/class/tty/tty0/active` every
  second (Linux; world-readable, so neither root nor the rpchatd daemon is involved) and emits
  `vt-changed` `{ vt, previous, ourVt, ours }` when the foreground console moves — the user
  pressing ctrl+alt+F<n> is otherwise invisible here, since the compositor keeps running and both
  idle timers carry on. `ourVt` comes from `XDG_VTNR`, else `VTNR` in
  `/run/systemd/sessions/<XDG_SESSION_ID>` (an app started by a systemd user unit has no
  `XDG_VTNR`), else `null`; the first read is the baseline and a machine with no VTs never starts
  the timer. Acting on it is `sdk.system.vtSwitchBack` / `vtPreventSwitching`, which are
  privileged and live in the daemon (`docs/spec/system.md` "Virtual terminals").
- **Handlers** (`src/main/capabilities/`): `presence` (from the provider), `screen` (`look`: screenshot
  via `desktopCapturer` on X11/Windows/macOS, `screenshot` template on Wayland (Hyprland default
  `grim -o {monitor} {file}`), downscale to ≤ 1280 px PNG, then a vision call through the session's
  provider via `engine.llm.describeImage(sessionId, png, question)` (add that helper to core's llm
  handler/service: tool-less call with an image part); `draw`: one full-monitor `draw` overlay per
  monitor, click-through, layer `overlay`, `draw-set`/`draw-clear` commands, durations handled in main),
  `calendar` (parse ICS from `calendarSources` files/URLs, cache 5 min; a small RFC 5545 parser with
  tests: VEVENT, DTSTART/DTEND incl. all-day and TZ offsets, SUMMARY/LOCATION/DESCRIPTION, simple RRULE
  FREQ=DAILY/WEEKLY expansion within the window; `webcal://` sources are read as https, or http on
  127.0.0.1). The character's own calendar (`packages/core/src/host/own-calendar.ts`, calendar 1.1): events
  are kept per character in `<userData>/calendars/<pack>--<character>.json` (at most 500; events
  that ended over 90 days ago are dropped) and written out as an `.ics` next to it on every change
  (RFC 5545 text escaping, lines folded at 75 octets, CRLF, `X-WR-CALNAME` "<character> (rpchat)").
  The loopback server serves it read-only at `/calendar/<32 hex secret>.ics` (no page token, which
  changes every run; the secret is kept with the calendar), so a calendar app on this machine can
  subscribe with `feed()`'s `webcal://` URL. Settings → Senses lists each calendar with its link and
  file path. A calendar source that is one of these (its feed URL on 127.0.0.1/localhost under any
  port, `webcal://` or http, or its `.ics` path) is read from disk, named after the calendar instead
  of "127.0.0.1", and counted once however often it is listed. A character reset empties the
  calendar (the URL stays); uninstalling the pack deletes it. Calendar 1.2 adds `update`, hidden
  events (never in the feed or on the phone), discreet titles (used in the feed and the phone's own
  calendar, without the description), answers, the week grid (`setWeek`, stored in the same file)
  and the sync to the phone companion (`packages/core/src/host/calendar-sync.ts`; docs/spec/companion.md §7.2).
  Edits, answers and deletions from the phone or desktop arrive as the `calendar-edit`, `calendar-answer` and `calendar-deleted` host events. `web` (allowlist match on hostname, `preauthorize` =
  allowlisted; http(s) only; timeout 20 s; `maxBytes`; `rss` via a small RSS/Atom parser; `weather`
  via open-meteo geocoding + forecast; callback URLs, below), `avatar` (one overlay per character, kind `avatar`, loads
  `media.html` with `avatar-*` commands; expressions from `avatarSet` (fallback: the `avatar` image as
  `neutral`; either may be a `.webm`, played as a muted loop); `moveTo` animates by re-placing through the backend in steps or via CSS when on the same
  monitor; keeps the last state per character in main memory, so `state()` still answers after
  `hide()`, and remembers the avatars that are on screen in `<userData>/data/avatars.json`
  (`AvatarRecord`: character ref, expression, size, `lookAtCursor`, overlay placement — written on
  every change, dropped by `hide()`, left alone while the app closes down) so `restore()`, called
  once at startup after the packs are loaded, puts back what the user left up; a record whose pack
  or character is gone, or that the backend will not show, is logged and forgotten, and an avatar
  placed at `random` gets a new spot), `widgets` (kind `widget`; `html` sanitised
  only by the iframe sandbox; `postMessage` → page → iframe; iframe messages → `widget-message` events),
  `desktop`
  (Hyprland: `j/clients`, `dispatch focuswindow address:`, `movewindow`, `resizewindowpixel`,
  `movetoworkspace`, `workspace`, `j/activeworkspace`; other platforms: only what templates provide;
  `launch` via template or direct spawn with `preauthorize` = executable name in `launchAllowlist`;
  volume defaults `wpctl set-volume @DEFAULT_AUDIO_SINK@ {level}%` / `wpctl get-volume` (parse), then
  `pactl`; brightness `brightnessctl set {level}%`), `input` additions (`type`/`key`/`click`/`moveMouse`, daemon-only since the system
  integration — see `docs/spec/system.md`), `files` (home `<userData>/characters/<encoded
  ref>/home`, path guard like assets, 5 MB per file, 200 files, `open` via `shell.openPath`),
  `messaging` (the paired phone, else a desktop notification; see the table above), `webcam` (`webcamImage`/`webcamVideo` templates writing to
  `{file}` in the character home under `webcam/`; a clip raises the command timeout to
  `seconds + 30 s`; a command that exits 0 without writing, or writes an empty file, is a
  CAPABILITY_FAILED and the file is removed), `system.clipboardRead`. The `media` handler (`MediaManager`,
  `emit` dep) raises `media-clicked` from the overlay's `clicked` event, `media-started` when a queued item finally opens, and `media-closed` with the
  reason from the overlay's `closed` detail, the page (`click`/`timeout`/`ended`/`error`) or its own
  close (`api`); `ShowImageOptions.closeOnClick` is forwarded to the page. A playlist (`sdk.media.playPlaylist`)
  raises `media-track` `{ playlistId, index, asset, mediaId, count }` for each track it starts and
  `media-playlist-ended` `{ playlistId, reason }` when it is over; both carry `characterRef`, so only
  the owner's subscriptions fire. `sdk.media.control` runs the `mediaControl` template (default
  `playerctl {action} {value}` when `playerctl` is on PATH).
- **IPC**: `characters.status`, `events.list/remove`, `senses.snapshot`, `packs.inspect`, and the new
  `InstalledPackView` fields; forward the new chat events.
- **Settings defaults**: extend `defaultTemplates` for all new templates (Hyprland-aware).
- Tests: presence edge detection with a fake sampler, ICS parser, RSS parser, allowlist matcher,
  files path guard, messaging payload builders, desktop Hyprland command builders, avatar placement.

### 4c. Images (`sdk.images`)

`sdk.images` is the server's (`apps/server/src/images.ts` `ImageGenService`): it draws on a ComfyUI
the server reaches over HTTP, set under Settings → Images (`settings.images`: `comfyUrl`, default
`checkpoint`, `steps`, `cfg`, `sampler`, `scheduler`, `timeoutMs`; empty URL = off).

- `generate({ prompt, kind?, outfit?, negative?, width?, height?, seed?, wait?, id? })`: `kind:
  "selfie"` (default) puts the character's `images.prompt` (character.json: its look) first, then
  `wearing <outfit>`, then the prompt, so every selfie has its face; `"picture"` is only the prompt.
  The negative prompt always starts with a no-children list (`BASE_NEGATIVE`), and a prompt or outfit
  that reads as a minor is refused (INVALID_ARGUMENT). The graph is the server's plain text-to-image
  one unless the character ships `images.workflow` (API-format JSON with `{{prompt}}`, `{{negative}}`,
  `{{seed}}`, `{{width}}`, `{{height}}`, `{{steps}}`, `{{cfg}}`, `{{checkpoint}}`, `{{reference}}`; the
  reference image is uploaded to ComfyUI first). Queued with `POST /prompt`, polled on `/history`,
  fetched from `/view` and saved as `images/<stamp>-<id>.png` in the character home (300 kept). One
  picture at a time, up to 4 waiting (`busy` past that). `wait: false` returns `{ id, requestId,
  queued }` and raises `image-ready { characterRef, id, requestId, image }` or `image-failed { …, error }`.
- img2img: `image` (AssetRef or path, like the video's) is uploaded as `rpchat-image-init.<ext>`; `strength`
  (0..1, default 0.6; only with `image`) is the sampler's denoise. The built-in graph loads it, scales it to
  the size (`ImageScale`, lanczos, center crop), `VAEEncode`s it as the latent and samples at that denoise. A
  character workflow gets `{{initImage}}` (the uploaded name; a blank 64 × 64 PNG `rpchat-image-blank.png` when
  the workflow names it but the call gives no image), `{{hasInitImage}}` (bool) and `{{denoise}}` (strength,
  or 1). The answer carries `denoise` when it started from a picture.
- `status(): { available, reason?, queued }` asks ComfyUI's `/system_stats`.
- CAPABILITY_FAILED reasons: `not-configured` (no URL, no checkpoint, no `images.prompt` for a selfie),
  `unreachable`, `failed`, `busy`.

`sdk.videos` (apps/server `videos.ts`) makes short clips with sound on the same ComfyUI:

- The graph is always the character's own `videos.workflow` (character.json; API-format JSON). There is no
  built-in one: without it the call fails `not-configured`. Placeholders: `{{prompt}}` (text; `videos.prompt`,
  the character's look as a sentence, goes first when set), `{{seed}}` (int), `{{seconds}}` (float, 1..10,
  clamped, default 4), `{{fromImage}}` (bool), `{{image}}` (a file name in ComfyUI's `input/`), `{{width}}`,
  `{{height}}` (text to video; 256..1280, multiples of 32, default `videos.width`/`height`, else 512 × 768),
  `{{frames}}` (int: `frames`, 1..600, else round(seconds × fps); with `frames`, `{{seconds}}` is frames / fps),
  `{{fps}}` (character.json `videos.fps`, 1..60, default 24), `{{hasLastImage}}` (bool), `{{lastImage}}`.
- Keyframes: `lastImage` (like `image`) is uploaded as `rpchat-video-end.<ext>` and `hasLastImage`/`toImage` are
  true; without one, a workflow that names `{{lastImage}}` gets the blank PNG. The answer and `video-ready` carry
  `toImage` and `frames`. The server does not check the output's last frame against `lastImage`: how close it
  lands is the model's. Join keyframed parts with `trimSeams: true`.
- `image` (an AssetRef or path: a pack picture, or a home file such as a `GeneratedImage.file`) is uploaded
  with `POST /upload/image` as `rpchat-video-start.<ext>` and `fromImage` is true. Without one, a blank 64 × 64
  PNG is uploaded as `rpchat-video-blank.png` (the loader must name a file) and `fromImage` is false.
- The clip is the `.mp4` output of the node titled "Save MP4" (else any SaveVideo node's MP4), fetched from
  `/view` and saved as `videos/<stamp>-<id>.mp4` (60 kept, at most 50 MB). Its length, width and height come
  from the node's metadata.
- Last frame: when the workflow has a SaveImage node titled "Last frame", its PNG is fetched too and saved as
  `images/<clip name>-last.png` (pruned with the pictures); the answer and `video-ready` carry it as
  `lastFrame` (a home AssetRef), so a pack can chain clips with `generate({ image: lastFrame })`. No such
  node, or a fetch that fails: no `lastFrame` (a warning in the log), never an error.
- `join(parts, { id?, trimSeams? })` (apps/server `video-join.ts`): 2..12 clips from the character's home `videos/` put end to
  end with ffmpeg on the server (`no-ffmpeg` without it). Parts whose streams match (ffprobe: codec, pixel format,
  size, frame rate, audio codec/rate/channels) are joined with the concat demuxer and `-c copy`; others are
  re-encoded (H.264 + AAC) at the first part's size and rate, without sound when a part has none. The result is
  `videos/<stamp>-<id>-<hex>.mp4` (at most 50 MB, `too-large` past it), returned as a home AssetRef. `trimSeams: true` re-encodes and drops the first frame of every part after the first (`trim=start_frame=1`, and one frame of sound with `atrim`), for parts that start where the one before ended. One join at
  a time, on the CPU; it counts against no daily limit or budget.
- Pictures and clips share one queue (`GpuQueue`, apps/server `comfy.ts`): one ComfyUI job of ours at a time;
  at most 3 clips of a character's main count in line, a budget's `queued` (default 1), and 6 clips of anyone
  in all (`busy` past those). A clip may take `settings.videos.timeoutMinutes` (1..60, default 15) once it starts (`failed` after).
- `settings.videos.dailyLimit` (default 20) clips per character a day (the server's local date; kept in
  `<data>/data/videos-today.json`; a clip that fails is not counted). Past it: CAPABILITY_FAILED
  `reason: 'daily-limit', used, limit`. Every answer carries `usedToday` and `dailyLimit`.
- `settings.videos.unlimited` (default false; Settings → Images → "No daily limit", or
  `rpchat-server videos unlimited` on the server) lifts the server's caps: the main count has no daily
  limit and `budgetMaxPerDay` is ignored. A bucket with no limit answers `dailyLimit: null` (in answers,
  `status` and the events). The in-line caps below still apply.
- Budgets: character.json `videos.budgets` declares up to 4 named counts (`^[a-z][a-z0-9-]{0,31}$`,
  `{ perDay?: 0..50, queued?: 1..3 }`). `generate({ budget })` counts against that bucket only (key
  `<ref>#<budget>` in the same file), at min(perDay, `settings.videos.budgetMaxPerDay`, default 12) a day
  (perDay left out or 0: no cap of its own; `unlimited`: no server cap; neither: `dailyLimit: null`); an
  undeclared name is INVALID_ARGUMENT listing the declared ones. Answers, `video-ready` and `video-failed` then
  carry `budget` and that bucket's `usedToday` / `dailyLimit`. `status({ budget })` reports the bucket;
  `status()` reports the main count plus `budgets: { [name]: { usedToday, dailyLimit, queued, maxQueued } }`.
  Budgets only count: every clip still waits for the one GPU queue.
- A prompt that reads as a minor is refused (INVALID_ARGUMENT), as for pictures.
- `wait: false` returns `{ id, requestId, queued, usedToday, dailyLimit }` and raises `video-ready
  { characterRef, id, requestId, file, seconds, prompt, seed, width?, height?, fromImage, toImage, frames, durationMs, usedToday,
  dailyLimit, budget?, lastFrame? }` or `video-failed { characterRef, id, requestId, error, reason, usedToday, dailyLimit, budget? }`.
- Send the clip with `sdk.chat.say(text, { attach: [file] })` (or `sdk.messaging` attach): the desktop chat plays
  it in a `<video>` from its `rp-asset://` home cache, the phone fetches it by its `b64:` wire id and plays it
  inline (`video_player`); a message that is only a clip notifies as "🎬 Video".

### 4b. Toys (`sdk.toys`)

`capabilities/toys.ts` (`ToysHandler`) is the registered `toys` module. Desktop Intiface / Buttplug connections have been removed; toys are paired over Bluetooth with the phone companion app (`phone:<id>`, `transport: 'phone'`) and driven through `CompanionGateway.call`.

- **Settings** (`settings.toys`): `maxStrength` (0..1, default 0.5) and `maxDurationMs` (1 s .. 1 h, default 60 s). Stored values are clamped on load, and legacy desktop fields (`enabled`, `connection`, `serverUrl`, `pairedDevices`) are dropped. Lowering a global cap immediately stops what connected phones are playing.
- **Global stop.** `stopAll()` stops every toy on every connected phone. It never throws. It runs from the tray item "Stop all toys" (always present, even when the policy hides Quit), Settings → Toys, `IpcApi.toys.stopAll`, app quit (`AppServices.stop`, first), engine stop (`dispose`), `characters.resetState`, `sessions.resetState`, a pack uninstall, and the phone's Stop button.
- `methods`: `vibrate` and `pattern` are `dangerous`; the module is `pack`, like `input` and `webcam`, so the user can switch any function off under Settings → Permissions.
- See `docs/spec/companion.md`, "Toys on the phone" for the phone ability, caps, driving guard, and events.

### 4a. Voice

`sdk.voice` is the server's alone (`apps/server/src/voice.ts`, `native/speech` → `rp-speech`, built
with `pnpm build:speech`). The desktop has no text to speech and no speech-to-text command templates.
It and the phone record when the user is asked and agrees (`sdk.voice.ask`, below), the desktop lends
its microphone to `sdk.voice.listenFor` (below), and both play.

- **Speaking**: `sdk.voice.speak` is made on the server with Chatterbox Turbo, cloned from the
  character's `voice.reference` (a 5-10 s wav inside the character directory, so a published pack
  carries the voice it speaks with; only the first 10 s are used), saved under `voice/` in the
  character home and played where the user is, like `sdk.media.playAudio`. `seed` (unset or any
  seed: the same delivery every time; -1 varies) and `temperature` (default 0.8) come from the
  character's `voice` block. Without `rp-speech`, without a wav `voice.reference`, or with a
  `voice` option naming another model, `speak` fails with CAPABILITY_FAILED saying what is missing.
- **Moods**: Chatterbox copies the *delivery* of its clip as well as the voice, so moods are clips:
  `voice.emotions` maps a mood name to a wav of the same speaker in that mood. `speak(text, { emotion })`
  sets the starting mood and `[emotion: name]` markers switch it inside the text (`[emotion: default]`
  returns to `reference`); each stretch is rendered with its clip and the stretches are joined into
  one file. A mood the character does not have is said in the default voice and named in the result
  (`unknownEmotions`) rather than failing the line; `sdk.voice.emotions()` lists the ones there are.
  Delivery tags (`[laugh]`, `[sigh]`…) work in any mood.
- **Direction**: the character writes plain speech and never sees the tags, so they stay out of its
  chat. Just before a line is spoken, the server's voice director (a side call to the session's model,
  thinking off) returns the same words marked up with sound tags where a person would make the sound
  (`[laugh]` after a tease, `[sigh]` when resigned), tone tags and `[emotion: …]` switches from the
  character's moods; sounds the line spells out (`haha`, `ugh`, `*sighs*`) become tags in their place; tags the engine or the voice lacks are dropped. A line that already has
  bracketed tags, or `speak(text, { direct: false })`, is spoken as written, and so is one whose words
  the director changed or that it failed on. The result's `text` is the line as performed.
- **Listening for a word** (`sdk.voice.listenFor`, `apps/server/src/voice-listen.ts` `VoiceListenService`;
  desktop `capabilities/listen.ts`, `listen-window.ts`, `renderer/listener.ts`): the server picks a
  desktop with the `listen` ability (registered `listen` module; blocked while another app has the
  microphone for a call), asks it for `listen.chunk { seconds, from? }` one after another, transcribes
  each WAV with `rp-speech` (deleted at once) and matches the phrases with `findPhrases` /
  `newPhraseHits` (`transcript-match.ts`: forgiving, one filler word allowed, a phrase split between
  two chunks still counts). The desktop holds the microphone open in a hidden page (its own `listener`
  session partition, audio only) while chunks keep coming, buffering the last 30 s, and answers each
  chunk with a 16-bit mono WAV and a cursor `{ epoch, end }`; the next request starts at that cursor,
  so chunks are back to back. It closes on `listen.stop` (sent when a listen ends) or 15 s idle.
  Foreground: resolves at the first hit or the timeout (1 s..5 min). Background: `{ id }` at once,
  `voice-heard { characterRef, id, heard, hits, text, device }` per chunk with a hit (only that
  character), up to 30 min, one per character; `stopListening`, the phone's Stop (`safe-stop`) and
  shutdown end listens. Fails with CAPABILITY_FAILED `no-speech`, `no-device` (ability `listen`) or
  `microphone`. A phone cannot listen.
- **Transcribing**: `sdk.voice.transcribe`, phone voice messages and `sdk.webcam.takeVideo({ transcribe,
  expect })` all use the server's speech to text (Parakeet through `rp-speech`).
- **Asking for a recording** (`sdk.voice.ask`, `apps/server/src/voice-ask.ts` `VoiceAskService`): the
  sound sibling of `sdk.camera.ask`, sharing its bookkeeping (`asks.ts`: `AskBook`, argument checks,
  the phone-proof check) but not its requests: they are kept in `data/voice-asks.json` with their
  own limits (one open per `id`, 10 per character) and expiry (1 min..6 h, default 30 min). `ask`
  routes to the presence ability `voice-ask`: a phone that offers `record` (kept while offline, dropped
  during a phone call), or a desktop with the `recorder` module while the user is at it and not on a
  call. On a phone, `record.take` opens the app's recording screen (via a notification when in the
  background); the m4a comes back as a `voice` upload signed like a trusted capture, is checked the
  same way and moved under `companion/`; a cancel is `voice-declined`, offline or no answer keeps it
  open until it expires. On a desktop, a notification with "Record" / "Not now" (routed through the
  same `notify-action` hook as camera asks); "Record" calls `recorder.record`, the desktop's own
  recording window, which saves a 16-bit mono wav under `companion/` in the character home and
  answers its path (`{ cancelled: true }` is `voice-declined`). Each saved clip is transcribed with
  `rp-speech`, then `voice-recorded { id, requestId, asset, durationMs, device, text, language?,
  transcribeError?, capture?, recordedAt }` goes to the asking character only (`capture`: a phone's
  signed facts). No speech engine, or a failed transcription: `text: ''` and `transcribeError`.
- **Legacy fields**: `voice.model`, `referenceText`, `speaker`, `rate`, `steps` and a `.qvoice`
  reference belonged to the removed desktop voice engine. Packs that carry them still load (the schema
  still validates them); nothing reads them.
- **Editor** (`renderer/views/editor/VoicePicker.tsx`): `editor.pickVoice` copies a chosen wav into the
  character and points `voice.reference` at it, after checking its header (16-bit PCM, at least a
  second); `seed` and `temperature` are plain number fields. There is no preview: speech is made on
  the server.

## 5. Renderer

- **media.html** gains three page kinds driven by the command type: `avatar` (image — or, for a `.webm`
  expression (`isVideoAvatarUrl`), a muted looping `<video>` kept playing by `keepPlaying` (playback.ts:
  any `pause`/`ended` is answered with a restart after 50 ms, a 1 s check restarts a video that is paused
  without an event or whose clock stood still for 3 checks, gesture refusals are retried; it stops only
  on a media error or a non-refusal `play()` failure, reported once), sized from its `videoWidth`/`videoHeight` — with expression
  swap + CSS animations, optional cursor tracking of an `eyes` layer if the image has none: just a
  subtle tilt toward the cursor; speech bubble; click → `avatar-clicked`), `widget` (title bar +
  sandboxed iframe `sandbox="allow-scripts"` with `srcdoc`; parent↔iframe `postMessage`; iframe messages
  → `widget-message` report), `draw` (full-viewport SVG, click-through, shapes with fade-out).
- **Settings**: Permissions page (global policy toggles per non-trusted module from
  `capabilities.list()`, grouped by permission level, with the note that packs get the intersection),
  Senses section (poll, idle threshold, calendar sources, watch dirs, include-in-prompt, live snapshot
  from `senses.snapshot()`), Web allowlist, Desktop launch allowlist,
  and the new command templates in the Commands section (grouped: senses, desktop, input).
- **Packs**: no per-pack permission UI (permissions are app-wide, Settings → Permissions; each card
  links there); "Inspect" button on the install picker showing `PackInspection` before confirming install.
- **Chat**: character header shows mood word + energy and routine state (from `characters.status`,
  refreshed on `mood-changed`/`routine-changed`); an "Events" drawer listing live subscriptions for the
  session with remove buttons; `event-fired` shows a small inline marker.

## Callback URLs (`sdk.web.callbackUrl`)

`apps/desktop/src/main/capabilities/web-callbacks.ts`. A public URL whose requests reach one character.

- **Server.** Its own `http` server on `127.0.0.1:settings.web.callbackPort` (default 47831), never the
  loopback server. It serves only `/cb/<token>[/<path>]` and answers 404 to everything else. It starts
  on the first `callbackUrl`, again at app start when callbacks are stored, and stops when none are left.
- **Tokens.** 24 random bytes, base64url (192 bits), one per (characterRef, id), the same token for the
  same id until `rotate: true`. Stored in `<userData>/web-callbacks.json` (0600) with the call count,
  the last call time and an optional reply. At most 8 per character. Revoked by `revokeCallback`, by
  Settings → Integrations → Web access, on a character reset and on a pack uninstall.
- **Limits.** GET, POST and PUT (405 otherwise). Bodies over 64 KiB get 413. 30 requests per minute
  per token, then 429 with `Retry-After`. The answer is 200 `ok` or the callback's `reply`
  (`text/plain` or `application/json`, at most 4096 characters).
- **Event.** Each accepted request raises `web-callback` `{ characterRef, id, method, path, query,
  headers, body }` through `engine.hostEvents.emit`; `characterRef` scopes it to that character. `path`
  is what followed the token (`/` when nothing did), `query` keeps the first value of each key,
  header names are lower-case, `body` is UTF-8 text.
- **Public base URL**, in order: (a) `settings.web.callbackBaseUrl`, the user's own tunnel (ngrok, a
  Cloudflare named tunnel) forwarding to the port; (b) a shared tunnel when the host wires one in (the
  desktop no longer has one: its companion gateway and `CompanionTunnel` were removed); (c) with `cloudflared` installed, a standalone
  quick tunnel (`cloudflared tunnel --no-autoupdate --url http://127.0.0.1:<port>`) started on demand,
  its `https://<name>.trycloudflare.com` URL read from its output, stopped on quit. A quick tunnel URL
  changes every time it starts, so a URL from it is only good until the app restarts; (d) otherwise
  `CAPABILITY_FAILED` naming the options.
- **Permission.** `callbackUrl` is dangerous. The first one per character asks the user (a host
  `confirm` prompt); the answer is kept with the tokens. A revoke from Settings forgets it, so the
  next URL asks again.

## Character threads (request 36, M4)

A character can open side threads next to its main conversation (docs/spec/companion.md §8).

- **A thread is a session** with `parentId` (the main session) and `thread` `{ id, title, note?,
  promptLibrary?, replyTo?, icon?, archived?, muted?, topics? }`. It has its own transcript, history
  summary and `sdk.state.session` values. `sdk.state`, memories and the persona are shared.
- **`sdk.chat.threads`** (chat 1.1.0): `create({ id, title, note?, promptLibrary?, replyTo?, icon? })` →
  `{ threadId, created }` (an existing id is updated and brought back from the archive); `list()`;
  `current()`; `rename(id, title)`; `archive(id)`; `delete(id)`; `summary(id)` (the thread's history
  summary text, or null). At most 8 active threads per character (`THREADS_MAX_ACTIVE`); archived ones
  do not count.
- **Prompting.** The thread's `note` is the first `<turn_note>` of every turn in it, and its
  `promptLibrary` the `<library>` listing unless the turn or the session chose one
  (`threadExtras`, `promptLibraryFor`). Its `replyTo` applies when a turn asks for none.
- **Routing.** `onUserMessage` input has `threadId` (null in the main session). `sdk.llm.wake` (llm 1.4.0),
  `sdk.messaging.notify` (messaging 1.2.0; 2.0.0 now) and `sdk.ui.notify` (ui 1.5.0) take `{ threadId }`
  (undefined: the calling session; null: the main one). `ReplyChannel.channelFor(ref, threadId?)` and
  `deliver(ref, texts, via, threadId?)` carry it.
- **Archived threads** receive no wakes: `llm.wake` refuses them, and timers, wakes and event
  subscriptions in them are dropped when they fire. `onEvent` behaviours run in the main session.
- **Muted threads** (the user's switch): `ui.notify` returns `{ muted: true }`, `messaging.notify`
  returns `{ ok: false, muted: true }`, replies stay in the app, and neither the desktop nor the phone
  notifies.
- `message-received` and `message-button` carry `threadId` when a thread is involved.
- **The app** shows threads under their main session, with mute and close (close archives). Chat
  events `session-updated` and `session-removed` keep the list current.
- **The phone** gets `parentId` and `thread: { id, title, icon?, archived?, muted? }` on the protocol
  `Session`, and `removedSessionIds` on `sync.batch`. The note and function list stay on the desktop.

## Chat message buttons

`sdk.chat.say(text, { buttons?, threadId? })` → `{ messageId, threadId }` posts an assistant message
from code, with up to 8 buttons (`ChatMessage.buttons`, the same limits as `sdk.messaging` buttons). The
chat view and the phone show them under the message. A tap raises `message-button`
`{ characterRef, channel, kind: 'chat' | 'companion', id, label, messageId, threadId }` (`channel` is
`app` or the phone's name); no model turn runs, and the buttons stay.

## Phone companion (M1)

The phone app talks to the desktop's `CompanionGateway` (docs/spec/companion.md). What packs see:

- **`sdk.ui.notify(title, body, { device: "phone", actions? })`** shows the notification on the paired
  phone instead of the desktop (ui 1.4.0). The phone gets `notifications.show` with
  `{ id, title, body, characterRef, actions? }` and uses the character's name and default avatar. A tap
  on an action raises `notify-action` `{ characterRef, id, label, notificationId, by: 'phone', device }`.
  An offline phone fails at once: `CAPABILITY_FAILED`, `details: { reason: 'device-offline', lastSeen }`.
  Nothing is queued. `device` may also be `"desktop"` (the default) or a paired device id or name.
- **`presence.devices`** (presence 1.3.0) lists the paired phones:
  `{ id, kind: 'phone', name, online, lastSeen, chatVisible, foreground, battery? }`. `chatVisible` is
  "this session's chat is open and in front on that phone". `chatVisible` and `foreground` are `null`
  while the phone is offline. The `<senses>` line adds one short part per phone, e.g.
  `phone "Pixel 9" online, chat open`.
- **Messages from the phone** go through `chat.send(session, text, { via: { kind: 'companion', channel: <device name> } })`,
  so `onUserMessage` sees `source.kind === 'companion'`. `message-received` is raised first, with
  `kind: 'companion'` and `photos: []`. A tap on a button under a message raises `message-button` with
  `kind: 'companion'`. The label comes from the message's own buttons (`ChatMessage.buttons`).
- **Voice messages** (M2): saved as `companion/<time>-<id>.m4a` in the character home and transcribed
  with the server's speech engine. The chat text is `[voice: companion/….m4a]` and the transcript on the next
  line, or `(not transcribed)` when there is no speech engine or it failed. `via.voice` holds the path, and
  `message-received` has `voice: { path, mime, bytes, durationMs?, transcript? }`.
- **Photos in the chat** (M2): taken with the app's own camera (the same trusted capture as
  `sdk.phone.capture`), saved as `companion/<time>-<id>.jpg`, named in the text as `[photo: companion/….jpg]`
  with the caption after it, and listed in `via.photos` (so `onUserMessage` sees `source.photos`).
  `message-received` photos have `asFile: true` and `capture: { takenAt, location?, device, verified: true }`.
  A photo whose proof does not check out is dropped.
- **`sdk.phone.capture(opts)`** (phone 1.0.0, M2): see §1. The phone signs `{ sha256, takenAt, deviceId,
  location? }` with an Ed25519 key it sends in `hello.signingKey`; the desktop pins the first one it sees.
- **Routing.** `replyTo: "auto"` counts a chat open on a phone as seen. `"messaging"` and `"auto"` send the
  reply to a connected phone (or one that dropped off in the last 2 minutes); without one it stays in the chat.
- **`sdk.todo`** (todo 1.0.0) shows on the phone too: a To-do tab, a set timer for steps and due
  reminders. Ticks there raise `todo-done` and the others with `by: 'phone'` and `device`
  (docs/spec/companion.md §7.1).
- **Phone sensors** (presence 1.4.0). Each device also has `screenOn`, `driving`, `onCall` and
  `headphones`, `null` when offline or unknown. The phone sends them only on change, debounced 2 s.
  - `driving` comes from opt-in activity recognition (in a vehicle or on a bike), or from speed
    (25 km/h for a minute) when that permission is refused. It is `null` while driving detection is
    off in the app. Packs treat `null` as not driving.
  - `onCall` is the phone's audio mode (phone and VoIP calls). `headphones` is a wired, USB or
    Bluetooth audio output.
  - The `<senses>` part says only what is true: `phone "Pixel 9" online, app in background, driving,
    headphones in`.
  - `phone-driving-started` / `phone-driving-ended` `{ device, source: 'activity' | 'speed' }` go to
    every character. A phone that stops reporting driving counts as the end.
  - **Driving guard.** While a phone reports `driving: true`, `CompanionGateway.call` refuses the
    `audio`, `overlay`, `toys` and `vibrate` abilities without sending them
    (`DRIVING_BLOCKED_ABILITIES` in `@rp/companion-protocol`): `PERMISSION_DENIED`,
    `details: { reason: 'driving', device }`. The phone refuses them too (`DrivingGuard`).
- **`sdk.phone.health({ since, kinds?, device? })`** (phone 1.0.0, dangerous): the phone's `health.read`
  through Health Connect, steps per local day and workouts. `since` is an ISO time or epoch ms,
  moved up to 30 days back. The host keeps only the documented fields. The phone offers `health`
  only when the user switched it on and Health Connect granted access.
- **Phone notifications** (`phone-notification` / `phone-notification-removed` host events, `sdk.phone.notifications({ device? })` dangerous):
  Android, off by default (Settings → Forward phone notifications, using Android notification access).
  Notifications from other apps (excluding rpchat itself, ongoing/foreground-service notices and group
  summaries) arrive live as `phone-notification` `{ id?, packageName, app?, title?, text?, subText?, category?,
  postedAt, device }` and disappearing ones as `phone-notification-removed` `{ id, packageName, app?, title?,
  text?, category?, reason, postedAt?, removedAt, device }` (`reason`: `'click' | 'dismissed' | 'app-cancel' |
  'timeout' | 'other'`) to every character (never debounced; substring filters on `app`/`packageName`/`title`/`text`,
  exact on `id`/`reason`/`category`/`device`), and `sdk.phone.notifications()` reads the currently active ones (at most 50,
  newest first) through the `phone-notifications` ability.
- **`safe-stop`** `{ by: 'phone', at, source, device }`: the phone's Stop button, delivered even late.
  The host stops every toy (`toys.stopAll`) and closes all media first. Then core's `HushService`
  hushes every character for 15 minutes: `ui.notify` returns `{ hushed: true }` and shows nothing (on
  either device), and self-wakes are dropped (audited, status "paused: quiet after Stop"), except the
  first `priority: "high"` wake of each character. A second Stop starts a fresh window. The window and
  the used high wakes are saved in storage (`state` scope `host`, key `hush`) and read back at engine
  start, so a restart inside the 15 minutes keeps the characters quiet.
- **Audio on the phone** (media 1.9.0, voice 1.2.0). `sdk.media.playAudio(asset, { device: "phone", volume?, loop?, durationMs?, fadeOutMs? })`
  and `sdk.media.playPlaylist(assets, { device: "phone", crossfadeMs?, loop?, volume? })` play on the phone;
  `sdk.voice.speak(text, { device: "phone" })` is made on the server and plays there. The phone refuses without headphones (unless the user allows the
  speaker), in silent or vibrate mode without headphones, and while driving: `CAPABILITY_FAILED` or
  `PERMISSION_DENIED` with `details.reason` (`headphones`, `silent`, `driving`, `busy`, `fetch-failed`, …).
  Handles carry `device`; `media-closed`, `media-track` and `media-playlist-ended` carry `device` too, and
  `media-closed` has `cause: 'headphones'` when unplugging stopped it. A phone playlist is one media item.
  The phone's Stop button stops all of it at once. Details: docs/spec/companion.md, "Audio on the phone".

## Phone companion: location (M2)

- **`sdk.location`** (`packages/core/src/host/location.ts`, `LocationHandler`) calls the phone's `location`
  ability through `CompanionGateway.call`. Permission `pack`, like `presence` and `webcam`: it reads a
  sensor, and the phone has its own switch and Android permission on top. `current` is marked
  dangerous because it is the one call that returns coordinates.
- **Rounding happens on the phone.** The desktop rounds again, which costs nothing. `accuracyM` is
  the phone's accuracy or the rounding error, whichever is larger.
- **Fence ids** on the phone are `<characterRef>:<id>`. The handler adds the prefix, strips it from
  results and drops anything from another character, so packs never see or clash with each other's
  fences.
- **`geofence`** `{ characterRef, id, transition, at, device }`: a crossing, from the phone's reliable
  `geofence` event. It goes to that character only (scoped by `data.characterRef`), is an interaction
  event (never debounced) and runs no model turn. Crossings that happened offline arrive late, with
  their original `at`. A crossing for a character that no longer exists is dropped.

### Acting on the phone (`sdk.phone`, `sdk.wallpaper` with `device`)

`capabilities/phone.ts` (`PhoneHandler`) sends ability calls through `CompanionGateway.call`. Each
ability has its own switch in the phone app, off by default, and is offered in `hello` only when
switched on and permitted by Android. The phone checks everything again itself.

| SDK | Phone ability | Notes |
|---|---|---|
| `sdk.phone.vibrate(steps, { repeat?, device? })`, `stopVibrate()` | `vibrate.play` / `vibrate.stop` | the `sdk.toys.pattern` steps; the phone cuts each run at its own cap (Settings, 60 s by default) |
| `sdk.phone.alarm({ at, label? })`, `cancelAlarm(id)` | `alarm.set` / `alarm.cancel` | up to 7 days ahead, 10 at once; rung by the app (`AlarmManager.setAlarmClock`), not the clock app |
| `sdk.phone.focus({ on, untilMs? })` | `focus.set` | Do Not Disturb "priority only"; ends after `untilMs` (default 1 h, 1 min to 12 h) |
| `sdk.wallpaper.set(asset, { device, screen? })`, `restore({ device })` | `wallpaper.set` / `wallpaper.restore` | `screen`: `home` (default), `lock`, `both`; the lock screen has its own switch on the phone |
| `sdk.phone.flash({ asset \| text, durationMs?, opacity? })` | `overlay.show` | at most 5 s and 0.8 opacity; never during a call |

- **Images** travel as blobs. `CompanionGateway.shareBlob(device, read)` hands out `asset:<uuid>`, valid
  for that device only and for 5 minutes (16 at most per device). The phone fetches it with
  `blob.request`. Only images are shared. Calls that carry one wait 60 s for the result.
- **Hush.** In the 15 minutes after Stop, `vibrate`, `alarm` and `flash` return `{ hushed: true }` and
  send nothing. `focus` and `wallpaper` still work (turning things off must stay possible).
- **Refusals** come back as the phone's errors: `PERMISSION_DENIED` with `details.reason` `ability-off`,
  `driving`, `on-call`, `policy-access`, `overlay-permission`, `exact-alarms` or `lock-screen-off`. An
  offline phone is `CAPABILITY_FAILED` with `reason: 'device-offline'`, as for every call.
- **Stop on the phone** (and panic hide) stops the vibration, takes the overlay down, ends the Do Not
  Disturb the app set, puts back every wallpaper it changed and silences a ringing alarm, on the phone
  itself, before the desktop hears of it.
