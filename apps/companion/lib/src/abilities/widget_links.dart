/// `widget-links`: no calls, only a marker in `hello`. It tells the server this app opens a
/// button's widget page itself (`MessageButton.open`), so it may send that field, which older apps
/// would reject. A tap on such a button opens the page at once and sends `button { opened: true }`.
library;

import 'ability.dart';
import 'args.dart';

const widgetLinksAbility = 'widget-links';

class WidgetLinksMarker with AbilityHooks implements Ability {
  @override
  String get name => widgetLinksAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async => unknownMethod(name, method);
}
