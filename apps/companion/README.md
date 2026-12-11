# Companion (phone app)

The rpchat phone companion for Android and iOS, written in Flutter. It pairs with the desktop app and
shows the same chats. Design: `docs/spec/companion.md`. Wire protocol:
`packages/companion-protocol/README.md`.

Milestone M1: pairing, chats (sync, send, streaming), notifications, Stop, and the background
connection. Then: phone sensors (driving, calls, headphones, screen) and health data. M5 adds audio from the desktop.
Then: Bluetooth toys paired on the phone, which the desktop may drive.

## Pairing

1. On the desktop, open **Settings → Companion → Pair a phone**. It shows a QR code.
2. On the phone, open Companion and tap **Scan the code**.
3. Confirm the pairing on the desktop.

The phone and the desktop must reach each other. The QR code lists the addresses to try, best
first. A code works once, for 10 minutes.

### How the phone reaches the desktop

Pick it in **Settings → Companion → Connection**. The default is **Automatic**: a Cloudflare tunnel
when cloudflared is set up on the computer, else Tailscale. Settings says which one is in use and
why. Tailscale is always listed as a fallback while it runs.

First, the computer needs cloudflared. Press **Install cloudflared** in Settings → Companion, or
install it with your package manager.

**Cloudflare tunnel, the easy way (cloudflared logged in).** You need a domain on Cloudflare.

1. In a terminal, run `cloudflared tunnel login`. A browser opens.
2. Log in and pick your domain.
3. In Settings → Companion, press **Set up tunnel**.

The app makes a tunnel called `rpchat-companion`. It gives it a random name on your domain, like
`rp-k3j9x2m4p7qa.example.com`. The name stays the same across restarts and updates, so paired
phones keep working. If the app can't look your domain up, it asks for it once.
**New address** makes a new random name. Paired phones must then be paired again. The app deletes
the old name from your Cloudflare DNS by itself. It also clears out old names left from before
whenever you press **Set up tunnel** or the app starts the tunnel. It only ever deletes its own
`rp-…` names that point at this tunnel. If it can't (for example, cloudflared's login may not edit
DNS), Settings → Companion says which name to delete in the **DNS** tab of the Cloudflare dashboard.

**Cloudflare tunnel with a token (from the dashboard).**

1. Open the Cloudflare dashboard and go to **Zero Trust → Networks → Tunnels**.
2. Press **Create a tunnel**. Pick **Cloudflared**. Give it a name, for example `rpchat`.
3. Copy the token. It is the long text starting with `eyJ` in the install command.
4. Skip the install step: the app runs cloudflared itself.
5. Add a **public hostname**. Pick your domain. As the subdomain, use a hard-to-guess name.
   Settings suggests one, like `rp-k3j9x2m4p7qa`.
6. Set the service to **HTTP** and the URL to `127.0.0.1:47841`. Use your port if you changed it.
7. Save the tunnel.
8. In Settings → Companion, paste the token and press **Save**. You can paste the whole install
   command.
9. Type the public hostname, for example `rp-k3j9x2m4p7qa.example.com`.
10. Pair the phone.

The token is stored encrypted on the computer. It is never shown again.

**Cloudflare quick tunnel (for testing).** No account needed. But the address changes every time
the desktop app starts. After a restart, pair the phone again.

**Tailscale.** Install Tailscale on the computer and the phone, on the same tailnet.

**My own tunnel URL.** Any https tunnel that forwards to the companion port on 127.0.0.1.

If the desktop revokes the phone, the app forgets the desktop, deletes its chats and says so.

## What it does

- **Chats.** Every character and session on the desktop. Messages render as Markdown. Replies
  stream in while the app is open. Buttons under a message work.
- **Threads.** A character can open side threads next to its main conversation (a game, a
  practice). They are listed under that conversation, with their icon. A muted thread shows no
  notifications. Archived threads are hidden.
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
- **Voice messages.** Hold the mic button in a conversation to record. Let go to send; slide left
  to cancel. The desktop transcribes it if it has a "Transcribe file" command.
- **Photos.** The camera button takes a photo with the app's own camera and sends it. There is no
  gallery: photos are always taken now.
- **Photo requests.** A character can ask for a photo or a short video (`sdk.phone.capture`). The
  camera screen shows who asks and their text (for example "hold up three fingers"). You take it,
  look at it, and send it or cancel. If the app is in the background, a notification asks you to
  open it. You can switch photo requests off in Settings.
- **Voice requests.** A character can ask you for a voice recording (the `record` ability). The
  record screen shows who asks and why. You record (it stops by itself at the length asked for,
  at most two minutes), then send it, record again, or cancel. It is signed like a photo request.
  If the app is in the background, a notification asks you to open it. You can switch voice
  requests off in Settings, apart from photo requests.
- **Stop.** The red Stop button in every screen, the Stop action on the "Connected" notification
  and the **Stop** Quick Settings tile all send Stop to the desktop. Offline, Stop is queued and
  delivered as soon as the desktop is reachable.
- **Audio.** Characters can play sounds, music and their voice on the phone. It plays only with
  headphones (wired, USB or Bluetooth), unless you turn on **Allow the speaker**. In silent or
  vibrate mode it needs headphones either way. It never plays while you drive, and never louder than
  the **Volume cap**. Unplugging the headphones stops it. Stop stops it at once. It keeps playing
  with the screen off while the background connection is on. Files are kept by content, so a sound
  played before is not downloaded again.
- **Background.** A foreground service keeps the connection open, with a quiet "Connected"
  notification. You can switch it off in Settings.
- **App lock** (optional, in Settings): fingerprint, face or the phone's PIN.
- **Location** (optional, off until you turn it on in Settings). See below.
- **Phone state.** The desktop sees whether the screen is on, whether you are on a call (phone or
  VoIP) and whether headphones are in. Only changes are sent, 2 seconds after they settle.
- **Driving** (optional, off by default). Turn on **Tell the desktop when I drive** in Settings.
  - The app asks for activity recognition. It then knows when you are in a vehicle or on a bike.
  - If you refuse, it uses your speed instead (25 km/h for a minute), with the same location
    permission as **Location for characters**. This works only while the app is open.
  - While you drive, the phone refuses toys, vibration, overlays and audio, whatever the desktop
    asks. Characters are told you are driving.
- **Health data** (optional, off by default). Turn on **Health data** in Settings and allow access
  in Health Connect. Characters can then read your steps and workouts (nothing else). The switch
  only shows when Health Connect is on the phone.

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
- **Calendar** (the calendar button on the Chats screen). For each character that has one:
  - what you are doing now, from the week the character set;
  - the week as coloured blocks, with today highlighted. Press and hold a block to move it. Press
    and hold its bottom edge to change its length. Tap it to remove it;
  - one-off changes, such as "someone's home tonight 18:00–23:00". Add and remove them here;
  - the character's plans. Tap one to see it and answer it (Done, Arrived, …).

  Your changes go to the character, which decides what to do with them. They show as "waiting"
  until it sends the week back. Offline, they wait and go out on the next connection.
- **Your phone's calendar** (optional, per character in the Calendar screen). Events can also go to
  a separate calendar named after the character in your phone's calendar app, so you get its
  normal reminders. Choose "Chosen events" (the ones the character marks) or "All events". If the
  character set a discreet title ("Errand"), that is what your phone's calendar shows, with no
  description. Hidden plans never reach the phone.

## iPhone

The same app runs on iOS. There is no published iOS build yet: you build and sign it yourself
(see "Signing for iOS" below).

### How messages reach a closed app

iOS has no foreground service, so the app cannot stay connected in the background.

- **While the app is open,** it is connected, as on Android.
- **When you leave the app,** it disconnects at once. The desktop then knows to push.
- **A push** says only "New message". iOS then gives the app about 30 seconds in the
  background. It connects, fetches the new messages, shows them as normal notifications (name,
  text, avatar) and removes the "New message" placeholder.
- The desktop sends at most one push per minute. None while Stop has hushed the characters.
- iOS also runs the app now and then on its own (background refresh) to catch up.

The push needs your Apple developer key in the desktop: **Settings → Companion → Push**.

### When you have to open the app

iOS decides when background work runs. You need to open the app:

- after you swipe it away in the app switcher (iOS does not wake a force-quit app for a push);
- in Low Power Mode, or when iOS has delayed background work, to see the text of new messages
  (the "New message" alert still shows);
- to see replies stream in: streaming only happens while the app is open;
- to deliver a Stop or a message you queued while offline, if no push has woken the app since;
- for buttons on desktop notifications: iOS shows those notifications without buttons; tap to
  open the app.

### Lock screen on iOS

Nothing is hidden or reworded. iOS has no "sensitive" flag on a single notification: the phone's
**Settings → Notifications → Show Previews** decides. Set it to **When Unlocked** to hide the
text on the lock screen.

## What the desktop may do on this phone

Settings → **What the desktop may do on this phone**. Each one is off until you turn it on. None of
them runs while you are driving. Stop undoes all of them at once.

- **Vibration patterns.** Short patterns on the vibrator. Pick the longest run (10 s to 2 min).
- **Alarms.** One-off alarms, up to a week ahead. They ring from this app, with an alarm sound, and
  come back after a restart of the phone.
- **Do Not Disturb.** Turns on "priority only" for a while, then turns it back off. Android asks you
  to allow Do Not Disturb access once: tap **Open settings** under the switch.
- **Wallpaper.** Your wallpaper is saved first and put back on restore or Stop. If Android does not
  let the app read your wallpaper, the phone's default wallpaper comes back instead. The lock screen
  has its own switch, because anyone near the phone sees it.
- **Overlays.** A picture or a few words over other apps, for up to 5 seconds. They never block your
  taps. Never during a call. Android asks you to allow "Display over other apps": tap
  **Open settings** under the switch.

## Toys

Settings → **Toys**. Pair a Bluetooth toy with the phone itself, so characters can use it with no
Intiface or other app on the phone. Lovense toys work today (Lush, Hush, Domi, Edge, Nora, Max, Ambi,
Osci, and others as "Lovense" plus their code).

- **Pairing.** Switch the toy on, close the Lovense app (a toy talks to one app at a time), tap **Scan
  for toys**, then **Pair**. The phone remembers it. **Try it** gives a short buzz; **Forget** removes it.
- **Let characters use these toys** is off by default. While it is off the desktop is not offered
  the toys at all, and the phone does not hold the connection, so other apps can use the toy.
- **Caps.** **Strongest** and **Longest run** are the phone's own. The desktop's caps (Settings →
  Toys there) come with every command, and the stricter of the two always wins.
- **It always stops.** Stop (app, notification, tile) stops every toy. So does losing the desktop:
  while a toy plays, the phone checks the link every 5 seconds and stops the toys the moment it is
  gone. Toys never run while you drive.
- Android 12 and later ask for **Nearby devices** when you first scan. The app never uses Bluetooth
  to work out where you are.

## Lock

The **Lock** tab runs timed lock sessions on an ordinary combination lock (a padlock or a key box
whose code you can reset yourself), with a character as the keyholder if you like.

- **Set-up.** Give the lock a name and the number of digits (3 to 8). Nothing else: no app, account or
  Bluetooth on the lock's side.
- **Starting.** Pick a keyholder (or none, for your own timer), a length (a fixed one, or random
  between two), whether to hide the timer from yourself, and whether to wait for the keyholder at
  the end. A character can also **propose** a session; you accept or decline it here.
- **Setting the combination.** The app makes up a random code. Set your lock to it, close it, scramble
  the dials, and press the button. **Clear memory** then flashes random numbers on the screen and reads
  other random numbers aloud (the phone's own voice, through the speaker or your headphones) for
  20 seconds (Settings: 10 to 60). The real code is never among them. Then the session starts and the
  code is not shown again until the end.
- **The keyholder** can add or remove time, freeze the timer, hide it, allow a hygiene opening,
  link a to-do item as a task (done: time off; "Can't do it": time on, applied on the phone even
  offline), and release you. You can ask for a hygiene opening or to be released.
- **Hygiene openings.** When the keyholder allows one, **Open for hygiene** shows the code. Lock it
  again in time with **Lock it again with a new combination**: a new code, and memory clearing again.
  Late re-locks are reported to the keyholder.
- **The end.** When time is up (or the keyholder released you), a notification says so, and **Show
  the combination and end** shows it. It stays on screen until you dismiss it.
- **Your limits.** **Hard limit** (Lock tab, default 7 days, up to 90): no session lasts longer, whatever
  the keyholder does. **Emergency release** is always there: confirm, wait 10 seconds, and the code is
  shown. It works offline; the keyholder is told it was an emergency. Unpairing never loses a running
  session: it carries on as your own timer.
- **Let characters hold the lock** (off by default) decides whether the desktop is offered the lock at
  all. Switching it off does not end a session. Stop does not open the lock either.
- The code is kept in the app's encrypted storage. It is an honour system against yourself, not a
  safe: someone who can read the phone's storage can find it.

## Lock screen

Nothing is hidden or reworded. Notifications are marked private, so your phone decides what the
lock screen shows. To hide message text there, set **Settings → Notifications → Sensitive
notifications** (wording varies by phone) to hide content.

## Permissions

Android:

| Permission | Why |
|---|---|
| Notifications (asked after pairing, Android 13+) | To show messages and the "Connected" notification. |
| Camera (asked when you scan or take a photo) | To read the pairing QR code, and for photos you take in the app. |
| Microphone (asked the first time you record) | For voice messages, voice requests, and the sound of videos you take in the app. |
| Internet, network state | To reach the desktop. |
| Foreground service, `remoteMessaging` type | To keep the connection open in the background. |
| Run at startup | To reconnect after a reboot, if the background connection is on. |
| Biometrics | Only for the optional app lock. |
| Calendar (read and write, asked when you turn it on) | Only to copy a character's events to its own calendar in your phone's calendar app. |
| Vibrate | For notification alerts and vibration patterns. |
| Do Not Disturb access (`ACCESS_NOTIFICATION_POLICY`, you allow it in the system settings) | Only when **Do Not Disturb** is on. |
| Alarms and reminders (`USE_EXACT_ALARM`, `SCHEDULE_EXACT_ALARM` up to Android 12) | Only when **Alarms** is on: to ring at the exact time. |
| Display over other apps (`SYSTEM_ALERT_WINDOW`, you allow it in the system settings) | Only when **Overlays** is on. |
| Set wallpaper | Only when **Wallpaper** is on. |
| Location, fine and coarse (asked when you turn on Location) | For characters to ask where you are, and for geofences. |
| Background location, "Allow all the time" (asked as a second step) | Only for geofences: Android watches them while the app is closed. |
| Activity recognition (asked when you turn on driving) | To tell when you are in a vehicle or on a bike. |
| Health Connect: steps, exercise (asked when you turn on health data) | To read steps and workouts. Read only. |
| Nearby devices (`BLUETOOTH_SCAN` with `neverForLocation`, `BLUETOOTH_CONNECT`; asked when you scan for toys, Android 12+) | To find, pair and drive your toys. Android 11 and older use the location permission for Bluetooth scans. |

There is no location foreground service. Android's Geofencing API watches the fences itself and wakes
the app on a crossing; "where are you" runs while the app is open or with "Allow all the time".
Driving detection uses the same location permission for its speed fallback when activity
recognition is refused.

Calls are seen through the audio mode, which needs no permission. The phone call permission
(`READ_PHONE_STATE`) is not used: it is a dangerous permission, and it misses VoIP calls anyway.

iOS:

| Permission | Why |
|---|---|
| Notifications (asked after pairing) | To show messages. |
| Push (no prompt) | So the desktop can wake the app with "New message". |
| Background modes: remote notifications, background fetch | To sync when a push arrives, and now and then. |
| Camera (asked when you scan) | Only to read the pairing QR code. |
| Face ID | Only for the optional app lock. |
| Bluetooth (asked when you scan for toys) | To find, pair and drive your toys. |

The foreground service type is `remoteMessaging`: the service relays your messages between the
desktop and the phone, which is what Android 14 defines that type for. `dataSync` would be the
wrong type (this is not a bounded transfer) and Android 15 limits it to 6 hours a day.

## Managed by the desktop's policy

When the desktop's system policy has a `companion` block, Settings starts with a card saying so.
The settings it pins are greyed out (the safety caps for toys, vibration, volume and the lock's
hard limit included), and it may take Unpair and the per-character switches away.
Stop always works. Revoking the phone on the desktop lets go of all of it.

On Android the policy can also block uninstalling, force-stopping and clearing the app, and fix
its permissions as granted — but only once the app is the phone's **device owner**, which is done
once from a computer while the phone has no accounts (on a phone you already use, remove the
accounts for a minute and add them back after — step by step in the doc linked below):

```sh
adb shell dpm set-device-owner app.rpchat.companion/.CompanionAdminReceiver
```

The full description, and what it cannot do, is in
[docs/system-integration.md → Companion guard](../../docs/system-integration.md#companion-guard).

## Privacy on the phone

- The phone's key is created once and kept in the Android Keystore or the iOS Keychain
  (`flutter_secure_storage`).
- Chats, the outgoing queue and settings are stored encrypted (ChaCha20-Poly1305) under a key
  kept the same way.
- Backups and device transfers are switched off for the app.
- Everything to and from the desktop is end-to-end encrypted (Noise IK), even over plain `ws://`.
- Photos and voice messages are kept in the app's private storage. Photos from photo requests are
  deleted once the desktop has them.
- Each photo is signed with a second key the phone makes once (Ed25519, kept next to the first).
  The signature covers the file's hash, the time, this phone's id and, when Location is on, the
  place rounded to about 100 m. The desktop checks it, so a
  character knows the photo came from this phone's camera at that time.

## Writing an ability

Each ability is one file in `lib/src/abilities/`, listed in `registry.dart`. An ability that
touches, buzzes, flashes or plays must refuse while the user drives:

```dart
ctx.drivingGuard.check(name); // throws AbilityError(PERMISSION_DENIED, details: {reason: 'driving'})
```

The call router already checks `audio`, `overlay`, `toys` and `vibrate` (`drivingBlockedAbilities`).
Use one of those names, or add yours to that list and to `DRIVING_BLOCKED_ABILITIES` in
`packages/companion-protocol/src/abilities.ts`.

### Adding a toy brand

Write one `ToyProtocol` in `lib/src/toys/toy_protocol.dart` (how to recognise the toy in a scan,
which GATT characteristic takes commands, how a strength becomes bytes, how to stop it) and add it to
`toyProtocols`. Pairing, caps, playback, Stop and the dead-man stop work for it unchanged. Test it
against `FakeBle` in `test/toys_test.dart`.

## Building

You need Flutter 3.50.1 (stable), JDK 17 and the Android SDK (compile SDK 37).

```sh
cd apps/companion
flutter pub get
flutter analyze
flutter test
flutter build apk --debug           # build/app/outputs/flutter-apk/app-debug.apk
flutter build apk --release         # signed with the debug key unless android/key.properties exists
flutter build ios --no-codesign     # macOS with Xcode only; proves it compiles, cannot be installed
```

The iOS build needs a Mac with Xcode. CI builds it unsigned on pull requests.

### Push: APNs on iOS, no Firebase

The iOS app gets its APNs token through a small Swift channel (`ios/Runner/AppDelegate.swift`),
not `firebase_messaging`. The desktop talks to APNs directly, so Firebase would only add an SDK,
a `GoogleService-Info.plist` and a Google project for nothing.

Android keeps the foreground service. FCM on Android (instead of the service) is not built: it
would need the Firebase SDK and a `google-services.json` from your own Firebase project at build
time. The desktop can already send FCM pushes (Settings → Companion → Push), for a build that adds
it.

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

## Signing for iOS

There is no Apple developer account for this project yet. When you have one:

1. In the Apple developer account, note your **team id** (Membership).
2. Register the app id `app.rpchat.companion` (Identifiers) with the **Push Notifications**
   capability. To use another bundle id, change `PRODUCT_BUNDLE_IDENTIFIER` in
   `ios/Runner.xcodeproj/project.pbxproj` and use the same one in the desktop.
3. Open `ios/Runner.xcworkspace` in Xcode. Under Runner → Signing & Capabilities, pick your team
   and keep "Automatically manage signing" on. Xcode makes the provisioning profiles. The
   entitlements file (`ios/Runner/Runner.entitlements`) already asks for push.
4. Install on your phone from Xcode, or archive and upload to TestFlight.
5. Make an **APNs auth key** (Keys → +, Apple Push Notifications service). Download the `.p8`
   file; Apple lets you download it only once. The key must come from the **same account** as the
   app.
6. In the desktop, open **Settings → Companion → Push** and paste the `.p8` file, the key id, the
   team id and the bundle id. Tick **Production** for TestFlight and installed builds; untick it
   for builds run from Xcode (sandbox). The app tells the desktop which one its token is for, so
   this is only the fallback.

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
| `lib/src/core/` | `companion.dart` (what each frame does, the media queue), `calls.dart` (desktop calls), `presence.dart`, `settings.dart`, `driving_guard.dart`. |
| `lib/src/abilities/` | One file per ability (`notifications.dart`, `health.dart`, `audio.dart`, `capture.dart`, `record.dart`), listed in `registry.dart`. |
| `lib/src/sensors/` | Driving, calls and headphones: `driving_detector.dart` (the rules), `phone_sensors.dart` (debounce, guard), `sensor_bridge.dart` (Kotlin side), `speed_source.dart` (geolocator). |
| `lib/src/health/` | Health Connect (the `health` plugin). |
| `lib/src/audio/` | The audio ability's parts: `audio_play.dart` (fades, playlists, crossfade), `audio_cache.dart` (files by hash), `audio_platform.dart` (just_audio and audio_session). |
| `lib/src/media/` | `uploader.dart` (resumable uploads), `capture_service.dart` (take or record, sign, upload), `media.dart` (interfaces), `plugin_recorder.dart` (the `record` plugin). |
| `lib/src/chat/` | The synced chats and pending sends; the avatar (blob) cache. |
| `lib/src/todo/` | The to-do lists (`todo_model.dart`: the lists, the rules, reminders) and the set timer (`set_timer.dart`). |
| `lib/src/notify/` | What becomes a notification (`notices.dart`) and the Android side (`local_notifier.dart`). |
| `lib/src/abilities/` | One file per ability the desktop can call (`notifications`, `calendar`), listed in `registry.dart`. |
| `lib/src/calendar/` | The Calendar screen's data and edits (`calendar_model.dart`) and the copies in the phone's calendar (`phone_calendar.dart`). |
| `lib/src/pairing/`, `lib/src/store/` | Identity, the stored pairing, encrypted storage. |
| `lib/src/abilities/` | One file per ability the desktop can call (`notifications.dart`, `location.dart`), listed in `registry.dart`. |
| `lib/src/location/` | Rounding and distance (`geo.dart`), the fence list (`fences.dart`), home and the OS fences (`location_service.dart`), and the platform side (`location_platform.dart`: geolocator and permission_handler; `geofence_platform.dart`: the Kotlin channel). |
| `lib/src/ui/` | The screens. |
| `lib/src/abilities/` | What the desktop may ask (`notifications`, `vibrate`, `alarm`, `focus`, `wallpaper`, `overlay`), one file each, listed in `registry.dart`. |
| `lib/src/device/phone_actions.dart` | The Kotlin side of those abilities, behind an interface tests fake. |
| `lib/src/toys/` | Bluetooth toys: `toy_protocol.dart` (one class per brand behind `ToyProtocol`; `LovenseProtocol`), `ble.dart` (`BleTransport`, the `universal_ble` plugin behind it), `toy_manager.dart` (scan, pair, remember, reconnect). The rules and playback are the `toys` ability (`lib/src/abilities/toys.dart`); the screen is `lib/src/ui/toys_screen.dart`. |
| `android/app/src/main/kotlin/` | The foreground service, the Stop tile and receiver, boot restart, the device channel, geofences (`GeofenceChannel.kt` around `GeofencingClient`, `GeofenceReceiver.kt`, `GeofenceQueue.kt`), and the phone actions (`PhoneChannel.kt`, `PhoneAlarms.kt`, `OverlayWindow.kt`). |
| `ios/Runner/AppDelegate.swift` | The app's own Flutter engine (started at launch, so a push can run Dart with no window), the device channel, APNs registration, push wakes and background refresh. |
| `ios/Runner/SceneDelegate.swift` | Shows that engine when the app opens. |
| `lib/src/ui/` | The screens; `camera_screen.dart` is the camera for photos and photo requests, `record_screen.dart` the recorder for voice requests. |
| `lib/src/lock/` | The combination lock: `lock_model.dart` (the session, proposals, the code being set, the reveal; one encrypted document), `memory_clear.dart` (the numbers to flash and say, and the speech bridge). The `lock` ability is `lib/src/abilities/lock.dart`; the screen is `lib/src/ui/lock_screen.dart`; speech is `SpeechChannel.kt` (Android `TextToSpeech`) and `SpeechChannel` in `AppDelegate.swift` (`AVSpeechSynthesizer`). |

The Dart side runs in a Flutter engine that starts with the process (`MainApplication`), not with
the screen. So the connection keeps going when the app is closed, and a Stop press in the
notification or the tile reaches it even if the UI was never opened.
