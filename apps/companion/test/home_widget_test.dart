// The widget ability: the companion's home-screen widget (sdk.phone.widget).
import 'dart:io';

import 'package:companion/src/abilities/pack_widgets.dart';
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

  void Function(String id)? openListener;
  String? queuedOpen;

  @override
  set onOpenPage(void Function(String id)? fn) => openListener = fn;

  @override
  Future<String?> drainOpenPage() async {
    final o = queuedOpen;
    queuedOpen = null;
    return o;
  }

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

  List<PackWidget> packs = [];
  final List<List<String>> changes = [];
  List<PackPlacement> placements = [(appWidgetId: 1, pin: null)];
  int stored = 0;

  @override
  Future<void> updatePack(List<PackWidget> widgets, {required bool neutral, required List<String> changed}) async {
    packs = widgets;
    changes.add(changed);
  }

  @override
  Future<List<PackPlacement>> packPlaced() async => placements;

  @override
  Future<void> storePicture(File from, File to) async {
    stored++;
    await from.copy(to.path);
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
  var allowed = <String>{'p/luna', 'p/aria'};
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
        allowed: allowed.contains,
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
    allowed = {'p/luna', 'p/aria'};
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

  group('pack widgets', () {
    final sha = 'a' * 64;
    Map<String, Object?> water({String id = 'pw:1', int rev = 1, String ref = 'p/luna', String key = 'water', Map<String, Object?> extra = const {}}) => {
          'characterRef': ref,
          'id': id,
          'key': key,
          'rev': rev,
          'who': 'Luna',
          'title': 'Water',
          'lines': ['Two more today', 'Then rest'],
          'progress': [
            {'permille': 750, 'label': '6 of 8'},
          ],
          'buttons': [
            {'id': 'drank', 'label': 'Drank one'},
          ],
          'accent': '#4fc3f7',
          'discreet': {
            'title': 'Reminder',
            'lines': ['Later'],
          },
          ...extra,
        };

    test('parses a spec and holds it to the limits', () {
      final w = parsePackWidget(water(), setAt: 5);
      expect(w.slot, 'p/luna#water');
      expect(w.accent, '#4FC3F7');
      expect(w.progress.single, (permille: 750, label: '6 of 8'));
      expect(w.buttons.single, (id: 'drank', label: 'Drank one'));
      expect(w.discreetLines, ['Later']);
      expect(PackWidget.fromJson(w.toJson())!.toJson(), w.toJson());
      Matcher bad = throwsA(isA<AbilityError>().having((e) => e.code, 'code', ErrorCodes.invalidArgument));
      expect(() => parsePackWidget(water(extra: {'lines': List.filled(5, 'x')}), setAt: 0), bad);
      expect(() => parsePackWidget(water(extra: {'lines': ['x' * 121]}), setAt: 0), bad);
      expect(() => parsePackWidget(water(extra: {'title': 'x' * 61}), setAt: 0), bad);
      expect(
          () => parsePackWidget(
              water(extra: {
                'progress': List.filled(4, {'permille': 1})
              }),
              setAt: 0),
          bad);
      expect(
          () => parsePackWidget(
              water(extra: {
                'progress': [
                  {'permille': 1001}
                ]
              }),
              setAt: 0),
          bad);
      expect(
          () => parsePackWidget(
              water(extra: {
                'buttons': [
                  for (var i = 0; i < 5; i++) {'id': 'b$i', 'label': 'B'}
                ]
              }),
              setAt: 0),
          bad);
      expect(
          () => parsePackWidget(
              water(extra: {
                'buttons': [
                  {'id': 'has space', 'label': 'B'}
                ]
              }),
              setAt: 0),
          bad);
      expect(() => parsePackWidget(water(extra: {'accent': 'pink'}), setAt: 0), bad);
      expect(() => parsePackWidget({'characterRef': 'p/luna', 'id': 'pw:1', 'key': 'k', 'rev': 1}, setAt: 0), bad);
    });

    test('a placed widget shows the one picked for it, else the newest; a picked one that closed leaves it empty', () {
      PackWidget at(String key, int setAt, {int rev = 1}) => parsePackWidget(water(id: 'pw:$key', key: key, rev: rev), setAt: setAt);
      final a = at('a', 10);
      final b = at('b', 20);
      final c = at('c', 20, rev: 5);
      expect(choosePackWidget([], null), isNull);
      expect(choosePackWidget([a, b], null)?.key, 'b');
      expect(choosePackWidget([a, b, c], null)?.key, 'c');
      expect(choosePackWidget([a, b], 'p/luna#a')?.key, 'a');
      expect(choosePackWidget([b], 'p/luna#a'), isNull);
    });

    test('set, update, remove: only the changed widget redraws; the picture is fetched once', () async {
      blobs['pic'] = 'png';
      final w = ability();
      await w.start();
      home.changes.clear();
      final r = await w.call('packSet', {
        ...water(),
        'picture': {'sha': sha, 'blob': 'pic'},
      });
      expect(r, {'placed': true, 'shown': true});
      expect(home.changes.last, ['pw:1']);
      expect(home.packs.single.imagePath, '${home.dir.path}/pack-$sha.img');
      expect(home.stored, 1);
      // A newer version with the same picture: no fetch (the blob is gone now anyway).
      blobs.remove('pic');
      await w.call('packSet', {
        ...water(rev: 2, extra: {'title': 'Water!'}),
        'picture': {'sha': sha, 'blob': 'pic'},
      });
      expect(home.stored, 1);
      expect(home.packs.single.title, 'Water!');
      // A resend of an older version changes nothing.
      await w.call('packSet', water(rev: 1));
      expect(home.packs.single.rev, 2);
      // A second character's widget is newer: the unpinned placed widget shows it now.
      now += 5;
      expect(await w.call('packSet', water(id: 'pw:2', ref: 'p/aria', key: 'mood')), {'placed': true, 'shown': true});
      expect(await w.call('packSet', water(rev: 3)), {'placed': true, 'shown': false});
      home.placements = [(appWidgetId: 1, pin: 'p/luna#water')];
      expect(await w.call('packSet', water(rev: 4)), {'placed': true, 'shown': true});
      expect(await w.call('packRemove', {'id': 'pw:1'}), {'removed': true});
      expect(home.changes.last, ['pw:1']);
      expect(home.packs.map((p) => p.id), ['pw:2']);
      // Its picture had no other user: gone.
      expect(File('${home.dir.path}/pack-$sha.img').existsSync(), isFalse);
      home.placements = [];
      expect(await w.call('packSet', water(id: 'pw:3', key: 'x')), {'placed': false, 'shown': false});
    });

    test('retain keeps what the server still has, answers what is current, and the state survives a restart', () async {
      final w = ability();
      await w.call('packSet', water());
      await w.call('packSet', water(id: 'pw:2', key: 'b'));
      await w.call('packSet', water(id: 'pw:3', key: 'c'));
      final again = ability();
      await again.start();
      expect(home.packs.map((p) => p.id), ['pw:1', 'pw:2', 'pw:3']);
      final r = await again.call('packRetain', {
        'keep': [
          {'id': 'pw:1', 'rev': 1},
          {'id': 'pw:2', 'rev': 9},
        ],
      });
      expect(r, {
        'have': ['pw:1']
      });
      expect(home.packs.map((p) => p.id), ['pw:1', 'pw:2']);
      expect(home.changes.last, ['pw:3']);
    });

    test('Stop clears them and a sync does not bring them back; a newer version does', () async {
      final w = ability();
      await w.call('packSet', water(rev: 3));
      await w.onSafeStop();
      expect(home.packs, isEmpty);
      expect(await w.call('packRetain', {
        'keep': [
          {'id': 'pw:1', 'rev': 3}
        ]
      }), {
        'have': ['pw:1']
      });
      await w.call('packSet', water(rev: 3));
      expect(home.packs, isEmpty);
      await w.call('packSet', water(rev: 4));
      expect(home.packs.single.rev, 4);
      // The switch turned off forgets nothing: the next sync brings it back.
      await w.turnedOff();
      expect((await w.call('packRetain', {
        'keep': [
          {'id': 'pw:1', 'rev': 4}
        ]
      }))! as Map, {'have': <String>[]});
    });

    test("a character switched off is not drawn, and set is refused while the widget is off", () async {
      final w = ability();
      await w.call('packSet', water());
      await w.call('packSet', water(id: 'pw:2', ref: 'p/aria', key: 'b'));
      allowed.remove('p/aria');
      await w.refresh();
      expect(home.packs.map((p) => p.id), ['pw:1']);
      on = false;
      await expectLater(w.call('packSet', water(rev: 2)), code(ErrorCodes.permissionDenied));
      // Taking one away still works.
      expect(await w.call('packRemove', {'id': 'pw:1'}), {'removed': true});
    });

    test('a tap on a pack widget button is a notify-action on its id, kept while the app was away', () async {
      home.queued = [(widgetId: 'pw:1', buttonId: 'drank', tapId: 'q1')];
      await ability().start();
      home.listener!((widgetId: 'pw:1', buttonId: 'skip', tapId: 'q2'));
      home.listener!((widgetId: 'pw:1', buttonId: 'skip', tapId: 'q2'));
      expect([for (final e in events.cast<NotifyActionEventData>()) '${e.notificationId}/${e.actionId}'], ['pw:1/drank', 'pw:1/skip']);
      expect(ids, ['widget-tap-q1', 'widget-tap-q2']);
    });
  });
}
