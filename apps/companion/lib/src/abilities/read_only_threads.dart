/// `read-only-threads`: no calls, only a marker in `hello`. It tells the server this app shows a
/// locked thread's lock (`sdk.chat.threads.lock`), so it may send the thread's `locked` /
/// `openUntil` / `openReplies` fields, which older apps would reject.
library;

import 'ability.dart';
import 'args.dart';

const readOnlyThreadsAbility = 'read-only-threads';

class ReadOnlyThreadsMarker with AbilityHooks implements Ability {
  @override
  String get name => readOnlyThreadsAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async => unknownMethod(name, method);
}
