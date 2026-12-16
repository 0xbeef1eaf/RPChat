// The core: what each desktop frame does, pairing, Stop, presence, calls.
import 'dart:async';
import 'dart:convert';

import 'package:companion/src/core/calls.dart';
import 'package:companion/src/core/ids.dart';
import 'package:companion/src/device/device_bridge.dart';
import 'package:companion/src/notify/notices.dart';
import 'package:companion/src/protocol/connection.dart';
import 'package:companion/src/protocol/outbox.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_desktop.dart';
import 'support/fakes.dart';

/// Answers the first sync.request with [messages] (cursor c1) and avatars with a tiny PNG.
void serveDesktop(FakeDesktop d, {List<Message> messages = const []}) {
  d.frames.listen((e) {
    final (s, f) = e;
    if (f is SyncRequestFrame) {
      d.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [session1], messages: f.cursor == null ? messages : const [], cursor: 'c1', more: false));
    } else if (f is BlobRequestFrame) {
      d.send(s, BlobChunkFrame(seq: 0, id: f.id, offset: 0, total: 4, mime: 'image/png', data: base64.encode([1, 2, 3, 4]), last: true));
    }
  });
}

void main() {
  late Harness h;
  tearDown(() => h.dispose());

  group('connecting and syncing', () {
    test('hello names the phone and offers its abilities', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      final f = await hello;
      expect(f.name, 'Pixel 9');
      expect(f.platform, Platform.android);
      expect(f.abilities, containsAll(['capture', audioAbility, notificationsAbility, todoAbility]));
      expect(f.battery?.level, 0.5);
      expect(f.signingKey, h.core.identity.signing.publicKeyText);
      expect(h.device.service, [true], reason: 'the foreground service starts when paired');
    });

    test('welcome fills the characters; the first sync does not notify', () async {
      h = await Harness.create();
      serveDesktop(h.desktop, messages: [msg('m1')]);
      final req = h.desktop.next<SyncRequestFrame>();
      await h.core.init();
      expect((await req).cursor, isNull);
      await h.settle(100);
      expect(h.core.chat.characters.single.name, 'Luna');
      expect(h.core.chat.messages('s-1').single.content, 'Hello there');
      expect(h.core.chat.cursor, 'c1');
      expect(h.notifier.messages, isEmpty);
    });

    test('a later assistant message notifies with the name, the real text and the avatar', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.settle(100);
      await h.desktop.sendLive(SyncBatchFrame(
          seq: 0, requestId: null, sessions: const [session1], messages: [msg('m2', content: '  *Real* text, uncensored  ')], cursor: 'c2', more: false));
      await h.settle(400);
      final n = h.notifier.messages.single;
      expect(n.title, 'Luna');
      expect(n.body, '*Real* text, uncensored');
      expect(n.avatarPath, isNotNull);
      expect(n.payload, 'session:s-1');
    });

    test('no notification while that conversation is on screen', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      h.core.setVisibleChat('s-1');
      await h.settle(100);
      await h.desktop.sendLive(SyncBatchFrame(seq: 0, requestId: null, sessions: const [session1], messages: [msg('m3')], cursor: 'c3', more: false));
      await h.settle();
      expect(h.notifier.messages, isEmpty);
      expect(h.notifier.cancelled, contains('s-1'));
    });

    test('a batch with more asks again with the new cursor', () async {
      h = await Harness.create();
      final cursors = <String?>[];
      h.desktop.frames.listen((e) {
        final (s, f) = e;
        if (f is SyncRequestFrame) {
          cursors.add(f.cursor);
          final first = f.cursor == null;
          h.desktop.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [session1], messages: [msg(first ? 'a' : 'b')], cursor: first ? 'p1' : 'p2', more: first));
        }
      });
      await h.core.init();
      await h.settle(200);
      expect(cursors, [null, 'p1']);
      expect(h.core.chat.messages('s-1').map((m) => m.id), ['a', 'b']);
    });

    test('stream.delta builds a live message until the sync brings it', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.desktop.sendLive(const StreamDeltaFrame(seq: 0, sessionId: 's-1', messageId: 'm9', delta: 'Hel'));
      await h.desktop.sendLive(const StreamDeltaFrame(seq: 0, sessionId: 's-1', messageId: 'm9', delta: 'lo'));
      await h.settle();
      expect(h.core.chat.streams('s-1'), {'m9': 'Hello'});
      await h.desktop.sendLive(SyncBatchFrame(seq: 0, requestId: null, sessions: const [session1], messages: [msg('m9', content: 'Hello!')], cursor: 'c9', more: false));
      await h.settle();
      expect(h.core.chat.streams('s-1'), isEmpty);
    });

    test('typing frames set and clear typing state, and clear on disconnect or session removal', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.settle(100);
      expect(h.core.chat.isTyping('s-1'), isFalse);
      expect(h.core.chat.isCharacterTyping('p/luna'), isFalse);

      await h.desktop.sendLive(const TypingFrame(seq: 0, sessionId: 's-1', typing: true));
      await h.settle();
      expect(h.core.chat.isTyping('s-1'), isTrue);
      expect(h.core.chat.isCharacterTyping('p/luna'), isTrue);

      await h.desktop.sendLive(const TypingFrame(seq: 0, sessionId: 's-1', typing: false));
      await h.settle();
      expect(h.core.chat.isTyping('s-1'), isFalse);
      expect(h.core.chat.isCharacterTyping('p/luna'), isFalse);

      // Dropping the connection clears typing state.
      await h.desktop.sendLive(const TypingFrame(seq: 0, sessionId: 's-1', typing: true));
      await h.settle();
      expect(h.core.chat.isTyping('s-1'), isTrue);
      h.desktop.up = false;
      h.desktop.live!.closeFromDesktop(1006);
      await h.settle(100);
      expect(h.core.chat.isTyping('s-1'), isFalse);

      // Reconnect and verify session removal also clears typing state.
      h.desktop.up = true;
      await h.core.reconnect();
      await h.online();
      await h.desktop.sendLive(const TypingFrame(seq: 0, sessionId: 's-1', typing: true));
      await h.settle();
      expect(h.core.chat.isTyping('s-1'), isTrue);
      await h.desktop.sendLive(const SyncBatchFrame(seq: 0, requestId: null, sessions: [], messages: [], removedSessionIds: ['s-1'], cursor: 'c2', more: false));
      await h.settle();
      expect(h.core.chat.isTyping('s-1'), isFalse);
      expect(h.core.chat.isCharacterTyping('p/luna'), isFalse);
    });

    test('chats survive a restart (offline open)', () async {
      h = await Harness.create();
      serveDesktop(h.desktop, messages: [msg('m1')]);
      await h.core.init();
      await h.settle(150);
      final h2 = await Harness.create(secrets: h.secrets, docs: h.docs, desktop: h.desktop);
      h.desktop.up = false;
      await h2.core.init();
      expect(h2.core.chat.messages('s-1').single.id, 'm1');
      expect(h2.core.chat.characters.single.name, 'Luna');
      await h2.dispose();
    });
  });

  group('deleted sessions and reconnecting', () {
    test('a phone from before the sweep syncs everything once and drops what the desktop no longer has', () async {
      h = await Harness.create();
      const stale = Session(id: 's-gone', characterRef: 'p/luna', title: 'Old', createdAt: '2026-12-01T09:00:00Z', updatedAt: '2026-12-01T10:00:00Z', messageCount: 1);
      await h.docs.write('chat-index', {
        'characters': const [],
        'sessions': [session1.toJson(), stale.toJson()],
        'cursor': 'old',
      });
      await h.docs.write('msgs-${fileKey('s-gone')}', [msg('g1', session: 's-gone').toJson()]);
      serveDesktop(h.desktop);
      final req = h.desktop.next<SyncRequestFrame>();
      await h.core.init();
      expect(h.core.chat.messages('s-gone').single.id, 'g1');
      expect((await req).cursor, isNull, reason: 'no sweep yet: everything');
      await h.settle(150);
      expect(h.core.chat.session('s-gone'), isNull);
      expect(h.core.chat.messages('s-gone'), isEmpty);
      expect(h.core.chat.session('s-1'), isNotNull);
      expect(h.docs.docs.containsKey('msgs-${fileKey('s-gone')}'), isFalse);

      // After the sweep the phone catches up from its cursor again.
      final h2 = await Harness.create(secrets: h.secrets, docs: h.docs, desktop: h.desktop);
      final again = h.desktop.next<SyncRequestFrame>();
      await h2.core.init();
      expect((await again).cursor, 'c1');
      await h2.dispose();
    });

    test('a session deleted on the desktop leaves the phone', () async {
      h = await Harness.create();
      serveDesktop(h.desktop, messages: [msg('m1')]);
      await h.core.init();
      await h.online();
      await h.settle(100);
      await h.desktop.sendLive(const SyncBatchFrame(seq: 0, requestId: null, sessions: [], messages: [], removedSessionIds: ['s-1'], cursor: 'c2', more: false));
      await h.settle();
      expect(h.core.chat.session('s-1'), isNull);
      expect(h.core.chat.messages('s-1'), isEmpty);
    });

    test('Reconnect connects at once instead of waiting out the retry delay', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      h.desktop.up = false;
      await h.core.init();
      while (h.core.phase != ConnectionPhase.backoff) {
        await h.settle(10);
      }
      h.desktop.up = true;
      await h.core.reconnect();
      // The first retry waits at least 800 ms.
      final c = Completer<void>();
      void l() {
        if (h.core.online && !c.isCompleted) c.complete();
      }
      h.core.addListener(l);
      if (h.core.online) c.complete();
      await c.future.timeout(const Duration(milliseconds: 500));
      h.core.removeListener(l);
    });
  });

  group('sending', () {
    test('a typed message is pending, delivered on ack, replaced by the synced one', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final sent = h.desktop.next<SendFrame>();
      await h.core.sendText('s-1', '  hi there ');
      final f = await sent;
      expect(f.text, 'hi there');
      expect(h.core.chat.pending('s-1').single.delivered, isFalse);
      await h.desktop.ack();
      await h.settle();
      expect(h.core.chat.pending('s-1').single.delivered, isTrue);
      await h.desktop.sendLive(SyncBatchFrame(
          seq: 0,
          requestId: null,
          sessions: const [session1],
          messages: [msg('u1', role: MessageRole.user, content: 'hi there', clientMessageId: f.clientMessageId)],
          cursor: 'c5',
          more: false));
      await h.settle();
      expect(h.core.chat.pending('s-1'), isEmpty);
      expect(h.notifier.messages, isEmpty, reason: 'own messages never notify');
    });

    test('a button tap sends the button event', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final ev = h.desktop.next<EventFrame>();
      await h.core.pressButton('m3', 'done');
      final e = await ev;
      expect(e.data, isA<ButtonEventData>());
      expect(e.toJson()['name'], 'button');
      expect(e.toJson()['data'], {'messageId': 'm3', 'buttonId': 'done'});
    });

    test('a button that opens a widget page the app does not have is a plain tap', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final ev = h.desktop.next<EventFrame>();
      await h.core.pressButton('m3', 'customs', open: const ButtonOpen(id: 'pw:none', message: {'tab': 'customs'}));
      expect((await ev).toJson()['data'], {'messageId': 'm3', 'buttonId': 'customs'});
    });
  });

  group('Stop', () {
    test('offline: queued, persisted, delivered at the next connection', () async {
      h = await Harness.create();
      h.desktop.up = false;
      await h.core.init();
      await h.core.safeStop(SafeStopSource.tile);
      final saved = OutboxState.fromJson(h.docs.docs.containsKey('outbox') ? jsonDecode(h.docs.docs['outbox']!) : null);
      expect(saved.pending.single, isA<EventFrame>());
      final ev = h.desktop.next<EventFrame>(timeout: const Duration(seconds: 8));
      h.desktop.up = true;
      h.core.kick();
      final e = await ev;
      expect(e.toJson()['data'], {'source': 'tile'});
    });

    test('presses from the notification or tile reach the outbox', () async {
      h = await Harness.create();
      h.device.queued.add(SafeStopSource.notification);
      h.desktop.up = false;
      await h.core.init();
      expect(h.core.queuedCount, 1, reason: 'queued natively before Dart started');
      h.device.events$.add(const StopPressed(SafeStopSource.notification));
      await h.settle();
      expect(h.core.queuedCount, 2);
    });
  });

  group('calls', () {
    CallFrame call(String ability, Map<String, Object?> args, {String method = 'show'}) =>
        CallFrame(seq: 0, id: 'call-1', ability: ability, method: method, args: args);

    Future<ResultFrame> roundTrip(CallFrame c) async {
      final r = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(c);
      return r;
    }

    setUp(() async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
    });

    test('notifications.show shows it with actions and answers shown: true', () async {
      final r = await roundTrip(call('notifications', {
        'id': 'n-1',
        'title': 'Luna',
        'body': 'Time for a break.',
        'characterRef': 'p/luna',
        'actions': [
          {'id': 'ok', 'label': 'OK'},
          {'id': 'later', 'label': 'Later'},
        ],
      }));
      expect(r.ok, isTrue);
      expect(r.value, {'shown': true});
      final n = h.notifier.desktop.single;
      expect(n.title, 'Luna');
      expect(n.body, 'Time for a break.');
      expect(n.actions.map((a) => a.id), ['ok', 'later']);
      expect(n.avatarPath, isNotNull);
    });

    test('a reply typed in a message notification is sent like a typed message', () async {
      final sent = h.desktop.next<SendFrame>();
      h.notifier.onTap!(const NoticeReply('s-1', 'on my way'));
      final f = await sent;
      expect((f.sessionId, f.text), ('s-1', 'on my way'));
    });

    test('a tap on an action sends notify-action', () async {
      final ev = h.desktop.next<EventFrame>();
      h.notifier.onTap!(const DesktopAction('n-1', 'ok'));
      final e = await ev;
      expect(e.toJson()['name'], 'notify-action');
      expect(e.toJson()['data'], {'notificationId': 'n-1', 'actionId': 'ok'});
    });

    test('unknown abilities and methods: CAPABILITY_UNKNOWN', () async {
      expect((await roundTrip(call('camera', {}))).error?.code, ErrorCodes.capabilityUnknown);
      expect((await roundTrip(call('notifications', {}, method: 'clear'))).error?.code, ErrorCodes.capabilityUnknown);
    });

    test('bad args: INVALID_ARGUMENT', () async {
      final r = await roundTrip(call('notifications', {'id': 'n-1'}));
      expect(r.ok, isFalse);
      expect(r.error?.code, ErrorCodes.invalidArgument);
    });

    test('switched off on the phone, or Android notifications denied: PERMISSION_DENIED', () async {
      await h.core.setDesktopNotifications(false);
      expect((await roundTrip(call('notifications', {'id': 'a', 'title': 't', 'body': ''}))).error?.code, ErrorCodes.permissionDenied);
      await h.core.setDesktopNotifications(true);
      h.notifier.allowed = false;
      expect((await roundTrip(call('notifications', {'id': 'a', 'title': 't', 'body': ''}))).error?.code, ErrorCodes.permissionDenied);
    });
  });

  group('presence', () {
    test('foreground and the open chat go out as presence frames', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.settle();
      final p = h.desktop.next<PresenceFrame>();
      h.core.setForeground(true);
      expect((await p).foreground, isTrue);
      final p2 = h.desktop.next<PresenceFrame>();
      h.core.setVisibleChat('s-1');
      final f = await p2;
      expect(f.chatVisible, 's-1');
      expect(f.screenOn, isTrue);
    });

    test('coming to the front asks for a sync (the desktop skips deltas in the background)', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.settle(100);
      final req = h.desktop.next<SyncRequestFrame>();
      h.core.setForeground(true);
      expect((await req).cursor, 'c1');
    });

    test('a change while offline is queued once as a presence event', () async {
      h = await Harness.create();
      h.desktop.up = false;
      await h.core.init();
      h.core.setForeground(true);
      h.core.setVisibleChat('s-1');
      await h.settle();
      expect(h.core.queuedCount, 1);
    });

    test('opening a chat or returning to an open chat clears its session and character notifications', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.settle(100);

      // Opening a chat clears notifications even before foreground becomes true (e.g. cold launch).
      h.core.setForeground(false);
      h.core.setVisibleChat('s-1');
      await h.settle();
      expect(h.notifier.cancelled, ['s-1']);
      expect(h.notifier.cancelledCharacters, ['p/luna']);

      // Returning to the foreground while the chat is already open clears them again.
      h.notifier.cancelled.clear();
      h.notifier.cancelledCharacters.clear();
      h.core.setForeground(true);
      await h.settle();
      expect(h.notifier.cancelled, ['s-1']);
      expect(h.notifier.cancelledCharacters, ['p/luna']);
    });
  });

  group('pairing and unpairing', () {
    const code = 'OqRvhtcBKUhZ8mvKvtnGXQ';
    String qr(FakeDesktop d) =>
        encodeQrPayload(QrPayload(endpoints: const ['ws://desk:47841'], code: code, desktop: toBase64Url(d.key.publicKey), name: 'Desk'));

    test('a QR code that is not ours is refused', () async {
      h = await Harness.create(paired: false);
      await h.core.init();
      final r = await h.core.pair('https://example.com');
      expect(r.ok, isFalse);
      expect(h.core.paired, isFalse);
    });

    test('pairs, stores the desktop, and syncs', () async {
      h = await Harness.create(paired: false);
      h.desktop.code = code;
      serveDesktop(h.desktop, messages: [msg('m1')]);
      await h.core.init();
      expect(h.device.service, isEmpty, reason: 'no service before pairing');
      final r = await h.core.pair(qr(h.desktop));
      expect(r.ok, isTrue, reason: r.error);
      expect(r.desktopName, 'Desk');
      expect(h.core.paired, isTrue);
      expect(jsonDecode((await h.secrets.read('pairing'))!)['desktopKey'], toBase64Url(h.desktop.key.publicKey));
      expect(h.device.service, [true]);
      await h.settle(150);
      expect(h.core.chat.messages('s-1'), hasLength(1));
    });

    test('an expired code explains itself', () async {
      h = await Harness.create(paired: false);
      h.desktop.code = 'AAAAAAAAAAAAAAAAAAAAAA';
      await h.core.init();
      final r = await h.core.pair(qr(h.desktop));
      expect(r.ok, isFalse);
      expect(r.error, contains('expired'));
    });

    test('bye revoked unpairs and says so', () async {
      h = await Harness.create();
      serveDesktop(h.desktop, messages: [msg('m1')]);
      await h.core.init();
      await h.online();
      await h.settle(100);
      await h.desktop.sendLive(const ByeFrame(seq: 0, reason: ByeReason.revoked));
      h.desktop.live!.closeFromDesktop(CloseCodes.normal);
      await h.settle(200);
      expect(h.core.paired, isFalse);
      expect(h.core.notice, contains('unpaired'));
      expect(await h.secrets.read('pairing'), isNull);
      expect(h.core.chat.characters, isEmpty);
      expect(h.device.service.last, isFalse);
      expect(await h.secrets.read('static-key'), isNotNull, reason: 'the phone keeps its identity');
    });
  });
}
