/// Every ability this phone has. Add a new one here (one line), in its own file.
library;

import '../core/settings.dart';
import '../notify/notices.dart';
import '../todo/todo_model.dart';
import 'ability.dart';
import 'notifications.dart';
import 'todo.dart';

/// What abilities may need from the app.
class AbilityContext {
  const AbilityContext({required this.notifier, required this.settings, required this.avatarFor, required this.todo});

  final Notifier notifier;
  final Settings settings;
  final Future<String?> Function(String characterRef) avatarFor;

  /// The characters' to-do lists (`todo`).
  final TodoModel todo;
}

List<Ability> buildAbilities(AbilityContext ctx) => [
      NotificationsAbility(notifier: ctx.notifier, on: () => ctx.settings.desktopNotifications, avatarFor: ctx.avatarFor),
      TodoAbility(model: ctx.todo),
    ];
