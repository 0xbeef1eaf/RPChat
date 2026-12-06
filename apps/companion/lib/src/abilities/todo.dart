/// `todo.*`: the desktop sends the characters' to-do lists (`sdk.todo`, spec §7.1).
///
/// - `retain { characterRefs }`: drop every list not named (sent first on each connection).
/// - `sync { characterRef, items }`: replace one character's list.
/// - `upsert { characterRef, items }`: add or replace items.
/// - `remove { characterRef, ids }`: drop items.
///
/// The user's ticks go back as `todo-action` events (`Companion.todoAction`).
library;

import '../todo/todo_model.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const todoAbility = 'todo';

class TodoAbility implements Ability {
  TodoAbility({required this.model});

  final TodoModel model;

  @override
  String get name => todoAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'retain':
        final refs = args['characterRefs'];
        if (refs is! List || refs.any((r) => r is! String)) throw const AbilityError(ErrorCodes.invalidArgument, 'characterRefs must be a list of strings');
        await model.retain(refs.cast<String>());
      case 'sync':
      case 'upsert':
        final ref = _ref(args);
        final raw = args['items'];
        if (raw is! List) throw const AbilityError(ErrorCodes.invalidArgument, 'items must be a list');
        final List<TodoEntry> items;
        try {
          items = [for (final i in raw) TodoEntry.fromWire(ref, i)];
        } on FormatException catch (e) {
          throw AbilityError(ErrorCodes.invalidArgument, e.message);
        }
        if (method == 'sync') {
          await model.sync(ref, items);
        } else {
          await model.upsert(ref, items);
        }
      case 'remove':
        final ref = _ref(args);
        final ids = args['ids'];
        if (ids is! List || ids.any((r) => r is! String)) throw const AbilityError(ErrorCodes.invalidArgument, 'ids must be a list of strings');
        await model.remove(ref, ids.cast<String>());
      default:
        throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    }
    return const {'ok': true};
  }

  String _ref(Map<String, Object?> args) {
    final ref = args['characterRef'];
    if (ref is! String || ref.length < 3) throw const AbilityError(ErrorCodes.invalidArgument, 'characterRef must be a character ref');
    return ref;
  }
}
