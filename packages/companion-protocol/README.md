# @rp/companion-protocol

The wire protocol between the desktop app and the phone companion (design: `docs/spec/companion.md`).

The desktop gateway uses the TypeScript side. The Flutter app uses the Dart package in `dart/`.
Both are generated from, or tested against, the same files, so they cannot drift apart.

## Layout

| Path | What it is |
|---|---|
| `schema/*.json` | The JSON Schema. The single source of truth for every frame. |
| `scripts/generate.ts` | Generates the TypeScript and Dart code from the schema. |
| `src/generated/frames.ts` | Generated: TypeScript types, the frame table, validators. |
| `src/validator.ts` | The small validator the generated code uses. |
| `src/noise.ts` | Noise IK: X25519, SHA-256 and HMAC from `node:crypto`; ChaCha20-Poly1305 from `@noble/ciphers` (Electron's BoringSSL has no `chacha20-poly1305` cipher). |
| `src/pairing.ts` | The QR payload and the pairing proof. |
| `src/codec.ts` | Frames to bytes and back, size limits, blob chunks. |
| `src/outbox.ts` | Reliable delivery: seq, ack, replay, dedupe. |
| `src/abilities.ts` | `DRIVING_BLOCKED_ABILITIES` and `DRIVING_ALLOWED_METHODS`: what the driving guard refuses, and the stop and read methods it never refuses. |
| `src/capture.ts` | Trusted capture proofs: the signed message, Ed25519 sign and verify. |
| `dart/` | The Dart package `rpchat_companion_protocol`. |
| `dart/lib/src/generated/frames.dart` | Generated: Dart classes with `fromJson` / `toJson`. |
| `dart/lib/src/noise.dart`, `pairing.dart` | The same Noise IK and pairing proof in Dart. |
| `dart/lib/src/capture.dart` | The same capture proofs in Dart, and the upload chunker. |
| `fixtures/` | Shared test data. Both sides must pass it. |
| `test/vectors/noise-ik.json` | The official Noise test vectors for this protocol. |

## Transport

- The phone opens a WebSocket to one of the endpoints in the QR code.
- Every WebSocket message is **binary** and holds exactly one Noise message.
- The first message goes phone to desktop (Noise message 1). The second goes back (message 2).
- After that, every message is one encrypted frame.
- A frame is UTF-8 JSON. It must match the schema.

The tunnel or tailnet only ever sees ciphertext, even over plain `ws://`.

## Handshake

The protocol is `Noise_IK_25519_ChaChaPoly_SHA256`, with the prologue `rpchat-companion/1`.

- The phone is the **initiator**. It knows the desktop's static key from the QR code.
- The desktop is the **responder**. It learns the phone's static key from message 1.
- Each connection uses fresh ephemeral keys.
- Message 2 has an empty payload.

After message 2, each side has two cipher states: one to send and one to receive. Each has its own
nonce counter, starting at 0. A failed decrypt does not move the counter. Any decrypt failure ends
the connection.

### Payload of message 1

- **Ordinary connection:** empty. The desktop looks up the phone's static key in its device list.
- **Pairing:** `{"pair":"<proof>"}` as UTF-8 JSON (see below).

The desktop's checks after message 1:

1. Is the phone's static key a paired device? If so, accept.
2. If not, is there a pairing proof, and is it valid for a live code? Then continue with pairing.
3. Otherwise, close the socket with code 4001.

## Pairing

### The QR code

The QR code holds this JSON (`schema/pairing.json#/$defs/QrPayload`):

```json
{ "v": 1, "endpoints": ["ws://desk.tailnet-1234.ts.net:47841"], "code": "<22 chars>",
  "desktop": "<43 chars>", "name": "Desk" }
```

- `code` is 16 random bytes in base64url, without padding.
- `desktop` is the desktop's static X25519 public key in base64url, without padding.
- A code is valid for 10 minutes and for one use.

### The proof

```
proof = base64url(HMAC-SHA256(key = the 16 code bytes, message = phoneStaticPub || desktopStaticPub))
```

- The HMAC key is the decoded bytes of the code, not its text.
- Both keys are the raw 32-byte public keys.
- The desktop compares the proof in constant time.

### The flow

1. The phone scans the QR code. It runs the handshake with the proof in message 1.
2. The desktop checks the proof. A bad proof closes the socket with code 4002.
3. The phone sends `hello`. The desktop asks the user "Pair *Pixel 9*?", listing its abilities.
4. On yes, the desktop stores the device and sends `welcome`. The code is now used up.
5. On no, it sends `bye` with reason `rejected`.

From then on, the two static keys are what authenticate the phone.

## WebSocket close codes

| Code | Meaning |
|---|---|
| 1000 | Normal close (after `bye`). |
| 4001 | Unknown device: the static key is not paired and there was no proof. |
| 4002 | Bad pairing proof, or the code has expired or been used. |
| 4003 | Unsupported protocol version. |
| 4004 | The device was revoked. |
| 4005 | Protocol error: a bad frame, a decrypt failure, or a frame over the limit. |

## Frames

Every frame has:

- `t`: the frame type;
- `seq`: the sender's counter (see below);
- `ack` (optional): the highest reliable `seq` received from the peer.

| `t` | Direction | Reliable | Key fields |
|---|---|---|---|
| `hello` | phone → desktop | no | `deviceId`, `name`, `platform`, `appVersion`, `protocol`, `abilities`, `battery?`, `network?`, `push?: { kind: 'apns' \| 'fcm', token, sandbox? }`, `signingKey?` |
| `welcome` | desktop → phone | no | `name`, `protocol`, `characters[{ ref, name, avatar? }]`, `serverTime` |
| `sync.request` | phone → desktop | no | `requestId`, `cursor` (null = everything), `sessionId?`, `limit?` |
| `sync.batch` | desktop → phone | no | `requestId` (null = unasked), `sessions`, `messages`, `removedMessageIds?`, `removedSessionIds?`, `cursor`, `more` |
| `stream.delta` | desktop → phone | no | `sessionId`, `messageId`, `delta` |
| `typing` | desktop → phone | no | `sessionId`, `typing` (whether a turn is running in that session) |
| `send` | phone → desktop | **yes** | `sessionId`, `clientMessageId`, `text` |
| `call` | desktop → phone | no | `id`, `ability`, `method`, `args`, `timeoutMs?` |
| `result` | phone → desktop | no | `id`, `ok`, `value?`, `error?: { code, message, details? }` |
| `event` | phone → desktop | **yes** | `id`, `name`, `data`, `at` |
| `presence` | phone → desktop | no | `foreground`, `chatVisible` (session id or null), `screenOn`, `battery?`, `driving?`, `drivingSource?`, `onCall?`, `headphones?`, `nowPlaying?` |
| `ack` | both | no | `ack` (required here) |
| `blob.request` | phone → desktop | no | `id`, `offset?`, `end?`, `stream?` |
| `blob.chunk` | desktop → phone | no | `id`, `offset`, `total`, `mime?`, `data` (base64), `last`, `error?` |
| `ping` / `pong` | both | no | `time` (pong echoes the ping's) |
| `bye` | both | no | `reason`, `message?` |
| `upload.start` | phone → desktop | no | `id`, `mime`, `size`, `sha256`, `purpose` |
| `upload.chunk` | phone → desktop | no | `id`, `offset`, `data` (base64) |
| `upload.done` | phone → desktop | no | `id` |
| `upload.ack` | desktop → phone | no | `id`, `offset`, `complete` |
| `upload.error` | desktop → phone | no | `id`, `error` |
| `send.media` | phone → desktop | **yes** | `sessionId`, `clientMessageId`, `kind` (`voice` \| `photo`), `upload`, `durationMs?`, `caption?`, `capture?` |

A session in `sync.batch` has `id`, `characterRef`, `title`, `createdAt`, `updatedAt`, `messageCount`,
`lastMessagePreview?`, and on a character's chat thread (`sdk.chat.threads`) also `parentId` (the
main session) and `thread: { id, title, icon?, archived?, muted? }`. Show threads under their main
session, and hide archived ones from the list. `removedSessionIds` lists sessions and threads
deleted on the desktop: drop them and their messages. It comes live and again in a catch-up sync
from a cursor, so a phone that was away hears of it too. A full sync (`cursor: null`) brings every
session, so a phone may drop the ones it did not bring. A thread's standing note and function list stay on the desktop.

A message in `sync.batch` has the visible fields of the desktop's `ChatMessage`: `id`, `sessionId`,
`role`, `content`, `createdAt`, `kind?`, `origin?`, `turnId?`, `via?`, `sentVia?`,
`error?: { message }`, `buttons?: [{ id, label }]` (up to 8), `truncated?`, and `clientMessageId?` (on a user message that came from a phone's `send`: the id that phone chose, so it can swap its pending copy for the real one).

### Events

The `data` of an event is checked against `schema/events.json`, by event name.

| `name` | `data` |
|---|---|
| `button` | `{ messageId, buttonId }`: a tap on a button under a message card. |
| `notify-action` | `{ notificationId, actionId }`: a tap on a notification action. |
| `safe-stop` | `{ source: "app" \| "notification" \| "tile" }`: the Stop button. |
| `presence` | `{ foreground, chatVisible, screenOn, battery?, driving?, drivingSource?, onCall?, headphones?, nowPlaying? }`: a change that must arrive even late. |
| `todo-action` | `{ characterRef, id, action: "done" \| "snooze" \| "decline" \| "open" }`: the user acted on a to-do item (`sdk.todo`). |
| `geofence` | `{ id, transition: "enter" \| "exit" \| "dwell", at }`: the phone crossed a geofence (M2). `id` is `<characterRef>:<id>`. `at` is when the OS saw it, also the frame's `at`. Never any coordinates. |
| `calendar-edit` | `{ characterRef, kind: "block" \| "override", id?, change }`: an edit on the Calendar screen (see `calendar` below). |
| `calendar-answer` | `{ characterRef, eventId, answerId }`: a tap on one of an event's answers. |
| `audio-track` | `{ playId, index }`: a track of an `audio.play` or `audio.playlist` call started (0 is the first). |
| `audio-ended` | `{ playId, reason }`: that call is over. `reason` is `ended`, `stopped`, `timeout`, `error` or `headphones`. |
| `toy-connected` | `{ id, label, features, battery? }`: a toy paired on the phone is connected and the desktop may use it. Also sent for each connected toy when the phone comes online. `label` is the toy's name (a Dart event class cannot have a `name` field). |
| `toy-disconnected` | `{ id, label, reason }`: such a toy went away; whatever it played stopped. `reason` is `lost`, `forgotten`, `bluetooth-off` or `switched-off`. |
| `lock-changed` | `{ characterRef, sessionId, change, reason?, deltaMs?, endsAt?, todoId? }`: something changed in a lock session (see `lock` below). `characterRef` is the keyholder. |
| `lock-request` | `{ characterRef, sessionId, kind: "hygiene" \| "release", note? }`: the wearer asks the keyholder for a hygiene opening or to be released. |
| `lock-proposal` | `{ characterRef, proposalId, answer: "accepted" \| "declined" }`: the wearer answered a `lock.propose`. |
| `phone-notification` | `{ id?, packageName, app?, title?, text?, subText?, category?, postedAt }`: another app posted a notification on the phone (opt-in; `postedAt` is ms since epoch). |
| `phone-notification-removed` | `{ id, packageName, app?, title?, text?, category?, reason, postedAt?, removedAt }`: a notification disappeared from the phone (`reason`: `click`, `dismissed`, `app-cancel`, `timeout`, `other`). |

The `presence` frame is the live state, and the latest one wins. The `presence` event is for a
change that happened offline and must still be delivered.

### Push tokens

`hello.push` is the phone's push token. The desktop sends a content-free push to it only while
the phone is not connected (design §4).

- `kind: "apns"`: `token` is the APNs device token in hex. `sandbox: true` means the token is for
  the APNs sandbox (a development-signed build).
- `kind: "fcm"`: `token` is the FCM registration token. `sandbox` is not used.
- A `hello` without `push` means the phone has no token now. The desktop forgets the old one.

### Phone sensors in `presence`

| Field | Meaning |
|---|---|
| `driving` | In a car, on a bus or on a bike. |
| `drivingSource` | `activity` (activity recognition) or `speed` (from location). Sent with `driving`. |
| `onCall` | On a phone or VoIP call (the audio mode). |
| `headphones` | Audio goes to wired, USB or Bluetooth headphones. |
| `nowPlaying` | `{ title, artist?, album?, app?, status: "playing" \| "paused", positionMs?, durationMs? }`: what another app on the phone is playing (opt-in; absent when nothing plays or stopped). |

- Each is optional. **Absent means unknown** (or nothing playing for `nowPlaying`); `null` is not allowed. Older phones simply leave them out.
- The phone sends them only on change, debounced (2 s).
- A phone whose `driving` goes from `true` to `false` or absent ends the drive. The desktop raises
  `phone-driving-started` / `phone-driving-ended` `{ device, source }`.
- When a phone starts playing a new track (`nowPlaying.status === "playing"`), the desktop raises
  `song-changed` `{ ...nowPlaying, device }`.

### Driving guard

While a phone reports `driving: true`, these abilities are refused (`DRIVING_BLOCKED_ABILITIES`, and
`drivingBlockedAbilities` in the app): `audio`, `capture`, `overlay`, `record`, `toys`, `vibrate`. Methods that
stop something or only read it stay allowed (`DRIVING_ALLOWED_METHODS`): `cancel`, `hide`, `list`,
`restore`, `status`, `stop`.

- The desktop refuses the call without sending it.
- The phone refuses it too, whatever the desktop sends.
- Both answer `PERMISSION_DENIED` with `details: { reason: "driving" }`.

### Rules the schema does not check

- `result`: `value` goes with `ok: true`, `error` with `ok: false`.
- `call` is never queued. A call to an offline phone fails on the desktop with
  `CAPABILITY_FAILED` and `details.reason: "device-offline"`.
- The desktop drops a second `send` or `send.media` with the same `clientMessageId`.
- `send.media` with `kind: "photo"` must carry `capture`.
- `hello.protocol` and `welcome.protocol` must match `PROTOCOL_VERSION`. Otherwise close with 4003.
- A frame from the wrong direction is a protocol error.

## Frame lifecycle: seq, ack, replay, dedupe

The Dart side must follow these rules exactly. `src/outbox.ts` is the reference implementation.

1. **Seq.** Each side numbers every frame it sends: 1, 2, 3, … The counter keeps going across
   reconnects and restarts, so it is stored. It restarts only when a device is paired again.
2. **Reliable frames.** `send`, `send.media` and `event` are reliable (`FRAME_INFO[t].reliable`). The sender keeps
   each one in its outbox until the peer acks a `seq` at or above it.
3. **Other frames** are sent once and forgotten. They are not acked, replayed or deduplicated.
4. **Ack.** Each side tracks the highest `seq` of a reliable frame it has received. It sends that
   number as `ack` on its next frame. When nothing else goes out within 250 ms, it sends an `ack`
   frame.
5. **Receiving an ack** removes every outbox entry with `seq` at or below it.
6. **Reconnect.** The phone sends `hello` (carrying `ack`), and the desktop answers `welcome`
   (carrying `ack`). Then each side resends its unacked reliable frames, in order, with their
   **original** `seq` and a fresh `ack`.
7. **Dedupe by seq.** A reliable frame whose `seq` is at or below the highest reliable `seq` received
   is a repeat. It is acked, but not delivered. Only reliable frames count here. This is why a
   replayed frame with a lower `seq` than the new `hello` is still delivered.
8. **Dedupe by event id.** An `event` whose `id` was seen before is not delivered either. Remember at
   least the last 4096 ids. This covers a phone that lost its outbox state and re-sent an event
   under a new `seq`.
9. **Persistence.** Store the next `seq`, the highest reliable `seq` received, the unacked frames
   and the recent event ids together, and update them before you send.

The WebSocket keeps frames in order. So a gap in reliable `seq` numbers is normal: ephemeral frames
sit in between.

## Size limits

| Limit | Value |
|---|---|
| Noise message (handshake or transport) | 65535 bytes |
| Frame (plaintext of one transport message) | 65519 bytes (`MAX_FRAME_BYTES`) |
| `send.text` | 32000 characters **and** 60000 UTF-8 bytes (the frame around it must fit `MAX_FRAME_BYTES`; the desktop drops a `send` whose frame does not decode) |
| `stream.delta.delta` | 16384 characters |
| Buttons per message | 8 |
| Blob chunk | 32768 raw bytes (43692 base64 characters) |
| Blob | 64 MiB |
| Upload chunk | 32768 raw bytes (43692 base64 characters) |
| Upload | 64 MiB |
| Upload chunks in flight | 8 (`UPLOAD_WINDOW`) |

String lengths count UTF-16 code units, as in JavaScript and Dart.

- **Big syncs.** The desktop splits `sync.batch` so each frame fits, and sets `more: true` until the
  last one.
- **Big messages.** A message too long for one frame is cut, with `truncated: true`.
- **Cursors.** An unasked `sync.batch` (`requestId: null`, a live update) repeats the cursor of the
  last page the phone requested, so keeping the cursor of whichever batch arrived last is always
  safe. Applying messages is idempotent by `id`, so a re-sync from an older cursor only repeats what
  the phone already has.

### Blobs

Avatars, offered files (audio) and later photos are fetched in chunks:

1. The phone sends `blob.request { id, offset? }`.
2. The desktop answers with `blob.chunk` frames in order. Each has the byte `offset`, the `total`
   size, and up to 32768 bytes as standard base64. The final one has `last: true`.
3. After a reconnect, the phone asks again from the bytes it already has (`offset`).
4. On failure, the desktop sends one chunk with `error`, empty `data` and `last: true`.

Without `stream`, a phone gets whole blobs of at most 64 MiB. A **ranged read** (how the phone plays
a widget page video of any size) adds `stream` (1 to 64 of `A-Z a-z 0-9 _ -`, picked by the phone)
and `end`: the server sends only the bytes [`offset`, `end`), clamped to the blob, read from disk for
a pack or home file. Each chunk carries the same `stream`; the range's last one has `last: true`;
`total` is still the whole blob's size. Chunks with a `stream` never go into the blob cache.

Blob ids: `avatar:<characterRef>` for the default avatars in `welcome`, and `offer:<uuid>` for a file
the desktop offered for one call (`CompanionGateway.offerBlob`). An offer works for one device and
until it expires or the call ends; after that it is `NOT_FOUND`. An `offer:` id never names a path.
### Uploads

Files go from the phone to the desktop in chunks: voice messages, chat photos and trusted captures.
The phone picks the upload `id` (8 to 64 of `A-Z a-z 0-9 _ -`, e.g. a UUID).

1. The phone sends `upload.start { id, mime, size, sha256, purpose }`. `sha256` is the whole file's,
   in lowercase hex. `purpose` is `capture`, `photo` or `voice`.
2. The desktop answers `upload.ack { id, offset, complete }`. `offset` is how many bytes it already
   holds: 0 for a new upload, more when it resumes one. `complete: true` means it already has it all.
3. The phone sends `upload.chunk { id, offset, data }` from that offset, up to 32768 bytes each as
   standard base64. It may send up to 8 chunks ahead of the last ack.
4. The desktop acks every chunk with the new `offset`. A chunk at any other offset is ignored, and
   the ack says where to go on from. The phone rewinds to that offset.
5. After the last chunk the phone sends `upload.done { id }`. The desktop checks the size and the
   hash, then answers `upload.ack` with `complete: true`. If bytes are missing, the ack has
   `complete: false` and the offset to go on from.
6. On a wrong hash, a size or type the purpose does not allow, or an unknown id, the desktop sends
   `upload.error { id, error }` and forgets the upload. `error.details.reason` is `hash-mismatch`,
   `too-large`, `bad-type`, `too-many-bytes` or `unknown-upload`. Start again with `upload.start`.

**Resuming.** After a reconnect (or a desktop restart) the phone sends the same `upload.start`
again. The desktop answers with the bytes it has. A different `size`, `sha256`, `mime` or `purpose`
under the same id starts the upload over.

**Types per purpose.**

| `purpose` | `mime` |
|---|---|
| `capture` | `image/jpeg`, `image/png`, `image/heic`, `image/webp`, `video/mp4`, `video/quicktime`, `video/webm` |
| `photo` | `image/jpeg`, `image/png`, `image/heic`, `image/webp` |
| `voice` | `audio/mp4` (AAC in .m4a), `audio/aac`, `audio/mpeg`, `audio/ogg`, `audio/opus`, `audio/wav`, `audio/webm` |

A `record.take` result uploads its clip with `purpose: "voice"` too.

A finished upload waits on the desktop until a `send.media` or a capture result uses it. Unused and
unfinished uploads are deleted after 24 hours. A device holds at most 8; a ninth drops the oldest.

### Voice messages and photos: `send.media`

The phone uploads the file first and waits for `upload.ack` with `complete: true`. Then it sends
`send.media` (reliable, like `send`):

- `kind: "voice"`: `upload` is a `voice` upload; `durationMs` is the clip's length.
- `kind: "photo"`: `upload` is a `photo` upload taken with the app's own camera, and `capture` is its
  signed proof (see below). `caption` is optional text.

The server saves the file under `companion/` in the character's home and puts a user message in
the chat:

- voice: `[voice: companion/<file>]`, then the transcript on the next line (the server's speech
  engine), or `(not transcribed)`;
- photo: `[photo: companion/<file>]`, then the caption if there is one.

The phone shows its own pending copy until a sync brings the message back with its `clientMessageId`.
A photo whose proof does not check out, or a `send.media` whose upload is missing, is dropped.

### Trusted captures

A trusted capture is a photo or clip taken by the app's own camera screen, never imported. The
phone signs it so the desktop knows which phone made these bytes, and when.

**The signing key.** The static key is X25519, which cannot sign. So the phone also makes an
**Ed25519** key pair once, keeps the private half next to the static key, and sends the public half
in every `hello` as `signingKey` (32 bytes, base64url). The desktop keeps the first `signingKey` a
device sends and ignores a different one later; pairing again resets it. The `hello` arrives inside
the Noise channel, so the key is bound to the paired static key.

Why not an HMAC under the Noise session? That would prove something only to the desktop, only
during that connection, and the desktop could make the same MAC itself. A signature can be checked
again later (`sdk.vision.meta()` does it) and only the phone can make it.

**The proof** (`CaptureProof`): `{ sha256, takenAt, deviceId, location?, signature }`.

- `sha256`: the file's, lowercase hex. It must equal the upload's `sha256`.
- `takenAt`: when the shutter fired, in ms since the epoch.
- `deviceId`: the `hello.deviceId`.
- `location`: `{ lat, lon, accuracy? }`, only when the user allows it. Round `lat` and `lon` to 5
  decimals and `accuracy` to whole metres **before** signing.
- `signature`: Ed25519 over the message below, base64url (64 bytes).

The signed message is UTF-8 text, five lines joined with `\n` (no newline at the end):

```
rpchat-capture/1
<sha256>
<takenAt>
<deviceId>
<round(lat * 100000)>,<round(lon * 100000)>,<accuracy or nothing>
```

Without a location the last line is `-`. Example: `5252001,-1340495,12`, or `-1,17999999,` with no
accuracy. `fixtures/capture.json` has signed examples; both sides must reproduce them.

The desktop accepts a capture only when all of this holds: the proof fits the schema, `sha256`
matches the finished upload, `deviceId` is the connection's `hello.deviceId`, and the signature
verifies with the pinned `signingKey`. For `capture.take` it also checks that `takenAt` is within 2
minutes of the call.

## Abilities

A `call` names an `ability` and a `method`. The phone lists the abilities the user switched on in
`hello.abilities`. A call to an ability that is not listed fails on the desktop with
`PERMISSION_DENIED`, and is never sent.

### `notifications.show`

Shows a notification for a character. The desktop sends it for `sdk.ui.notify(..., { device: "phone" })`.

`args`:

| Field | Type | Meaning |
|---|---|---|
| `id` | string (UUID) | The notification id. A tap on an action comes back with it. |
| `title` | string, 1–100 chars | Usually the character's name. |
| `body` | string, 0–300 chars | The text. May be empty. |
| `characterRef` | string | `<packId>/<characterId>`. The phone uses the character's default avatar (the `avatar` blob from `welcome`) as the icon. |
| `actions` | `[{ id, label }]`, 1–3, optional | Buttons. `id` matches `^[A-Za-z0-9_.:-]{1,48}$` (never `default`); `label` is at most 32 chars. |

- Mark it sensitive, so the phone's own lock screen setting decides what is shown (design §6.4).
  Do not hide or change the text.
- Answer with `result` `{ ok: true, value: { shown: true } }` once it is shown. Any `value` is accepted.
- Refuse with `result` `{ ok: false, error }`, e.g. `PERMISSION_DENIED` when notifications are off
  in the OS, or `CAPABILITY_FAILED` with `details.reason`.
- A tap on an action sends the reliable `event` `notify-action`
  `{ notificationId: <id>, actionId: <action id> }`. A tap on the notification itself opens the app;
  it sends no event.
- The desktop waits 15 s for the `result` (`call.timeoutMs`), then fails the call with
  `SANDBOX_TIMEOUT`.

### `phone-notifications.list`

Reads the active notifications currently shown on the phone (from other apps; excludes rpchat's own
notifications, ongoing/foreground-service notifications and group summaries), for
`sdk.phone.notifications()`. Offer `phone-notifications` in `hello.abilities` only while the user
switched "Forward phone notifications" on and Android notification access is granted.

- `args`: `{ characterRef? }`.
- Answer with `result` `{ ok: true, value: { notifications: [{ id?, packageName, app?, title?, text?, subText?, category?, postedAt }] } }` (newest first, at most 50).
- Refuse with `PERMISSION_DENIED` when the switch is off or notification access is not granted.

### `todo.*` (`sdk.todo`)

The characters' to-do lists. The desktop owns them; the phone keeps a copy of the open items.

| Method | `args` | What the phone does |
|---|---|---|
| `retain` | `{ characterRefs: string[] }` | Drops every list not named. Sent first on each connection. |
| `sync` | `{ characterRef, items }` | Replaces that character's list. |
| `upsert` | `{ characterRef, items }` | Adds or replaces these items (the rest of a list too big for one frame). |
| `remove` | `{ characterRef, ids: string[] }` | Drops these items. |

An item: `{ id, title, discreetTitle?, notes?, due?, steps?: [{ id, title, sets?, reps?, restSec? }],
proof: "none" | "webcam" | "photo", locked, snooze?: { maxTimes, minutes }, snoozedTimes, snoozedUntil? }`.
Times are ISO 8601. Answer `{ ok: true, value: { ok: true } }`, or `INVALID_ARGUMENT` for bad args.

- Show `discreetTitle` wherever it is set, reminders included.
- The user's actions go back as the reliable `event` `todo-action` `{ characterRef, id, action }`.
  The phone may apply them to its copy at once; the desktop sends the list again after each change,
  and also when it refuses an action (the item is gone, no snoozes left).
- A `webcam` item needs the desktop webcam: do not tick it on the phone.
### `capture.take` (M2)

A trusted photo or clip, for `sdk.phone.capture(...)`. Offer `capture` in `hello.abilities` only
when the app has camera permission and the user allows it.

`args`:

| Field | Type | Meaning |
|---|---|---|
| `kind` | `"photo"` \| `"video"` | What to take. |
| `seconds` | integer 1–60, video only | The clip's length. |
| `facing` | `"front"` \| `"back"`, optional | Which camera to start with. |
| `overlay` | string, at most 120 chars, optional | Text to show over the viewfinder. Not burned into the file. |
| `characterRef` | string | Who asks (`<packId>/<characterId>`), for the screen's title and the notification. |

- Open the app's own camera screen. There is no gallery and no import. When the app is in the
  background, post a notification for the character's chat and open the camera once the user
  brings the app to the front.
- Show `overlay` in the viewfinder. The user takes the shot, sees it, and confirms or retakes.
- A cancel (or leaving the screen) answers `result` `{ ok: false, error: { code: "CAPABILITY_FAILED", details: { reason: "cancelled" } } }`.
- On confirm: hash the file, sign the proof, upload it with `purpose: "capture"`, wait for
  `complete: true`, then answer `{ ok: true, value: { upload, proof, durationMs? } }`.
- The desktop waits up to 5 minutes (`call.timeoutMs`), then fails the call with `SANDBOX_TIMEOUT`.
- A dropped connection fails the call on the desktop (`device-offline`). The pack asks again.

### `record.take`

A voice recording the user makes for a character, for `sdk.voice.ask`. Offer `record` in
`hello.abilities` only while the user's "Voice requests" switch (`voiceRequests`) allows it.

`args`:

| Field | Type | Meaning |
|---|---|---|
| `reason` | string, at most 200 chars | Why the character asks; shown on the screen. |
| `maxSeconds` | integer 1–120 | The longest the recording may be; the screen stops there. |
| `characterRef` | string | Who asks (`<packId>/<characterId>`), for the screen's title and the notification. |
| `waitMs` | integer, optional | How long the request stays open (until it expires on the server). |

- Ask for the microphone first. Refused: `CAPABILITY_FAILED` with `details.reason: "microphone"`.
- Open the app's own recording screen (a notification first when the app is in the background):
  Record, Stop (or the timer), then Send, Re-record or Cancel. AAC in .m4a, mono.
- A cancel (or leaving the screen, or Stop) answers `CAPABILITY_FAILED` with
  `details.reason: "cancelled"`. The switch off: `PERMISSION_DENIED`.
- On Send: hash the file, sign the same capture proof as a photo (`{ sha256, takenAt, deviceId,
  location? }`, `takenAt` when recording started), upload it with `purpose: "voice"`
  (`audio/mp4`), wait for `complete: true`, then answer `{ ok: true, value: { upload, proof, durationMs } }`.
- The server checks it exactly as a `capture.take` result and saves it under `companion/`. A
  dropped connection or a timeout leaves the request open; the server sends it again when the phone
  is back, until it expires.

### `location` (M2)

The phone's position, distances and geofences, for `sdk.location` (design §6.1, §6.3). The phone
offers `location` only while its Location switch is on and Android allows location.

Every fence id is `<characterRef>:<id>` (the protocol's `GeofenceId`). The desktop adds the prefix
and drops anything from another character. Coordinates of "home" and "here" never leave the phone.

| `method` | `args` | `value` |
|---|---|---|
| `current` | `{ round }`: decimals, 0–5 (3 ≈ 100 m) | `{ lat, lon, accuracyM, at }`. Rounded on the phone. `accuracyM` is never finer than the rounding. `at` is the fix time (ms). |
| `distanceFrom` | `{ from: "home" }`, `{ from: "here", characterRef }` or `{ from: "fence", id }` | `{ km }`, to 0.1, worked out on the phone. "here" is the centre of that character's newest "here" fence. |
| `geofenceAdd` | `{ id, characterRef, center: "home" \| "here" \| { lat, lon }, radiusM, on: [...], dwellMs?, expiresAt? }` | `{ fence, evicted: [ids] }`. Adding an existing id replaces it. |
| `geofenceRemove` | `{ id }` | `{ removed }` |
| `geofenceList` | `{ characterRef }` | `{ fences: [fence] }`, that character's only. |

A `fence` is `{ id, center: "home" | "here" | { lat, lon }, radiusM, on, dwellMs | null, expiresAt | null, addedAt }`
(times in ms).

- `radiusM` is 150 to 100000. `dwellMs` (default 300000) applies when `on` has `dwell`. `expiresAt`
  is epoch ms in the future.
- The phone keeps at most 90 fences across all characters, and drops the oldest first. Expired fences
  go on their own.
- The OS watches the fences (Android Geofencing API). A crossing raises the reliable `geofence` event.
  The event id is fixed per crossing, so a crossing read twice after a crash is dropped by the
  desktop (rule 8).
- Errors: `PERMISSION_DENIED` when location is off on the phone, or `details.reason: "permission"`
  (no Android permission) or `"background-location"` (fences need "Allow all the time").
  `CAPABILITY_FAILED` with `details.reason`: `"no-home"`, `"no-here"`, `"location-off"`, `"timeout"`,
  `"too-many"`. `NOT_FOUND` for an unknown fence in `distanceFrom`. `INVALID_ARGUMENT` for bad args.
- The desktop waits 30 s (`call.timeoutMs`): a fresh fix can take a while.
### `calendar`

Keeps the phone's Calendar screen up to date: each character's own events and the week grid the
pack set with `sdk.calendar.setWeek`. The desktop calls it on every phone that offers it.

| Method | `args` | Meaning |
|---|---|---|
| `prune` | `{ keep: [characterRef] }` | Sent first when the phone connects. Drop every calendar not listed. |
| `sync` | `{ characterRef, name, week, events }` | The full state of one character. Replaces what the phone had, and clears its pending edits. `week` may be null. |
| `upsert` | `{ characterRef, name, events }` | Add or replace these events. Also follows a `sync` whose events did not fit one frame. |
| `remove` | `{ characterRef, ids? }` | Remove these events. Without `ids`: drop the whole character. |

- An event: `{ id, title, discreetTitle?, start, end?, allDay, description?, answers?: [{ id, label }], device }`.
  Timed events use ISO date-times, all-day ones `YYYY-MM-DD` (`end` is the day after the last).
  `device: true` means the character asked for a copy in this phone's own calendar.
- `week`: `{ blocks, overrides, situations }`.
  - A block: `{ id, day, start, end, situation, label, color? }`. `day` 0 is Sunday; `start`
    and `end` are local `HH:MM`, and `24:00` ends the day.
  - An override: `{ id, from, until, situation, note?, label?, color? }`, with ISO date-times.
  - A situation: `{ id, label, color? }`. These are what the phone offers for a new override.
  - Colours are `#rrggbb`.
- Hidden events never reach the phone. The phone gets events from 7 days back to 90 days ahead.
- Answer `{ ok: true }` with any value. Bad args: `INVALID_ARGUMENT`. Switched off: `PERMISSION_DENIED`.
- Edits go back as the reliable `calendar-edit` event. `change` holds `{ day, start, end }` (a block
  moved or resized) or `{ from, until, situation, note }` (an override), or `{ remove: true }`. An
  override without an `id` is a new one. The pack applies it and sends `sync` again.
- A tap on an answer sends `calendar-answer`.

### `health.read`

Steps, workouts and sleep from Health Connect. The desktop sends it for `sdk.phone.health(...)`. The
phone offers `health` only when the user switched it on and Health Connect granted access to steps
and workouts. Sleep has its own grant: without it a read that asks for `sleep` is refused with
`PERMISSION_DENIED` (access given before sleep existed is asked again in Settings).

`args`:

| Field | Type | Meaning |
|---|---|---|
| `since` | ISO time | Where to start. The phone moves it up to 30 days back. |
| `kinds` | `["steps" \| "workouts" \| "sleep"]`, optional | Default: all three. The server always names them (steps and workouts unless the pack asks for sleep). |

`value`:

```json
{ "since": "2026-12-05T06:00:00.000Z",
  "steps": { "total": 3000, "days": [{ "date": "2026-12-05", "steps": 1800 }, { "date": "2026-12-06", "steps": 1200 }] },
  "workouts": [{ "type": "running", "start": "…", "end": "…", "durationMin": 30, "energyKcal": 302, "distanceKm": 5.01 }] }
```

- `days` are the phone's local days, oldest first. The first and last are partial.
- `workouts` are oldest first, at most 100. `type` is Health Connect's exercise type in lower case.
- `sleep` is `[{ start, end, durationMin }]`: Health Connect sleep sessions that start in the window,
  oldest first, at most 100, without stages. `start` and `end` are rounded to 5 minutes.
- The desktop waits 30 s.

### `widget.set` / `widget.clear`

The home-screen widget (`sdk.phone.widget`). One entry per character; the widget shows the newest
that has not expired. Offered while the user's "Home screen widget" switch is on (the default).

- `set` `args`: `{ characterRef, widgetId, title? (≤ 60), line? (≤ 200), blob?, tap?: { buttonId },
  until? (ms since the epoch), discreet?: { title?, line? } }`; at least a title, a line or a blob.
  `blob` is a one-use blob id for the picture. `value`: `{ placed, shown }` (a widget is on the home
  screen; this character's entry is the one it shows).
- `clear` `args`: `{ characterRef }`; `value`: `{ cleared }`.
- A tap on an entry with `tap` sends the reliable `notify-action` `{ notificationId: widgetId,
  actionId: buttonId }`; the server turns it into `message-button` for that character. Without
  `tap`, a tap opens the app.
- The user's "Neutral widget" setting draws a neutral card (no picture, the `discreet` words or the
  app's name). Stop clears every entry.

### `media-control.control` / `media-control.open`

The music player on the phone (`sdk.media.control` / `sdk.media.openUri` with a phone device). Off
until the user switches on "Control music players".

- `control` `args`: `{ characterRef, action: "play" | "pause" | "toggle" | "next" | "previous" |
  "volume", value? (0..1, volume only), settleMs? }`. The phone drives the media session that plays
  (Android shows them only with notification access), waits `settleMs` (default 300) and answers
  `{ nowPlaying: { title, artist?, album?, app?, status, durationMs? } | null }`. No session:
  `NOT_FOUND`; no notification access: `PERMISSION_DENIED`, `reason: "notification-access"`.
- `open` `args`: `{ characterRef, uri }`, a `spotify:` URI or an https link to a known music
  service (the same allowlist as the server). `value`: `{ opened: true }`. Refused while driving,
  and with `CAPABILITY_FAILED` `reason: "no-app"` or `"background"` (Android does not let the app
  start another app from the background unless it may draw over other apps).
- Both are refused during a call (`reason: "on-call"`); the server does not send them then.

### Acting on the phone

Each of these abilities has its own switch on the phone, off by default. While the phone thinks the
user is driving it refuses every one of them with `PERMISSION_DENIED`, `details.reason: "driving"`.
Other refusals carry `details.reason` too: `ability-off`, `on-call`, `policy-access`,
`overlay-permission`, `exact-alarms`, `lock-screen-off`.

| Call | `args` | `value` |
|---|---|---|
| `vibrate.play` | `steps: [{ strength 0..1, durationMs }]` (1–100), `repeat?: true \| n` | `{ durationMs, clamped, amplitude, maxMs }` |
| `vibrate.stop` | — | `{ stopped }` |
| `alarm.set` | `at` (ms since the epoch, at most 7 days ahead), `label` (≤ 40 chars) | `{ id, at }` |
| `alarm.cancel` | `id` | `{ cancelled }` |
| `focus.set` | `on`, `untilMs?` (60 000 – 43 200 000, default 3 600 000) | `{ on, until? }` |
| `wallpaper.set` | `blob` (`asset:<uuid>`), `screen: "home" \| "lock" \| "both"` | `{ screen, saved?: { home?, lock? } }` |
| `wallpaper.restore` | — | `{ restored: { home?: "saved" \| "default", lock?: … } }` |
| `overlay.show` | `blob` or `text` (≤ 200 chars), `durationMs?` (≤ 5000), `opacity?` (≤ 0.8) | `{ durationMs, clamped, opacity }` |
| `overlay.hide` | — | `{ hidden: true }` |

- **Pack images** (`wallpaper.set`, `overlay.show`) come as a blob id the desktop made for this call:
  `asset:<uuid>`. The phone fetches it with `blob.request`. The desktop serves it only to the device it
  was made for, for 5 minutes. Any other id gets `NOT_FOUND`. These calls have `timeoutMs: 60000`.
- **Stop** on the phone (and panic hide) also undoes these locally: vibration off, overlay down, its
  Do Not Disturb ended, wallpapers restored, a ringing alarm silenced.

### `audio.play`, `audio.playlist`, `audio.stop`, `audio.status`

Pack audio and the character's voice (`sdk.media.playAudio` / `playPlaylist` and `sdk.voice.speak`
with `{ device: "phone" }`).

A track is `{ blob, sha256, size, mime? }`: an `offer:` blob id, the file's SHA-256 (64 lowercase hex
digits) and size, and its MIME type. The phone keeps files by hash: it fetches the blob only when it
does not have that hash, and refuses data whose hash does not match.

| Method | `args` | `value` |
|---|---|---|
| `play` | `playId`, `track`, `volume?` (0..1), `loop?`, `fadeInMs?`, `fadeOutMs?` (0..30000), `durationMs?` | `{ playing: true, playId, volume, route: "headphones" \| "speaker" }` |
| `playlist` | `playId`, `tracks` (1..200), `volume?`, `loop?`, `crossfadeMs?` (0..12000) | the same |
| `stop` | `playId?` (none: everything) | `{ stopped: <count> }` |
| `status` | `{}` | `{ plays: [{ playId, index, count }], headphones, ringer, speakerAllowed, volumeCap, driving }` |

- `play` and `playlist` answer once the first track plays, so the desktop waits up to 90 s (the
  download). Later playlist tracks download while earlier ones play.
- `volume` is capped by the user's setting; `value.volume` is what it plays at.
- `fadeOutMs` fades over the end of `durationMs` when set, else of the file. `durationMs` ends the
  play with `reason: "timeout"`.
- Refusals: `PERMISSION_DENIED` when switched off, or while driving (`details.reason: "driving"`);
  `CAPABILITY_FAILED` with `details.reason` `"headphones"` (no headphones, speaker not allowed),
  `"silent"` (silent or vibrate mode without headphones), `"busy"` (4 plays already),
  `"fetch-failed"`, `"hash-mismatch"` or `"player"`.
- The phone sends `audio-track` for each track that starts and `audio-ended` once at the end. Stop on
  the phone ends every play with `stopped`. Headphones going away end them with `headphones`, unless
  the user allows the speaker.

### `toys.list`, `toys.status`, `toys.vibrate`, `toys.pattern`, `toys.stop`

Toys paired with the phone over Bluetooth, driven by `sdk.toys.*({ device: "phone" })`. Offered in
`hello` only while the user lets the desktop use them (the app's Toys screen, off by default). The
desktop shows a phone toy as `phone:<id>`; the phone uses the bare `id` (`^[a-z0-9-]{1,32}$`, random,
kept with the pairing).

| Method | `args` | `value` |
|---|---|---|
| `list` | `{}` | `{ toys: [{ id, name, features, battery?, caps? }] }`: the connected toys |
| `status` | `{}` | `{ on, toys, playing, maxStrength, maxDurationMs }` (the phone's own caps) |
| `vibrate` | `strength` (0..1), `durationMs`, `caps?`, `toy?` | `{ id, toys: [{ id, name, caps? }], strength, durationMs, clamped }` |
| `pattern` | `steps: [{ strength, durationMs }]` (1–100), `repeat?: true \| n`, `caps?`, `toy?` | `{ id, toys, steps, plays, durationMs, clamped }` |
| `stop` | `toy?` (none: every toy) | `{ stopped: [{ id, name }] }` |

- `caps` is `{ maxStrength, maxDurationMs }` from the desktop's Settings → Toys, sent with every
  `vibrate` and `pattern`. The phone holds them to 0..1 and 1 s..1 h and plays under the stricter of
  them, its own caps and each toy's own caps, so a desktop that sends none, or higher ones, still
  cannot exceed the phone's.
- `caps` on a toy in an answer (apps with per-toy caps; older ones leave it out) is
  `{ maxStrength, maxDurationMs }`: the stricter of the phone's own caps and that toy's caps, set on
  the phone's Toys screen. In a `vibrate`/`pattern` answer it also takes in the call's `caps`. Toys
  with different caps in one call each play under their own; the answer gives the highest
  `strength`, the longest `durationMs`, the steps of the least capped toy and `clamped` if any toy
  was clamped, and a pattern stops on each toy at that toy's length.
- `toy` is a toy `id` or part of its name; none means every connected toy. No match is `NOT_FOUND`.
- Patterns run on the phone. They end at the duration cap, on `stop`, on the phone's Stop, when the
  user switches desktop control off, and **at once when the desktop link drops** (the dead-man stop).
  While anything plays the phone pings every 5 s and gives up after 5 s without an answer, so a
  silent drop is noticed within about 10 s, not 35.
- Refusals: `PERMISSION_DENIED` with `details.reason` `"ability-off"` or `"driving"` (`vibrate` and
  `pattern` only); `CAPABILITY_FAILED` with `"no-toy"` (nothing connected) or `"write-failed"`.
- The phone sends `toy-connected` / `toy-disconnected` only while it is online and the desktop may use
  the toys; when it comes online it sends `toy-connected` for each connected toy.

### `lock` (`sdk.lock`)

Keyholding: a timed session on a mechanical combination lock (a resettable combination padlock or
lockbox) that the wearer sets up in the app. Offered in `hello` only while the user's switch for it
is on. When a session starts the phone makes up a random combination; the wearer sets it on the
lock while the app shows it, then the app clears their memory of it (random numbers flashed on
screen and read aloud). The phone keeps the combination encrypted and shows it only when the
session is `unlockable`, for a hygiene opening, or on an emergency release; locking again after a
hygiene opening sets a new combination. The session runs on the phone, offline too.

Every call carries `characterRef`, the calling character (the desktop adds it). Times are ms since
the epoch.

| Method | `args` | `value` |
|---|---|---|
| `status` | `{ characterRef }` | `{ ready, lock?: { name, digits }, session: Session \| { id, mine: false, state } \| null, proposal?: { id, characterRef, mine } }` |
| `propose` | `characterRef`, `durationMs` or `minMs` + `maxMs` (a random length in between), `hidden?`, `requireKeyholder?`, `message?` (≤ 300) | `{ proposalId, state: "pending" }` |
| `addTime` | `characterRef`, `ms` (1 ms..365 days) | `Session & { clamped }` (never past `maxEndsAt`) |
| `removeTime` | `characterRef`, `ms` | `Session` (the end never before now) |
| `freeze`, `unfreeze` | `characterRef` | `Session` |
| `setHidden` | `characterRef`, `hidden` | `Session` (hides the time left from the wearer only) |
| `release` | `characterRef` | `Session` (`state: "unlockable"`) |
| `allowHygiene` | `characterRef`, `durationMs` (1 min..2 h), `withinMs?` (1 min..24 h, default 1 h) | `Session` (`hygieneAllowedUntil`) |
| `linkTask` | `characterRef`, `todoId`, `penaltyMs?`, `rewardMs?` | `Session`; ticking that to-do item done removes `rewardMs`, declining it adds `penaltyMs` |

- `Session` (the keyholder's view): `{ id, mine: true, keyholder, state, startedAt, endsAt,
  maxEndsAt, frozen, frozenAt?, hidden, requireKeyholder, hygiene?: { openedAt, relockBy },
  hygieneAllowedUntil?, tasks: [{ todoId, penaltyMs, rewardMs }], addedMs, removedMs }`. Other
  characters see `{ id, mine: false, state }`.
- `state`: `locked`; `hygiene` (opened for a while); `waiting` (time is up, `requireKeyholder`, waits
  for `release` or `maxEndsAt`); `unlockable` (the wearer may open it, which ends the session).
- `maxEndsAt` is the wearer's hard limit, set on the phone: nothing keeps the session past it. The
  emergency release on the phone always works and ends the session (`lock-changed` `ended`,
  `reason: "emergency"`).
- Refusals: `CAPABILITY_FAILED` with `details.reason` `"no-lock"`, `"no-session"` or `"busy"` (a session
  or a proposal is already there); `PERMISSION_DENIED` with `"not-keyholder"` or `"ability-off"`.
- Not covered by the driving guard.

### Events the desktop acts on

| `event` | What the desktop does |
|---|---|
| `button` | Raises `message-button` `{ characterRef, channel: <device name>, kind: "companion", id: buttonId, label, messageId, threadId }` for the message's character. `label` comes from the message's own buttons; a tap on a button the message does not have is dropped. `threadId` is the message's thread (null: the main conversation). |
| `notify-action` | Raises `notify-action` `{ characterRef, id: actionId, label, notificationId, by: "phone", device }`. Unknown notification ids are dropped. |
| `safe-stop` | Stops every toy and all media, hushes every character for 15 minutes, and raises `safe-stop` `{ by: "phone", at, source, device }` for every character. |
| `presence` | Updates the device's presence, unless a newer one already arrived. A change in `driving` raises `phone-driving-started` / `phone-driving-ended`. |
| `todo-action` | Applies the action to the character's to-do list as the user on the phone and raises `todo-done` / `todo-snoozed` / `todo-declined` / `todo-opened` `{ characterRef, id, by: "phone", device, … }`. A refused action is dropped and the list is sent again. |
| `geofence` | Raises `geofence` `{ characterRef, id, transition, at, device }` for that character only, with the prefix taken off `id`. A crossing for a character that is gone is dropped. |
| `calendar-edit` | Raises `calendar-edit` `{ characterRef, kind, id?, change, by: "phone", device }` for that character. Unknown characters are dropped. |
| `calendar-answer` | Raises `calendar-answer` `{ characterRef, eventId, id: answerId, label, title, by: "phone", device }`. Unknown events, hidden events and unknown answers are dropped. |
| `audio-track`, `audio-ended` | Passed to `onPhoneEvent` listeners: `phone-audio.ts` raises `media-track`, `media-closed` and `media-playlist-ended` with `device`. Events for a play the desktop no longer knows are dropped. |
| `toy-connected`, `toy-disconnected` | Passed to `onPhoneEvent` listeners: `capabilities/toys.ts` raises host `toy-connected` `{ server: <device name>, devices: [{ id: "phone:<id>", name, features, transport: "phone", device }], transport: "phone", device }` and `toy-disconnected` `{ reason, transport: "phone", device, devices }`. Events older than 2 minutes (queued offline) are dropped. When the phone drops off, the desktop raises one `toy-disconnected` with `reason: "phone-offline"` for the toys it last reported. |
| `lock-changed`, `lock-request`, `lock-proposal` | Raise host events of the same names for the keyholder character only (`data.characterRef` scopes them), with `device` added and `endsAt` as ISO. Unknown characters are dropped. |

`send` raises `message-received` `{ characterRef, channel: <device name>, kind: "companion", text, photos: [] }`
and goes into the chat with `via: { kind: "companion", channel: <device name> }`.

`send.media` raises `message-received` too: a voice message with `photos: []` and
`voice: { path, mime, bytes, durationMs?, transcript? }`; a photo with
`photos: [{ path, mime, bytes, asFile: true, caption?, capture: { takenAt, location?, device, verified: true } }]`.
`via` carries `voice: <path>` or `photos: [<path>]`.

## Error codes

`result.error.code` and `blob.chunk.error.code` use the desktop's error codes:

| Code | When |
|---|---|
| `PERMISSION_DENIED` | The ability is switched off on the phone, or refused while driving (`details.reason: "driving"`). |
| `CAPABILITY_UNKNOWN` | The phone has no such ability or method. |
| `PERMISSION_DENIED` (refusal) | The phone refused it, e.g. while driving: `details.reason: "driving"`. |
| `CAPABILITY_FAILED` | The ability failed (e.g. the image did not arrive: `details.reason: "blob"`). |
| `INVALID_ARGUMENT` | The arguments do not fit the method. |
| `NOT_FOUND` | No such blob, session or notification. |
| `SANDBOX_TIMEOUT` | The call ran past `timeoutMs`. |
| `INTERNAL` | Anything else. |

Codes match `^[A-Z][A-Z0-9_]{0,63}$`. New codes may be added without a protocol version change.

## Regenerating

After changing `schema/*.json`:

```sh
pnpm --filter @rp/companion-protocol generate
```

CI runs `check:generated`, which fails when the generated files are stale.

The generator only accepts a small subset of JSON Schema. It refuses anything else, so the
TypeScript validator and the Dart checks always agree. Enums must be named definitions in
`defs.json`, and objects must set `additionalProperties: false`.

After changing the Noise or pairing code, or the fixed keys in `test/fixtures.test.ts`:

```sh
RP_UPDATE_FIXTURES=1 pnpm --filter @rp/companion-protocol test
```

Then run the Dart tests too.

## Fixtures

| Path | Contents |
|---|---|
| `fixtures/frames/<t>.json` | `{ type, valid: [frame…], invalid: [{ why, frame }…] }` for every frame type. |
| `fixtures/noise/handshake.json` | Handshake transcripts from fixed keys: `pairing` and `reconnect`. Keys, both messages, the handshake hash, and transport ciphertexts of real frames in both directions. |
| `fixtures/pairing.json` | A code, both static keys, the MAC, the proof, the message 1 payload, a wrong code, and a QR payload with its text. |
| `fixtures/capture.json` | An Ed25519 seed and public key, and capture proofs with their exact signed messages. |

Both sides must:

- accept and round-trip every valid frame, and reject every invalid one;
- reproduce every handshake byte, from either side;
- compute the same MAC and QR text;
- make the same capture messages and signatures, and verify the other side's.

## Tests

```sh
pnpm --filter @rp/companion-protocol test        # TypeScript
cd packages/companion-protocol/dart && dart test  # Dart
```
