/// What the phone keeps for the `location` ability: "home" (set once in Settings, never sent),
/// the fences and their "here" centres, the location permission, and the OS registrations.
/// The ability (`abilities/location.dart`) and the Settings screen both use it.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../store/store.dart';
import 'fences.dart';
import 'geo.dart';
import 'geofence_platform.dart';
import 'location_platform.dart';

const _doc = 'location';

class LocationService extends ChangeNotifier {
  LocationService({
    required this.docs,
    this.platform = const NoLocationPlatform(),
    this.geofences = const NoGeofencePlatform(),
    int Function()? now,
  }) : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  final DocStore docs;
  final LocationPlatform platform;
  final GeofencePlatform geofences;
  final int Function() _now;

  /// The user's switch (Settings). Set by the app core.
  bool Function() enabled = () => false;

  /// Turns a crossing into a reliable event. Completes once it is in the persistent outbox.
  Future<void> Function(GeofenceCrossing crossing)? onCrossing;

  GeoPoint? _home;
  int? _homeSetAt;
  FenceBook _book = FenceBook();
  LocationAccess _access = LocationAccess.denied;
  StreamSubscription<void>? _wakeups;
  Future<void> _draining = Future.value();

  bool get homeSet => _home != null;
  int? get homeSetAt => _homeSetAt;
  GeoPoint? get home => _home;
  LocationAccess get access => _access;
  int now() => _now();

  /// Every fence, newest first (expired ones already dropped).
  List<Fence> get fences {
    _book.expire(_now());
    return _book.all;
  }

  FenceBook get book => _book;

  /// On and permitted: what `hello` offers.
  bool get available => enabled() && _access.any;

  Future<void> load() async {
    final j = await docs.read(_doc);
    if (j is Map) {
      _home = GeoPoint.fromJson(j['home']);
      _homeSetAt = _home == null ? null : j['homeSetAt'] as int?;
      _book = FenceBook.fromJson(j['book']);
    }
    await refreshAccess();
  }

  Future<void> save() => docs.write(_doc, {
        'home': _home?.toJson(),
        'homeSetAt': _homeSetAt,
        'book': _book.toJson(),
      });

  /// Reads the permission again (after the user came back from the system settings).
  Future<LocationAccess> refreshAccess() async {
    LocationAccess a;
    try {
      a = await platform.access();
    } on Object {
      a = LocationAccess.denied;
    }
    if (a != _access) {
      _access = a;
      notifyListeners();
    }
    return a;
  }

  Future<LocationAccess> requestForeground() async {
    try {
      await platform.requestForeground();
    } on Object {
      // Read what we have below.
    }
    return refreshAccess();
  }

  Future<LocationAccess> requestBackground() async {
    try {
      await platform.requestBackground();
    } on Object {
      // Read what we have below.
    }
    final a = await refreshAccess();
    if (a == LocationAccess.always) await restore();
    return a;
  }

  /// At start-up: give the OS the fences again (it forgets them on reboot), then read the
  /// crossings that came in while Dart was not running.
  Future<void> start() async {
    _wakeups ??= geofences.wakeups.listen((_) => unawaited(drain()), onError: (_) {});
    await restore();
    await drain();
  }

  /// Registers every live fence with the OS again (no initial trigger: nothing fires twice).
  Future<void> restore() async {
    final gone = _book.expire(_now());
    if (gone.isNotEmpty) await save();
    if (!enabled() || _access != LocationAccess.always || _book.isEmpty) return;
    try {
      await geofences.register(_book.all, now: _now());
    } on Object {
      // Location may be off right now; the next start tries again.
    }
  }

  /// Hands queued crossings to [onCrossing], one drain at a time, and acknowledges them after.
  Future<void> drain() {
    final next = _draining.then((_) => _drainOnce());
    _draining = next.catchError((_) {});
    return next;
  }

  Future<void> _drainOnce() async {
    final List<GeofenceCrossing> list;
    try {
      list = await geofences.queued();
    } on Object {
      return;
    }
    if (list.isEmpty) return;
    final done = <String>[];
    for (final c in list) {
      final f = _book.byId(c.id);
      // Removed, expired before it happened, not asked for, or location switched off: drop it.
      final wanted = enabled() && f != null && f.on.contains(c.transition) && !(f.expiresAt != null && f.expiresAt! < c.at);
      if (wanted && onCrossing != null) {
        try {
          await onCrossing!(c);
        } on Object {
          break; // keep it queued; try again next time
        }
      }
      done.add(c.key);
    }
    try {
      await geofences.acknowledge(done);
    } on Object {
      // The desktop drops repeats by event id.
    }
  }

  Future<Fix> currentFix({Duration timeout = const Duration(seconds: 20)}) => platform.current(timeout: timeout);

  /// "Set home to here": the full-precision position, kept on the phone only.
  Future<void> setHomeHere() async {
    final fix = await currentFix();
    _home = fix.point;
    _homeSetAt = _now();
    // Fences around home follow it.
    final moved = <Fence>[];
    for (final f in _book.all.where((f) => f.centerKind == CenterKind.home)) {
      final g = Fence(
        id: f.id,
        characterRef: f.characterRef,
        centerKind: f.centerKind,
        center: fix.point,
        radiusM: f.radiusM,
        on: f.on,
        dwellMs: f.dwellMs,
        expiresAt: f.expiresAt,
        addedAt: f.addedAt,
      );
      _book.add(g, _now());
      moved.add(g);
    }
    await save();
    if (moved.isNotEmpty && enabled() && _access == LocationAccess.always) {
      try {
        await geofences.register(moved, now: _now());
      } on Object {
        // restore() at the next start puts them right.
      }
    }
    notifyListeners();
  }

  /// Adds (or replaces) a fence and hands it to the OS. On an OS error nothing changes.
  Future<AddOutcome> addFence(Fence f) async {
    final previous = FenceBook.fromJson(_book.toJson());
    final out = _book.add(f, _now());
    try {
      await geofences.register([f], now: _now(), initial: true);
    } on Object {
      _book = previous;
      rethrow;
    }
    final evicted = [for (final e in out.evicted) e.id];
    if (evicted.isNotEmpty) {
      try {
        await geofences.unregister(evicted);
      } on Object {
        // An evicted fence that still fires is dropped in drain().
      }
    }
    await save();
    notifyListeners();
    return out;
  }

  Future<bool> removeFence(String id) async {
    final f = _book.remove(id);
    if (f == null) return false;
    await save();
    try {
      await geofences.unregister([id]);
    } on Object {
      // Crossings of a fence that is gone are dropped in drain().
    }
    notifyListeners();
    return true;
  }

  /// Removes every fence (Settings, turning location off, unpairing).
  Future<void> clearFences() async {
    _book.clear();
    await save();
    try {
      await geofences.unregisterAll();
    } on Object {
      // Crossings of fences that are gone are dropped in drain().
    }
    notifyListeners();
  }

  @override
  void dispose() {
    unawaited(_wakeups?.cancel());
    super.dispose();
  }
}
