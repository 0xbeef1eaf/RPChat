/// `location.*`: the phone's position (rounded here, before it leaves the phone), distances worked
/// out here, and geofences the OS watches (`sdk.location`, design §6.1 and §6.3). The arguments
/// are in packages/companion-protocol/README.md.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../location/fences.dart';
import '../location/geo.dart';
import '../location/geofence_platform.dart';
import '../location/location_platform.dart';
import '../location/location_service.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const locationAbility = 'location';

const defaultRound = 3;
const maxRound = 5;

class LocationAbility implements Ability {
  LocationAbility({required this.service});

  final LocationService service;

  @override
  String get name => locationAbility;

  @override
  bool get enabled => service.available;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (!service.enabled()) throw const AbilityError(ErrorCodes.permissionDenied, 'location is switched off on the phone');
    return switch (method) {
      'current' => _current(args),
      'distanceFrom' => _distanceFrom(args),
      'geofenceAdd' => _add(args),
      'geofenceRemove' => _remove(args),
      'geofenceList' => _list(args),
      _ => throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name'),
    };
  }

  Future<Fix> _fix() async {
    if (!(await service.refreshAccess()).any) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'Android location permission is not granted', details: {'reason': 'permission'});
    }
    try {
      return await service.currentFix();
    } on LocationUnavailable catch (e) {
      if (e.reason == 'permission') throw AbilityError(ErrorCodes.permissionDenied, e.message, details: const {'reason': 'permission'});
      throw AbilityError(ErrorCodes.capabilityFailed, e.message, details: {'reason': e.reason});
    }
  }

  Future<Object?> _current(Map<String, Object?> args) async {
    final r = args['round'] ?? defaultRound;
    if (r is! int || r < 0 || r > maxRound) throw const AbilityError(ErrorCodes.invalidArgument, 'round must be a whole number from 0 to $maxRound');
    final fix = await _fix();
    final p = roundPoint(fix.point, r);
    final err = roundingErrorM(r);
    return {
      'lat': p.lat,
      'lon': p.lon,
      'accuracyM': (fix.accuracyM > err ? fix.accuracyM : err).round(),
      'at': fix.at,
    };
  }

  Future<Object?> _distanceFrom(Map<String, Object?> args) async {
    final GeoPoint target;
    switch (args['from']) {
      case 'home':
        final h = service.home;
        if (h == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'home is not set on the phone', details: {'reason': 'no-home'});
        target = h;
      case 'here':
        final ref = _ref(args);
        final a = service.book.anchor(ref);
        if (a == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'no "here" fence has been added yet', details: {'reason': 'no-here'});
        target = a;
      case 'fence':
        final id = _fenceId(args['id']);
        final f = service.fences.where((f) => f.id == id).firstOrNull;
        if (f == null) throw const AbilityError('NOT_FOUND', 'no such geofence');
        target = f.center;
      default:
        throw const AbilityError(ErrorCodes.invalidArgument, 'from must be "home", "here" or "fence"');
    }
    final fix = await _fix();
    return {'km': roundKm(haversineKm(fix.point, target))};
  }

  Future<Object?> _add(Map<String, Object?> args) async {
    final id = _fenceId(args['id']);
    final ref = _ref(args);
    if (!id.startsWith('$ref:')) throw const AbilityError(ErrorCodes.invalidArgument, 'the fence id must start with its character');
    final radius = args['radiusM'];
    if (radius is! num || !radius.isFinite) throw const AbilityError(ErrorCodes.invalidArgument, 'radiusM must be a number');
    if (radius < minRadiusM) {
      throw const AbilityError(ErrorCodes.invalidArgument, 'radiusM must be at least $minRadiusM m', details: {'min': minRadiusM});
    }
    if (radius > maxRadiusM) throw const AbilityError(ErrorCodes.invalidArgument, 'radiusM must be at most $maxRadiusM m');
    final on = <GeofenceTransition>[];
    final rawOn = args['on'];
    if (rawOn is! List || rawOn.isEmpty) throw const AbilityError(ErrorCodes.invalidArgument, 'on must list enter, exit or dwell');
    for (final t in rawOn) {
      final v = GeofenceTransition.values.where((v) => v.wire == t).firstOrNull;
      if (v == null) throw AbilityError(ErrorCodes.invalidArgument, 'on: "$t" is not enter, exit or dwell');
      if (!on.contains(v)) on.add(v);
    }
    final dwell = args['dwellMs'];
    if (dwell != null && (dwell is! int || dwell < 1000 || dwell > 24 * 3600 * 1000)) {
      throw const AbilityError(ErrorCodes.invalidArgument, 'dwellMs must be whole milliseconds from 1000 to 24 hours');
    }
    final expires = args['expiresAt'];
    if (expires != null && (expires is! int || expires <= service.now())) {
      throw const AbilityError(ErrorCodes.invalidArgument, 'expiresAt must be epoch ms in the future');
    }
    if (service.access != LocationAccess.always && (await service.refreshAccess()) != LocationAccess.always) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'geofences need "Allow all the time" location on the phone',
          details: {'reason': 'background-location'});
    }

    final c = args['center'];
    final CenterKind kind;
    final GeoPoint center;
    if (c == 'home') {
      final h = service.home;
      if (h == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'home is not set on the phone', details: {'reason': 'no-home'});
      kind = CenterKind.home;
      center = h;
    } else if (c == 'here') {
      kind = CenterKind.here;
      center = (await _fix()).point;
    } else {
      final p = GeoPoint.fromJson(c);
      if (p == null) throw const AbilityError(ErrorCodes.invalidArgument, 'center must be "home", "here" or { lat, lon }');
      kind = CenterKind.point;
      center = p;
    }

    final fence = Fence(
      id: id,
      characterRef: ref,
      centerKind: kind,
      center: center,
      radiusM: radius.round(),
      on: on,
      dwellMs: on.contains(GeofenceTransition.dwell) ? (dwell as int? ?? defaultDwellMs) : null,
      expiresAt: expires as int?,
      addedAt: service.now(),
    );
    final AddOutcome out;
    try {
      out = await service.addFence(fence);
    } on GeofenceError catch (e) {
      throw AbilityError(e.reason == 'permission' ? ErrorCodes.permissionDenied : ErrorCodes.capabilityFailed, 'the phone could not add the geofence: ${e.message}',
          details: {'reason': e.reason});
    }
    return {
      'fence': out.fence.toWire(),
      'evicted': [for (final e in out.evicted) e.id],
    };
  }

  Future<Object?> _remove(Map<String, Object?> args) async => {'removed': await service.removeFence(_fenceId(args['id']))};

  Future<Object?> _list(Map<String, Object?> args) async {
    final ref = _ref(args);
    return {
      'fences': [for (final f in service.fences) if (f.characterRef == ref) f.toWire()],
    };
  }

  static String _fenceId(Object? v) {
    if (v is! String || !fenceIdPattern.hasMatch(v)) throw const AbilityError(ErrorCodes.invalidArgument, 'id must be "<characterRef>:<id>"');
    return v;
  }

  static String _ref(Map<String, Object?> args) {
    final r = args['characterRef'];
    if (r is! String || r.isEmpty || r.length > 50 || r.contains(':')) throw const AbilityError(ErrorCodes.invalidArgument, 'characterRef is missing');
    return r;
  }
}
