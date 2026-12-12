// The widget ability: the companion's home-screen widget (sdk.phone.widget).
import 'dart:io';

import 'package:companion/src/abilities/widget.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/device/home_widget.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class FakeHomeWidget implements HomeWidget {
  FakeHomeWidget(this.dir);

  @override
  final Directory dir;
  List<WidgetEntry> shown = [];
  bool neutral = false;
  int count = 1;
  List<WidgetTap> queued = [];
  void Function(WidgetTap tap)? listener;

  @override
  set onTap(void Function(WidgetTap tap)? fn) => listener = fn;

  @override
  Future<void> update(List<WidgetEntry> entries, {required bool neutral}) async {
    shown = entries;
    this.neutral = neutral;
  }

  @override
  Future<int> placed() async => count;

  @override
  Future<List<WidgetTap>> drainTaps() async {
    final t = queued;
    queued = [];
    return t;
  }
}

void main() {
  late Directory tmp;
  late FakeHomeWidget home;
  late MemoryDocStore docs;
  late List<EventData> events;
  late List<String?> ids;
  var now = 1000000;
  var neutral = false;
  var on = true;
  final blobs = <String, String>{};

  WidgetAbility ability() => WidgetAbility(
        home: home,
        on: () => on,
        neutral: () => neutral,
        docs: docs,
        fetchBlob: (id, _) async {
          final content = blobs[id];
          if (content == null) return null;
          final f = File('${tmp.path}/blob-$id');
          await f.writeAsString(content);
          return f;
        },
        sendEvent: (e, {id}) async {
          events.add(e);
          ids.add(id);
        },
        now: () => now,
      );
  Matcher code(String c) => throwsA(isA<AbilityError>().having((e) => e.code, 'code', c));

  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('widget-test');
    home = FakeHomeWidget(Directory('${tmp.path}/widget'));
    docs = MemoryDocStore();
    events = [];
    ids = [];
    now = 1000000;
    neutral = false;
    on = true;
    blobs
      ..clear()
      ..['b1'] = 'png-bytes';
  });
  tearDown(() => tmp.delete(recursive: true));

  test('one entry per character; the newest shows; the picture is kept in the widget folder', () async {
    final w = ability();
    final r = await w.call('set', {
      'characterRef': 'p/luna',
      'widgetId': 'w1',
      'title': 'Luna',
      'line': 'Water. Now.',
      'blob': 'b1',
      'tap': {'buttonId': 'drank'},
      'until': now + 60000,
      'discreet': {'title': 'Reminder'},
    });
    expect(r, {'placed': true, 'shown': true});
    final luna = home.shown.single;
    expect(luna.toJson(), containsPair('buttonId', 'drank'));
    expect(luna.discreetTitle, 'Reminder');
    expect(File(luna.imagePath!).readAsStringSync(), 'png-bytes');
    expect(luna.imagePath, startsWith(home.dir.path));

    now += 10;
    expect(await w.call('set', {'characterRef': 'p/aria', 'widgetId': 'w2', 'title': 'Aria'}), {'placed': true, 'shown': true});
    now += 10;
    // Luna again replaces her own entry (and her old picture), and is the newest.
    final old = luna.imagePath!;
    await w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w3', 'line': 'Again'});
    expect(home.shown.map((e) => e.widgetId), ['w2', 'w3']);
    expect(File(old).existsSync(), isFalse);
    home.count = 0;
    expect(await w.call('set', {'characterRef': 'p/aria', 'widgetId': 'w4', 'title': 'Aria'}), {'placed': false, 'shown': true});
  });

  test('clear, until and Stop take entries off; the state survives a restart', () async {
    final w = ability();
    await w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'Luna', 'until': now + 1000});
    await w.call('set', {'characterRef': 'p/aria', 'widgetId': 'w2', 'title': 'Aria'});
    final again = ability();
    await again.start();
    expect(home.shown.map((e) => e.characterRef), ['p/luna', 'p/aria']);
    now += 2000;
    await again.refresh();
    expect(home.shown.map((e) => e.characterRef), ['p/aria']);
    expect(await again.call('clear', {'characterRef': 'p/aria'}), {'cleared': true});
    expect(await again.call('clear', {'characterRef': 'p/aria'}), {'cleared': false});
    await again.call('set', {'characterRef': 'p/aria', 'widgetId': 'w5', 'title': 'Aria', 'blob': 'b1'});
    await again.onSafeStop();
    expect(home.shown, isEmpty);
    expect(home.dir.listSync(), isEmpty);
  });

  test('the neutral setting goes with every update', () async {
    neutral = true;
    await ability().call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'Luna'});
    expect(home.neutral, isTrue);
  });

  test('taps become notify-action events, also the ones made while the app was away', () async {
    home.queued = [(widgetId: 'w0', buttonId: 'early', tapId: null)];
    await ability().start();
    home.listener!((widgetId: 'w1', buttonId: 'drank', tapId: 't1'));
    expect(events.map((e) => (e as NotifyActionEventData).notificationId), ['w0', 'w1']);
    expect((events.last as NotifyActionEventData).actionId, 'drank');
    expect(ids, [null, 'widget-tap-t1']);
  });

  test('the same tap delivered again is sent once', () async {
    home.queued = [(widgetId: 'w1', buttonId: 'drank', tapId: 't1')];
    await ability().start();
    home.listener!((widgetId: 'w1', buttonId: 'drank', tapId: 't1'));
    home.listener!((widgetId: 'w1', buttonId: 'drank', tapId: 't2'));
    expect(ids, ['widget-tap-t1', 'widget-tap-t2']);
  });

  test('refuses bad content, a missing picture, and anything while off', () async {
    final w = ability();
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1'}), code(ErrorCodes.invalidArgument));
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'title': 'x'}), code(ErrorCodes.invalidArgument));
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'x' * 61}), code(ErrorCodes.invalidArgument));
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'x', 'until': now - 1}), code(ErrorCodes.invalidArgument));
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'x', 'tap': {}}), code(ErrorCodes.invalidArgument));
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'blob': 'missing'}), code(ErrorCodes.capabilityFailed));
    await expectLater(w.call('hide', {}), code(ErrorCodes.capabilityUnknown));
    on = false;
    expect(w.enabled, isFalse);
    await expectLater(w.call('set', {'characterRef': 'p/luna', 'widgetId': 'w1', 'title': 'x'}), code(ErrorCodes.permissionDenied));
  });
}
