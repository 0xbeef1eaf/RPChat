/// `todo-progress`: no calls, only a marker in `hello`. It tells the server this app shows a
/// counted to-do item's "3 / 10" and counts a tick (`progress` on the items), so the server sends
/// `progress` instead of putting the count in the title.
library;

import 'ability.dart';
import 'args.dart';

const todoProgressAbility = 'todo-progress';

class TodoProgressMarker with AbilityHooks implements Ability {
  @override
  String get name => todoProgressAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async => unknownMethod(name, method);
}
