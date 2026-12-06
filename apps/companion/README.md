# Companion (phone app)

The rpchat phone companion for Android, written in Flutter. It pairs with the desktop app and
shows the same chats. Design: `docs/spec/companion.md`. Wire protocol:
`packages/companion-protocol/README.md`.

Milestone M1: pairing, chats (sync, send, streaming), notifications, Stop, and the background
connection.

## Pairing

1. On the desktop, open **Settings → Companion → Pair a phone**. It shows a QR code.
2. On the phone, open Companion and tap **Scan the code**.
3. Confirm the pairing on the desktop.

The phone and the desktop must reach each other: the same Tailscale tailnet, or a tunnel to the
desktop. The QR code lists the addresses to try. A code works once, for 10 minutes.

If the desktop revokes the phone, the app forgets the desktop, deletes its chats and says so.

## What it does

- **Chats.** Every character and session on the desktop. Messages render as Markdown. Replies
  stream in while the app is open. Buttons under a message work.
- **Sending.** A message you type shows as pending until the desktop has it. Offline, it waits
  and goes out on the next connection.
- **Notifications.** A new message from a character shows their name, the real text and their
  avatar. Characters can also send notifications with buttons.
- **To-do.** The To-do tab lists each character's open to-do items. It shows the discreet title
  when the character set one. Tap the box to tick an item. Open it for notes, steps, **Snooze**
  (when the character allows it) and **Can't do it**. Items with steps have a set timer: tap after
  each set, then a rest countdown runs. Items that need a webcam photo are ticked on the computer.
  Photo proof needs the camera update: until then, the item is ticked without a photo and the
  character is told. There is no home-screen widget yet.
- **To-do reminders.** When an item is due, a notification shows its title (or its discreet
  title). Switch it off in Settings.
- **Stop.** The red Stop button in every screen, the Stop action on the "Connected" notification
  and the **Stop** Quick Settings tile all send Stop to the desktop. Offline, Stop is queued and
  delivered as soon as the desktop is reachable.
- **Background.** A foreground service keeps the connection open, with a quiet "Connected"
  notification. You can switch it off in Settings.
- **App lock** (optional, in Settings): fingerprint, face or the phone's PIN.
- **Location** (optional, off until you turn it on in Settings). See below.

## Location

Turn on **Settings → Location for characters** to let characters use this phone's location.

- **Where you are.** A character can ask where the phone is. The phone rounds it first, to about
  100 m by default, before it leaves the phone.
- **Home.** Tap **Set home to here** once, at home. Home stays on this phone. It is never sent.
  Characters can only ask how far you are from it.
- **Geofences.** A character can ask the phone to watch a circle: around home, around where you
  are now, or around a place. Android watches it, so it costs almost no battery. When you cross it,
  the character only hears "entered", "left" or "stayed", never where you are. Offline, crossings
  wait and arrive later with their real time.
- **You stay in control.** Settings lists every active geofence. Remove one, or **Clear all**.
  Turning location off removes every geofence, and characters can no longer ask.
- **Two steps on Android.** First Android asks to allow location while the app is in use. That is
  enough for "where are you". Geofences also need **Allow all the time**: the app explains this and
  opens the right settings page. Choose **Location → Allow all the time**, then come back.

## Lock screen

Nothing is hidden or reworded. Notifications are marked private, so your phone decides what the
lock screen shows. To hide message text there, set **Settings → Notifications → Sensitive
notifications** (wording varies by phone) to hide content.

## Permissions

| Permission | Why |
|---|---|
| Notifications (asked after pairing, Android 13+) | To show messages and the "Connected" notification. |
| Camera (asked when you scan) | Only to read the pairing QR code. |
| Internet, network state | To reach the desktop. |
| Foreground service, `remoteMessaging` type | To keep the connection open in the background. |
| Run at startup | To reconnect after a reboot, if the background connection is on. |
| Biometrics | Only for the optional app lock. |
| Vibrate | For notification alerts. |
| Location, fine and coarse (asked when you turn on Location) | For characters to ask where you are, and for geofences. |
| Background location, "Allow all the time" (asked as a second step) | Only for geofences: Android watches them while the app is closed. |

There is no location foreground service. Android's Geofencing API watches the fences itself and wakes
the app on a crossing; "where are you" runs while the app is open or with "Allow all the time".

The foreground service type is `remoteMessaging`: the service relays your messages between the
desktop and the phone, which is what Android 14 defines that type for. `dataSync` would be the
wrong type (this is not a bounded transfer) and Android 15 limits it to 6 hours a day.

## Privacy on the phone

- The phone's key is created once and kept in the Android Keystore (`flutter_secure_storage`).
- Chats, the outgoing queue and settings are stored encrypted (ChaCha20-Poly1305) under a key
  kept the same way.
- Backups and device transfers are switched off for the app.
- Everything to and from the desktop is end-to-end encrypted (Noise IK), even over plain `ws://`.

## Building

You need Flutter 3.50.1 (stable), JDK 17 and the Android SDK (compile SDK 37).

```sh
cd apps/companion
flutter pub get
flutter analyze
flutter test
flutter build apk --debug           # build/app/outputs/flutter-apk/app-debug.apk
flutter build apk --release         # signed with the debug key unless android/key.properties exists
```

## Signing

Release APKs must always be signed with the same key, or Android refuses to install an update.

- CI (`.github/workflows/companion.yml`) reads four repository secrets, **on pushes to main only**:
  `COMPANION_KEYSTORE_BASE64` (a PKCS12 keystore, base64), `COMPANION_KEYSTORE_PASSWORD`,
  `COMPANION_KEY_PASSWORD` and `COMPANION_KEY_ALIAS`.
- It decodes the keystore to a temporary file and writes `android/key.properties` for the build,
  then deletes both. Neither is ever committed (`.gitignore` covers them).
- `android/app/build.gradle.kts` signs release builds with `key.properties` when it exists, and
  with the debug key when it does not (local builds and every pull request, this repo's included).
- CI checks the signature: a build that had the secrets but came out debug-signed fails.

## Releases

Every desktop release carries the matching APK. On each push to `main`, the Release workflow
builds the companion at the desktop's version (`0.1.<N>`, N = commits on main, also the Android
version code), signs it with the release key, and attaches `companion-0.1.<N>.apk` and its
`.sha256` to the same `RPChat 0.1.<N>` release. To follow it in Obtainium, add this repository and
pick the `companion-*.apk` asset (an asset filter such as `companion-.*\.apk$`). Pull requests
upload a debug-signed APK as a workflow artifact only.

## Layout

| Path | What |
|---|---|
| `lib/main.dart` | Start-up: stores, core, UI. |
| `lib/src/protocol/` | `outbox.dart` (seq, ack, replay, dedupe), `connection.dart` (WebSocket, Noise, hello/welcome, ping, reconnect), `transport.dart`. |
| `lib/src/core/` | `companion.dart` (what each frame does), `calls.dart` (desktop calls), `presence.dart`, `settings.dart`. |
| `lib/src/chat/` | The synced chats and pending sends; the avatar (blob) cache. |
| `lib/src/todo/` | The to-do lists (`todo_model.dart`: the lists, the rules, reminders) and the set timer (`set_timer.dart`). |
| `lib/src/notify/` | What becomes a notification (`notices.dart`) and the Android side (`local_notifier.dart`). |
| `lib/src/pairing/`, `lib/src/store/` | Identity, the stored pairing, encrypted storage. |
| `lib/src/abilities/` | One file per ability the desktop can call (`notifications.dart`, `location.dart`), listed in `registry.dart`. |
| `lib/src/location/` | Rounding and distance (`geo.dart`), the fence list (`fences.dart`), home and the OS fences (`location_service.dart`), and the platform side (`location_platform.dart`: geolocator and permission_handler; `geofence_platform.dart`: the Kotlin channel). |
| `lib/src/ui/` | The screens. |
| `android/app/src/main/kotlin/` | The foreground service, the Stop tile and receiver, boot restart, the device channel, and geofences (`GeofenceChannel.kt` around `GeofencingClient`, `GeofenceReceiver.kt`, `GeofenceQueue.kt`). |

The Dart side runs in a Flutter engine that starts with the process (`MainApplication`), not with
the screen. So the connection keeps going when the app is closed, and a Stop press in the
notification or the tile reaches it even if the UI was never opened.
