/// The phone's own list of geofences (design §6.3): which ones exist, what each one watches, and
/// the coordinates of "home" and "here" centres, which never leave the phone. The OS does the
/// watching (`geofence_platform.dart`); this is the bookkeeping, kept in the sealed doc store.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'geo.dart';

/// Android allows 100 geofences per app; keep a margin.
const maxFences = 90;

/// Below this the Android Geofencing API is unreliable. The desktop checks too.
const minRadiusM = 150;
const maxRadiusM = 100000;
const defaultDwellMs = 5 * 60 * 1000;

/// Phone fence ids: `<characterRef>:<id>` (the desktop adds the prefix). Same as the protocol's
/// `GeofenceId`, so a crossing always fits the event schema.
final fenceIdPattern = RegExp(r'^[A-Za-z0-9_./-]{1,50}:[A-Za-z0-9_.-]{1,48}$');

enum CenterKind {
  home,
  here,
  point;

  static CenterKind? parse(Object? s) => switch (s) {
        'home' => home,
        'here' => here,
        'point' => point,
        _ => null,
      };
}

class Fence {
  const Fence({
    required this.id,
    required this.characterRef,
    required this.centerKind,
    required this.center,
    required this.radiusM,
    required this.on,
    this.dwellMs,
    this.expiresAt,
    required this.addedAt,
  });

  /// `<characterRef>:<id>`.
  final String id;
  final String characterRef;
  final CenterKind centerKind;

  /// The resolved centre. For home and here this stays on the phone.
  final GeoPoint center;
  final int radiusM;
  final List<GeofenceTransition> on;
  final int? dwellMs;
  final int? expiresAt;
  final int addedAt;

  /// The pack's own part of the id.
  String get localId => id.substring(id.lastIndexOf(':') + 1);

  bool expired(int now) => expiresAt != null && expiresAt! <= now;

  /// What the desktop sees: "home" and "here" stay names.
  Map<String, Object?> toWire() => {
        'id': id,
        'center': switch (centerKind) {
          CenterKind.home => 'home',
          CenterKind.here => 'here',
          CenterKind.point => center.toJson(),
        },
        'radiusM': radiusM,
        'on': [for (final t in on) t.wire],
        'dwellMs': dwellMs,
        'expiresAt': expiresAt,
        'addedAt': addedAt,
      };

  /// Local storage only.
  Map<String, Object?> toJson() => {
        'id': id,
        'characterRef': characterRef,
        'centerKind': centerKind.name,
        'center': center.toJson(),
        'radiusM': radiusM,
        'on': [for (final t in on) t.wire],
        'dwellMs': dwellMs,
        'expiresAt': expiresAt,
        'addedAt': addedAt,
      };

  static Fence? fromJson(Object? j) {
    if (j is! Map) return null;
    final id = j['id'];
    final ref = j['characterRef'];
    final kind = CenterKind.parse(j['centerKind']);
    final center = GeoPoint.fromJson(j['center']);
    final radius = j['radiusM'];
    final on = j['on'];
    final added = j['addedAt'];
    if (id is! String || ref is! String || kind == null || center == null || radius is! int || on is! List || added is! int) return null;
    final transitions = <GeofenceTransition>[
      for (final t in on)
        for (final v in GeofenceTransition.values)
          if (v.wire == t) v,
    ];
    if (transitions.isEmpty) return null;
    return Fence(
      id: id,
      characterRef: ref,
      centerKind: kind,
      center: center,
      radiusM: radius,
      on: transitions,
      dwellMs: j['dwellMs'] as int?,
      expiresAt: j['expiresAt'] as int?,
      addedAt: added,
    );
  }
}

/// What [FenceBook.add] did.
class AddOutcome {
  const AddOutcome({required this.fence, required this.replaced, required this.evicted});
  final Fence fence;
  final Fence? replaced;

  /// Fences dropped to stay under [maxFences] (oldest first) or because they had expired.
  final List<Fence> evicted;
}

class FenceBook {
  FenceBook([Iterable<Fence> fences = const [], Map<String, GeoPoint> anchors = const {}])
      : _fences = [...fences],
        _anchors = {...anchors};

  final List<Fence> _fences;

  /// The latest "here" of each character, for `distanceFrom("here")`. Kept after its fence goes.
  final Map<String, GeoPoint> _anchors;

  int get length => _fences.length;
  bool get isEmpty => _fences.isEmpty;

  /// Every fence, newest first.
  List<Fence> get all => [..._fences]..sort((a, b) => b.addedAt.compareTo(a.addedAt));

  List<Fence> forCharacter(String ref) => [for (final f in all) if (f.characterRef == ref) f];

  Fence? byId(String id) {
    for (final f in _fences) {
      if (f.id == id) return f;
    }
    return null;
  }

  GeoPoint? anchor(String ref) => _anchors[ref];

  /// Adds or replaces a fence, drops expired ones, then the oldest beyond [maxFences].
  AddOutcome add(Fence f, int now) {
    final replaced = remove(f.id);
    final evicted = expire(now);
    _fences.add(f);
    if (f.centerKind == CenterKind.here) _anchors[f.characterRef] = f.center;
    if (_fences.length > maxFences) {
      final byAge = [..._fences]..sort((a, b) => a.addedAt.compareTo(b.addedAt));
      for (final old in byAge.take(_fences.length - maxFences)) {
        if (identical(old, f)) continue;
        _fences.remove(old);
        evicted.add(old);
      }
    }
    return AddOutcome(fence: f, replaced: replaced, evicted: evicted);
  }

  Fence? remove(String id) {
    final f = byId(id);
    if (f != null) _fences.remove(f);
    return f;
  }

  /// Removes and returns the fences whose time is up.
  List<Fence> expire(int now) {
    final gone = [for (final f in _fences) if (f.expired(now)) f];
    _fences.removeWhere((f) => f.expired(now));
    return gone;
  }

  /// Forgets every fence and every "here".
  List<Fence> clear() {
    final gone = [..._fences];
    _fences.clear();
    _anchors.clear();
    return gone;
  }

  Map<String, Object?> toJson() => {
        'fences': [for (final f in _fences) f.toJson()],
        'anchors': {for (final e in _anchors.entries) e.key: e.value.toJson()},
      };

  static FenceBook fromJson(Object? j) {
    if (j is! Map) return FenceBook();
    final fences = [
      for (final f in (j['fences'] as List?) ?? const []) ?Fence.fromJson(f),
    ];
    final anchors = <String, GeoPoint>{};
    final a = j['anchors'];
    if (a is Map) {
      for (final e in a.entries) {
        final p = GeoPoint.fromJson(e.value);
        if (e.key is String && p != null) anchors[e.key as String] = p;
      }
    }
    return FenceBook(fences, anchors);
  }
}
