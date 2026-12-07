// Bluetooth toys: the Lovense protocol, the toy manager against a fake BLE transport, and the
// `toys` ability's rules (caps, playback, the dead-man stop, driving, Stop, events).
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:companion/src/abilities/toys.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/store/store.dart';
import 'package:companion/src/toys/ble.dart';
import 'package:companion/src/toys/toy_manager.dart';
import 'package:companion/src/toys/toy_protocol.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'companion_test.dart' show serveDesktop;
import 'support/fakes.dart';

const nordic = LovenseProtocol.nordicUart;
const lovenseServices = [
  GattService(nordic, [
    GattCharacteristic('6e400002-b5a3-f393-e0a9-e50e24dcca9e', write: true, writeWithoutResponse: true),
    GattCharacteristic('6e400003-b5a3-f393-e0a9-e50e24dcca9e', notify: true),
  ]),
];

/// A Bluetooth stack with Lovense toys that answer `DeviceType;` and `Battery;`.
class FakeBle implements BleTransport {
  BleState current = BleState.ready;
  bool grant = true;
  final Map<String, String> models = {};
  final Set<String> unreachable = {};
  final List<(String, String)> writes = [];
  final Map<String, StreamController<bool>> _conn = {};
  final Map<String, StreamController<Uint8List>> _rx = {};
  StreamController<ToyAdvert>? _scan;
  int connects = 0;
  int disconnects = 0;

  List<String> writesTo(String id) => [for (final w in writes) if (w.$1 == id) w.$2];
  List<String> vibrations(String id) => writesTo(id).where((w) => w.startsWith('Vibrate')).toList();

  void advertise(ToyAdvert a) => _scan?.add(a);

  /// The toy walks out of range.
  void lose(String id) => _conn[id]?.add(false);

  @override
  Future<BleState> state() async => current;

  @override
  Future<bool> requestPermission() async {
    if (grant) current = BleState.ready;
    return grant;
  }

  @override
  Stream<ToyAdvert> scan() {
    _scan = StreamController<ToyAdvert>.broadcast();
    return _scan!.stream;
  }

  @override
  Future<void> stopScan() async {
    await _scan?.close();
    _scan = null;
  }

  @override
  Future<List<GattService>> connect(String deviceId, {Duration timeout = const Duration(seconds: 15)}) async {
    connects++;
    if (unreachable.contains(deviceId)) throw StateError('unreachable');
    return lovenseServices;
  }

  @override
  Future<void> disconnect(String deviceId) async => disconnects++;

  @override
  Stream<bool> connection(String deviceId) => (_conn[deviceId] ??= StreamController<bool>.broadcast()).stream;

  @override
  Future<void> write(String deviceId, ToyChannel channel, Uint8List data) async {
    final text = ascii.decode(data);
    writes.add((deviceId, text));
    final rx = _rx[deviceId];
    if (rx == null) return;
    if (text == 'DeviceType;') rx.add(Uint8List.fromList(ascii.encode('${models[deviceId] ?? 'S'}:11:0082059AD3BD;')));
    if (text == 'Battery;') rx.add(Uint8List.fromList(ascii.encode('85;')));
  }

  @override
  Future<Stream<Uint8List>> replies(String deviceId, ToyChannel channel) async => (_rx[deviceId] = StreamController<Uint8List>.broadcast()).stream;
}

const lush = ToyAdvert(deviceId: 'AA:BB', name: 'LVS-S123', services: [nordic]);
const hush = ToyAdvert(deviceId: 'CC:DD', name: 'LVS-Z36D');

Future<AbilityError> refused(Future<Object?> f) async {
  try {
    await f;
  } on AbilityError catch (e) {
    return e;
  }
  fail('expected an AbilityError');
}

void main() {
  group('Lovense protocol', () {
    const p = LovenseProtocol();
    String text(List<Uint8List> cmds) => cmds.map(ascii.decode).join();

    test('Vibrate:N; with N = 0..20, Vibrate:0; to stop', () {
      expect(text(p.vibrate(0)), 'Vibrate:0;');
      expect(text(p.vibrate(0.5)), 'Vibrate:10;');
      expect(text(p.vibrate(1)), 'Vibrate:20;');
      expect(text(p.vibrate(0.33)), 'Vibrate:7;');
      expect(LovenseProtocol.level(0.02), 0);
      expect(LovenseProtocol.level(0.03), 1);
      expect(LovenseProtocol.level(1.5), 20, reason: 'never above the toy\'s top step');
      expect(text(p.stop()), 'Vibrate:0;');
    });

    test('Battery; and DeviceType; queries and their replies', () {
      expect(ascii.decode(p.batteryQuery!), 'Battery;');
      expect(ascii.decode(p.identifyQuery!), 'DeviceType;');
      expect(p.parseBattery('85;'), 85);
      expect(p.parseBattery('s64;'), 64);
      expect(p.parseBattery('OK;'), isNull);
      expect(p.parseBattery('250;'), isNull);
      expect(p.parseModel('Z:11:0082059AD3BD;'), 'Z');
      expect(p.parseModel('OK;'), isNull);
      expect(p.modelName('S', null), 'Lovense Lush');
      expect(p.modelName('Q', null), 'Lovense Q');
      expect(p.modelName(null, 'LVS-X'), 'Lovense');
    });

    test('knows its toys by name or service, and finds the command channel in old and new services', () {
      expect(p.matches(const ToyAdvert(deviceId: 'x', name: 'LVS-Z36D')), isTrue);
      expect(p.matches(const ToyAdvert(deviceId: 'x', services: ['5a300001-0023-4bd4-bbd5-a6920e4c5653'])), isTrue);
      expect(p.matches(const ToyAdvert(deviceId: 'x', name: 'Fitbit')), isFalse);
      final old = p.channel(lovenseServices)!;
      expect((old.service, old.tx, old.rx, old.withoutResponse), (nordic, '6e400002-b5a3-f393-e0a9-e50e24dcca9e', '6e400003-b5a3-f393-e0a9-e50e24dcca9e', true));
      final newer = p.channel(const [
        GattService('0000180f-0000-1000-8000-00805f9b34fb', [GattCharacteristic('00002a19-0000-1000-8000-00805f9b34fb', notify: true)]),
        GattService('5a300001-0023-4bd4-bbd5-a6920e4c5653', [
          GattCharacteristic('5a300003-0023-4bd4-bbd5-a6920e4c5653', notify: true),
          GattCharacteristic('5a300002-0023-4bd4-bbd5-a6920e4c5653', write: true),
        ]),
      ])!;
      expect((newer.tx, newer.rx, newer.withoutResponse), ('5a300002-0023-4bd4-bbd5-a6920e4c5653', '5a300003-0023-4bd4-bbd5-a6920e4c5653', false));
      expect(p.channel(const [GattService('0000180f-0000-1000-8000-00805f9b34fb', [])]), isNull);
    });

    test('is the only brand so far, behind the interface', () {
      expect(toyProtocols.map((p) => p.brand), ['Lovense']);
      expect(protocolFor('Lovense'), isA<LovenseProtocol>());
      expect(protocolFor('Nobody'), isNull);
    });
  });

  group('ToyManager', () {
    late FakeBle ble;
    late MemoryDocStore docs;
    setUp(() {
      ble = FakeBle();
      docs = MemoryDocStore();
    });
    ToyManager make() => ToyManager(ble: ble, docs: docs, queryTimeout: const Duration(milliseconds: 200), reconnectMin: const Duration(milliseconds: 20), reconnectMax: const Duration(milliseconds: 40));

    test('scans for known brands only, pairs, learns the model and battery, and remembers', () async {
      final m = make();
      final found = <ToyAdvert>[];
      final sub = m.scan().listen(found.add);
      ble.advertise(lush);
      ble.advertise(const ToyAdvert(deviceId: 'EE', name: 'Headphones'));
      ble.advertise(lush);
      await Future<void>.delayed(Duration.zero);
      expect(found.map((a) => a.deviceId), ['AA:BB']);
      await sub.cancel();

      final connected = <String>[];
      m.onConnected = (t) => connected.add(t.name);
      final t = await m.pair(lush);
      expect(t.name, 'Lovense Lush');
      expect(t.model, 'S');
      expect(t.id, matches(RegExp(r'^[a-z0-9-]{1,32}$')));
      expect(m.isConnected(t.id), isTrue);
      expect(m.battery(t.id), 85);
      expect(connected, ['Lovense Lush']);

      final again = make();
      await again.load();
      expect(again.toys.single.toJson(), t.toJson());
      expect(again.isConnected(t.id), isFalse);
    });

    test('a lost toy is reported, and reconnects while wanted', () async {
      final m = make();
      final t = await m.pair(lush);
      await m.setWanted(true);
      final lost = <(String, String)>[];
      final back = Completer<void>();
      m.onLost = (t, reason) => lost.add((t.name, reason));
      m.onConnected = (_) => back.complete();
      ble.lose('AA:BB');
      await Future<void>.delayed(Duration.zero);
      expect(lost, [('Lovense Lush', ToyLost.lost)]);
      expect(m.isConnected(t.id), isFalse);
      await back.future.timeout(const Duration(seconds: 2));
      expect(m.isConnected(t.id), isTrue);
      expect(ble.writesTo('AA:BB'), contains('Vibrate:0;'), reason: 'a fresh connection starts still');
    });

    test('not wanted: remembered toys stay free; switching off stops and lets them go', () async {
      final m = make();
      final t = await m.pair(lush);
      await m.setWanted(true);
      final lost = <String>[];
      m.onLost = (_, r) => lost.add(r);
      await m.setWanted(false);
      expect(ble.writesTo('AA:BB').last, 'Vibrate:0;');
      expect(m.isConnected(t.id), isFalse);
      expect(lost, [ToyLost.switchedOff]);
      ble.lose('AA:BB');
      await Future<void>.delayed(const Duration(milliseconds: 60));
      expect(m.isConnected(t.id), isFalse, reason: 'no reconnect while not wanted');
    });

    test('forget stops the toy and removes it', () async {
      final m = make();
      final t = await m.pair(lush);
      await m.forget(t.id);
      expect(ble.writesTo('AA:BB').last, 'Vibrate:0;');
      expect(m.toys, isEmpty);
      expect(await docs.read('toys'), isEmpty);
    });

    test('a toy\'s own caps are saved, survive a restart, and can be cleared; toys saved before them have none', () async {
      // Remembered by an older app: no caps, so the phone's global ones apply as before.
      await docs.write('toys', [
        {'id': 'abc123', 'deviceId': 'AA:BB', 'brand': 'Lovense', 'name': 'Lovense Lush', 'model': 'S'},
      ]);
      final m = make();
      await m.load();
      expect((m.toys.single.maxStrength, m.toys.single.maxDurationMs), (null, null));

      final before = await m.setCaps('abc123', maxStrength: 0.4, maxDurationMs: 30000);
      expect(before?.maxStrength, isNull);
      final again = make();
      await again.load();
      expect((again.toys.single.maxStrength, again.toys.single.maxDurationMs), (0.4, 30000));

      await again.setCaps('abc123', clearStrength: true);
      final third = make();
      await third.load();
      expect((third.toys.single.maxStrength, third.toys.single.maxDurationMs), (null, 30000));

      // Out of range or junk in the file is held to range or dropped.
      await docs.write('toys', [
        {'id': 'abc123', 'deviceId': 'AA:BB', 'brand': 'Lovense', 'name': 'Lovense Lush', 'maxStrength': 7, 'maxDurationMs': 'long'},
      ]);
      final fourth = make();
      await fourth.load();
      expect((fourth.toys.single.maxStrength, fourth.toys.single.maxDurationMs), (1.0, null));
      expect(await m.setCaps('nope', maxStrength: 0.1), isNull);
    });
  });

  group('toys ability', () {
    late FakeBle ble;
    late ToyManager toys;
    late DrivingGuard driving;
    late bool on;
    late ToyCaps phoneCaps;
    late List<EventData> events;
    late List<bool> playing;
    late RememberedToy lushToy;

    setUp(() async {
      ble = FakeBle();
      toys = ToyManager(ble: ble, docs: MemoryDocStore(), queryTimeout: const Duration(milliseconds: 200));
      driving = DrivingGuard();
      on = true;
      phoneCaps = const ToyCaps(1, 600000);
      events = [];
      playing = [];
      lushToy = await toys.pair(lush);
      ble.writes.clear();
    });

    ToysAbility make() => ToysAbility(
          toys: toys,
          on: () => on,
          caps: () => phoneCaps,
          drivingGuard: driving,
          sendEvent: (e) async => events.add(e),
          onPlayingChanged: playing.add,
          now: () => 1000,
        );

    test('list and status show the connected toys with their phone ids', () async {
      final a = make();
      expect(await a.call('list', {}), {
        'toys': [
          {
            'id': lushToy.id,
            'name': 'Lovense Lush',
            'features': ['vibrate'],
            'battery': 85,
            'caps': {'maxStrength': 1.0, 'maxDurationMs': 600000},
          },
        ],
      });
      expect(await a.call('status', {}), containsPair('maxStrength', 1.0));
      expect(a.enabled, isTrue);
      on = false;
      expect(a.enabled, isFalse, reason: 'offered in hello only while the user allows it');
    });

    test('applies the stricter of the desktop caps and the phone caps', () {
      fakeAsync((async) {
        phoneCaps = const ToyCaps(0.3, 600000);
        final a = make();
        Object? r;
        a.call('vibrate', {
          'strength': 0.9,
          'durationMs': 20000,
          'caps': {'maxStrength': 0.5, 'maxDurationMs': 5000},
        }).then((v) => r = v);
        async.flushMicrotasks();
        expect(r, {
          'id': '1000-0',
          'toys': [
            {
              'id': lushToy.id,
              'name': 'Lovense Lush',
              'caps': {'maxStrength': 0.3, 'maxDurationMs': 5000},
            },
          ],
          'strength': 0.3,
          'durationMs': 5000,
          'clamped': true,
        });
        expect(ble.vibrations('AA:BB'), ['Vibrate:6;']);
        async.elapse(const Duration(milliseconds: 4999));
        expect(ble.vibrations('AA:BB'), ['Vibrate:6;']);
        async.elapse(const Duration(milliseconds: 2));
        expect(ble.vibrations('AA:BB'), ['Vibrate:6;', 'Vibrate:0;'], reason: 'stops at the cap');
        expect(playing, [true, false]);
      });
    });

    test('a desktop that sends no caps, or absurd ones, still gets the phone\'s', () async {
      phoneCaps = const ToyCaps(0.4, 30000);
      final a = make();
      final r1 = await a.call('vibrate', {'strength': 1, 'durationMs': 99999999}) as Map;
      expect((r1['strength'], r1['durationMs']), (0.4, 30000));
      final r2 = await a.call('vibrate', {
        'strength': 1,
        'durationMs': 1000,
        'caps': {'maxStrength': 7, 'maxDurationMs': -1},
      }) as Map;
      expect((r2['strength'], r2['durationMs']), (0.4, 1000));
      await a.stopAll();
    });

    test('plays a pattern on the phone, repeated, then stops', () {
      fakeAsync((async) {
        final a = make();
        Object? r;
        a.call('pattern', {
          'steps': [
            {'strength': 1, 'durationMs': 300},
            {'strength': 0, 'durationMs': 200},
          ],
          'repeat': 2,
          'caps': {'maxStrength': 0.5, 'maxDurationMs': 60000},
        }).then((v) => r = v);
        async.flushMicrotasks();
        expect((r as Map)['durationMs'], 1000);
        expect(r as Map, containsPair('plays', 2));
        async.elapse(const Duration(milliseconds: 1100));
        expect(ble.vibrations('AA:BB'), ['Vibrate:10;', 'Vibrate:0;', 'Vibrate:10;', 'Vibrate:0;', 'Vibrate:0;']);
        expect(a.playing, isFalse);
      });
    });

    test('the dead-man stop: losing the desktop stops a running pattern at once', () {
      fakeAsync((async) {
        final a = make();
        a.linkChanged(true);
        a.call('pattern', {
          'steps': [
            {'strength': 0.5, 'durationMs': 100},
            {'strength': 1, 'durationMs': 100},
          ],
          'repeat': true,
        });
        async.elapse(const Duration(milliseconds: 250));
        final before = ble.vibrations('AA:BB').length;
        a.linkChanged(false);
        async.flushMicrotasks();
        expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
        expect(a.playing, isFalse);
        async.elapse(const Duration(seconds: 5));
        expect(ble.vibrations('AA:BB').length, before + 1, reason: 'nothing plays after the stop');
      });
    });

    test('driving: vibrate and pattern are refused with reason driving; stop, list and status are not', () async {
      final router = CallRouter([make()], guard: driving);
      driving.update(true);
      Future<ResultFrame> call(String method, [Map<String, Object?> args = const {}]) => router.handle(CallFrame(seq: 0, id: method, ability: toysAbility, method: method, args: args));
      for (final m in ['vibrate', 'pattern']) {
        final r = await call(m, {'strength': 0.5, 'durationMs': 100});
        expect(r.ok, isFalse);
        expect(r.error!.code, ErrorCodes.permissionDenied);
        expect(r.error!.details, containsPair('reason', 'driving'));
      }
      expect((await call('stop')).ok, isTrue);
      expect((await call('list')).ok, isTrue);
      expect((await call('status')).ok, isTrue);
      expect(drivingAllowedMethods, containsAll(['list', 'status', 'stop']));
      // The ability checks too, even without the router.
      expect((await refused(make().call('vibrate', {'strength': 0.5, 'durationMs': 100}))).details, containsPair('reason', 'driving'));
    });

    test('Stop (safe-stop) stops every toy through the ability hooks', () {
      fakeAsync((async) {
        final router = CallRouter([make()], guard: driving);
        router.handle(CallFrame(seq: 0, id: 'p', ability: toysAbility, method: 'pattern', args: {
          'steps': [
            {'strength': 1, 'durationMs': 1000},
          ],
          'repeat': true,
        }));
        async.elapse(const Duration(milliseconds: 100));
        router.safeStop();
        async.flushMicrotasks();
        expect(ble.vibrations('AA:BB'), ['Vibrate:20;', 'Vibrate:0;']);
        async.elapse(const Duration(seconds: 3));
        expect(ble.vibrations('AA:BB'), ['Vibrate:20;', 'Vibrate:0;']);
      });
    });

    test('switched off, nothing plays; no toy connected, it says so', () async {
      on = false;
      final e = await refused(make().call('vibrate', {'strength': 0.5, 'durationMs': 100}));
      expect((e.code, e.details?['reason']), (ErrorCodes.permissionDenied, 'ability-off'));
      on = true;
      await toys.forget(lushToy.id);
      final none = await refused(make().call('vibrate', {'strength': 0.5, 'durationMs': 100}));
      expect((none.code, none.details?['reason']), (ErrorCodes.capabilityFailed, 'no-toy'));
    });

    test('targets a toy by id or name; another name is NOT_FOUND', () async {
      ble.models['CC:DD'] = 'Z';
      final hushToy = await toys.pair(hush);
      ble.writes.clear();
      final a = make();
      final r = await a.call('vibrate', {'strength': 0.5, 'durationMs': 100, 'toy': 'hush'}) as Map;
      expect(r['toys'], [
        {
          'id': hushToy.id,
          'name': 'Lovense Hush',
          'caps': {'maxStrength': 1.0, 'maxDurationMs': 600000},
        },
      ]);
      expect(ble.vibrations('AA:BB'), isEmpty);
      await a.call('stop', {'toy': lushToy.id});
      expect(ble.writesTo('AA:BB'), ['Vibrate:0;']);
      expect((await refused(a.call('stop', {'toy': 'domi'}))).code, ErrorCodes.notFound);
      await a.stopAll();
    });

    test('events: toy-connected and toy-disconnected go to the desktop only while online and allowed', () async {
      final a = make();
      await toys.setWanted(true);
      expect(events, isEmpty, reason: 'offline: the desktop hears about the toys when the link comes up');
      await a.linkChanged(true);
      expect(events.single, isA<ToyConnectedEventData>());
      final c = events.single as ToyConnectedEventData;
      expect((c.id, c.label, c.battery), (lushToy.id, 'Lovense Lush', 85));
      expect(c.features, [ToyFeature.vibrate]);
      events.clear();
      ble.lose('AA:BB');
      await Future<void>.delayed(Duration.zero);
      final d = events.single as ToyDisconnectedEventData;
      expect((d.id, d.label, d.reason), (lushToy.id, 'Lovense Lush', ToyLostReason.lost));
      expect(d.toJson(), {'id': lushToy.id, 'label': 'Lovense Lush', 'reason': 'lost'});
      // The protocol package accepts what the phone sends.
      expect(ToyConnectedEventData.fromJson(c.toJson()).toJson(), c.toJson());
      events.clear();
      on = false;
      await a.linkChanged(false);
      await a.linkChanged(true);
      expect(events, isEmpty, reason: 'nothing is announced while the desktop may not use the toys');
    });

    test('a toy lost mid-run ends its run', () async {
      final a = make();
      await a.call('pattern', {
        'steps': [
          {'strength': 1, 'durationMs': 100},
        ],
        'repeat': true,
      });
      expect(a.playing, isTrue);
      ble.lose('AA:BB');
      await Future<void>.delayed(Duration.zero);
      expect(a.playing, isFalse);
      expect(playing, [true, false]);
    });
  });

  group('toys ability: per-toy caps', () {
    late FakeBle ble;
    late ToyManager toys;
    late RememberedToy lushToy;
    late RememberedToy hushToy;

    setUp(() async {
      ble = FakeBle()..models['CC:DD'] = 'Z';
      toys = ToyManager(ble: ble, docs: MemoryDocStore(), queryTimeout: const Duration(milliseconds: 200));
      lushToy = await toys.pair(lush);
      hushToy = await toys.pair(hush);
      ble.writes.clear();
    });

    ToysAbility make({ToyCaps phone = const ToyCaps(1, 600000)}) => ToysAbility(
          toys: toys,
          on: () => true,
          caps: () => phone,
          drivingGuard: DrivingGuard(),
          sendEvent: (e) async {},
          now: () => 1000,
        );

    test('list reports each toy\'s caps: the stricter of the phone\'s and its own', () async {
      await toys.setCaps(lushToy.id, maxStrength: 0.2);
      await toys.setCaps(hushToy.id, maxStrength: 0.9, maxDurationMs: 5000);
      final r = await make(phone: const ToyCaps(0.5, 60000)).call('list', {}) as Map;
      expect([for (final t in r['toys'] as List) (t as Map)['caps']], [
        {'maxStrength': 0.2, 'maxDurationMs': 60000},
        {'maxStrength': 0.5, 'maxDurationMs': 5000},
      ]);
    });

    test('min(desktop caps, phone caps, toy caps): a vibrate above one toy\'s cap is lowered on that toy only', () async {
      await toys.setCaps(lushToy.id, maxStrength: 0.2);
      final a = make(phone: const ToyCaps(0.8, 600000));
      final r = await a.call('vibrate', {
        'strength': 1,
        'durationMs': 1000,
        'caps': {'maxStrength': 0.6, 'maxDurationMs': 60000},
      }) as Map;
      expect(ble.vibrations('AA:BB'), ['Vibrate:4;'], reason: 'Lush: its own 20%');
      expect(ble.vibrations('CC:DD'), ['Vibrate:12;'], reason: "Hush: the desktop's 60%");
      expect((r['strength'], r['durationMs'], r['clamped']), (0.6, 1000, true));
      expect([for (final t in r['toys'] as List) (t as Map)['caps']], [
        {'maxStrength': 0.2, 'maxDurationMs': 60000},
        {'maxStrength': 0.6, 'maxDurationMs': 60000},
      ]);
      expect((await a.call('status', {}) as Map)['playing'], 1, reason: 'one call is one playing item');
      await a.stopAll();
    });

    test('a pattern is cut at a toy\'s own length while the other toy plays on', () {
      fakeAsync((async) {
        toys.setCaps(hushToy.id, maxDurationMs: 5000);
        async.flushMicrotasks();
        final a = make();
        Object? r;
        a.call('pattern', {
          'steps': [
            {'strength': 0.5, 'durationMs': 500},
            {'strength': 0, 'durationMs': 500},
          ],
          'repeat': true,
          'caps': {'maxStrength': 1, 'maxDurationMs': 20000},
        }).then((v) => r = v);
        async.flushMicrotasks();
        expect((r as Map)['durationMs'], 20000);
        async.elapse(const Duration(milliseconds: 5100));
        expect(ble.vibrations('CC:DD').last, 'Vibrate:0;');
        final hushWrites = ble.vibrations('CC:DD').length;
        final lushWrites = ble.vibrations('AA:BB').length;
        expect(a.playing, isTrue);
        async.elapse(const Duration(seconds: 5));
        expect(ble.vibrations('CC:DD').length, hushWrites, reason: 'Hush stopped for good at its 5 s');
        expect(ble.vibrations('AA:BB').length, greaterThan(lushWrites), reason: 'Lush plays on');
        async.elapse(const Duration(seconds: 11));
        expect(a.playing, isFalse, reason: "Lush stops at the desktop's 20 s");
        expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      });
    });

    test('a 0% toy cap keeps that toy still', () async {
      await toys.setCaps(lushToy.id, maxStrength: 0);
      final a = make();
      await a.call('vibrate', {'strength': 0.5, 'durationMs': 1000});
      expect(ble.vibrations('AA:BB'), ['Vibrate:0;']);
      expect(ble.vibrations('CC:DD'), ['Vibrate:10;']);
      await a.stopAll();
    });
  });

  group('the core', () {
    late Harness h;
    late FakeBle ble;
    tearDown(() => h.dispose());

    Future<ResultFrame> roundTrip(String method, Map<String, Object?> args) async {
      final r = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'call-$method', ability: toysAbility, method: method, args: args));
      return r;
    }

    test('toys are offered only once the user lets the desktop use them; a dropped link stops a running pattern', () async {
      ble = FakeBle();
      h = await Harness.create(ble: ble);
      serveDesktop(h.desktop);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, isNot(contains(toysAbility)), reason: 'off by default');
      await h.online();
      final t = await h.core.toys.pair(lush);

      final again = h.desktop.next<HelloFrame>();
      final announced = h.desktop.next<EventFrame>();
      await h.core.setPhoneToys(true);
      expect((await again).abilities, contains(toysAbility));
      await h.online();
      final e = await announced;
      expect((e.name, e.data.toJson()['id']), (EventName.toyConnected, t.id), reason: 'the desktop hears which toys are here');

      final r = await roundTrip('pattern', {
        'steps': [
          {'strength': 0.5, 'durationMs': 1000},
        ],
        'repeat': true,
        'caps': {'maxStrength': 0.5, 'maxDurationMs': 60000},
      });
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(ble.vibrations('AA:BB').last, 'Vibrate:10;');

      // The desktop goes away: the toy stops at once, without waiting for the pattern to end.
      h.desktop.live!.closeFromDesktop(1001);
      await h.settle();
      expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      expect(h.core.calls.find<ToysAbility>()!.playing, isFalse);
    });

    test('the phone\'s Stop stops the toys; switching toys off stops them and lets them go', () async {
      ble = FakeBle();
      h = await Harness.create(ble: ble);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.toys.pair(lush);
      await h.core.setPhoneToys(true);
      await h.online();
      expect((await roundTrip('vibrate', {'strength': 1, 'durationMs': 30000})).ok, isTrue);
      await h.core.safeStop(SafeStopSource.app);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      expect((await roundTrip('vibrate', {'strength': 1, 'durationMs': 30000})).ok, isTrue);
      await h.core.setPhoneToys(false);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      expect(h.core.toys.connected, isEmpty);
      await h.online();
    });

    test('lower phone caps stop what plays', () async {
      ble = FakeBle();
      h = await Harness.create(ble: ble);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.toys.pair(lush);
      await h.core.setPhoneToys(true);
      await h.online();
      expect((await roundTrip('vibrate', {'strength': 1, 'durationMs': 30000})).ok, isTrue);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:20;');
      await h.core.setToyCaps(maxStrength: 0.5);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      final r = await roundTrip('vibrate', {'strength': 1, 'durationMs': 30000});
      expect((r.value as Map)['strength'], 0.5);
      await h.core.safeStop(SafeStopSource.app);
    });

    test('a toy\'s own cap: lowering it stops that toy, raising it does not, and it survives a restart', () async {
      ble = FakeBle()..models['CC:DD'] = 'Z';
      final docs = MemoryDocStore();
      final secrets = MemorySecretStore();
      h = await Harness.create(ble: ble, docs: docs, secrets: secrets);
      final desktop = h.desktop;
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final lushToy = await h.core.toys.pair(lush);
      await h.core.toys.pair(hush);
      await h.core.setPhoneToys(true);
      await h.online();
      expect((await roundTrip('vibrate', {'strength': 0.5, 'durationMs': 30000})).ok, isTrue);
      expect((ble.vibrations('AA:BB').last, ble.vibrations('CC:DD').last), ('Vibrate:10;', 'Vibrate:10;'));

      // Above what applies already (the phone's global cap is 100%, the call asked 50%): a cap of 90% is still a tighter cap, so it stops.
      await h.core.setToyCapsFor(lushToy.id, maxStrength: 0.9);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:0;');
      expect(ble.vibrations('CC:DD').last, 'Vibrate:10;', reason: 'the other toy plays on');
      final writes = ble.vibrations('AA:BB').length;
      expect((await roundTrip('vibrate', {'strength': 1, 'durationMs': 30000})).ok, isTrue);
      expect(ble.vibrations('AA:BB').last, 'Vibrate:18;');
      // Looser: nothing stops.
      await h.core.setToyCapsFor(lushToy.id, clearStrength: true);
      expect(ble.vibrations('AA:BB').length, writes + 1);
      await h.core.setToyCapsFor(lushToy.id, maxStrength: 0.3, maxMs: 10000);
      await h.core.safeStop(SafeStopSource.app);
      await h.dispose();

      // The app restarts: the caps are still there and still enforced.
      h = await Harness.create(ble: ble, docs: docs, secrets: secrets, desktop: desktop);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final back = h.core.toys.byId(lushToy.id)!;
      expect((back.maxStrength, back.maxDurationMs), (0.3, 10000));
      expect(h.core.settings.phoneToys, isTrue);
      await h.core.toys.connectAll();
      final r = await roundTrip('vibrate', {'strength': 1, 'durationMs': 60000, 'toy': lushToy.id});
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(((r.value as Map)['strength'], (r.value as Map)['durationMs']), (0.3, 10000));
      await h.core.safeStop(SafeStopSource.app);
    });
  });

  group('clampToyRun', () {
    test('a loop runs to the cap and is not clamped; repeats beyond the cap are', () {
      final loop = clampToyRun(const [ToyStep(0.5, 100)], null, const ToyCaps(1, 1000));
      expect((loop.durationMs, loop.clamped), (1000, false));
      final over = clampToyRun(const [ToyStep(0.5, 100)], 20, const ToyCaps(1, 1000));
      expect((over.durationMs, over.clamped), (1000, true));
      final step = clampToyRun(const [ToyStep(0.5, 5000)], 1, const ToyCaps(0.2, 1000));
      expect((step.steps.single.strength, step.steps.single.durationMs, step.clamped), (0.2, 1000, true));
    });
  });
}
