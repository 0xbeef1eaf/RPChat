/// Every ability this phone has. Add a new one here (one line), in its own file.
library;

import '../core/driving_guard.dart';
import '../calendar/calendar_model.dart';
import '../calendar/phone_calendar.dart';
import '../core/settings.dart';
import '../health/health_source.dart';
import '../location/location_service.dart';
import '../notify/notices.dart';
import '../todo/todo_model.dart';
import 'ability.dart';
import 'health.dart';
import 'calendar.dart';
import 'location.dart';
import 'notifications.dart';
import 'todo.dart';

/// What abilities may need from the app.
class AbilityContext {
  const AbilityContext({
    required this.notifier,
    required this.settings,
    required this.avatarFor,
    required this.todo,
    required this.location,
    required this.drivingGuard,
    required this.calendar,
    required this.phoneCalendar,
    this.health,
    this.healthReady,
  });

  final Notifier notifier;
  final Settings settings;
  final Future<String?> Function(String characterRef) avatarFor;

  /// The characters' to-do lists (`todo`).
  final TodoModel todo;
  final LocationService location;

  /// Abilities that touch, buzz, flash or play call `drivingGuard.check(name)` first.
  final DrivingGuard drivingGuard;

  /// Health Connect, and whether it is installed with access granted. Null: no health ability.
  final HealthSource? health;
  final bool Function()? healthReady;
  final CalendarModel calendar;
  final PhoneCalendarSync phoneCalendar;
}

List<Ability> buildAbilities(AbilityContext ctx) => [
      if (ctx.health case final health?) HealthAbility(source: health, on: () => ctx.settings.health, ready: ctx.healthReady ?? () => false),
      CalendarAbility(model: ctx.calendar, phone: ctx.phoneCalendar, on: () => ctx.settings.calendar),
      LocationAbility(service: ctx.location),
      NotificationsAbility(notifier: ctx.notifier, on: () => ctx.settings.desktopNotifications, avatarFor: ctx.avatarFor),
      TodoAbility(model: ctx.todo),
    ];
