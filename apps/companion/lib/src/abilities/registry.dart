/// Every ability this phone has. Add a new one here (one line), in its own file.
library;

import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, PhoneNotificationEventData;

import '../audio/audio_cache.dart';
import '../audio/audio_platform.dart';
import '../calendar/calendar_model.dart';
import '../calendar/phone_calendar.dart';
import '../core/driving_guard.dart';
import '../core/settings.dart';
import '../lock/lock_model.dart';
import '../device/home_widget.dart';
import '../device/media_remote.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import '../health/health_source.dart';
import '../location/location_service.dart';
import '../media/media.dart';
import '../notify/notices.dart';
import '../store/store.dart';
import '../todo/todo_model.dart';
import '../toys/toy_manager.dart';
import 'ability.dart';
import 'alarm.dart';
import 'alert.dart';
import 'app_block.dart';
import 'audio.dart';
import 'calendar.dart';
import 'capture.dart';
import 'capture_countdown.dart';
import 'focus.dart';
import 'health.dart';
import 'location.dart';
import 'lock.dart';
import 'media_control.dart';
import 'notifications.dart';
import 'overlay.dart';
import 'phone_notifications.dart';
import 'policy.dart';
import 'read_only_threads.dart';
import 'thread_cast.dart';
import 'todo_progress.dart';
import 'widget_links.dart';
import 'record.dart';
import 'screenshot.dart';
import 'system_settings.dart';
import 'todo.dart';
import 'torch.dart';
import 'toys.dart';
import 'usage.dart';
import 'vibrate.dart';
import 'voice_call.dart';
import 'wallpaper.dart';
import 'widget.dart';

/// What abilities may need from the app.
class AbilityContext {
  const AbilityContext({
    required this.notifier,
    required this.settings,
    required this.avatarFor,
    required this.todo,
    required this.location,
    required this.drivingGuard,
    required this.calendar,
    required this.phoneCalendar,
    this.health,
    this.healthReady,
    required this.phone,
    required this.phoneCaps,
    required this.docs,
    required this.fetchBlob,
    required this.now,
    required this.audio,
    required this.audioCache,
    required this.sendEvent,
    this.headphones,
    required this.capture,
    this.cancelCapture,
    required this.record,
    this.cancelRecord,
    this.callUi,
    this.callMic,
    this.callPlayer,
    this.callAlert,
    this.toys,
    this.onToysPlaying,
    this.lock,
    this.applyPolicy,
    this.activePhoneNotifications,
    this.phoneNotificationsReady,
    this.mediaRemote,
    this.homeWidget,
    this.extras,
    this.uploadFile,
  });

  final Notifier notifier;
  final Settings settings;
  final Future<String?> Function(String characterRef) avatarFor;

  /// The characters' to-do lists (`todo`).
  final TodoModel todo;
  final AudioPlatform audio;
  final AudioCache audioCache;

  /// Queues a reliable event for the desktop (delivered late when offline).
  final Future<void> Function(EventData data, {String? id}) sendEvent;

  /// Headphones connected, from the phone's sensors; null when unknown.
  final bool? Function()? headphones;
  final LocationService location;

  /// Abilities that touch, buzz, flash or play call `drivingGuard.check(name)` first.
  final DrivingGuard drivingGuard;

  /// Health Connect, and whether it is installed with access granted. Null: no health ability.
  final HealthSource? health;
  final bool Function()? healthReady;
  final CalendarModel calendar;
  final PhoneCalendarSync phoneCalendar;

  /// The vibrator, alarms, Do Not Disturb, wallpaper and overlay (Kotlin side).
  final PhoneActions phone;

  /// What the phone can do right now (refreshed by the core before each hello).
  final PhoneCaps Function() phoneCaps;

  /// The app's encrypted documents, for state that must survive a restart.
  final DocStore docs;

  /// A blob from the server (`/blob`, see blob_cache.dart), or null when it did not arrive in time.
  final Future<File?> Function(String id, Duration timeout) fetchBlob;
  final int Function() now;

  /// A trusted capture: camera screen, signature, upload; the `capture.take` result value.
  final Future<Map<String, Object?>> Function(CaptureRequest request) capture;

  /// Closes the camera screen of a capture in progress (Stop, or photo requests switched off).
  final void Function()? cancelCapture;

  /// A voice recording a character asked for: record screen, signature, upload; the `record.take` result value.
  final Future<Map<String, Object?>> Function(RecordRequest request) record;

  /// Closes the record screen of a request in progress (Stop, or voice requests switched off).
  final void Function()? cancelRecord;

  /// The call screen for `voice-call`, once the app has a navigator.
  final CallUi? Function()? callUi;

  /// The microphone and speaker of a voice call. Null: no `voice-call` ability.
  final CallMic? callMic;
  final CallPlayer? callPlayer;

  /// Tells the user who is calling while the app is in the background.
  final Future<void> Function(CallSession call)? callAlert;

  /// The toys paired over Bluetooth. Null: no `toys` ability.
  final ToyManager? toys;

  /// A toy started playing (true) or everything stopped (false).
  final void Function(bool playing)? onToysPlaying;

  /// The combination lock and its session. Null: no `lock` ability.
  final LockModel? lock;

  /// `policy.apply`: the desktop's system policy for this phone. Null: no `policy` ability.
  final Future<Map<String, Object?>> Function(Map<String, Object?> args)? applyPolicy;

  /// Active phone notifications (`phone-notifications.list`). Null: no `phone-notifications` ability.
  final Future<List<PhoneNotificationEventData>> Function()? activePhoneNotifications;
  final bool Function()? phoneNotificationsReady;

  /// The music player on the phone. Null: no `media-control` ability.
  final MediaRemote? mediaRemote;

  /// The home-screen widget. Null: no `widget` ability.
  final HomeWidget? homeWidget;

  /// Usage, alerts, system settings, torch, screenshots, app blocking. Null: none of them.
  final PhoneExtras? extras;

  /// Uploads a file (a `file` upload); the upload id. Needed for `screenshot`.
  final Future<String> Function(String path, String mime)? uploadFile;
}

List<Ability> buildAbilities(AbilityContext ctx) {
  final audio = AudioAbility(platform: ctx.audio, cache: ctx.audioCache, rules: AudioRules(on: () => ctx.settings.anyAllowedFor('audio'), speakerAllowed: () => ctx.settings.audioSpeaker, volumeCap: () => ctx.settings.audioVolumeCap), driving: ctx.drivingGuard, sendEvent: ctx.sendEvent, headphonesHint: ctx.headphones);
  final overlay = OverlayAbility(phone: ctx.phone, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('overlay'), drivingGuard: ctx.drivingGuard, fetchBlob: ctx.fetchBlob, sendEvent: ctx.sendEvent);
  return [
      audio,
      if (ctx.health case final health?) HealthAbility(source: health, on: () => ctx.settings.anyAllowedFor('health'), ready: ctx.healthReady ?? () => false),
      CalendarAbility(model: ctx.calendar, phone: ctx.phoneCalendar, on: () => ctx.settings.anyAllowedFor('calendar')),
      AlarmAbility(phone: ctx.phone, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('alarm'), drivingGuard: ctx.drivingGuard, docs: ctx.docs, now: ctx.now),
      CaptureAbility(on: () => ctx.settings.anyAllowedFor('capture'), take: ctx.capture, cancel: ctx.cancelCapture),
      FocusAbility(phone: ctx.phone, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('focus'), drivingGuard: ctx.drivingGuard, docs: ctx.docs, now: ctx.now),
      LocationAbility(service: ctx.location),
      if (ctx.lock case final lock?) LockAbility(model: lock, on: () => ctx.settings.anyLockAllowed, allowed: (ref) => ctx.settings.lockAllowedFor(ref)),
      if (ctx.mediaRemote case final remote?)
        MediaControlAbility(remote: remote, phone: ctx.phone, on: () => ctx.settings.anyAllowedFor('media-control'), drivingGuard: ctx.drivingGuard),
      NotificationsAbility(notifier: ctx.notifier, on: () => ctx.settings.anyAllowedFor('notifications'), avatarFor: ctx.avatarFor),
      if (ctx.activePhoneNotifications case final list?)
        PhoneNotificationsAbility(
          on: () => ctx.settings.phoneNotifications,
          ready: ctx.phoneNotificationsReady ?? () => false,
          list: list,
        ),
      if (ctx.applyPolicy case final apply?) PolicyAbility(apply: apply),
      RecordAbility(on: () => ctx.settings.anyAllowedFor('record'), take: ctx.record, cancel: ctx.cancelRecord),
      // Calls go with voice requests: both are the character asking for the microphone.
      if ((ctx.callMic, ctx.callPlayer) case (final mic?, final player?))
        VoiceCallAbility(
          on: () => ctx.settings.anyAllowedFor('record'),
          allowed: (ref) => ctx.settings.abilityAllowedFor(ref, 'record'),
          drivingGuard: ctx.drivingGuard,
          ui: ctx.callUi ?? () => null,
          mic: mic,
          player: player,
          alert: ctx.callAlert,
        ),
      overlay,
      PipAbility(overlay: overlay, soundCheck: audio.checkSound),
      ReadOnlyThreadsMarker(),
      ThreadCastMarker(),
      WidgetLinksMarker(),
      TodoAbility(model: ctx.todo),
      TodoProgressMarker(),
      CaptureCountdownMarker(),
      if (ctx.toys case final toys?)
        ToysAbility(
          toys: toys,
          on: () => ctx.settings.anyAllowedFor('toys'),
          caps: () => ToyCaps(ctx.settings.toysMaxStrength, ctx.settings.toysMaxMs),
          drivingGuard: ctx.drivingGuard,
          sendEvent: ctx.sendEvent,
          onPlayingChanged: ctx.onToysPlaying,
          now: ctx.now,
        ),
      VibrateAbility(phone: ctx.phone, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('vibrate'), maxMs: () => ctx.settings.vibrateMaxMs, drivingGuard: ctx.drivingGuard),
      WallpaperAbility(
          phone: ctx.phone,
          caps: ctx.phoneCaps,
          on: () => ctx.settings.anyAllowedFor('wallpaper'),
          lockScreen: () => ctx.settings.wallpaperLockScreen,
          drivingGuard: ctx.drivingGuard,
          docs: ctx.docs,
          fetchBlob: ctx.fetchBlob),
      if (ctx.extras case final extras?) ...[
        UsageAbility(extras: extras, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('usage'), docs: ctx.docs, sendEvent: ctx.sendEvent, now: ctx.now),
        AlertAbility(extras: extras, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('alert'), drivingGuard: ctx.drivingGuard, fetchBlob: ctx.fetchBlob, sendEvent: ctx.sendEvent),
        SystemSettingsAbility(extras: extras, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('system-settings'), drivingGuard: ctx.drivingGuard, docs: ctx.docs, fetchBlob: ctx.fetchBlob, now: ctx.now),
        TorchAbility(extras: extras, caps: ctx.phoneCaps, on: () => ctx.settings.anyAllowedFor('torch'), drivingGuard: ctx.drivingGuard),
        if (ctx.uploadFile case final upload?) ScreenshotAbility(extras: extras, on: () => ctx.settings.anyAllowedFor('screenshot'), drivingGuard: ctx.drivingGuard, upload: upload),
        AppBlockAbility(
          extras: extras,
          caps: ctx.phoneCaps,
          on: () => ctx.settings.anyAllowedFor('app-block'),
          maxMs: () => ctx.settings.appBlockMaxMs,
          drivingGuard: ctx.drivingGuard,
          docs: ctx.docs,
          sendEvent: ctx.sendEvent,
          now: ctx.now,
        ),
      ],
      if (ctx.homeWidget case final home?)
        WidgetAbility(
          home: home,
          on: () => ctx.settings.anyAllowedFor('widget'),
          neutral: () => ctx.settings.neutralWidget,
          allowed: (ref) => ctx.settings.abilityAllowedFor(ref, 'widget'),
          docs: ctx.docs,
          fetchBlob: ctx.fetchBlob,
          // A page's pictures and videos, fetched ahead into the blob cache (videos can be large).
          prefetchAsset: (id) => ctx.fetchBlob(id, const Duration(minutes: 10)),
          sendEvent: ctx.sendEvent,
          now: ctx.now,
        ),
    ];
}
