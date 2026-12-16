/// `system-settings`: the screen brightness for a while, the screen kept on for a session, and a
/// pack sound as the ringtone or notification sound (`sdk.phone.brightness`, `keepScreenOn`,
/// `setSound`, `restoreSettings`). Needs "Modify system settings". Each change keeps what was there
/// and puts it back: brightness and the screen timeout when their time is up, everything on
/// `restore` and on Stop. Refused while driving (restore is always allowed).
library;

import 'dart:async';
import 'dart:io';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const systemSettingsAbility = 'system-settings';
const brightnessMaxMs = 3600000;
const brightnessDefaultMs = 600000;
const keepScreenOnMaxMs = 4 * 3600000;
const keepScreenOnDefaultMs = 3600000;
const _doc = 'phone-system-settings';
const _sounds = {'ringtone', 'notification'};
const _soundExt = {'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/flac': 'flac', 'audio/opus': 'opus', 'audio/webm': 'ogg'};

class SystemSettingsAbility with AbilityHooks implements Ability {
  SystemSettingsAbility({required this.extras, required this.caps, required this.on, required this.drivingGuard, required this.docs, required this.fetchBlob, required this.now});

  final PhoneExtras extras;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final DocStore docs;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;
  final int Function() now;

  /// What was there before each change: `brightness {value, auto, until}`, `screen {ms, until}`,
  /// `ringtone` / `notification` `{previous, ours}`.
  final Map<String, Map<String, Object?>> _saved = {};
  final Map<String, Timer> _timers = {};

  Map<String, Map<String, Object?>> get saved => Map.unmodifiable(_saved);

  @override
  String get name => systemSettingsAbility;

  @override
  bool get enabled => on() && caps().writeSettings;

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is Map) {
      for (final e in j.entries) {
        if (e.key is String && e.value is Map) _saved[e.key as String] = (e.value as Map).cast<String, Object?>();
      }
    }
    for (final k in ['brightness', 'screen']) {
      if (_saved[k]?['until'] case final int until) _expireAt(k, until);
    }
  }

  Future<void> _save() => docs.write(_doc, _saved);

  void _expireAt(String key, int until) {
    _timers.remove(key)?.cancel();
    _timers[key] = Timer(Duration(milliseconds: (until - now()).clamp(0, keepScreenOnMaxMs)), () => unawaited(_restore([key]).catchError((_) => <String>[])));
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method == 'restore') {
      final what = stringArg(args, 'what', max: 20) ?? 'all';
      final keys = what == 'all' ? [..._saved.keys] : [what];
      if (what != 'all' && !{'brightness', 'screen', ..._sounds}.contains(what)) invalid('what must be brightness, screen, ringtone, notification or all');
      return {'restored': await _restore(keys)};
    }
    if (!on()) switchedOff('System settings changes');
    if (!caps().writeSettings) notPermitted('the phone does not let Companion modify system settings', 'no-permission');
    drivingGuard.check(name);
    try {
      switch (method) {
        case 'brightness':
          final level = numArg(args, 'level', min: 0, max: 1);
          final auto = args['auto'] == true;
          if (level == null && !auto) invalid('give level (0..1) or auto: true');
          final ms = intArg(args, 'durationMs', min: 1000, max: brightnessMaxMs) ?? brightnessDefaultMs;
          if (!_saved.containsKey('brightness')) {
            final b = await extras.brightness();
            _saved['brightness'] = {'value': b.value, 'auto': b.auto};
          }
          await extras.setBrightness(value: level == null ? null : (1 + level * 254).round(), auto: auto);
          final until = now() + ms;
          _saved['brightness']!['until'] = until;
          await _save();
          _expireAt('brightness', until);
          return {'durationMs': ms, 'until': until};
        case 'keepScreenOn':
          if (args['on'] == false) return {'restored': await _restore(['screen'])};
          final ms = intArg(args, 'durationMs', min: 60000, max: keepScreenOnMaxMs) ?? keepScreenOnDefaultMs;
          if (!_saved.containsKey('screen')) _saved['screen'] = {'ms': await extras.screenTimeout()};
          await extras.setScreenTimeout(ms);
          final until = now() + ms;
          _saved['screen']!['until'] = until;
          await _save();
          _expireAt('screen', until);
          return {'durationMs': ms, 'until': until};
        case 'sound':
          final kind = stringArg(args, 'kind', max: 20) ?? 'ringtone';
          if (!_sounds.contains(kind)) invalid('kind must be "ringtone" or "notification"');
          final blob = stringArg(args, 'blob', max: 128);
          if (blob == null || blob.isEmpty) invalid('blob is required');
          final ext = _soundExt[stringArg(args, 'mime', max: 60)] ?? 'ogg';
          final file = await fetchBlob(blob, const Duration(seconds: 50));
          if (file == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the sound did not arrive from the server', details: {'reason': 'blob'});
          final named = await file.rename('${file.path}.$ext');
          try {
            final set = await extras.setSound(kind, named.path, stringArg(args, 'title', max: 60) ?? 'RPChat');
            final before = _saved[kind];
            // A second change keeps the user's own sound as the one to go back to.
            if (before != null) await extras.restoreSound(kind, set.ours, before['ours'] as String?);
            _saved[kind] = {'previous': before == null ? set.previous : before['previous'], 'ours': set.ours};
            await _save();
          } finally {
            try {
              await named.delete();
            } on Object {
              // The blob cache tidies up later.
            }
          }
          return {'kind': kind};
        default:
          unknownMethod(name, method);
      }
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the system setting could not be changed: $e');
    }
  }

  /// Puts back what [keys] changed; the keys that had something to put back.
  Future<List<String>> _restore(List<String> keys) async {
    final done = <String>[];
    for (final k in keys) {
      final s = _saved[k];
      if (s == null) continue;
      _timers.remove(k)?.cancel();
      switch (k) {
        case 'brightness':
          await extras.setBrightness(value: s['value'] as int?, auto: s['auto'] == true);
        case 'screen':
          await extras.setScreenTimeout((s['ms'] as int?) ?? 60000);
        default:
          await extras.restoreSound(k, s['previous'] as String?, s['ours'] as String?);
      }
      _saved.remove(k);
      await _save();
      done.add(k);
    }
    return done;
  }

  @override
  Future<void> onSafeStop() async {
    if (_saved.isNotEmpty) await _restore([..._saved.keys]);
  }
}
