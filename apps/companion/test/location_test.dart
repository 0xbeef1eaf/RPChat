// The location ability: rounding, distance, fence bookkeeping, and crossings as events.
import 'dart:convert';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/location.dart';
import 'package:companion/src/location/fences.dart';
import 'package:companion/src/location/geo.dart';
import 'package:companion/src/location/geofence_platform.dart';
import 'package:companion/src/location/location_platform.dart';
import 'package:companion/src/location/location_service.dart';
import 'package:companion/src/protocol/outbox.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_location.dart';
import 'support/fakes.dart';

const ref = 'p/luna';
const t0 = 1765015200000; // 2026-12-06T10:00:00Z

Fence fence(String local, {int addedAt = t0, int? expiresAt, String character = ref, CenterKind kind = CenterKind.point}) => Fence(
      id: '$character:$local',
      characterRef: character,
      centerKind: kind,
      center: const GeoPoint(52.5, 13.4),
      radiusM: 200,
      on: const [GeofenceTransition.exit],
      expiresAt: expiresAt,
      addedAt: addedAt,
    );

Matcher abilityError(String code, [String? reason]) => isA<AbilityError>()
    .having((e) => e.code, 'code', code)
    .having((e) => e.details?['reason'], 'reason', reason ?? anything);

void main() {
  group('geometry', () {
    test('rounds to decimals; 3 decimals is about 100 m', () {
      expect(roundTo(52.520008, 3), 52.52);
      expect(roundTo(13.404954, 3), 13.405);
      expect(roundTo(-0.0004, 3), -0.0);
      expect(roundTo(13.404954, 0), 13);
      expect(roundingErrorM(3), closeTo(55.66, 0.01));
      expect(roundPoint(const GeoPoint(52.520008, 13.404954), 2), const GeoPoint(52.52, 13.4));
    });

    test('haversine: known distances', () {
      expect(haversineKm(const GeoPoint(0, 0), const GeoPoint(0, 1)), closeTo(111.195, 0.01));
      // Berlin Brandenburger Tor to Paris Eiffel Tower: about 878 km.
      expect(haversineKm(const GeoPoint(52.5163, 13.3777), const GeoPoint(48.8584, 2.2945)), closeTo(878.6, 1.5));
      expect(haversineKm(const GeoPoint(10, 10), const GeoPoint(10, 10)), 0);
      // Antipodes do not blow up.
      expect(haversineKm(const GeoPoint(0, 0), const GeoPoint(0, 180)), closeTo(20015.1, 1));
    });

    test('km to one decimal', () {
      expect(roundKm(3.14159), 3.1);
      expect(roundKm(0.04), 0);
      expect(roundKm(12.25), 12.3);
    });
  });

  group('FenceBook', () {
    test('adds, replaces by id, lists newest first and per character', () {
      final b = FenceBook();
      b.add(fence('a', addedAt: t0), t0);
      b.add(fence('b', addedAt: t0 + 1), t0);
      b.add(fence('x', addedAt: t0 + 2, character: 'q/daddi'), t0);
      final r = b.add(fence('a', addedAt: t0 + 3), t0);
      expect(r.replaced?.addedAt, t0);
      expect(b.length, 3);
      expect([for (final f in b.all) f.localId], ['a', 'x', 'b']);
      expect([for (final f in b.forCharacter(ref)) f.localId], ['a', 'b']);
    });

    test('keeps at most $maxFences, dropping the oldest first', () {
      final b = FenceBook();
      for (var i = 0; i < maxFences; i++) {
        b.add(fence('f$i', addedAt: t0 + i), t0);
      }
      final r = b.add(fence('new', addedAt: t0 + 1000), t0);
      expect(b.length, maxFences);
      expect([for (final f in r.evicted) f.localId], ['f0']);
      expect(b.byId('$ref:new'), isNotNull);
      expect(b.byId('$ref:f0'), isNull);
    });

    test('expires fences whose time is up', () {
      final b = FenceBook();
      b.add(fence('soon', expiresAt: t0 + 10), t0);
      b.add(fence('later', expiresAt: t0 + 1000), t0);
      final r = b.add(fence('third'), t0 + 20);
      expect([for (final f in r.evicted) f.localId], ['soon']);
      expect(b.expire(t0 + 1000).single.localId, 'later');
      expect(b.length, 1);
    });

    test('remembers the latest "here" after its fence goes, and survives JSON', () {
      final b = FenceBook();
      b.add(Fence(id: '$ref:t', characterRef: ref, centerKind: CenterKind.here, center: const GeoPoint(1, 2), radiusM: 300, on: const [GeofenceTransition.exit], addedAt: t0), t0);
      b.remove('$ref:t');
      expect(b.anchor(ref), const GeoPoint(1, 2));
      b.add(fence('p', expiresAt: t0 + 5), t0);
      final back = FenceBook.fromJson(jsonDecode(jsonEncode(b.toJson())));
      expect(back.anchor(ref), const GeoPoint(1, 2));
      expect(back.byId('$ref:p')?.expiresAt, t0 + 5);
      back.clear();
      expect(back.anchor(ref), isNull);
    });

    test('what the desktop sees never has the coordinates of home or here', () {
      final home = fence('h', kind: CenterKind.home).toWire();
      final here = fence('n', kind: CenterKind.here).toWire();
      final point = fence('p').toWire();
      expect(home['center'], 'home');
      expect(here['center'], 'here');
      expect(point['center'], {'lat': 52.5, 'lon': 13.4});
      expect(jsonEncode(home).contains('52.5'), isFalse);
      expect(jsonEncode(here).contains('13.4'), isFalse);
    });
  });

  group('LocationAbility', () {
    late FakeLocationPlatform loc;
    late FakeGeofencePlatform geo;
    late LocationService service;
    late LocationAbility ability;
    var on = true;
    var now = t0;

    setUp(() async {
      on = true;
      now = t0;
      loc = FakeLocationPlatform();
      geo = FakeGeofencePlatform();
      service = LocationService(docs: MemoryDocStore(), platform: loc, geofences: geo, now: () => now)..enabled = () => on;
      await service.load();
      ability = LocationAbility(service: service);
    });

    Map<String, Object?> add(String id, {Object center = 'here', num radius = 300, List<String> events = const ['exit'], int? expiresAt, int? dwellMs}) => {
          'id': '$ref:$id',
          'characterRef': ref,
          'center': center,
          'radiusM': radius,
          'on': events,
          'expiresAt': ?expiresAt,
          'dwellMs': ?dwellMs,
        };

    test('is offered only when switched on and permitted', () async {
      expect(ability.enabled, isTrue);
      on = false;
      expect(ability.enabled, isFalse);
      on = true;
      loc.granted = LocationAccess.denied;
      await service.refreshAccess();
      expect(ability.enabled, isFalse);
      loc.granted = LocationAccess.whileInUse;
      await service.refreshAccess();
      expect(ability.enabled, isTrue);
    });

    test('current() rounds on the phone; the accuracy is never finer than the rounding', () async {
      expect(await ability.call('current', {'round': 3}), {'lat': 52.52, 'lon': 13.405, 'accuracyM': 56, 'at': 1765015200000});
      expect(await ability.call('current', {}), containsPair('lat', 52.52));
      expect(await ability.call('current', {'round': 5}), {'lat': 52.52001, 'lon': 13.40495, 'accuracyM': 8, 'at': 1765015200000});
      await expectLater(ability.call('current', {'round': 9}), throwsA(abilityError(ErrorCodes.invalidArgument)));
      loc.error = const LocationUnavailable('location-off', 'location is switched off');
      await expectLater(ability.call('current', {}), throwsA(abilityError(ErrorCodes.capabilityFailed, 'location-off')));
      on = false;
      await expectLater(ability.call('current', {}), throwsA(abilityError(ErrorCodes.permissionDenied)));
    });

    test('distanceFrom: home, here and a fence, to 0.1 km', () async {
      await expectLater(ability.call('distanceFrom', {'from': 'home'}), throwsA(abilityError(ErrorCodes.capabilityFailed, 'no-home')));
      await expectLater(ability.call('distanceFrom', {'from': 'here', 'characterRef': ref}), throwsA(abilityError(ErrorCodes.capabilityFailed, 'no-here')));
      // Home is where the phone is now; then the phone moves about 1.1 km north.
      await service.setHomeHere();
      await ability.call('geofenceAdd', add('tether'));
      await ability.call('geofenceAdd', add('ring', center: {'lat': 52.52, 'lon': 13.405}));
      loc.fix = const Fix(point: GeoPoint(52.530008, 13.404954), accuracyM: 8, at: t0 + 1);
      expect(await ability.call('distanceFrom', {'from': 'home'}), {'km': 1.1});
      expect(await ability.call('distanceFrom', {'from': 'here', 'characterRef': ref}), {'km': 1.1});
      expect(await ability.call('distanceFrom', {'from': 'fence', 'id': '$ref:ring'}), {'km': 1.1});
      await expectLater(ability.call('distanceFrom', {'from': 'fence', 'id': '$ref:nope'}), throwsA(abilityError('NOT_FOUND')));
    });

    test('geofenceAdd checks the fence, resolves "here" on the phone and registers it with the OS', () async {
      await expectLater(ability.call('geofenceAdd', add('t', radius: 149)), throwsA(abilityError(ErrorCodes.invalidArgument)));
      await expectLater(ability.call('geofenceAdd', add('t', events: [])), throwsA(abilityError(ErrorCodes.invalidArgument)));
      await expectLater(ability.call('geofenceAdd', {...add('t'), 'characterRef': 'q/daddi'}), throwsA(abilityError(ErrorCodes.invalidArgument)));
      await expectLater(ability.call('geofenceAdd', add('t', expiresAt: t0)), throwsA(abilityError(ErrorCodes.invalidArgument)));
      await expectLater(ability.call('geofenceAdd', add('t', center: 'home')), throwsA(abilityError(ErrorCodes.capabilityFailed, 'no-home')));
      expect(geo.registered, isEmpty);

      final r = await ability.call('geofenceAdd', add('t', events: ['dwell', 'exit'])) as Map;
      expect(r['fence'], {
        'id': '$ref:t',
        'center': 'here',
        'radiusM': 300,
        'on': ['dwell', 'exit'],
        'dwellMs': defaultDwellMs,
        'expiresAt': null,
        'addedAt': t0,
      });
      expect(r['evicted'], isEmpty);
      expect(geo.registered['$ref:t']!.center, loc.fix.point, reason: '"here" is the full-precision fix, kept on the phone');
      expect(geo.registerCalls.single.initial, isTrue);
      expect(service.book.anchor(ref), loc.fix.point);
    });

    test('geofences need "Allow all the time"', () async {
      loc.granted = LocationAccess.whileInUse;
      await service.refreshAccess();
      await expectLater(ability.call('geofenceAdd', add('t')), throwsA(abilityError(ErrorCodes.permissionDenied, 'background-location')));
    });

    test('an OS refusal leaves nothing behind', () async {
      await ability.call('geofenceAdd', add('keep'));
      geo.error = const GeofenceError('location-off', 'GEOFENCE_NOT_AVAILABLE');
      await expectLater(ability.call('geofenceAdd', add('t')), throwsA(abilityError(ErrorCodes.capabilityFailed, 'location-off')));
      expect([for (final f in service.fences) f.localId], ['keep']);
    });

    test('list and remove see only the asking character', () async {
      await ability.call('geofenceAdd', add('a'));
      await service.addFence(fence('other', character: 'q/daddi'));
      final l = await ability.call('geofenceList', {'characterRef': ref}) as Map;
      expect([for (final f in l['fences'] as List) (f as Map)['id']], ['$ref:a']);
      expect(await ability.call('geofenceRemove', {'id': '$ref:a'}), {'removed': true});
      expect(await ability.call('geofenceRemove', {'id': '$ref:a'}), {'removed': false});
      expect(geo.registered.keys, ['q/daddi:other']);
    });

    test('evicts the oldest past $maxFences and tells the OS', () async {
      for (var i = 0; i < maxFences; i++) {
        now = t0 + i;
        await service.addFence(fence('f$i', addedAt: now));
      }
      now = t0 + 500;
      final r = await ability.call('geofenceAdd', add('newest')) as Map;
      expect(r['evicted'], ['$ref:f0']);
      expect(geo.registered.containsKey('$ref:f0'), isFalse);
      expect(geo.registered.length, maxFences);
    });

    test('restore gives the OS every live fence again, without an initial trigger', () async {
      await service.addFence(fence('a', expiresAt: t0 + 100));
      await service.addFence(fence('b'));
      geo.registered.clear(); // a reboot
      now = t0 + 200;
      await service.restore();
      expect(geo.registered.keys, ['$ref:b']);
      expect(geo.registerCalls.last.initial, isFalse);
    });
  });

  group('crossings', () {
    late Harness h;
    late FakeLocationPlatform loc;
    late FakeGeofencePlatform geo;
    tearDown(() => h.dispose());

    Future<Harness> harness({bool up = true}) async {
      loc = FakeLocationPlatform();
      geo = FakeGeofencePlatform();
      h = await Harness.create(location: (docs) => LocationService(docs: docs, platform: loc, geofences: geo));
      h.desktop.up = up;
      return h;
    }

    test('hello offers location once it is on and permitted', () async {
      await harness();
      await h.docs.write('settings', {'location': true});
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, containsAll([locationAbility, 'notifications']));
    });

    test('turning location off removes the fences and says hello again without it', () async {
      await harness();
      await h.docs.write('settings', {'location': true});
      await h.core.init();
      await h.online();
      await h.core.location.addFence(fence('a'));
      final hello = h.desktop.next<HelloFrame>();
      await h.core.setLocationEnabled(false);
      final after = (await hello).abilities;
      expect(after, contains('notifications'));
      expect(after, isNot(contains(locationAbility)));
      expect(geo.registered, isEmpty);
      expect(h.core.location.fences, isEmpty);
    });

    test('a crossing becomes a reliable geofence event with its own time and no coordinates', () async {
      await harness();
      await h.docs.write('settings', {'location': true});
      await h.core.init();
      await h.online();
      await h.core.location.addFence(fence('tether'));
      final ev = h.desktop.next<EventFrame>();
      geo.cross('k1', '$ref:tether', GeofenceTransition.exit, t0 - 5000);
      final e = await ev;
      expect(e.id, 'geo-k1');
      expect(e.at, t0 - 5000);
      expect(e.toJson()['data'], {'id': '$ref:tether', 'transition': 'exit', 'at': t0 - 5000});
      await h.settle();
      expect(geo.acked, ['k1']);
    });

    test('offline: the crossing waits in the outbox and arrives later with its original time', () async {
      await harness(up: false);
      await h.docs.write('settings', {'location': true});
      // Crossed while Dart was not running: in the native queue before start.
      await h.core.location.load();
      await h.core.location.addFence(fence('home-ring'));
      geo.queue.add(const GeofenceCrossing(key: 'k0', id: '$ref:home-ring', transition: GeofenceTransition.exit, at: t0 - 60000));
      await h.core.init();
      await h.settle();
      expect(geo.acked, ['k0'], reason: 'acknowledged once it is in the outbox');
      final saved = OutboxState.fromJson(jsonDecode(h.docs.docs['outbox']!));
      expect((saved.pending.single as EventFrame).at, t0 - 60000);
      final ev = h.desktop.next<EventFrame>(timeout: const Duration(seconds: 8));
      h.desktop.up = true;
      h.core.kick();
      final e = await ev;
      expect(e.at, t0 - 60000);
      expect(e.toJson()['data'], {'id': '$ref:home-ring', 'transition': 'exit', 'at': t0 - 60000});
    });

    test('crossings of removed fences, or with location off, are dropped', () async {
      await harness(up: false);
      await h.core.init();
      geo.cross('k1', '$ref:gone', GeofenceTransition.enter, t0);
      await h.settle();
      expect(geo.acked, ['k1']);
      expect(h.core.queuedCount, 0);
    });
  });
}
