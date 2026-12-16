/// `thread-cast`: no calls, only a marker in `hello`. It tells the server this app shows group-chat
/// threads (`sdk.chat.threads.create({ cast })`), so it may send a thread's `cast`, `as` on
/// messages and on typing frames, which older apps would reject (they get "Name: " in the text).
library;

import 'ability.dart';
import 'args.dart';

const threadCastAbility = 'thread-cast';

class ThreadCastMarker with AbilityHooks implements Ability {
  @override
  String get name => threadCastAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async => unknownMethod(name, method);
}
