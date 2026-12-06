// iOS push: the token in hello, push wakes, and closing the connection in the background.
import 'dart:convert';

import 'package:companion/src/device/device_bridge.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_desktop.dart';
import 'support/fakes.dart';

/// Answers the first sync with nothing (cursor c1), and a sync from c1 with [later] (cursor c2).
void serveDesktop(FakeDesktop d, {List<Message> later = const []}) {
  d.frames.listen((e) {
    final (s, f) = e;
    if (f is SyncRequestFrame) {
      final fromStart = f.cursor == null;
      d.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [session1], messages: fromStart ? const [] : later, cursor: fromStart ? 'c1' : 'c2', more: false));
    } else if (f is BlobRequestFrame) {
      d.send(s, BlobChunkFrame(seq: 0, id: f.id, offset: 0, total: 4, mime: 'image/png', data: base64.encode([1, 2, 3, 4]), last: true));
    }
  });
}

const apns = PushToken(kind: PushKind.apns, token: 'a1b2c3d4', sandbox: true);

void main() {
  late Harness h;
  tearDown(() => h.dispose());

  test('an iPhone says ios and sends its APNs token in hello', () async {
    h = await Harness.create(iosPush: apns);
    serveDesktop(h.desktop);
    final hello = h.desktop.next<HelloFrame>();
    await h.core.init();
    final f = await hello;
    expect(f.platform, Platform.ios);
    expect(f.name, 'iPhone');
    expect(f.push?.toJson(), {'kind': 'apns', 'token': 'a1b2c3d4', 'sandbox': true});
    expect(h.device.service, isEmpty, reason: 'no foreground service on iOS');
  });

  test('Android sends no token (it keeps the foreground service instead)', () async {
    h = await Harness.create();
    serveDesktop(h.desktop);
    final hello = h.desktop.next<HelloFrame>();
    await h.core.init();
    expect((await hello).push, isNull);
  });

  test('an iPhone without a token still connects, without push', () async {
    h = await Harness.create(ios: true);
    serveDesktop(h.desktop);
    final hello = h.desktop.next<HelloFrame>();
    await h.core.init();
    expect((await hello).push, isNull);
    expect(h.core.pushToken, isNull);
  });

  test('a new token reconnects, so the desktop gets it in a fresh hello', () async {
    h = await Harness.create(iosPush: apns);
    serveDesktop(h.desktop);
    await h.core.init();
    await h.online();
    await h.settle();
    final next = h.desktop.next<HelloFrame>();
    h.device.events$.add(const PushTokenChanged(PushToken(kind: PushKind.apns, token: 'ffee', sandbox: false)));
    expect((await next).push?.token, 'ffee');
  });

  test('a push wake syncs, shows the real notification, then reports done and disconnects', () async {
    h = await Harness.create(iosPush: apns);
    serveDesktop(h.desktop, later: [msg('m9', content: 'Are you there?')]);
    await h.core.init();
    await h.online();
    await h.settle(100);
    // The app goes to the background: the connection closes so the desktop pushes.
    h.core.enteredBackground();
    await h.settle(100);
    expect(h.core.online, isFalse);

    // A new message waits on the desktop; the push wakes the app.
    h.device.events$.add(const PushWake('push'));
    for (var i = 0; i < 50 && h.device.pushDones.isEmpty; i++) {
      await h.settle(50);
    }
    expect(h.device.pushDones, [(synced: true, shown: true)]);
    expect(h.notifier.messages.single.body, 'Are you there?');
    await h.settle(100);
    expect(h.core.online, isFalse, reason: 'still in the background: closed again after the wake');
  });

  test('a push wake when not paired is done at once', () async {
    h = await Harness.create(paired: false, iosPush: apns);
    await h.core.init();
    h.device.events$.add(const PushWake('refresh'));
    await h.settle();
    expect(h.device.pushDones, [(synced: false, shown: false)]);
  });
}
