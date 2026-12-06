/// `calendar.sync` / `upsert` / `remove` / `prune`: the desktop keeps the Calendar screen (each
/// character's own events and week grid) up to date. Each change also goes to the phone's own
/// calendar, for the characters whose mode asks for it.
library;

import '../calendar/calendar_model.dart';
import '../calendar/phone_calendar.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const calendarAbility = 'calendar';

class CalendarAbility implements Ability {
  CalendarAbility({required this.model, required this.phone, required this.on});

  final CalendarModel model;
  final PhoneCalendarSync phone;

  /// The user's switch for "the desktop may show calendars here".
  final bool Function() on;

  @override
  String get name => calendarAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (!on()) throw const AbilityError(ErrorCodes.permissionDenied, 'calendars from the desktop are switched off on the phone');
    try {
      switch (method) {
        case 'sync':
        case 'upsert':
        case 'remove':
          final ref = await switch (method) {
            'sync' => model.sync(args),
            'upsert' => model.upsert(args),
            _ => model.remove(args),
          };
          // The phone's own calendar follows in the background; the desktop does not wait for it.
          phone.reconcile(ref, model.of(ref)).ignore();
          return {'events': model.of(ref)?.events.length ?? 0};
        case 'prune':
          final gone = await model.prune(args);
          for (final ref in gone) {
            phone.reconcile(ref, null).ignore();
          }
          return {'removed': gone.length};
        default:
          throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
      }
    } on CalendarArgsError catch (e) {
      throw AbilityError(ErrorCodes.invalidArgument, e.message);
    }
  }
}
