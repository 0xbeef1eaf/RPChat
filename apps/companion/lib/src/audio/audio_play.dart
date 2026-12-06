/// One `audio.play` or `audio.playlist` call, played: which track, the fades, the timers, and
/// when it is over. Pure Dart over [TrackPlayer], so tests drive it with fake players and
/// `fakeAsync`.
///
/// - A single sound may loop (gapless, by the player), fade in, and fade out over the last
///   `fadeOut` of its end: the end of `duration` when set, else of the file.
/// - `duration` stops it (reason `timeout`), looping or not.
/// - A playlist loads the next track while the current one plays, so it starts the moment the
///   current one ends. With `crossfade`, the next starts that long before the end, fading in while
///   the current fades out. A track too short for that (under twice the fade), or of unknown
///   length, hands over at its end.
/// - A track that cannot be fetched or opened is skipped. A whole lap of failures ends the list
///   with `error`.
/// - Each track that starts calls [onTrack]; the end calls [onEnded] once.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show AudioEndReason;

import 'audio_platform.dart';

/// How often a fade sets the volume.
const fadeStep = Duration(milliseconds: 50);

class _Slot {
  _Slot(this.index, this.player, this.length);
  final int index;
  final TrackPlayer player;
  final Duration? length;
  StreamSubscription<void>? sub;
  Timer? ramp;
  bool retired = false;
}

class AudioPlay {
  AudioPlay({
    required this.playId,
    required this.count,
    required this.fileFor,
    required this.newPlayer,
    required this.volume,
    required this.onTrack,
    required this.onEnded,
    this.playlist = false,
    this.loop = false,
    this.fadeIn = Duration.zero,
    this.fadeOut = Duration.zero,
    this.duration,
    this.crossfade = Duration.zero,
  }) : assert(count > 0);

  final String playId;
  final int count;

  /// The local file of a track (fetched and cached by the caller). Throws when it cannot be had.
  final Future<String> Function(int index) fileFor;
  final TrackPlayer Function() newPlayer;
  final double volume;
  final bool playlist;
  final bool loop;
  final Duration fadeIn;
  final Duration fadeOut;
  final Duration? duration;
  final Duration crossfade;
  final void Function(int index) onTrack;
  final void Function(AudioEndReason reason) onEnded;

  _Slot? _cur;
  Future<_Slot?>? _nextLoad;
  final List<_Slot> _old = [];
  final List<Timer> _timers = [];
  bool _done = false;
  bool _advancing = false;

  bool get done => _done;

  /// The track playing now.
  int get index => _cur?.index ?? 0;

  /// Opens and starts the first track. Throws when it cannot (then nothing plays and [onEnded] is
  /// not called).
  Future<void> start() async {
    final first = await _load(0);
    if (_done) {
      await _retire(first);
      return;
    }
    await _begin(first, fadeIn);
    if (playlist) return;
    final len = first.length;
    final d = duration;
    // Where the sound ends: duration when set (and shorter, or looping), else the file's end.
    final endAt = d != null && (loop || len == null || d < len) ? d : (loop ? null : len);
    if (fadeOut > Duration.zero && endAt != null) {
      final at = endAt > fadeOut ? endAt - fadeOut : Duration.zero;
      _timers.add(Timer(at, () {
        final c = _cur;
        if (c != null && !_done) _ramp(c, volume, 0, endAt - at);
      }));
    }
    if (d != null) _timers.add(Timer(d, () => unawaited(stop(AudioEndReason.timeout))));
  }

  Future<_Slot> _load(int i) async {
    final p = newPlayer();
    try {
      final path = await fileFor(i);
      final len = await p.load(path);
      return _Slot(i, p, len);
    } on Object {
      await p.dispose().catchError((Object _) {});
      rethrow;
    }
  }

  int? _nextIndex(int i) => i + 1 < count ? i + 1 : (loop ? 0 : null);

  /// The next track that opens, trying each in turn for at most one lap. Null when none does.
  Future<_Slot?> _loadFrom(int start) async {
    int? i = start;
    for (var tries = 0; i != null && tries < count; tries++) {
      if (_done) return null;
      try {
        return await _load(i);
      } on Object {
        i = _nextIndex(i);
      }
    }
    return null;
  }

  Future<void> _begin(_Slot s, Duration fade) async {
    _cur = s;
    await s.player.setVolume(fade > Duration.zero ? 0 : volume);
    if (!playlist && loop) await s.player.setLooping(true);
    s.sub = s.player.completed.listen((_) => _onComplete(s));
    await s.player.play();
    onTrack(s.index);
    if (fade > Duration.zero) _ramp(s, 0, volume, fade);
    if (!playlist) return;
    final n = _nextIndex(s.index);
    if (n == null) return;
    _nextLoad = _loadFrom(n);
    final len = s.length;
    if (crossfade > Duration.zero && len != null && len >= crossfade * 2) {
      _timers.add(Timer(len - crossfade, () => unawaited(_advance(s, crossfading: true))));
    }
  }

  void _onComplete(_Slot s) {
    if (_done || s.retired) return;
    if (!identical(s, _cur)) {
      unawaited(_retire(s));
      return;
    }
    if (!playlist) {
      if (!loop) unawaited(stop(AudioEndReason.ended));
      return;
    }
    unawaited(_advance(s, crossfading: false));
  }

  Future<void> _advance(_Slot from, {required bool crossfading}) async {
    if (_done || _advancing || !identical(from, _cur)) return;
    _advancing = true;
    try {
      final load = _nextLoad;
      _nextLoad = null;
      final next = load == null ? null : await load;
      if (_done) {
        if (next != null) await _retire(next);
        return;
      }
      if (next == null) {
        // Crossfading into nothing: let the current track finish, then end there.
        if (crossfading) return;
        await stop(_nextIndex(from.index) == null ? AudioEndReason.ended : AudioEndReason.error);
        return;
      }
      if (crossfading) {
        _old.add(from);
        _ramp(from, volume, 0, crossfade, then: () => unawaited(_retire(from)));
        await _begin(next, crossfade);
      } else {
        await _retire(from);
        await _begin(next, Duration.zero);
      }
    } finally {
      _advancing = false;
    }
  }

  /// Moves the volume from [from] to [to] over [over], in [fadeStep]s.
  void _ramp(_Slot s, double from, double to, Duration over, {void Function()? then}) {
    s.ramp?.cancel();
    final steps = (over.inMilliseconds / fadeStep.inMilliseconds).ceil().clamp(1, 1 << 20);
    var n = 0;
    s.ramp = Timer.periodic(fadeStep, (t) {
      if (s.retired || _done) {
        t.cancel();
        return;
      }
      n++;
      final v = from + (to - from) * (n / steps);
      unawaited(s.player.setVolume(v.clamp(0.0, 1.0)).catchError((Object _) {}));
      if (n >= steps) {
        t.cancel();
        then?.call();
      }
    });
  }

  Future<void> _retire(_Slot s) async {
    if (s.retired) return;
    s.retired = true;
    s.ramp?.cancel();
    // Not awaited: a cancelled subscription has nothing left to deliver.
    unawaited(s.sub?.cancel());
    _old.remove(s);
    await s.player.dispose().catchError((Object _) {});
  }

  /// Stops everything and reports [reason] (once).
  Future<void> stop(AudioEndReason reason) async {
    if (_done) return;
    _done = true;
    for (final t in _timers) {
      t.cancel();
    }
    _timers.clear();
    final slots = [?_cur, ..._old];
    _cur = null;
    for (final s in slots) {
      await _retire(s);
    }
    final load = _nextLoad;
    _nextLoad = null;
    if (load != null) unawaited(load.then((s) => s == null ? null : _retire(s)));
    onEnded(reason);
  }
}
