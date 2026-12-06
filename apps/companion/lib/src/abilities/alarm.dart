/// `alarm.set` / `alarm.cancel`: one-off alarms (`sdk.phone.alarm`). Opt-in in the settings.
///
/// They go through `AlarmManager.setAlarmClock`, rung by the app's own alarm notification, not
/// the system clock app's `ACTION_SET_ALARM` intent:
/// - the intent starts the clock's activity, which Android 10+ blocks from the background, and
///   the desktop's calls nearly always arrive with the app in the background;
/// - the clock app only takes an hour and minute (the next 24 hours), and its list of alarms
///   would show the pack's label to anyone who opens it; ours stay inside the app;
/// - ours can be cancelled again (`alarm.cancel`), and Stop silences one that is ringing.
/// The Kotlin side keeps them and sets them again after a reboot.
library;

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const alarmAbility = 'alarm';
const _doc = 'phone-alarms';

/// How far ahead an alarm may be set.
const alarmMaxAheadMs = 7 * 24 * 3600 * 1000;
const alarmMaxActive = 10;
const alarmLabelMax = 40;

class AlarmAbility with AbilityHooks implements Ability {
  AlarmAbility({required this.phone, required this.caps, required this.on, required this.drivingGuard, required this.docs, required this.now});

  final PhoneActions phone;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final DocStore docs;
  final int Function() now;

  /// id → when it rings (ms).
  Map<int, int> _alarms = {};

  Map<int, int> get alarms => Map.unmodifiable(_alarms);

  @override
  String get name => alarmAbility;

  @override
  bool get enabled => on() && caps().exactAlarms;

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is Map) {
      _alarms = {
        for (final e in j.entries)
          if (int.tryParse('${e.key}') case final id? when e.value is int) id: e.value as int,
      };
    }
    _prune();
  }

  void _prune() => _alarms.removeWhere((_, at) => at <= now());

  Future<void> _save() => docs.write(_doc, {for (final e in _alarms.entries) '${e.key}': e.value});

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'set':
        return _set(args);
      case 'cancel':
        final id = intArg(args, 'id') ?? invalid('id is required');
        final had = _alarms.remove(id) != null;
        if (had) {
          await phone.cancelAlarm(id);
          await _save();
        }
        return {'cancelled': had};
      default:
        unknownMethod(name, method);
    }
  }

  Future<Object?> _set(Map<String, Object?> args) async {
    if (!on()) switchedOff('Alarms from the desktop');
    if (!caps().exactAlarms) notPermitted('Android does not allow this app to set alarms', 'exact-alarms');
    drivingGuard.check(name);
    final t = now();
    final at = intArg(args, 'at') ?? invalid('at is required (ms since the epoch)');
    if (at <= t) invalid('at must be in the future');
    if (at - t > alarmMaxAheadMs) invalid('at must be within 7 days');
    final label = stringArg(args, 'label', max: alarmLabelMax) ?? '';
    _prune();
    if (_alarms.length >= alarmMaxActive) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'too many alarms set on the phone (10)', details: {'reason': 'limit'});
    }
    final id = _newId(at);
    try {
      await phone.setAlarm(id: id, atMs: at, label: label.isEmpty ? 'Alarm' : label);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the alarm could not be set: $e');
    }
    _alarms[id] = at;
    await _save();
    return {'id': id, 'at': at};
  }

  int _newId(int at) {
    var id = (at ~/ 1000) & 0x3fffffff;
    while (_alarms.containsKey(id)) {
      id = (id + 1) & 0x3fffffff;
    }
    return id;
  }

  /// Stop silences an alarm that is ringing; alarms still to come stay (a wake-up the user
  /// wanted). The desktop's hush keeps new ones from being set for 15 minutes.
  @override
  Future<void> onSafeStop() => phone.silenceAlarm();
}
