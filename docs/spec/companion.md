# Phone companion (round 3 design)

> **Now:** phones pair with the rpchat server (`apps/server`), which hosts the gateway. The
> desktop-hosted gateway this document describes (`apps/desktop/src/main/companion/`, bound to
> `tailscale ip -4` or a Cloudflare tunnel) has been removed from the desktop app, and the desktop
> never uses the machine's system Tailscale: it reaches the server through its own `rp-tsnet` node
> (`docs/tailnet-setup.md`). The protocol and abilities below still apply.

Status: **M1 desktop side built** (the gateway, pairing, chat sync, routing, `presence.devices`,
notifications on the phone, `safe-stop`; see "What M1 built" at the end). **Location built** (M2:
`sdk.location`, geofences; see "What M2 built: location"). **Phone sensors built**
(presence driving / on a call / headphones / screen, the driving guard, health; see "What the phone
sensors built"). **Phone toys built** (`sdk.toys` with `{ device: "phone" }`, Lovense over BLE in
the app; see "Toys on the phone"). **Lock sessions built** (`sdk.lock`, a character as keyholder of
a combination lock; see "Lock sessions"). The rest is design. Covers
requests 35 (the companion), 36 (character threads) and 37
(`sdk.todo`) from the Velvet pack's `docs/sandbox-requests.md`. Round 2 (PRs #144–#151) shaped
its APIs so this can be added without changing pack code; the "Round 2 hooks" section lists where.

## 1. What it is

A small app on the user's phone, **paired to their desktop rpchat**. It is not a second copy of
rpchat: packs, characters, state, timers, memory and the model all stay on the desktop. The phone:

- shows the same conversations (a chat client for the desktop's sessions);
- exposes a fixed set of **phone abilities** the desktop SDK can call (camera, location, vibration,
  audio, notifications with buttons, …);
- sends **events** back (button taps, geofence crossings, "she's driving", a ticked to-do);
- keeps working offline: what happens on the phone is queued and delivered at the next connection.

### Decisions already made (user, 2026-12-06)

- The companion lives **in this repo**, as a separate app (`apps/companion`).
- **No relay service.** Nothing rpchat-hosted sits between the phone and the desktop. Transport is
  the user's own Tailscale tailnet (preferred) or their own tunnel (ngrok, Cloudflare, Tailscale
  Funnel — the same base URL `sdk.web.callbackUrl` uses, #150).
- **Push without a relay.** The desktop itself sends content-free pushes with the user's own push
  credentials: an APNs auth key (iOS) or an FCM service account (Android), kept in the desktop
  secret store (`SecretStore`). The push says only "new message"; the phone fetches the content over
  the tunnel. On Android a foreground service with a persistent connection replaces push.
- **Android first** (sideloaded APK). iOS later (TestFlight / self-signed), with more "open the
  app" moments because of iOS background limits.

### Not doing

- A system keyboard that rewrites her typing, app blocking, usage monitoring, or anything close to
  stalkerware (request 35, "not recommended"). The companion only acts through the abilities below,
  each with a toggle on the phone.
- Location tracks or history. Geofences report crossings, never coordinates (§6.3).

## 2. Architecture

```
 phone (apps/companion)                         desktop (apps/desktop main process)
 ┌──────────────────────────┐   E2E-encrypted   ┌──────────────────────────────────────────┐
 │ UI: chats, cards, todo,  │   WebSocket over  │ CompanionGateway (new, own port)          │
 │ calendar, stop button    │◄─────────────────►│  pairing, device registry, sessions,     │
 │ Abilities: camera, loc., │  Tailscale or the │  outbox per device, push sender          │
 │ vibration, audio, notif. │  user's tunnel    │ ── PhoneHandler(s): capability calls      │
 │ Outbox (offline queue)   │                   │ ── ReplyChannel kind "companion"         │
 │ Foreground service (A)   │◄── APNs/FCM ──────│ ── presence.devices, host events          │
 └──────────────────────────┘ content-free push └──────────────────────────────────────────┘
```

### 2.1 Desktop: `CompanionGateway`

A new main-process service next to the browser bridge and the callback server, in
`apps/desktop/src/main/companion/`:

- **Its own HTTP + WebSocket server.** It never shares the loopback server, which serves assets and
  internal routes. It binds to the Tailscale address when one exists (`tailscale ip -4`, counted
  only when a local interface carries it, since a stopped Tailscale still prints its last address;
  re-checked every minute), and to 127.0.0.1 when there is none or a tunnel is in use. If the
  Tailscale address cannot be bound (EADDRNOTAVAIL, EADDRINUSE) it listens on 127.0.0.1 alone,
  reports the error in the status, and tries again at the next check. It is never bound to the LAN
  by accident. Default port 47841, set in Settings → Companion.
- **Connection** (`settings.companion.connection`, `companion/tunnel.ts`), see §2.1.1.
- **Pairing** (§3), a **device registry** (`userData/companion/devices.json`, mode 0600), and per
  device a **session** (the live socket) and an **outbox** of frames waiting for it.
- **Push sender** (§4): APNs over HTTP/2 with an ES256 JWT, FCM HTTP v1 with a service-account
  OAuth token. Both use `node:http2` / `node:crypto`; no SDK dependency.
- **Settings → Companion**: the endpoint the phone will use, a "Pair a phone" button that shows the
  QR code (`renderer/lib/qr.ts` already renders QR codes), the list of paired devices (name, last
  seen, abilities granted, Revoke), and push credentials (stored as secrets, never shown again).

### 2.1.1 How the phone reaches the desktop

| `connection` | Meaning |
| --- | --- |
| `auto` (default) | Cloudflare named tunnel when cloudflared is **authorised**, else Tailscale |
| `tailscale` | Tailscale (plus the own / callback tunnel URL when set, as before) |
| `cloudflare` | Cloudflare named tunnel |
| `quick-tunnel` | Cloudflare quick tunnel (`trycloudflare.com`, new address on every start) |
| `own-url` | `publicUrl`, the user's own tunnel to 127.0.0.1:port |

**Authorised** means a tunnel token is stored (secret store, owner `rpchat:companion`, name
`cloudflare-token`), or cloudflared is logged in: an origin certificate exists at
`TUNNEL_ORIGIN_CERT` or `cert.pem` in `~/.cloudflared`, `~/.cloudflare-warp`, `~/cloudflare-warp`,
`/etc/cloudflared` or `/usr/local/etc/cloudflared`. A token wins over a login.

- **Token** (tunnel made in the Zero Trust dashboard, public hostname → `http://127.0.0.1:<port>`):
  `cloudflared tunnel --no-autoupdate run` with the token in `TUNNEL_TOKEN`, never in argv. The
  user types the hostname (`cloudflareHostname`); Settings suggests a random label for it.
- **Logged in**: Settings → **Set up tunnel** runs `cloudflared tunnel list --name rpchat-companion`
  (reuse) or `tunnel create rpchat-companion`, writes a missing credentials file with `tunnel token
  --cred-file`, then `tunnel route dns <id> <label>.<zone>`. The label is `rp-` plus 12 random
  base32 characters, minted once and kept (`cloudflareLabel`); only **New address** replaces it
  (phones must pair again). cloudflared's CLI cannot delete DNS records, so after **New address**
  and on every **Set up tunnel** or reuse of the tunnel (once per session) the app deletes its own
  old addresses through the DNS API with the cert's token: `GET /zones/<zoneID>/dns_records?type=
  CNAME&content=<id>.cfargotunnel.com` (all pages), then `DELETE …/dns_records/<recordId>` for each
  record that is a CNAME to exactly `<id>.cfargotunnel.com`, is named `^rp-[a-z2-7]{12}\.<zone>$`
  and is not the current hostname. Nothing else is touched. It runs in the background; a record
  already gone (404, code 81044) counts as removed. A real failure (no token, 401/403, network,
  other errors) never fails the tunnel: it is logged and shown in `CompanionStatus.tunnel.dnsWarning`
  ("Could not remove the old address rp-…; delete it in the Cloudflare DNS tab"). The zone is looked up with the cert's own token (`GET /zones/<zoneID>`),
  else typed once (`cloudflareZone`). The tunnel runs as `cloudflared tunnel --no-autoupdate run
  --url http://127.0.0.1:<port> --credentials-file <certdir>/<id>.json <id>`. A failing `route dns`
  shows cloudflared's own message.
- **Quick tunnel**: `QuickTunnel` (shared with the web callbacks) at the gateway's port. Its URL
  changes on every start; paired phones must pair again after a restart. Testing only.
- cloudflared is restarted with backoff (1 s doubling to 60 s) when it exits and stopped when the
  companion is switched off, the mode changes or the app quits. "Connected" comes from its
  `Registered tunnel connection` log line; errors from `ERR` lines. The state and last error are in
  `CompanionStatus.tunnel`.
- **Endpoints in the QR code**: the connection in use first, then Tailscale as the fallback, then
  the own / callback tunnel URL (`wss://<host>/companion`); 127.0.0.1 only when there is nothing
  else. In a tunnel mode the gateway also listens on 127.0.0.1.
- **cloudflared itself**: the app's own copy in `userData/bin/cloudflared` (Settings → **Install
  cloudflared**: a pinned release, sha256-checked, mode 0755) is preferred over PATH, for the
  companion and for the web callbacks.
- **Sharing with web callbacks (`sdk.web.callbackUrl`)**: when `settings.web.callbackBaseUrl` is
  empty, callback URLs reuse the Cloudflare tunnel here before falling back to a standalone quick
  tunnel. While the companion gateway runs behind a Cloudflare named or quick tunnel,
  `CompanionGateway` delegates `/cb/<token>` HTTP requests to `WebCallbacks`; when the companion
  does not own the tunnel but a logged-in `rpchat-companion` tunnel is configured, `CompanionTunnel`
  forwards it directly to `CallbackServer`'s port while callbacks exist.

### 2.2 Phone: `apps/companion`

A Flutter app (§9.1). Its screens are Chats, To-do and Calendar,
plus an always-reachable **Stop** button. Further parts:

- a background part (an Android foreground service; on iOS, push plus background fetch);
- the abilities as native modules;
- an encrypted local store (keys, outbox, cached messages).

### 2.3 What travels

One JSON frame type per message, inside the encrypted channel (§3.3):

| frame | direction | meaning |
|---|---|---|
| `hello` | phone → desktop | device id, app version, abilities granted, battery/network hints |
| `sync` | both | chat transcript changes since a cursor (§5.1) |
| `send` | phone → desktop | a user message typed (or spoken, or photographed) on the phone |
| `call` / `result` | desktop → phone / back | one ability call (`{ id, ability, method, args }`), answered with a value or an error |
| `event` | phone → desktop | something happened on the phone (`{ id, name, data, at }`), at-least-once, deduplicated by `id` |
| `ack` | both | outbox entries up to a sequence number were received |
| `presence` | phone → desktop | foreground/background, chat visible, driving, on a call, headphones |

Every frame carries a per-direction sequence number. Outboxes on both sides keep frames until
acked, so a dropped connection loses nothing and replays nothing twice.

## 3. Pairing and encryption

### 3.1 The QR code

Settings → Companion → **Pair a phone** shows a QR code holding:

```json
{ "v": 1, "endpoints": ["ws://desk.tailnet-1234.ts.net:47841", "wss://<tunnel>/companion"],
  "code": "<one-time 128-bit pairing secret>", "desktop": "<desktop static public key (X25519)>",
  "name": "<desktop label>" }
```

The code expires after 10 minutes or one use. The QR code is shown only while the dialog is open.

### 3.2 The handshake

The phone generates its own static key pair once (kept in the Android Keystore / iOS Keychain).
Pairing proves both sides have the QR contents:

1. The phone connects to an endpoint and sends its public key plus a MAC over the handshake
   transcript, keyed with the pairing code.
2. The desktop checks the MAC, shows "Pair *Pixel 9*?" with the abilities the phone offers, and
   on yes stores the device: id, name, public key, abilities, paired-at.
3. From then on the code is useless; the two static keys are what authenticate.

### 3.3 Every connection

Each connection runs a **Noise IK** handshake (both static keys known in advance, fresh ephemeral
keys per connection). Frames are then sealed with ChaCha20-Poly1305 under the derived keys, with
counters as nonces. Consequences:

- What the tunnel provider (ngrok, Cloudflare) or anyone on the path sees is ciphertext, even over
  plain `ws://` on the tailnet.
- A revoked device's key is refused at the handshake; revocation is instant.
- Use an existing Noise implementation on both sides (libsodium primitives), not hand-rolled
  crypto. Node's `node:crypto` has X25519 and ChaCha20-Poly1305; the phone uses libsodium.

**Expiry.** A pairing unused for 30 days expires (configurable). The device list shows last-seen.

## 4. Reaching a sleeping phone

**Built** (APNs, FCM sender, iOS app; see "What the iOS and push work built" at the end).

(How a phone reaches the desktop at all, through Cloudflare, Tailscale or a tunnel, is §2.1.1.)

- **Android (default): foreground service.** A persistent notification ("rpchat connected", neutral
  text, user-hideable on Android 13+) keeps the socket open, with reconnect and backoff. No push
  needed.
- **Android (optional): FCM.** For users who don't want the service. A data-only message (`{
  "t": "sync" }`, no text) wakes the app, which connects and syncs.
- **iOS: APNs.** An alert push with fixed, neutral text ("New message") and no content, plus
  `content-available` to sync in the background when iOS allows.
- **Credentials.** They belong to whoever signs the build: the user's own Apple developer key and
  Firebase project. They are pasted into Settings → Companion and stored in `SecretStore`. The
  desktop sends pushes directly to Apple and Google. Nothing private is in a push.
- **When nothing reaches the phone** (no service, no push, or it is off), frames wait in the outbox,
  and replies stay in the chat until it is back (`replyTo` §5.2).

## 5. The chat client

### 5.1 Same conversations

A paired phone sees every session of every character: all of them are available on the phone,
with no per-character opt-in (user decision, 2026-12-06).

- **Sync** is incremental by message id with an `updatedAt` cursor. It carries the visible fields of
  `ChatMessage` (content, role, kind, origin, createdAt, turnId, `via` / `sentVia`, error). Actions
  are summarised the way the chat view does, never raw code results.
- **Streaming & typing indicators.** `turn-started`/`turn-finished` events are forwarded as `typing`
  frames (and active turns are sent on connect; a phone offering `thread-cast` also gets `as`, who is writing),
  and `text-delta` events are forwarded as `stream.delta`, so the phone shows typing indicators while the
  character thinks or runs actions and streams replies as tokens arrive.
- **Sending.** A message from the phone enters `ChatService.send(sessionId, text, { via: { kind:
  'companion', channel: '<device name>' } })`, so
  `onUserMessage` sees `source.kind === 'companion'`, and the reply goes back to the phone.
- **Avatar and expressions** come from the same avatar store as the desktop chat. Images are served
  through the gateway, never from the loopback asset server.
- **Voice messages** (built in M2). Recorded on the phone and sent as audio. The server transcribes them with
  its speech engine (as `webcam.takeVideo({ transcribe })` does) and keeps the clip in the
  character home.
- **Photos taken in the app** (§6.2, built in M2) carry trusted metadata and are saved under `companion/` in the
  character home and named in the message (`[photo: companion/<file>]`).

- **Media tab.** The conversation has a Media tab (the phone's photo-library button; *Media* in the
  desktop chat header). It lists everything shared between the user and that character, newest
  first, filterable by kind and by who shared it. On the user's side that is the phone's photos,
  selfies, videos and voice notes, saved in the character's home under `companion/`. On the
  character's side it is the files it sent with its messages (`ChatMessage.attachments`). Both
  apps ask the server RPC `chat:media(characterRef)`, which answers `ChatMediaItem[]` (shared
  `collectChatMedia`, at most 500 items). The phone sends it as `rpc.request`. Files are fetched by
  blob id like attachments: pictures as their tiles show, videos and voice notes only when played.

### 5.2 Routing: which device she's reading

This is the main pay-off of round 2's `ReplyChannel` (`packages/core/src/services/chat.ts`):

- **A new channel kind.** The desktop's `ReplyChannel.channelFor(ref)` returns `{ kind:
  'companion', channel: <device> }` when the character is allowed on a paired, reachable phone, and
  nothing otherwise (the reply stays in the chat).
- **`chatVisible()` becomes "visible on any device".** The phone reports, in `presence` frames,
  whether a chat screen of that character is open and in the foreground.
- **`replyTo: "auto"`** therefore means "where she is reading": the desktop chat if it is seen,
  else the phone. Pack code is unchanged.
- **Every reply is shown on both devices.** `sentVia` records that it was also pushed to the phone,
  so the desktop does not also notify.

### 5.3 Cards

Buttons under a chat message (`sdk.chat.say(text, { buttons })`, kept as `ChatMessage.buttons`) render as
native buttons in the companion chat. `sdk.messaging.notify(text, { buttons })` goes to a connected phone (§5.4), its buttons as notification actions. A tap raises the same `message-button`
event with `kind: 'companion'`.

### 5.4 The phone first

`sdk.messaging` (2.0.0) has no outside channels. While a phone is connected and lets the host show
notifications, `sdk.messaging.notify` (and `send("phone", …)`) becomes a notification from the
character (its name, the thread's title, its avatar). Up to three buttons are notification actions. A tap raises `message-button` with `kind:
'companion'` and the notification id as `messageId`. More buttons are listed under the text. The
result says `kind: 'companion'`. Without a phone, or when the phone cannot take it, `notify` shows a
desktop notification instead (`kind: 'desktop'`, buttons listed under the text). A muted thread
sends nothing.

## 6. Phone abilities

### 6.1 The `device` option

Existing desktop modules gain an optional `device: "phone"` (or a device id when several are
paired) where the action has a phone equivalent. Phone-only actions get their own modules. Round 2
left room for this: options are objects everywhere, and toy ids are prefixed (`bp:` today, `phone:`
next).

- **Offline device.** A call to an unreachable device fails fast with `CAPABILITY_FAILED`, `details:
  { reason: 'device-offline', lastSeen }`. Packs check `sdk.presence.status().devices` first when it
  matters. Nothing is queued behind the pack's back: a delayed vibration is worse than none.
- **Permissions.** Each ability has a toggle on the phone; denied ones are not offered in `hello`
  and fail with `PERMISSION_DENIED`. On the desktop the usual module permission applies on top.

| Ability | API | Notes |
|---|---|---|
| Toys over the phone's Bluetooth | `sdk.toys.*` | **built** ("Toys on the phone" below); the companion talks to the toys itself over BLE (Lovense first, one class per brand), no Intiface on the phone or desktop; the desktop's caps go with every call and the phone enforces its own on top; patterns stop when the desktop link drops. |
| Camera with trusted time and place | `sdk.phone.capture({ kind: "photo" \| "video", seconds?, facing?: "front" \| "back", overlay? })` | **Built (M2).** Taken in-app only, never from the gallery; `overlay` is text shown in the viewfinder (§6.2); returns a home asset plus `{ takenAt, location?, device, verified: true }` |
| Location now (**built**) | `sdk.location.current({ device: "phone", round? })` | `round: 3` (the default) rounds to about 100 m **on the phone**, before anything leaves it; coordinates go to the calling code only, never into the transcript |
| Distance (**built**) | `sdk.location.distanceFrom("home" \| "here" \| geofenceId)` | km rounded to 0.1, computed on the phone; no coordinates leave it |
| Geofences (**built**) | `sdk.location.geofence.add/remove/list` | §6.3 |
| Notifications with buttons | `sdk.ui.notify(..., { device: "phone", actions })` | marked sensitive so the OS hides it on the lock screen per her settings (§6.4); `notify-action` with `by: "phone"` |
| Phone notifications (**built**) | `phone-notification` / `phone-notification-removed` events, `sdk.phone.notifications({ device? })` | Android, off by default; forwards notifications from other apps (and when they are tapped, dismissed or cleared) through `MediaNotificationListener` |
| Presence | `sdk.presence.status().devices[]`, `sdk.presence.nowPlaying({ device: "phone" })` | `{ id, kind: 'phone', online, lastSeen, chatVisible, foreground, screenOn, driving, onCall, headphones, nowPlaying, battery }` (**built**) |
| Audio | `sdk.media.playAudio(asset, { device: "phone", fadeOutMs? })`, `playPlaylist` too | **Built (M5, "Audio on the phone" below).** headphones-only by default; respects silent mode; volume cap |
| TTS voice | `sdk.voice.speak(text, { device: "phone" })` | **Built (M5).** synthesised on the server, played on the phone (same rules as audio) |
| Vibration patterns | `sdk.phone.vibrate(steps, { repeat? })` | **built**; the pulse code; same step format as `sdk.toys.pattern`; capped by the phone |
| Wallpaper | `sdk.wallpaper.set(asset, { device: "phone", screen: "home" \| "lock" \| "both" })` | **built**; Android only; the lock screen has its own switch, off by default; `restore({ device })` puts the old one back. The old one is saved first (Android 13+ needs "All files access", asked for when the switch is turned on); when it cannot be saved, `set` fails with `cannot-save-wallpaper` and changes nothing, and a restore with no copy leaves the wallpaper alone (`unknown`), never resetting to the stock one |
| Alarms | `sdk.phone.alarm({ at, label })`, `cancelAlarm(id)` | **built**; opt-in; the label is discreet |
| Do Not Disturb | `sdk.phone.focus({ on, untilMs })` | **built**; Android with notification-policy access |
| Overlays | `sdk.phone.flash({ asset \| text, durationMs?, opacity? })` | **built**; Android "draw over other apps"; off by default, private situations only, never while driving or on a call |
| Flood windows | `sdk.phone.flood({ items, durationMs?, opacity?, tapToClose? })`; `sdk.media.showImage` / `playVideo` with `device: "phone"` and a placement | **built**; the overlay switch; several windows at once (pictures, muted clips), each placed (`position`, `x`/`y`, `width`), up to 60 s, at most 10 (the oldest close); click-through at ≤0.8 opacity unless `tapToClose`; a window that closes by itself reaches the pack as `media-closed` (`host-event` `{ phoneMedia, reason }`); `media.closeAll` closes the character's |
| Picture in picture | `sdk.phone.pip(asset, { muted?, loop?, position?, x?, y?, width? })` | **built**; the `pip` ability (the overlay switch; also the marker for flood windows and videos); one small clip window the user drags and closes; with sound the audio rules apply; closed with `media.close` |
| App usage | `sdk.phone.usage({ since? })`, `foregroundApp()`, `watchApps(packages)` | **built**; the `usage` ability ("App usage" switch + Usage access); a watched app opening raises `phone-app-opened` for that character (the phone polls every 5 s while a list is set); not driving-guarded |
| Full-screen alerts | `sdk.phone.alert({ title, text?, asset?, buttons?, timeoutMs?, ring? })`, `closeAlert(id?)` | **built**; the `alert` ability (switch + full-screen notifications); over the lock screen; a button tap is `notify-action` with the alert id as `notificationId` |
| System settings | `sdk.phone.brightness({ level?, auto?, durationMs? })`, `keepScreenOn({ on?, durationMs? })`, `setSound(asset, { kind })`, `restoreSettings({ what? })` | **built**; the `system-settings` ability (switch + Modify system settings); each change saves what was there; brightness and timeout come back on time, everything on restore or Stop |
| Torch | `sdk.phone.torch({ pattern: [{ on, ms }], repeat? })`, `stopTorch()` | **built**; the `torch` ability; a run is capped at 10 minutes |
| Screenshot | `sdk.phone.screenshot()` | **built**; the `screenshot` ability; MediaProjection asks every time (`declined`); uploaded as a `file` upload and kept under `companion/screenshots/` |
| App blocking | `sdk.phone.blockApps({ packages, durationMs?, message? })`, `unblockApps()` | **built**; the `app-block` ability (switch + Companion's accessibility service); capped by the user's `appBlockMaxMs` (≤8 h); ends on Stop, safeword, driving, its time; Settings, dialers and Companion never blocked; `phone-app-blocked`, `phone-apps-unblocked` |
| Media control | `sdk.media.control({ device: "phone", ... })` | the phone's media session |
| Health | `sdk.phone.health({ since, kinds?, device? })` | optional; Health Connect / HealthKit; steps and workouts only (**built** for Android) |
| Calendar | `sdk.calendar.create(..., { device: "phone" })` | §7.2 |
| Lock sessions | `sdk.lock.*({ device? })` | **built** ("Lock sessions" below); chaster.app-style keyholding of an ordinary combination lock; the phone keeps the code, the session and the wearer's hard limit |

### 6.2 Trusted captures

**Built in M2** (see "What M2 built" below). The signing key is a separate Ed25519 key.

A capture is taken by the companion's own camera screen. **Importing from the gallery is
impossible by design**: there is no picker, and the camera module writes straight to the app's
private storage. The pack can set:

- `facing`: the front or back camera;
- `seconds`: a short video instead of a photo;
- `overlay`: text shown in the viewfinder for the user to act on, such as "hold up three fingers" or
  a code word. It is not burned into the file; the pack checks for it with `sdk.vision.look`. It
  makes staged or pre-taken photos hard. The phone signs `{ sha256(file), takenAt, location?, deviceId }` with its static key, and the
desktop checks the signature against the paired key. The result tells the pack that this device
produced these bytes at this time, which is the honest limit; a determined user can still point the
camera at another screen. `sdk.vision.meta()` reports the signed fields for such files.

### 6.3 Geofences

Built (Android); see "What M2 built: location".

- **The API:** `sdk.location.geofence.add({ id, center: "home" | "here" | { lat, lon }, radiusM, on:
  ["enter", "exit", "dwell"], dwellMs?, expiresAt? })`, plus `remove` and `list`. `"here"` is her
  position when the fence is added, resolved and kept on the phone (the tether's anchor, each leg of
  a relay dare). Several fences with the same centre at fixed radii (3–5 rings) give the toy games'
  distance pull.
- **How it runs:** the phone's own region monitoring (the Android Geofencing API, iOS region
  monitoring) watches the fences, so nothing is polled.
- **Events:** a crossing raises `geofence` `{ id, transition, at }` to that character only, with no
  coordinates and no model turn. When the phone is offline it is queued on the phone and delivered
  late, with its original `at`.
- **`center: "home"` / `"here"`:** the phone keeps both itself ("home" is set once in the app), so the
  commonest fences need no coordinates from the PC. Scoring by distance uses `distanceFrom` (§6.1).
- **Limits:** about 20 active fences on iOS and 100 on Android; the companion keeps the newest and
  expires old ones. Radii under about 150 m are refused. iOS needs "Always" location permission.
  The user sees and can clear the active fences in the app.

### 6.4 Safety on the phone

- **A neutral app.** Icon and name are neutral (user-chosen from a few), with an app PIN or
  biometric lock.
- **Notifications and the lock screen** (user decisions, 2026-12-06):
  - **Nothing is censored or disguised.** The notification carries the character's name and the real
    text, with the character's **default avatar** as its icon.
  - **The OS decides what the lock screen shows.** Every notification is marked sensitive:
    - Android: `VISIBILITY_PRIVATE`, with the content kept intact;
    - iOS: the system's preview setting.
  - Whether a locked phone shows the text is therefore the user's own phone setting ("hide sensitive
    content" / "show previews when unlocked"). There is no default title and no per-character
    title.
- **The Stop button** is always one tap away (in the app, its notification and a quick tile). It
  stops toys, audio, vibration and overlays on the phone at once. The server policy can take it away
  (`companion.allowStop: false`): the button and the notification action are gone, the tile is
  unavailable, and queued presses are dropped.
  - **Always delivered.** The phone sends the reliable event `safe-stop` `{ source: 'app' | 'notification' | 'tile' }`; the desktop raises host event `safe-stop` `{ by: 'phone', at, source, device }` for every character on the
    desktop. When the desktop is offline it is queued on the phone and delivered at the next
    connection. The pack runs its own Safe stop on it and cancels its game timers.
  - **What the host does, every time:**
    - stops toys and media (`sdk.toys.stopAll`, `media.closeAll`);
    - for 15 minutes, suppresses the character's vibration, alarms and notifications, and pauses its
      wakes;
    - allows exactly **one** `priority: "high"` wake in that window, so the character can offer
      aftercare.
- **Driving.** `presence.devices[].driving` comes from opt-in activity recognition (Android
  `IN_VEHICLE` / `ON_BICYCLE`, iOS `CMMotionActivity` automotive), with speed from location as the
  fallback when that permission is off. Car Bluetooth alone misses buses, taxis and bikes. While
  `driving` is true the phone refuses toy, vibration, overlay and audio calls itself, whatever the
  desktop asks. Packs treat "unknown" as not driving.
- **Panic hide** clears everything visible (notifications, wallpaper back to the saved one, overlays
  off) and shows the neutral screen.
- **Caps on the phone.** Toy, volume and vibration caps are enforced by the phone itself, so a
  compromised desktop still cannot exceed them — unless the system policy's `companion` block pins
  them, which it may in either direction: the desktop's policy is trusted.
- **The system policy.** The policy file's `companion` block reaches the phone through its
  always-offered `policy` ability (`policy.apply { policy, managedBy }`): pinned settings, no
  unpairing, locked per-character switches and, where the app is Android's device owner, no
  uninstall, force stop or permission revocation. Details in
  [system-integration.md → Companion guard](../system-integration.md#companion-guard).

## 7. To-do and calendar (request 37, and 30 extended)

### 7.1 `sdk.todo`

**Built** (desktop, phone and SDK; see "What `sdk.todo` built" at the end). Not built yet: the home-screen widget and the beat track in the set timer.

A host-stored list per character, built on the desktop first and useful without a phone:

- **The API:** `add({ id?, title, notes?, due?, steps?, proof?: { label?, verify }, locked?,
  discreetTitle?, snooze?: { maxTimes, minutes } })`, plus `update`, `complete`, `remove` and `list({
  open? })`. Storage is `userData/todo/<pack>-<character>.json`, capped (e.g. 200 open items).
- **The user's side:** they tick, snooze within the allowed limits, or mark "can't do it". `locked`
  items cannot be deleted by the user. Each action raises `todo-done` / `todo-snoozed` /
  `todo-declined` / `todo-opened` `{ id, by: 'desktop' | 'phone', proof? }` to the character, with
  no model turn.
- **Proof:** a ticked item with `proof` opens the desktop webcam (`webcam.takeImage`) or the
  companion camera (§6.2) first, and the event carries the asset.
- **Where it shows:** a list under the character in the app, the count in the tray (next to the
  character's `ui.tray` items), and on the phone a To-do screen, a home-screen widget and optional
  sync to the phone's reminders with the discreet title.
- **Workouts:** `steps` (exercises with sets and reps) and a set timer in the companion. A beat
  track comes from `media.playPlaylist` with `bpm` (#148).

### 7.2 Calendar

**Built** (calendar 1.2). How it works is under "The calendar (built)" at the end.

Round 2's own calendar (`sdk.calendar.create/delete/list/feed`, #149) gains:

- `update(id, patch)`;
- `hidden: true` (kept for the pack, never shown);
- `discreetTitle`;
- `{ device: "phone" }`, which syncs to a separate calendar on the phone.

The companion's Calendar screen shows the character's own calendar plus a week grid the pack
supplies. The pack owns what the grid means (its situations and discretion rules); the host only
displays it.

- **The API:** `sdk.calendar.setWeek({ blocks, overrides })`, sent again whenever the pack's data
  changes.
  - `blocks`: `[{ day: 0–6, start: "HH:MM", end: "HH:MM", situation, label, color? }]`, the
    regular week.
  - `overrides`: `[{ id, from, until, situation, note }]`, one-off changes.
- **Edits on the phone** (a dragged block, "someone's home tonight") come back as `calendar-edit` `{
  kind: 'block' | 'override', id?, change }` events. The pack applies them and re-sends the week.

## 8. Threads (request 36) — built (M4)

Built on the desktop and the phone. Details for pack authors: `docs/spec/living.md`, "Character threads".

- **A thread is a session.** It has `Session.parentId` (the character's main session) and
  `Session.thread` `{ id, title, note?, promptLibrary?, replyTo?, icon?, archived?, muted?, topics? }`.
  - Shared with the main session: character state, memories and persona.
  - Its own: transcript, history summary and session state.
- **The API:** `sdk.chat.threads.create/list/current/rename/archive/delete`, plus `summary(id)`. At most 8
  active threads per character. Creating an existing id updates it and brings it back from the archive.
- **Prompting:** the thread's `note` is a standing `<turn_note>` and its `promptLibrary` the `<library>`
  listing, on every turn in it (the round-2 `TurnExtras` path).
- **Routing:**
  - `onUserMessage` input has `threadId` (null in the main session).
  - `sdk.llm.wake`, `sdk.messaging.notify` and `sdk.ui.notify` take `{ threadId }`.
  - `ReplyChannel.channelFor(ref, threadId)` and `deliver(..., threadId)` carry the thread.
- **Limits:** archived threads get no wakes, timers or events. The user can mute a thread (no
  notifications, replies stay in the app) or close it (it is archived).
- **One session per character, fixed:** `SessionService.forCharacter` returns the main session; the app lists threads under their parent; `onEvent` and
  routine wakes use the main session.
- **On the phone:** a thread list under each conversation. The protocol `Session` has `parentId` and
  `thread: { id, title, icon?, archived?, muted? }`, and `sync.batch` has `removedSessionIds`.
- **Chat buttons:** `sdk.chat.say(text, { buttons })` keeps buttons on the message (`ChatMessage.buttons`).
  The app and the phone show them; a tap raises `message-button` with `kind: 'chat'` or `'companion'`
  and the button's real label.
- **Group chats (chat 1.5.0):** `threads.create({ cast: [{ id, name, avatar?, color? }] })` names up to 12
  other speakers (`SessionThread.cast`; an avatar is resolved like an attachment and kept as its blob id).
  - In such a thread the action loop does not stream the reply: once the turn is done, `splitCastReply`
    makes each `Name: line` (a member's id or name, case ignored) one message with `ChatMessage.as`;
    unprefixed lines in a row stay one message of the character's. The first message is the turn's own; the
    rest follow one at a time, each after a `typing` chat event `{ turnId, as }` and a pause of 0.7-3.5 s,
    all with the turn's `turnId` (a retry takes them all).
  - The prompt reads a member's message back as `Name: text`, and the session notes name the group.
  - `say(text, { threadId, as })` posts as a member; `history` returns `as`.
  - Desktop: the member's name, colour and avatar (or initial) on the bubble, "Mika is typing…", and a
    notification titled "Mika (the girls ♡)". The phone offers the `thread-cast` marker and gets
    `thread.cast`, `Message.as` and `typing.as`; an older phone gets "Mika: " before the text. Session
    previews and replies sent through `replyTo` carry "Mika: " too.

## 9. Building it

### 9.1 Framework: Flutter (user decision, 2026-12-06)

- **Language:** Flutter (Dart), Android first. iOS comes later from the same codebase.
- **Packages:** maintained plugins cover what the abilities need, with small Kotlin/Swift platform
  channels where none fits (wallpaper, overlays, Do Not Disturb):
  - Bluetooth: `flutter_blue_plus`;
  - a foreground service and background work: `flutter_foreground_task`, `workmanager`;
  - geofences;
  - the camera: `camera`;
  - local notifications with actions: `flutter_local_notifications`;
  - secure storage: `flutter_secure_storage`;
  - X25519 and ChaCha20-Poly1305: `cryptography`.
- **Keeping the two sides in step.** Dart cannot import the desktop's TypeScript types. The protocol
  is defined once as JSON Schema in `packages/companion-protocol/schema/`. TypeScript types (for the
  desktop) and Dart classes (for the app) are generated from it, and CI fails when either is stale.
- **The Noise channel.** It is implemented on both sides from the same primitives and checked
  against the published Noise test vectors, so the two implementations cannot drift.

### 9.2 Distribution

**Built:** the Android release APK, and an unsigned iOS build check in CI. iOS signing waits for an
Apple developer account (steps in `apps/companion/README.md`).


- **Android:** every desktop release (`RPChat 0.1.<N>`) carries `companion-0.1.<N>.apk` from the
  same commit, signed with the repo's companion key: the Release workflow calls the Companion
  workflow and attaches the APK. The user sideloads it, or installs it through Obtainium (asset
  filter `companion-.*\.apk$`).
  - **The key** is held in GitHub Actions secrets:
    - `COMPANION_KEYSTORE_BASE64`: a PKCS12 keystore, base64;
    - `COMPANION_KEYSTORE_PASSWORD` and `COMPANION_KEY_PASSWORD`;
    - `COMPANION_KEY_ALIAS` (`rpchat-companion`).
  - **Why it matters:** the same key must sign every release, or Android refuses to install the
    update over the old app. Pull requests, this repo's included, never get the secrets and build a
    debug-signed APK instead; only pushes to main are release-signed.
- **iOS:** the user's own Apple developer account, through TestFlight or direct install. APNs uses
  that account's key. CI builds the iOS app with `--no-codesign` on pull requests, to prove it
  compiles; nothing is published.
- **Stores:** rules on adult and toy-control content make store listing unlikely; not planned.

### 9.3 Milestones

The order below follows the Velvet pack's priorities (2026-12-06).

| | Scope | Depends on |
|---|---|---|
| **M0** (now, no app) | Toys on the desktop's own Bluetooth through the built-in engine; toys on the phone through Intiface Central's mobile server over Tailscale (an external server, under Advanced in Settings → Toys) | round 2 |
| **M1** | `CompanionGateway`, pairing, Noise channel, Android app: chats (sync, send, stream), notifications with buttons, foreground service, `presence.devices`, `ReplyChannel` kind `companion`, Stop button and `safe-stop` | — |
| **M2** | Trusted capture (built), voice messages (built), location now / `distanceFrom`, geofences, presence (driving, on a call, headphones) | M1 |
| **M3** | `sdk.todo` with steps and the set timer (desktop and phone), and the vibration pulse code | M1 |
| **M4** | Threads (desktop, then phone) | — |
| **M5** | Audio and TTS on the phone, alarms, the calendar screen and sync, focus, wallpaper | M1 |
| **M6** | iOS build + APNs, health data, overlays | M1–M5 |

Until M4, the Daddi practice runs on round 2: buttons, `turnNote` and `promptLibrary`.

Each milestone is its own set of PRs, with the module docs and `docs/spec/living.md` updated as
modules gain `device` options.

### 9.4 Testing

- **Protocol and crypto:** unit tests on both sides against shared fixtures, frames and Noise
  handshakes, in `packages/companion-protocol/fixtures/`. Each side must decode the other's output.
- **Gateway:** tests against a fake phone over a real socket. These cover pairing, revocation,
  outbox replay and offline calls.
- **Phone abilities:** native modules behind interfaces with fakes; the device tests are manual
  checklists per release.

## 10. Round 2 hooks (already merged or in review)

- **Reply routing:** `ReplyChannel` and `TurnExtras` (#145). A new channel kind is all routing
  needs; `sentVia` keeps one transcript.
- **Visibility:** `presence.chatVisible` / `chatFocused` and `chat-hidden { reason }` (#147).
  These become per device.
- **Buttons:** `message-button` carries `kind` and `channel` (#146). Companion cards reuse it.
- **Widget links:** a button may carry `open: { widget, message? }` (`sdk.chat.say` / `sdk.messaging` buttons). To a
  phone offering the `widget-links` marker ability the server sends it as `MessageButton.open { id, message? }`, `id`
  being the widget's phone page (`PhoneWidgets.pageIdFor`), and only while that widget has a page. A tap opens the page
  in the app at once (a notification action with one brings the app forward), posts `message` once the page loads, and
  sends `button { …, opened: true }`. A page the app does not have makes it a plain tap. `message-button` then carries
  `by`, `device`, `open` and `opened`; a desktop tap has `opened: false`, for the pack to open the widget itself.
- **Toys:** toy ids are prefixed (`bp:`), and options are objects (#151). `device: "phone"` fits.
- **Calendar:** the own calendar (#149). `update`, `hidden` and `device` extend it.
- **Callback URLs:** the user's public base URL for callbacks (#150). The same tunnel serves the
  gateway when there is no tailnet.

## 11. Decisions

The user decided (2026-12-06):
- the framework is Flutter (§9.1);
- every character is available on the phone (§5.1);
- notifications are not censored: they carry the real text and the character's default avatar, and
  are marked sensitive so the phone's own settings decide what the lock screen shows (§6.4);
- release builds are signed with a key kept in GitHub secrets (§9.2).

Answered by the Velvet pack (2026-12-06) and folded in above:
- geofence `"here"` and `distanceFrom` (§6.1, §6.3);
- capture `facing`, `overlay` and `seconds` (§6.2);
- Safe stop handling (§6.4);
- driving detection (§6.4);
- the week grid (§7.2);
- the milestone order (§9.3).

## What M1 built (desktop)

- **Gateway** (`apps/desktop/src/main/companion/`): its own server on the Tailscale address or
  127.0.0.1 (port 47841), only while Settings → Companion is on. The callback server's tunnel reaches
  it on `/companion`.
- **Pairing**: QR code with a 10-minute, one-use code; proof checked on message 1; the user confirms
  "Pair <device>?"; revoked keys get `bye: revoked`. Devices in `userData/companion/devices.json`
  (0600), forgotten after `pairingExpiryDays` (30) unused.
- **Sessions**: an outbox per device, persisted; `ack` after 250 ms, ping every 30 s, closed after
  90 s of silence. `welcome` lists every character with an avatar blob id (`avatar:<ref>`), served
  with `blob.request`.
- **Blobs over HTTPS** (apps/server `blob-http.ts`): `GET|HEAD /blob/<wire id>` on the gateway's port,
  with the device's bearer token, serves every blob `blob.request` serves (pack and home files, avatars,
  attachments, one-use `asset:`/`offer:` shares for their own device) with byte ranges: one range answers
  206 with `Content-Range`, `Accept-Ranges: bytes`, `Content-Length`, an `ETag` (and `Last-Modified` for
  files); `If-Range` and `If-None-Match` are honoured, 416 past the end. Home `images/` and `videos/` are
  `immutable`, shares `no-store`, the rest `no-cache`. Files stream from disk; blobs held in memory are
  sliced. It is the one way both apps load blobs:
  - the phone (`asset_http.dart`) goes the socket's own way to the server (the app's tailnet tunnel, the
    same pinned certificate). Its blob cache (`blob_cache.dart`: avatars, attachments, pictures, audio,
    widget assets) downloads whole files, resuming with `Range: bytes=<have>-`; the widget page server
    (`page_server.dart`) serves a file already in the cache from disk and passes any other request
    (Range, If-Range, If-None-Match) to the route as it comes;
  - the desktop (`server-client.ts` `fetchBlob`, `downloadBlobToFile`) connects and checks the pinned
    certificate before it sends the request and its token.
  `blob.request` / `blob.chunk` over the socket stay on the server for older apps; the apps use them only
  when a server has no `/blob` route (its plain "rpchat server" 404, or a 401) or an HTTPS fetch broke.
- **Chat**: `sync.request` paged by cursor (every character's sessions); live `sync.batch` and
  `stream.delta`; `send` into the chat with `via: { kind: 'companion' }`, deduped.
- **Routing**: `ReplyChannel` sends to a reachable phone; a chat open on a phone counts
  as seen.
- **Abilities**: `notifications.show` (`sdk.ui.notify(..., { device: "phone" })`), with
  `notify-action` taps (`by: 'phone'`) and `button` taps (`message-button`, `kind: 'companion'`).
- **Stop**: `safe-stop` stops toys and media, raises `safe-stop` for every character and starts the
  15-minute hush in core (`HushService`).

Not in M1 yet: the other abilities of §6 (voice messages and photos came in M2, below). Push (APNs/FCM)
came with the iOS work (§4); buttons kept on chat messages came with threads (§8).

## The calendar (built)

The design is §7.2. What was built:

- **SDK** (calendar 1.2): `update(id, patch, { device? })`; `hidden`, `discreetTitle` and `answers`
  on events; `{ device: "phone" }` on create and update; `setWeek({ blocks, overrides, situations? })`
  and `week()`. A block without an id gets `<day>-<start>` ("1-09:00"). Limits: 200 blocks, 100
  overrides (31 days each at most), 24 situations, 40 kB for the whole week.
- **Discretion**: hidden events stay on the desktop. The ICS feed and the phone's own calendar show
  the discreet title, and then no description. The app's Calendar screen, behind the app lock,
  shows the real title.
- **Sync** (`packages/core/src/host/calendar-sync.ts`, run by the server, or the desktop when it is the host): the `calendar` ability. When a phone connects it gets
  `prune` then a `sync` per character. After that, each change is an `upsert` or `remove`, and
  `setWeek` sends a fresh `sync`. Phones get events from 7 days back to 90 days ahead, with
  descriptions cut to 500 characters. Calls are never queued: a phone that was offline gets the full
  state when it next connects.
- **Events back**: `calendar-edit` `{ characterRef, kind, id?, change, by: 'phone', device }`,
  `calendar-answer` `{ characterRef, eventId, id, label, title, by: 'phone', device }` and
  `calendar-deleted` `{ characterRef, eventId, title, by: 'phone' | 'desktop', device? }`. All are
  host events for that character only, with no model turn. The pack applies an edit and calls
  `setWeek` again. Until then the phone shows the edit as pending.
- **The phone**: a Calendar screen (from the Chats app bar) with today's situation, the week grid
  (press and hold to move a block, or its bottom edge to resize), one-off changes (add, remove) and
  the character's plans (tap to answer). A per-character choice copies events to a separate
  calendar in the phone's calendar app: off, only the events the character chose, or all. It asks
  for calendar permission when turned on.
- **Not built**: a week-grid view on the desktop. The phone is the editor, so `by: 'desktop'` is not
  raised yet.

## What M2 built: phone media

- **Uploads** (protocol README "Uploads"): `upload.start` / `upload.chunk` / `upload.done`, answered
  with `upload.ack { offset, complete }` or `upload.error`. 32 KiB chunks, 64 MiB at most, 8 chunks in
  flight. They resume after a reconnect or a desktop restart. The desktop keeps them in
  `userData/companion/uploads/` for a day at most.
- **Trusted capture** (§6.2): `sdk.phone.capture({ kind, seconds?, facing?, overlay?, countdownSeconds?, timeoutMs?, device? })`
  calls `capture.take` and waits up to 5 minutes. The app's own camera screen shows the overlay; the
  user takes, checks and sends, or cancels (`reason: 'cancelled'`). The phone signs
  `{ sha256, takenAt, deviceId, location? }` with an **Ed25519** key kept next to its static key and
  sent in `hello.signingKey`. X25519 cannot sign, and an HMAC under the Noise session would only
  convince the desktop, during that one connection. The desktop pins the first signing key, checks
  the hash, the device id, the signature and the time, saves the file under `companion/` in the
  character home, and keeps the proof by SHA-256 in `userData/companion/captures/`.
  `sdk.vision.meta()` reports `capture: { takenAt, location, device, verified }` and checks the
  signature again.
- **Voice messages** (§5.1): hold to record (AAC in .m4a). The server saves the clip under
  `companion/`, transcribes it with its speech engine, and sends `[voice: companion/<file>]` plus the transcript
  (or "(not transcribed)") as the user's message, with `via.voice`. `message-received` gets `voice`.
- **Photos in the chat**: the composer's camera button uses the same trusted capture. The message is
  `[photo: companion/<file>]` plus the caption, with `via.photos`.
- **Location in captures:** only while the location ability is on and allowed. The phone takes a
  fix, rounds it to 3 decimals (about 100 m, like `sdk.location`'s default) and signs it.
- **Not yet:** a dropped connection fails a
  `capture.take` in progress; the pack asks again. Photos sent from the phone are not pruned from its
  storage yet.

### Countdown and volume-key shutter (built)

- **Countdown.** The camera screen has a timer button: off / 3 / 5 / 10 s. The phone keeps the
  user's choice in its settings (`captureCountdownSeconds`). A pack may suggest one per request with
  `countdownSeconds` (whole seconds 0..30, 0 = off) on `sdk.camera.ask`, `sdk.camera.capture` and
  `sdk.phone.capture`; the server checks it, keeps it on the stored camera ask, and sends it in
  `capture.take`. The suggestion is pre-selected for that request (a value outside the choices is
  offered too); the user can still change it, and a new pick becomes their remembered choice. With
  no suggestion the remembered choice applies. The screen shows the number large and clicks (plus a
  light haptic) each second, then takes the photo or starts the recording. The shutter during the
  countdown cancels it.
- **Wire gate.** Phones that take `countdownSeconds` offer the `capture-countdown` marker in
  `hello.abilities`; the server leaves the field out of `capture.take` for other phones.
- **Volume keys.** While the camera screen is open, both volume keys are the shutter: a photo (or
  the countdown, when one is set); in video mode the first press starts the recording (after the
  countdown) and a second one stops it early. A press during a countdown cancels it. Bluetooth
  selfie remotes send volume-up, so they work the same way. Android's `MainActivity.dispatchKeyEvent`
  swallows the keys (no volume change) only while Dart has enabled them on the
  `app.rpchat.companion/volume-keys` channel (`setEnabled { on }`); each press goes to Dart as
  `press { key: "up" | "down" }`. Elsewhere in the app the keys change the volume as usual.


## Voice requests (built)

`sdk.voice.ask` (docs/spec/living.md §4a) asks the user for a recording. On the phone it is the
`record` ability (`apps/companion/lib/src/abilities/record.dart`, protocol README "`record.take`"):

- **`record.take { reason, maxSeconds, characterRef, waitMs? }`** opens the recording screen
  (`ui/record_screen.dart`): who asks and why, a big Record button, Stop (the timer stops at
  `maxSeconds`), then Send / Re-record / Cancel. In the background a notification comes first, as
  for a photo request. The clip (AAC in .m4a, `VoiceRecorder`) is signed with the same capture proof
  as photos (`RecordService` reuses `CaptureService.sign`), uploaded with `purpose: "voice"`, and
  answered as `{ upload, proof, durationMs }`. Cancel answers `reason: "cancelled"`; no microphone
  permission (asked for first) answers `reason: "microphone"`. Stop (`onSafeStop`) closes an open
  recording screen. `record` is in the driving guard's list.
- **Switch.** Settings → "Voice requests" (`voiceRequests`, on by default), separate from photo
  requests, with per-character overrides and pinnable by the policy (`companion.settings`). Off:
  `record` is not offered and calls answer `PERMISSION_DENIED`; turning it off closes an open screen.
- **Permission.** The switch needs the microphone. When the policy pins it on (like every permission gap) and the permission is missing, the
  permission gaps list "Voice requests: Companion has no microphone access." with a button that
  asks for it (`PermissionFix.microphone`).
- **Server.** `VoiceAskService` checks the proof as for photos, saves the clip under `companion/`,
  transcribes it and raises `voice-recorded` for the asking character (`capture` holds the signed
  facts). Presence offers `voice-ask` on a phone with `record`, kept while offline.

## What `sdk.todo` built (§7.1)

- **SDK:** `sdk.todo` 1.0.0 (`pack`): `add`, `update`, `complete`, `remove`, `list({ open? })`.
  Adding an existing id updates that item, so a pack's setup can run again safely.
- **Storage:** the host (the server; the desktop in its standalone mode): `packages/core/src/host/todo.ts` (`TodoStore`), one
  file per character at `<data>/todo/<pack>-<character>.json`. The clients draw the list, count
  it in the tray; the host checks proofs and syncs the phone.
  At most 200 open items; the 100 latest closed ones are kept.
  Cleared on a character reset and on pack uninstall.
- **Events:** `todo-done` `{ characterRef, id, by, device?, progress? }`, `todo-snoozed`
  `{ …, until, times }`, `todo-declined`, `todo-opened`. Only that character gets them
  (`data.characterRef`), with no model turn and no debounce.
- **Hooks (`on`):** `add`/`update` take `on: { done?, snoozed?, overdue?, declined?, failed?, opened? }`,
  each a handler (sent as its action body, at most 16 KB, checked when added) or `{ handler, input? }`;
  `update` merges them (a null hook removes one). The server runs them as the character (its
  permissions, its main conversation, no model turn, audited as `todo.hook`) with
  `{ ...input, item, event, by, device?, until?, times?, reason? }`.
  `done` on a proof item runs once its verify passed. `overdue` runs
  once when the due time, pushed back by a snooze, passes unticked (`by: 'clock'`); `failAfterMs`
  past it closes the item as `failed` (`reason: 'timeout'`), as does `sdk.todo.fail(id, reason?)`
  (`by: 'character'`). Both run on the server's own clock (`TodoStore.start`). The last 5 runs are
  kept on the item as `hookRuns` `{ hook, at, ok, error? }`; `list()` shows hook names (`hooks`),
  never their code. The events above still fire.
- **Server-side list (1.2.0):** `data` (pack JSON, at most 8 KB; in `list()` only, never shown or
  synced). `showAt` hides an item (not listed to clients, counted, reminded or due) until then; the
  clock then sets `shownAt` and raises `todo-shown` `{ id }`; `dueAfterShowMs` sets due to showAt
  plus it, and moving showAt moves due. `progress: { done, of }` (of 1–1000) counts ticks: a tick
  short of `of` counts one, keeps the item open and raises `todo-done` with `progress`; the last
  closes it and runs `done`. Phones with the `todo-progress` marker get `progress` on the wire and
  show "3 / 10"; older phones see it in the title. `complete(id, { asUser })` and
  `decline(id, { asUser })` act as a user tap with `by: 'pack'` (events and hooks fire; a proof
  item is checked first); without `asUser` they close it silently (`closedBy:
  'character'`).
- **Desktop UI:** **To-do** in the chat header (with the open count) opens the list: tick, snooze
  within the rule, "Can't do it", delete (not for locked items), the steps and the proof marker. The
  tray heading reads "Velvet: 3 to do" (`TrayMenuStore.setTodoCount`; counts are not saved).
- **Proof (1.3.0):** `proof: { label?, verify }`, nothing else: no kinds. `verify` is a handler
  (or `{ handler, input? }`) the server runs when the user ticks, as a hook, with `{ ...input, item,
  event: 'verify', by, device? }` and the trigger's `device` set to the device that ticked it, so the
  camera, recorder and phone calls it makes (`sdk.camera.capture`, `sdk.voice.record`,
  `sdk.phone.health`, …) go there by default. While it runs the item is `checking` (`checking: {
  by, device?, deviceId?, since }`; listed and counted as open, nothing else can be done with it
  but the character can still close it). `true` / `{ pass: true }` makes it a plain tick (event,
  done hook, a counted step); `false` / `{ pass: false, why }` reopens it with `checkFailed: { why,
  at }`; a throw, any other value or 10 minutes without an answer reopen it with "couldn't check —
  try again". A host restart reopens checks that were running. The run is kept in `hookRuns` as
  `verify`. Clients get `proof: { label? }` (never the code); the phone wire adds `checking: true`
  and `checkFailed` (the why), which older phones ignore. Old stored kinds (`'photo'`, …) are
  dropped on load.
- **Phone sync:** the phone offers the `todo` ability. The desktop calls `retain { characterRefs }`
  and then `sync { characterRef, items }` (open items, `upsert` for the rest of a list too big for one
  frame) when a phone connects, and `sync` again whenever a list changes. An offline phone is skipped
  and catches up on its next connection. Ticks come back as the reliable `todo-action` event
  `{ characterRef, id, action: 'done' | 'snooze' | 'decline' | 'open' }`; one the desktop refuses (the
  item is gone, no snoozes left) is dropped and the phone's list is sent again.
- **Phone app:** a To-do tab next to Chats, with the discreet title wherever it is set; an item page
  with notes, steps and the actions; a set timer (a tap per set, a rest countdown, step by step;
  `SetTimerHooks` is where a beat track would plug in); reminders as notifications when an item is
  due (Settings → To-do reminders, on by default), private like the others.

Follow-ups:

- **Home-screen widget.** Skipped: it needs native Android widget code and a way to read the
  encrypted store outside the app's engine.
- **Beat track** in the set timer (`media.playPlaylist` with `bpm`, #148), through `SetTimerHooks`.
- **Delete on the phone.** The phone has no delete: there is no event for it. The desktop can delete
  unlocked items.

## What M2 built: location

- **`sdk.location`** (`packages/sdk/src/modules/location.ts`, permission `pack`; `current` is marked
  dangerous): `current`, `distanceFrom`, `geofence.add/remove/list`. `device` defaults to `"phone"`.
  The host side is `packages/core/src/host/location.ts` (`LocationHandler`), through
  the gateway's phone call (`ClientGateway.callPhone` on the server). Crossings come back as `geofence` events with the `<characterRef>:` prefix taken off and only that character told.
- **Rounding on the phone.** `current` rounds to `round` decimals (default 3) before the fix leaves the
  phone. `accuracyM` is never finer than the rounding.
- **Fences per character.** Phone ids are `<characterRef>:<id>`. The desktop adds and strips the
  prefix, so packs never see or clash with each other's fences.
- **The phone** (`apps/companion/lib/src/abilities/location.dart`, `lib/src/location/`): `geolocator`
  for the fix, `permission_handler` for the two Android steps, and a small Kotlin wrapper around
  `GeofencingClient` for real OS geofences (no polling). "home" is set in Settings ("Set home to
  here") and never sent; "here" is resolved when a fence is added. At most 90 fences, oldest dropped
  first; expired ones go. Radii under 150 m are refused, on both sides.
- **Crossings.** `GeofenceReceiver` writes each crossing to a native queue at once. Dart puts it in the
  outbox as the reliable `geofence` event `{ id, transition, at }`, then acknowledges it. The event id
  comes from the queue entry, so a crossing read twice is dropped by the desktop. The desktop raises
  host event `geofence` `{ characterRef, id, transition, at, device }` for that character only.
- **Settings on the phone.** A Location switch (off by default), the permission state with a guided
  "Allow all the time" step, "Set home to here", and the active fences with remove and "Clear all".
  Turning location off removes every fence and reconnects, so `hello` stops offering `location`.
- **Fences come back** after a reboot: the app registers them again at start, without an initial
  trigger, so nothing fires twice.

Not built yet: iOS region monitoring (20 fences, "Always" permission).

## What the phone sensors built

- **Presence fields.** The `presence` frame and event carry optional `driving`, `drivingSource`
  (`activity` | `speed`), `onCall`, `headphones` and `nowPlaying`. Absent means unknown (or nothing
  playing), so older apps still validate. `presence.devices[]` gains `screenOn`, `driving`, `onCall`,
  `headphones` (`boolean | null`) and `nowPlaying` (`NowPlaying | null`). The phone sends changes
  only, debounced 2 s.
- **Media playback** (Android, off by default): Settings → **Report media playback** watches active
  media sessions through `MediaSessionManager` using `MediaNotificationListener`
  (`NotificationListenerService`). It ignores the companion app's own
  playback, prefers a playing session over a paused one, and reports `{ title, artist?, album?, app?,
  status: 'playing' | 'paused', durationMs? }` in `presence` (and in `<senses>`). On the desktop,
  starting a new playing track raises `song-changed` `{ ...nowPlaying, device }`, and
  `sdk.presence.nowPlaying({ device: "phone" })` reads it directly. The setting can be pinned in the
  system policy (`companion.settings.mediaPlayback`).
- **Phone notifications** (Android, off by default): Settings → **Forward phone notifications**
  (`phoneNotifications`, pinnable via `companion.settings.phoneNotifications`) shares Android
  notification access with `MediaNotificationListener` (keeping its component name so existing grants
  survive updates). When switched on and connected, `PhoneNotificationMonitor` skips rpchat's own
  package, ongoing/foreground-service notifications, group summaries and empty notices, deduplicates
  unchanged re-posts per notification key, and sends `phone-notification` and
  `phone-notification-removed` events while online (never queued offline; desktop drops any older
  than 5 minutes). The desktop raises host events `phone-notification`
  `{ id?, packageName, app?, title?, text?, subText?, category?, postedAt, device }` and
  `phone-notification-removed`
  `{ id, packageName, app?, title?, text?, category?, reason, postedAt?, removedAt, device }`
  (`reason`: `'click' | 'dismissed' | 'app-cancel' | 'timeout' | 'other'`, `id` matching the posted
  notification) to every character (never debounced; filters `{ app?, packageName?, title?, text? }`
  substring, `{ id?, reason?, category?, device? }` exact). The phone also offers the
  `phone-notifications` ability (`phone-notifications.list`) for `sdk.phone.notifications({ device? })`
  (up to 50 active notifications, newest first).
- **Driving** (Android): the Activity Recognition Transition API (`IN_VEHICLE`, `ON_BICYCLE`) after
  the user switches driving detection on and allows activity recognition. If that is refused, speed
  from location: 25 km/h or more for a minute starts a drive, three slow minutes end it, five
  minutes without a reading make it unknown. It uses the location module's permission flow. Speed
  readings run only while the app is in front or the background service runs. The service has no
  location type (location does not add one either), so in the background Android stops them, or with
  "Allow all the time" throttles them to a few an hour: in practice the fallback works while the
  app is open.
- **On a call**: the audio mode (`MODE_IN_CALL`, `MODE_IN_COMMUNICATION`, …). It needs no permission,
  and it also sees VoIP calls, which the telephony call state (`READ_PHONE_STATE`, a dangerous
  permission) misses.
- **Headphones**: audio outputs (wired, USB, Bluetooth A2DP / SCO / LE, hearing aids) through
  `AudioDeviceCallback`. A car's Bluetooth audio counts too.
- **Screen**: the screen on/off broadcasts, as in M1, now also in `presence.devices`.
- **Host events** `phone-driving-started` / `phone-driving-ended` `{ device, source }`, to every
  character.
- **Driving guard**: `DrivingGuard` in the app (`lib/src/core/driving_guard.dart`) and the call router
  refuse `audio`, `overlay`, `toys` and `vibrate` while driving; the desktop refuses them before
  sending. Both answer `PERMISSION_DENIED` with `details.reason: 'driving'`.
- **Health** (off by default): the `health` ability, `read({ since, kinds })`, steps per local day and
  workouts from Health Connect; `sdk.phone.health({ since, kinds?, device? })` on the desktop. Not
  offered without Health Connect or without access.

## What the iOS and push work built

- **Protocol:** `hello.push?: { kind: 'apns' | 'fcm', token, sandbox? }`. The desktop stores it on
  the device. A `hello` without it clears it.
- **Push sender** (`apps/desktop/src/main/companion/push.ts`), `node:http2` and `node:crypto` only:
  - APNs: an ES256 JWT (team id, key id, `.p8` key), reused for 50 minutes. The payload is fixed:
    `{ aps: { alert: { body: "New message" }, sound: "default", "content-available": 1 } }`, with
    `apns-collapse-id: rpchat-sync`. The device's `sandbox` flag picks the sandbox host; without
    it, the stored setting does.
  - FCM HTTP v1: a data-only message `{ t: "sync" }`, high priority, with an OAuth token from an
    RS256 service-account JWT exchanged at Google's token endpoint (kept until it expires).
  - A dead token (APNs 410 or `BadDeviceToken`, FCM 404 / `UNREGISTERED`) is forgotten until the
    phone's next `hello`.
- **When it pushes:** only to a paired phone that has a token and is not connected, for a new
  assistant message (once it has text; once per message) or a phone notification that failed
  because the phone was offline (the call still fails with `device-offline`). At most one push
  per phone per 60 seconds. Never while the Stop hush is on.
- **Credentials:** Settings → Companion → Push. They are checked (the key must parse as EC P-256
  or RSA), stored in `SecretStore` (owner `rpchat:companion`, names `push:apns`, `push:fcm`), and
  never shown again. Settings shows only the bundle id, the environment and the project id. IPC
  `companion.setPush({ apns?, fcm? })`; `null` deletes.
- **iOS app:** the same Flutter app, bundle id `app.rpchat.companion`, background modes
  `remote-notification` and `fetch`. APNs registration is native (a small Swift channel), with no
  Firebase. A push or a background refresh wakes the app; it connects, syncs, shows the real
  notifications and removes the "New message" placeholder. The connection closes as soon as the
  app goes to the background, so the desktop knows at once to push.
- **Not built:** FCM on Android (the app has no Firebase; the desktop sender is ready for a build
  that adds it), buttons on desktop notifications on iOS, and iOS signing.

Not built yet: iOS region monitoring (20 fences, "Always" permission), and speed from location for
`driving` (§6.4).

## What the phone actions built

- **Abilities** (one file each in `apps/companion/lib/src/abilities/`): `vibrate`, `alarm`, `focus`,
  `wallpaper` and `overlay` (`sdk.phone.flash`). Each has its own switch in the app's settings, off by default. `hello`
  offers one only when it is switched on and Android allows it (vibrator present, Do Not Disturb
  access, exact alarms, "display over other apps", wallpaper allowed). Changing a switch, or coming
  back from the system settings with a new permission, reconnects so the desktop sees the new list.
- **Vibration**: the phone plays the steps as one Android waveform, with strengths where the vibrator
  supports them. It cuts each run at its own cap (10, 30, 60 or 120 s; 60 by default).
- **Alarms**: `AlarmManager.setAlarmClock`, rung by an insistent notification on an alarm channel. Not
  the clock app's `ACTION_SET_ALARM`: that intent starts an activity, which Android 10+ blocks from the
  background; it takes only an hour and minute; and the clock's list would show the label to anyone.
  Ours can be cancelled, survive a reboot (re-armed at boot) and are silenced by Stop.
- **Do Not Disturb**: "priority only" through `setInterruptionFilter`. It ends after `untilMs`, on
  Stop, or at the next app start when the time has passed. It only undoes its own mode.
- **Wallpaper**: the desktop shares the pack image as a one-use blob for that phone (`asset:<uuid>`,
  5 minutes). Before the first change of each screen the phone saves a copy of the wallpaper. When
  Android does not hand it over (newer versions keep it from apps, and live wallpapers have no file),
  restore puts the phone's default back.
- **Overlays**: a window above other apps that never takes touches, at most 5 s. Its opacity stays at
  0.8 or below, because Android 12+ blocks touches under a more opaque overlay. Refused during a call
  (the audio mode says so; no phone permission needed).
- **Driving**: every action that changes something is refused while `DrivingGuard.active`
  (`PERMISSION_DENIED`, `reason: 'driving'`): each ability calls `check` itself. `vibrate` and
  `overlay` are also on the shared `DRIVING_BLOCKED_ABILITIES` list, so the call router and the
  desktop refuse them too. The abilities never refuse undoing (stop, hide, restore, cancel, focus off).
- **Stop and panic hide** on the phone stop the vibration, take the overlay down, end the Do Not
  Disturb the app set, restore every changed wallpaper and silence a ringing alarm. They do this
  locally, at once, even while the desktop is offline. Unpairing does the same.
- **Hush**: the 15-minute window after Stop is now saved in storage, so a desktop restart keeps it.
  `vibrate`, `alarm` and `flash` are hushed with notifications.

## Audio on the phone (built, M5)

Pack audio, playlists and the character's voice play on the phone with `{ device: "phone" }` (or a
device id or name).

- **API.** `sdk.media.playAudio(asset, { device, volume?, loop?, durationMs?, fadeOutMs? })`,
  `sdk.media.playPlaylist(assets, { device, crossfadeMs?, loop?, volume? })`, `close`, `closeAll`,
  `stopPlaylist` and `list` work as on the desktop. `sdk.voice.speak(text, { device })` is synthesised
  on the server and plays on the phone; the result names the `device`. Handles and events carry `device`
  (the phone's name). A phone playlist is one media item, so every `media-track` has its `mediaId`.
  The desktop's audio caps do not count phone audio.
- **Getting the file there.** The desktop never sends a path. `CompanionGateway.offerBlob(path, mime,
  ttlMs, deviceId?)` gives a random `offer:<uuid>` blob id that only that phone can fetch, until it
  expires (10 minutes for one sound, 3 hours for a playlist) or is withdrawn (`withdrawBlob`, when the
  play ends). It shares one store and one check with the phone actions' `shareBlob`
  (`asset:<uuid>`); only the `asset:` ids count toward that one's per-device cap. The call carries `{ blob, sha256, size, mime? }` per track. The phone keeps files by
  hash (512 MiB, oldest out first), so a file it has is not fetched again.
- **On the phone** (`apps/companion/lib/src/abilities/audio.dart`): `audio.play`, `audio.playlist`,
  `audio.stop`, `audio.status`, on just_audio with audio_session. The next track is loaded while one
  plays; with `crossfadeMs` the two overlap. The rules come first: the user's switch, never while
  driving (`DrivingGuard`), only with headphones in silent or vibrate mode, headphones only unless the
  user allows the speaker, and the volume never above the user's cap. Bluetooth audio counts as
  headphones (Android cannot tell a speaker apart).
  Headphones come from the phone's sensors (`PhoneSensors`, the same as presence) when they know,
  else from audio_session. Unplugging is caught by audio_session's "becoming noisy" signal, which is
  immediate (the sensor stream is debounced).
- **iOS.** The same code runs, but background audio there needs the `audio` background mode, which
  the app does not declare yet: on iOS, audio stops when the app leaves the screen.
- **Events.** The phone sends `audio-track { playId, index }` and `audio-ended { playId, reason }`
  (`ended`, `stopped`, `timeout`, `error`, `headphones`). The desktop turns them into `media-track`,
  `media-closed` and `media-playlist-ended`. Unplugged headphones stop everything unless the speaker is
  allowed (`media-closed` with `cause: 'headphones'`).
- **Stop.** The phone's Stop button (app, notification, tile) stops all audio on the phone at once,
  before Stop reaches the desktop. The desktop's own Stop (`closeAll`) stops phone audio too.
- **Background.** Playback runs in the app's engine, which the "Connected" foreground service keeps
  alive with the screen off. Its Stop action stops the audio. With the background connection switched
  off, Android may end playback when it closes the app.

## Toys on the phone (built)

Toys paired with the phone over Bluetooth, driven by `sdk.toys`. No Intiface, Buttplug engine or
desktop Bluetooth toy connection runs on the desktop or phone.

- **API** (`sdk.toys` 2.0.0). `list`, `vibrate`, `pattern`, `stop` and `status` take `device`:
  left out, every toy on every connected phone; `"phone"`, a paired phone's id or name, or a
  `phone:<id>` id, that phone (or toy); any other text, toys whose name contains it across connected
  phones. Every toy carries `transport: 'phone'`, `device` (the phone's name), and `battery?`.
  `stop("phone:<id>")` and `stop({ device })` both work.
  Without a device, a phone that fails while another plays is reported in `skipped` (`{ transport,
  device?, reason, message }`), e.g. while driving; when every phone fails, the call throws.
  `status()` reports `connected` when at least one phone with toys allowed answered, plus `phones[]`
  (each with the caps that really apply there: the stricter of desktop and phone).
- **Per-toy caps**. Each toy in `list()`, `status().devices` and a playback's
  `devices` has `caps: { maxStrength, maxDurationMs }`, what really applies to it:
  min(the desktop's caps, the phone's global caps, the toy's own caps on the phone). The phone
  reports min(its global, the toy's) as `caps` on each toy in its `list`/`status`/`vibrate`/`pattern`
  answers and the desktop lowers that by its own. A phone app too old to report them gives no
  `caps` rather than a guess. A `vibrate` above a toy's cap is lowered on that toy and reported as
  `clamped`; a pattern stops on each toy at its own length cap while the others play on. The phone
  toy caps are edited on the phone only; the desktop shows the effective values in Settings → Toys
  and through the API.
- **Desktop** (`apps/desktop/src/main/capabilities/toys.ts`): `ToysHandler` is the `toys`
  module. It calls the phone's `toys` ability through `CompanionGateway.call`. The Settings → Toys
  caps go with every phone `vibrate`/`pattern`. `stopAll()` (tray "Stop all toys", Settings, quit,
  resets, uninstall, the phone's Stop) stops every connected phone's toys; tighter global caps in
  Settings stop what the phones play. The gateway refuses `toys.vibrate` and `toys.pattern` while
  the phone reports driving; `list`, `status` and `stop` stay allowed
  (`DRIVING_ALLOWED_METHODS` includes `list`).
- **Events.** `toy-connected` / `toy-disconnected` carry `transport: 'phone'`, `device` and
  `devices` (with `phone:` ids). The phone sends `toy-connected` and `toy-disconnected` events
  (protocol README); the desktop drops ones older than 2 minutes, and raises one `toy-disconnected`
  with `reason: 'phone-offline'` when a phone with toys drops off. `CompanionGateway.onConnectionChange`
  tells it.
- **Phone** (`apps/companion/lib/src/toys/`, `abilities/toys.dart`, `ui/toys_screen.dart`):
  - The Toys screen scans, pairs, remembers (encrypted documents), tries and forgets toys, and holds
    the switch **Let characters use these toys** (off by default; `hello` offers `toys` only while it
    is on, and only then does the phone keep the toys connected) and the phone's caps (strength
    5–100 %, longest run 30 s – 60 min, default 100 % and 10 min). Each remembered toy has
    **Caps for this toy** (its menu): a strength (10–100 %) and a longest run (5 s – 60 min), each
    "Phone's" (unset) by default, stored with the toy in the `toys` document (`maxStrength`,
    `maxDurationMs`; toys saved before have neither and keep the phone's caps). The toy's row shows
    its own caps when set.
  - `ToyProtocol` is one class per brand. `LovenseProtocol`: names `LVS-…`, the Nordic UART service
    or `xx300001-00yy-4bd4-bbd5-a6920e4c5653`; `Vibrate:N;` (N = 0..20), `Battery;`, `DeviceType;`.
  - BLE is `universal_ble` 3.1.0 (BSD-3), pinned, behind `BleTransport`. flutter_blue_plus was not
    used: it moved to a non-OSI licence that needs a paid licence for companies. 3.1.0 is the newest
    version whose Linux dependency (`bluez` → `dbus ^0.7`) agrees with `geolocator_linux`.
  - The ability plays patterns on timers, under min(desktop caps from the call, phone caps, the
    toy's caps); toys with different caps in one call get a run each under one call id, and a
    toy's run ends at its own length. It stops on Stop, on switching off, on lower phone caps, on a
    lower cap for one toy (that toy only, `ToysAbility.stopToy`), and at once when the connection
    leaves `online` (the dead-man stop).
    While a toy plays, the connection pings every 5 s with a 5 s pong timeout
    (`Connection.fastKeepAlive`), so a silent drop stops the toys within about 10 s instead of 35.
  - Android 12+: `BLUETOOTH_SCAN` (`neverForLocation`) and `BLUETOOTH_CONNECT`, asked on the first
    scan; iOS: `NSBluetoothAlwaysUsageDescription`.
- **Not built:** other brands, rotation and other Lovense features (Nora's rotate, Max's air), and
  toys from the background on iOS (BLE stops when the app leaves the screen there).

## Lock sessions (built)

Timed lock sessions in the style of chaster.app, on an ordinary resettable **combination lock**
(user decision, 2026-12-07: no smart lock, no TTLock; an earlier plan for TTLock over Bluetooth was
dropped). A character may be the keyholder.

- **The code.** The phone makes up a random combination (3–8 digits, `Random.secure`) when a session
  starts. The wearer sets the lock to it while the app shows it, then **clear memory** runs: a
  full-screen run of random numbers of the same length (one every 300 ms) and other random numbers
  read aloud, digit by digit, by the phone's own text to speech (Android `TextToSpeech`, iOS
  `AVSpeechSynthesizer`; without a voice only the flashes run). The real code, and any number one
  digit away from it, is never flashed or said. Length: Settings, 10–60 s, 20 s by default. The code
  is then kept only in the phone's sealed `lock` document and shown again at the end, on a hygiene
  opening, or on the emergency release. A code being set survives a restart (the same code is shown
  again).
- **Where things live.** The session (keyholder, ends, freeze, hidden, hygiene, linked tasks) lives
  on the phone, so the end, the hard limit, task penalties and the emergency release all work
  offline. The desktop only calls the `lock` ability and hears events.
- **The wearer's limits.** A hard limit (Lock tab: 1 hour – 90 days, 7 days by default) is fixed when
  a session starts (`maxEndsAt`); nothing the keyholder does passes it, and at it the session can be
  opened whatever `requireKeyholder` says. **Emergency release**: a confirmation with a 10-second
  countdown, then the code; offline, at any time, also during a re-lock (both codes are shown, since
  either may be on the lock). Stop (`safe-stop`) does not touch the lock. Unpairing keeps a running
  session and its code, as the wearer's own timer (no keyholder, no waiting).
- **States.** `locked`; `hygiene` (opened for an allowed hygiene opening); `waiting` (time is up but
  `requireKeyholder`); `unlockable` (time up, released, or the hard limit). A frozen timer does not run:
  the end moves with the clock until unfrozen. When the wearer opens an `unlockable` session it ends,
  and the code stays on screen until dismissed.
- **API** (`sdk.lock` 1.0.0, module `lock`, `@rp/core` `host/lock.ts`, run by the server; phone ability `lock`,
  `lib/src/abilities/lock.dart`): `status`, `propose` (the wearer accepts or declines; a `minMs`–`maxMs`
  range is picked on the phone), `addTime` (reports `clamped` at the hard limit), `removeTime` (not
  past now), `freeze`, `unfreeze`, `setHidden` (hides the time from the wearer, never from the
  keyholder), `release`, `allowHygiene({ durationMs, withinMs? })`, `task` (an `sdk.todo` item linked
  with `linkTask`: its reward removes time when ticked done **on the phone**, its penalty adds time
  when declined there), and `verify` (a trusted phone photo with a fresh code in the viewfinder, for
  `sdk.vision.look`). Only the keyholder may change a session (`PERMISSION_DENIED`, `not-keyholder`);
  other characters see `{ id, mine: false, state }`. `status` never returns the code. Refusals:
  `no-lock`, `no-session`, `busy`, `ability-off`.
- **Events** (protocol `lock-changed`, `lock-request`, `lock-proposal`; host events of the same names,
  only to the keyholder, no model turn): `lock-changed` with `change` `started` / `time` / `frozen` /
  `unfrozen` / `hidden` / `shown` / `hygiene-opened` / `hygiene-closed` / `hygiene-late` / `task` /
  `unlockable` / `ended` and a `reason` (`keyholder`, `time-up`, `max-reached`, `emergency`, `task-done`,
  `task-declined`, `late`, `wearer`); `lock-request` (`hygiene` or `release`, with the wearer's note);
  `lock-proposal` (`accepted` or `declined`).
- **The switch.** "Let characters hold the lock" (off by default) decides whether `hello` offers
  `lock`. Off does not end a session.
- **Honest limits.** This is a commitment device, not a safe. The code sits encrypted on the phone and
  someone who can read the app's storage can find it; the wearer can always cut the lock. A to-do item
  ticked on the desktop gives no reward (only the phone applies them).
