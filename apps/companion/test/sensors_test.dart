// Phone sensors: driving (activity transitions, the speed fallback), on a call, headphones, the
// debounce, the driving guard, and how they reach the desktop.
import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/core/presence.dart';
import 'package:companion/src/sensors/driving_detector.dart';
import 'package:companion/src/sensors/phone_sensors.dart';
import 'package:companion/src/sensors/sensor_bridge.dart';
import 'package:companion/src/sensors/speed_source.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const _sec = 1000;
const _min = 60 * _sec;

/// An ability that only records that it ran.
class _Recording implements Ability {
  _Recording(this.name);
  @override
  final String name;
  int runs = 0;
  @override
  bool get enabled => true;
  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    runs++;
    return true;
  }
}

CallFrame _call(String ability) => CallFrame(seq: 0, id: 'c-$ability', ability: ability, method: 'go', args: const {});

Future<void> _wait([int ms = 60]) => Future<void>.delayed(Duration(milliseconds: ms));

void main() {
  group('DrivingDetector: activity', () {
    test('entering a vehicle or a bike is driving; leaving it, or walking, is not', () {
      final d = DrivingDetector()..mode = DrivingSource.activity;
      expect(d.read(0), DrivingReading.unknown);
      d.onActivity(const ActivityTransition(Activity.vehicle, entering: true));
      expect(d.read(0), const DrivingReading(true, DrivingSource.activity));
      d.onActivity(const ActivityTransition(Activity.vehicle, entering: false));
      expect(d.read(0), const DrivingReading(false, DrivingSource.activity));
      d.onActivity(const ActivityTransition(Activity.bicycle, entering: true));
      expect(d.read(0).driving, isTrue);
      d.onActivity(const ActivityTransition(Activity.other, entering: true));
      expect(d.read(0).driving, isFalse);
      // Leaving "still" says nothing about vehicles.
      d.onActivity(const ActivityTransition(Activity.other, entering: false));
      expect(d.read(0).driving, isFalse);
    });

    test('off is unknown, whatever came in', () {
      final d = DrivingDetector();
      d.onActivity(const ActivityTransition(Activity.vehicle, entering: true));
      expect(d.read(0), DrivingReading.unknown);
    });

    test('the last transition the phone saw seeds a fresh start', () {
      final d = DrivingDetector()..mode = DrivingSource.activity;
      d.seedActivity(Activity.vehicle);
      expect(d.read(0).driving, isTrue);
    });
  });

  group('DrivingDetector: speed', () {
    DrivingDetector speed() => DrivingDetector()..mode = DrivingSource.speed;
    SpeedSample kmh(double v, int at) => SpeedSample(v / 3.6, at);

    test('25 km/h or more for a minute starts a drive', () {
      final d = speed();
      expect(d.read(0), DrivingReading.unknown, reason: 'no reading yet');
      d.onSpeed(kmh(40, 0));
      expect(d.read(0), const DrivingReading(false, DrivingSource.speed));
      d.onSpeed(kmh(45, 30 * _sec));
      expect(d.read(30 * _sec).driving, isFalse);
      d.onSpeed(kmh(50, 60 * _sec));
      expect(d.read(60 * _sec), const DrivingReading(true, DrivingSource.speed));
    });

    test('a slow reading before the minute is up starts over (a sprint, a short ride)', () {
      final d = speed();
      d.onSpeed(kmh(30, 0));
      d.onSpeed(kmh(10, 40 * _sec));
      d.onSpeed(kmh(30, 50 * _sec));
      d.onSpeed(kmh(30, 100 * _sec));
      expect(d.read(100 * _sec).driving, isFalse);
      d.onSpeed(kmh(30, 110 * _sec));
      expect(d.read(110 * _sec).driving, isTrue);
    });

    test('traffic lights stay inside the drive; three slow minutes end it', () {
      final d = speed();
      d.onSpeed(kmh(50, 0));
      d.onSpeed(kmh(50, _min));
      expect(d.read(_min).driving, isTrue);
      d.onSpeed(kmh(0, 2 * _min));
      expect(d.read(2 * _min).driving, isTrue);
      d.onSpeed(kmh(0, 3 * _min + 59 * _sec));
      expect(d.read(3 * _min + 59 * _sec).driving, isTrue);
      d.onSpeed(kmh(0, 4 * _min));
      expect(d.read(4 * _min).driving, isFalse);
    });

    test('no reading for five minutes is unknown again', () {
      final d = speed();
      d.onSpeed(kmh(50, 0));
      d.onSpeed(kmh(50, _min));
      expect(d.read(_min).driving, isTrue);
      expect(d.read(6 * _min + 1), DrivingReading.unknown);
    });
  });

  group('DrivingGuard', () {
    test('check throws PERMISSION_DENIED with reason driving only while active', () {
      final g = DrivingGuard();
      expect(g.active, isFalse);
      g.check('toys');
      g.update(true);
      expect(g.active, isTrue);
      expect(
        () => g.check('vibrate'),
        throwsA(isA<AbilityError>()
            .having((e) => e.code, 'code', ErrorCodes.permissionDenied)
            .having((e) => e.details, 'details', {'reason': 'driving', 'ability': 'vibrate'})),
      );
      g.update(null);
      expect(g.active, isFalse, reason: 'unknown counts as not driving');
      g.check('vibrate');
    });

    test('checkListed covers toys, vibration, overlays and audio only', () {
      final g = DrivingGuard()..update(true);
      for (final a in ['audio', 'overlay', 'toys', 'vibrate']) {
        expect(() => g.checkListed(a), throwsA(isA<AbilityError>()), reason: a);
      }
      g.checkListed('notifications');
      g.checkListed('health');
      // Stopping or reading is never refused, so a buzz or overlay can be turned off while driving.
      for (final m in ['stop', 'hide', 'cancel', 'restore', 'status']) {
        g.checkListed('vibrate', m);
      }
      expect(() => g.checkListed('vibrate', 'play'), throwsA(isA<AbilityError>()));
    });

    test('the call router refuses listed abilities while driving, without running them', () async {
      final g = DrivingGuard();
      final toys = _Recording('toys');
      final notes = _Recording('notifications');
      final router = CallRouter([toys, notes], guard: g);
      g.update(true);
      final r = await router.handle(_call('toys'));
      expect(r.ok, isFalse);
      expect(r.error?.code, ErrorCodes.permissionDenied);
      expect(r.error?.details, {'reason': 'driving', 'ability': 'toys'});
      expect(toys.runs, 0);
      expect((await router.handle(_call('notifications'))).ok, isTrue);
      g.update(false);
      expect((await router.handle(_call('toys'))).ok, isTrue);
      expect(toys.runs, 1);
    });
  });

  group('PhoneSensors', () {
    late FakeSensorBridge bridge;
    late FakeSpeedSource speed;
    late PhoneSensors sensors;
    var now = 0;

    setUp(() {
      bridge = FakeSensorBridge();
      speed = FakeSpeedSource();
      now = 0;
      sensors = PhoneSensors(bridge: bridge, speed: speed, now: () => now, debounce: const Duration(milliseconds: 30), tick: const Duration(milliseconds: 20));
    });
    tearDown(() => sensors.dispose());

    test('starts from the snapshot; driving stays unknown while detection is off', () async {
      bridge.snap = const SensorSnapshot(onCall: true, headphones: false);
      await sensors.start(drivingDetection: false);
      expect(sensors.state, const SensorState(onCall: true, headphones: false));
      expect(sensors.mode, DrivingMode.off);
      bridge.emit(const ActivityTransition(Activity.vehicle, entering: true));
      await _wait();
      expect(sensors.state.driving, isNull);
      expect(sensors.guard.active, isFalse);
    });

    test('an activity transition goes out once, after the debounce; the guard follows at once', () async {
      await sensors.start(drivingDetection: true);
      expect(sensors.mode, DrivingMode.activity);
      expect(bridge.updates, [true]);
      final out = <SensorState>[];
      sensors.changes.listen(out.add);
      bridge.emit(const ActivityTransition(Activity.vehicle, entering: true));
      await Future<void>.delayed(Duration.zero);
      expect(sensors.guard.active, isTrue, reason: 'no debounce for the guard');
      expect(out, isEmpty, reason: 'debounced');
      await _wait();
      expect(out, [const SensorState(driving: true, drivingSource: DrivingSource.activity, onCall: false, headphones: false)]);
    });

    test('flapping inside the debounce sends nothing; the same state twice sends once', () async {
      await sensors.start(drivingDetection: true);
      final out = <SensorState>[];
      sensors.changes.listen(out.add);
      bridge.emit(const HeadphonesChanged(true));
      bridge.emit(const HeadphonesChanged(false));
      await _wait();
      expect(out, isEmpty);
      bridge.emit(const CallChanged(true));
      await _wait();
      bridge.emit(const CallChanged(true));
      await _wait();
      expect(out.map((s) => s.onCall), [true]);
      bridge.emit(const HeadphonesChanged(true));
      bridge.emit(const CallChanged(false));
      await _wait();
      expect(out.last, const SensorState(onCall: false, headphones: true));
      expect(out, hasLength(2));
    });

    test('activity recognition refused: asks, then falls back to speed while allowed', () async {
      bridge.permitted = false;
      bridge.grant = false;
      await sensors.start(drivingDetection: false);
      final mode = await sensors.setDrivingDetection(true, ask: true);
      expect(bridge.asked, 1);
      expect(speed.asked, 1);
      expect(mode, DrivingMode.speed);
      expect(speed.listening, isFalse, reason: 'only while the app is in front or the service runs');
      sensors.setSpeedAllowed(true);
      expect(speed.listening, isTrue);
      final out = <SensorState>[];
      sensors.changes.listen(out.add);
      speed.emit(40, 0);
      now = 30 * _sec;
      speed.emit(40, now);
      now = 60 * _sec;
      speed.emit(40, now);
      await _wait();
      expect(out.last.driving, isTrue);
      expect(out.last.drivingSource, DrivingSource.speed);
      expect(sensors.guard.active, isTrue);
      // The readings stop (the app went to the background): the ticker makes it unknown later.
      sensors.setSpeedAllowed(false);
      expect(speed.listening, isFalse);
    });

    test('the ticker ends a drive when the readings go stale', () async {
      bridge.permitted = false;
      await sensors.start(drivingDetection: true);
      expect(sensors.mode, DrivingMode.speed);
      sensors.setSpeedAllowed(true);
      speed.emit(60, 0);
      now = _min;
      speed.emit(60, now);
      await _wait();
      expect(sensors.state.driving, isTrue);
      now = 10 * _min;
      await _wait();
      expect(sensors.current.driving, isNull);
      expect(sensors.guard.active, isFalse);
    });

    test('neither permission: unknown, and Settings can say why', () async {
      bridge.permitted = false;
      bridge.grant = false;
      speed.allowed = false;
      await sensors.start(drivingDetection: false);
      expect(await sensors.setDrivingDetection(true, ask: true), DrivingMode.noPermission);
      expect(sensors.current.driving, isNull);
    });

    test('switching off stops the updates and forgets driving', () async {
      await sensors.start(drivingDetection: true);
      bridge.emit(const ActivityTransition(Activity.vehicle, entering: true));
      await _wait();
      expect(sensors.state.driving, isTrue);
      await sensors.setDrivingDetection(false);
      await _wait();
      expect(bridge.updates, [true, false]);
      expect(sensors.state.driving, isNull);
      expect(sensors.guard.active, isFalse);
    });

    test('media playback stays off until enabled, reports changes, and clears when turned off', () async {
      const track = NowPlaying(title: 'Nightcall', artist: 'Kavinsky', app: 'Spotify', status: MediaPlaybackStatus.playing, durationMs: 258000);
      bridge.snap = const SensorSnapshot(onCall: false, headphones: true, nowPlaying: track);
      await sensors.start(drivingDetection: false, mediaPlayback: false);
      expect(sensors.mediaMode, MediaMode.off);
      expect(sensors.state.nowPlaying, isNull);
      bridge.emit(const MediaChanged(track));
      await _wait();
      expect(sensors.state.nowPlaying, isNull, reason: 'ignored while off');

      final out = <SensorState>[];
      sensors.changes.listen(out.add);
      expect(await sensors.setMediaPlayback(true), MediaMode.active);
      await _wait();
      expect(out.last.nowPlaying?.title, 'Nightcall');
      expect(out.last.nowPlaying?.status, MediaPlaybackStatus.playing);

      const paused = NowPlaying(title: 'Nightcall', artist: 'Kavinsky', app: 'Spotify', status: MediaPlaybackStatus.paused, durationMs: 258000);
      bridge.emit(const MediaChanged(paused));
      await _wait();
      expect(out.last.nowPlaying?.status, MediaPlaybackStatus.paused);

      expect(await sensors.setMediaPlayback(false), MediaMode.off);
      await _wait();
      expect(sensors.state.nowPlaying, isNull);
      expect(bridge.mediaUpdates, [true, false]);
    });

    test('media playback without notification access reports noPermission until granted and refreshed', () async {
      const track = NowPlaying(title: 'Veridis Quo', artist: 'Daft Punk', status: MediaPlaybackStatus.playing);
      bridge.mediaAccess = false;
      bridge.snap = const SensorSnapshot(onCall: false, headphones: false, nowPlaying: track);
      await sensors.start(drivingDetection: false, mediaPlayback: true);
      expect(sensors.mediaMode, MediaMode.noPermission);
      expect(sensors.state.nowPlaying, isNull);

      bridge.mediaAccess = true;
      expect(await sensors.refreshMediaAccess(true), MediaMode.active);
      await _wait();
      expect(sensors.state.nowPlaying?.title, 'Veridis Quo');
    });

    test('phone notification forwarding stays off until enabled, emits notifications, and stops when turned off', () async {
      const sample = PhoneNotificationEventData(
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'Dinner at 8?',
        category: 'msg',
        postedAt: 1765044125000,
      );
      const removedSample = PhoneNotificationRemovedEventData(
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'Dinner at 8?',
        category: 'msg',
        reason: PhoneNotificationRemoveReason.click,
        postedAt: 1765044125000,
        removedAt: 1765044190000,
      );
      bridge.activeNotifs = [sample];
      await sensors.start(drivingDetection: false, phoneNotifications: false);
      expect(sensors.notificationMode, NotificationForwardMode.off);
      expect(await sensors.activeNotifications(), isEmpty);

      final received = <PhoneNotificationEventData>[];
      final removed = <PhoneNotificationRemovedEventData>[];
      final sub = sensors.notifications.listen(received.add);
      final removedSub = sensors.notificationsRemoved.listen(removed.add);
      bridge.emit(const NotificationReceived(sample));
      bridge.emit(const NotificationRemoved(removedSample));
      await _wait();
      expect(received, isEmpty, reason: 'ignored while off');
      expect(removed, isEmpty, reason: 'ignored while off');

      expect(await sensors.setPhoneNotifications(true), NotificationForwardMode.active);
      expect((await sensors.activeNotifications()).single.title, 'Alex');
      bridge.emit(const NotificationReceived(sample));
      bridge.emit(const NotificationRemoved(removedSample));
      await _wait();
      expect(received, hasLength(1));
      expect(received.single.id, '0|com.whatsapp|1');
      expect(received.single.packageName, 'com.whatsapp');
      expect(received.single.text, 'Dinner at 8?');
      expect(removed, hasLength(1));
      expect(removed.single.id, '0|com.whatsapp|1');
      expect(removed.single.reason, PhoneNotificationRemoveReason.click);

      expect(await sensors.setPhoneNotifications(false), NotificationForwardMode.off);
      expect(await sensors.activeNotifications(), isEmpty);
      bridge.emit(const NotificationReceived(sample));
      bridge.emit(const NotificationRemoved(removedSample));
      await _wait();
      expect(received, hasLength(1));
      expect(removed, hasLength(1));
      expect(bridge.notificationUpdates, [true, false]);
      await sub.cancel();
      await removedSub.cancel();
    });

    test('phone notification forwarding without notification access reports noPermission until granted and refreshed', () async {
      bridge.notificationAccess = false;
      await sensors.start(drivingDetection: false, phoneNotifications: true);
      expect(sensors.notificationMode, NotificationForwardMode.noPermission);
      expect(await sensors.activeNotifications(), isEmpty);

      bridge.notificationAccess = true;
      expect(await sensors.refreshNotificationAccess(true), NotificationForwardMode.active);
    });
  });

  group('Presence', () {
    test('the frame carries the sensors, and leaves unknown ones out', () {
      const p = Presence(sensors: SensorState(driving: true, drivingSource: DrivingSource.activity, onCall: false));
      final j = p.toFrame().toJson();
      expect(j['driving'], isTrue);
      expect(j['drivingSource'], 'activity');
      expect(j['onCall'], isFalse);
      expect(j.containsKey('headphones'), isFalse);
      final unknown = const Presence(sensors: SensorState(drivingSource: DrivingSource.speed)).toEvent().toJson();
      expect(unknown.containsKey('driving'), isFalse);
      expect(unknown.containsKey('drivingSource'), isFalse, reason: 'no source without a value');
    });

    test('a sensor change is worth telling, offline too', () {
      const a = Presence();
      final b = a.copyWith(sensors: const SensorState(headphones: true));
      expect(b.differsFrom(a), isTrue);
      expect(b.visiblyDiffersFrom(a), isTrue);
      expect(a.copyWith(sensors: const SensorState()).differsFrom(a), isFalse);
      const track = NowPlaying(title: 'Nightcall', artist: 'Kavinsky', status: MediaPlaybackStatus.playing);
      final c = a.copyWith(sensors: const SensorState(nowPlaying: track));
      expect(c.differsFrom(a), isTrue);
      expect(c.toFrame().toJson()['nowPlaying'], {'title': 'Nightcall', 'artist': 'Kavinsky', 'status': 'playing'});
      expect(a.toFrame().toJson().containsKey('nowPlaying'), isFalse);
    });
  });

  group('Companion', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('sensor changes go to the desktop as presence frames; driving refuses toys on the phone', () async {
      final bridge = FakeSensorBridge();
      final sensors = PhoneSensors(bridge: bridge, speed: FakeSpeedSource(), debounce: const Duration(milliseconds: 20));
      h = await Harness.create(sensors: sensors);
      await h.core.settings.load();
      await h.core.settings.update(drivingDetection: true);
      await h.core.init();
      await h.online();
      await h.settle();
      final frame = h.desktop.next<PresenceFrame>();
      bridge.emit(const ActivityTransition(Activity.vehicle, entering: true));
      final f = await frame;
      expect(f.driving, isTrue);
      expect(f.drivingSource, DrivingSource.activity);
      expect(f.onCall, isFalse);
      expect(f.headphones, isFalse);
      expect(h.core.drivingGuard.active, isTrue);
      expect(h.core.drivingMode, DrivingMode.activity);
    });

    test('a drive that starts offline is queued as a presence event', () async {
      final bridge = FakeSensorBridge();
      final sensors = PhoneSensors(bridge: bridge, speed: FakeSpeedSource(), debounce: const Duration(milliseconds: 20));
      h = await Harness.create(sensors: sensors);
      h.desktop.up = false;
      await h.core.settings.load();
      await h.core.settings.update(drivingDetection: true);
      await h.core.init();
      bridge.emit(const ActivityTransition(Activity.vehicle, entering: true));
      await h.settle();
      expect(h.core.queuedCount, 1);
    });

    test('media playback changes go to the desktop as presence frames when enabled', () async {
      final bridge = FakeSensorBridge();
      final sensors = PhoneSensors(bridge: bridge, speed: FakeSpeedSource(), debounce: const Duration(milliseconds: 20));
      h = await Harness.create(sensors: sensors);
      await h.core.settings.load();
      await h.core.settings.update(mediaPlayback: true);
      await h.core.init();
      await h.online();
      await h.settle();
      final frame = h.desktop.next<PresenceFrame>();
      bridge.emit(const MediaChanged(NowPlaying(title: 'Nightcall', artist: 'Kavinsky', app: 'Spotify', status: MediaPlaybackStatus.playing)));
      final f = await frame;
      expect(f.nowPlaying?.title, 'Nightcall');
      expect(f.nowPlaying?.artist, 'Kavinsky');
      expect(f.nowPlaying?.app, 'Spotify');
      expect(f.nowPlaying?.status, MediaPlaybackStatus.playing);
      expect(h.core.mediaMode, MediaMode.active);
    });

    test('phone notifications are forwarded as events when online and active notifications are served via phone-notifications.list', () async {
      const sample = PhoneNotificationEventData(
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'On my way',
        category: 'msg',
        postedAt: 1765044125000,
      );
      const removedSample = PhoneNotificationRemovedEventData(
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'On my way',
        category: 'msg',
        reason: PhoneNotificationRemoveReason.click,
        postedAt: 1765044125000,
        removedAt: 1765044190000,
      );
      final bridge = FakeSensorBridge()..activeNotifs = [sample];
      final sensors = PhoneSensors(bridge: bridge, speed: FakeSpeedSource(), debounce: const Duration(milliseconds: 20));
      h = await Harness.create(sensors: sensors);
      await h.core.settings.load();
      await h.core.settings.update(phoneNotifications: true);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, contains('phone-notifications'));
      await h.online();
      await h.settle();

      final ev = h.desktop.next<EventFrame>();
      bridge.emit(const NotificationReceived(sample));
      final frame = await ev;
      expect(frame.name, EventName.phoneNotification);
      final data = frame.data as PhoneNotificationEventData;
      expect(data.id, '0|com.whatsapp|1');
      expect(data.packageName, 'com.whatsapp');
      expect(data.app, 'WhatsApp');
      expect(data.title, 'Alex');
      expect(data.text, 'On my way');
      expect(data.postedAt, 1765044125000);

      final remEv = h.desktop.next<EventFrame>();
      bridge.emit(const NotificationRemoved(removedSample));
      final remFrame = await remEv;
      expect(remFrame.name, EventName.phoneNotificationRemoved);
      final remData = remFrame.data as PhoneNotificationRemovedEventData;
      expect(remData.id, '0|com.whatsapp|1');
      expect(remData.reason, PhoneNotificationRemoveReason.click);
      expect(remData.removedAt, 1765044190000);

      final res = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(const CallFrame(seq: 0, id: 'pn-list', ability: 'phone-notifications', method: 'list', args: {}));
      final answer = await res;
      expect(answer.ok, isTrue);
      expect(answer.value, {
        'notifications': [
          {
            'id': '0|com.whatsapp|1',
            'packageName': 'com.whatsapp',
            'app': 'WhatsApp',
            'title': 'Alex',
            'text': 'On my way',
            'category': 'msg',
            'postedAt': 1765044125000,
          },
        ],
      });
    });

    test('phone notifications arriving offline are not queued into the outbox', () async {
      const sample = PhoneNotificationEventData(packageName: 'com.whatsapp', title: 'Alex', text: 'Offline ping', postedAt: 1765044125000);
      const removedSample = PhoneNotificationRemovedEventData(
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        reason: PhoneNotificationRemoveReason.dismissed,
        removedAt: 1765044190000,
      );
      final bridge = FakeSensorBridge();
      final sensors = PhoneSensors(bridge: bridge, speed: FakeSpeedSource(), debounce: const Duration(milliseconds: 20));
      h = await Harness.create(sensors: sensors);
      h.desktop.up = false;
      await h.core.settings.load();
      await h.core.settings.update(phoneNotifications: true);
      await h.core.init();
      bridge.emit(const NotificationReceived(sample));
      bridge.emit(const NotificationRemoved(removedSample));
      await h.settle();
      expect(h.core.queuedCount, 0);
    });
  });
}
