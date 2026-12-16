// The screens, driven against a real core with fakes and an unreachable desktop.
import 'package:companion/src/device/phone_actions.dart';
import 'package:companion/src/protocol/connection.dart';
import 'package:companion/src/ui/app.dart';
import 'package:companion/src/ui/conversation_screen.dart' show TypingBubble;
import 'package:companion/src/notify/notices.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

Future<Harness> _harness(WidgetTester tester, {bool paired = true}) async {
  late Harness h;
  await tester.runAsync(() async {
    h = await Harness.create(paired: paired);
    h.desktop.up = false;
    await h.core.init();
    if (paired) {
      await h.core.chat.applyWelcome(const WelcomeFrame(
          seq: 1, name: 'Desk', protocol: 1, characters: [Character(ref: 'p/luna', name: 'Luna', avatar: 'avatar:p/luna')], serverTime: 0));
      await h.core.chat.applyBatch(SyncBatchFrame(
        seq: 2,
        requestId: null,
        sessions: const [session1],
        messages: [
          msg('m1', content: 'Hello **darling**'),
          msg('m2', content: 'Did you finish?', buttons: const [MessageButton(id: 'done', label: 'Done'), MessageButton(id: 'not-yet', label: 'Not yet')]),
        ],
        cursor: 'c1',
        more: false,
      ));
    }
  });
  addTearDown(() => tester.runAsync(h.dispose));
  return h;
}

Future<void> _openConversation(WidgetTester tester) async {
  // A character with one conversation starts expanded.
  if (find.text('Evening').hitTestable().evaluate().length < 2) {
    await tester.tap(find.text('Luna'));
    await tester.pumpAndSettle();
  }
  await tester.tap(find.text('Evening').last); // the first is the character's subtitle
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('a policy switch without its permission: a home banner, then the gap and its fix in Settings', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() async {
      h.phone.capsNow = const PhoneCaps(hasVibrator: true, policyAccess: true, exactAlarms: true, wallpaper: true);
      await h.core.refreshPhoneCaps();
      await h.core.applyPolicy({
        'policy': {
          'settings': {'phoneOverlay': true},
        },
      });
    });
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    expect(find.byKey(const Key('permission-gap-banner')), findsOneWidget);
    expect(find.textContaining('turns on Overlays'), findsOneWidget);

    await tester.tap(find.byKey(const Key('permission-gap-review')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('permission-gap-phoneOverlay')), findsOneWidget);
    expect(find.text('Companion may not display over other apps.'), findsOneWidget);

    h.phone.grantOnOpen = true;
    // The fix talks to the (fake) platform: let it run on real time.
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('permission-fix-phoneOverlay')));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    });
    await tester.pump();
    expect(h.phone.overlaySettingsOpened, 1);
    expect(find.byKey(const Key('permission-gaps')), findsNothing);
  });

  testWidgets('unpaired: the pairing screen', (tester) async {
    final h = await _harness(tester, paired: false);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    expect(find.text('Pair with your server'), findsOneWidget);
    expect(find.byKey(const Key('scan')), findsOneWidget);
  });

  testWidgets('every character is listed; a conversation renders Markdown and has Stop', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    expect(find.text('Luna'), findsOneWidget);
    expect(find.byKey(const Key('stop-button')), findsOneWidget);
    await _openConversation(tester);
    // Markdown: the bold part is its own span, the asterisks are gone.
    expect(find.textContaining('**'), findsNothing);
    expect(find.textContaining('darling', findRichText: true), findsOneWidget);
    expect(find.byKey(const Key('stop-button')), findsOneWidget);
    expect(h.core.presence.chatVisible, 's-1');
  });

  testWidgets('offline, a banner offers Reconnect, which connects at once', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.runAsync(() async {
      while (h.core.phase != ConnectionPhase.backoff) {
        await Future<void>.delayed(const Duration(milliseconds: 10));
      }
    });
    await tester.pump();
    expect(find.text('Not connected to the server.'), findsOneWidget);
    h.desktop.up = true;
    await tester.tap(find.byKey(const Key('reconnect-button')));
    await tester.runAsync(h.online);
    await tester.pump();
    expect(find.byKey(const Key('reconnect-banner')), findsNothing);
  });

  testWidgets('a message button sends the button event', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await _openConversation(tester);
    expect(find.text('Not yet'), findsOneWidget);
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('button-m2-done')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(h.core.queuedCount, 1);
  });

  testWidgets('threads are listed under their conversation and open with their title', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() => h.core.chat.applyBatch(SyncBatchFrame(
          seq: 3,
          requestId: null,
          sessions: const [thread1],
          messages: [msg('t1', session: 's-t1', content: 'Line one?', buttons: const [MessageButton(id: 'ready', label: 'Ready')])],
          cursor: 'c2',
          more: false,
        )));
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    // With a thread, the character starts collapsed: open it.
    await tester.tap(find.text('Luna'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('thread-s-t1')), findsOneWidget);
    expect(find.text('🎯'), findsOneWidget);
    await tester.tap(find.byKey(const Key('thread-s-t1')));
    await tester.pumpAndSettle();
    expect(find.text('Luna · 🎯 Practice'), findsOneWidget);
    expect(h.core.presence.chatVisible, 's-t1');
    // Its buttons work like any other.
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('button-t1-ready')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(h.core.queuedCount, 1);
  });

  testWidgets('a group-chat thread shows who said each message and who is typing', (tester) async {
    final h = await _harness(tester);
    const girls = Session(
      id: 's-g',
      characterRef: 'p/luna',
      title: 'the girls',
      createdAt: '2026-12-06T09:30:00Z',
      updatedAt: '2026-12-06T09:40:00Z',
      messageCount: 2,
      parentId: 's-1',
      thread: SessionThread(id: 'girls', title: 'the girls', cast: [CastMember(id: 'mika', name: 'Mika', color: '#e86fa8')]),
    );
    await tester.runAsync(() => h.core.chat.applyBatch(SyncBatchFrame(
          seq: 3,
          requestId: null,
          sessions: const [girls],
          messages: [
            msg('g1', session: 's-g', content: 'hey girls'),
            const Message(id: 'g2', sessionId: 's-g', role: MessageRole.assistant, content: 'omg hi', createdAt: '2026-12-06T10:01:00Z', as: 'mika'),
          ],
          cursor: 'c2',
          more: false,
        )));
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await tester.tap(find.text('Luna'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('thread-s-g')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('speaker-g2')), findsOneWidget);
    expect(find.byKey(const Key('speaker-g1')), findsNothing);
    expect(find.text('Mika'), findsWidgets);

    h.core.chat.applyTyping(const TypingFrame(seq: 10, sessionId: 's-g', typing: true, as: 'mika'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text('Mika is typing…'), findsOneWidget);
    expect(tester.widget<TypingBubble>(find.byKey(const Key('typing-indicator'))).characterName, 'Mika');
    h.core.chat.applyTyping(const TypingFrame(seq: 11, sessionId: 's-g', typing: true));
    await tester.pump();
    expect(find.text('typing…'), findsOneWidget);
    h.core.chat.applyTyping(const TypingFrame(seq: 12, sessionId: 's-g', typing: false));
    await tester.pump();
    expect(find.byKey(const Key('typing-status')), findsNothing);
  });

  testWidgets('the composer asks for a private keyboard unless switched off', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await _openConversation(tester);
    TextField composer() => tester.widget<TextField>(find.byKey(const Key('composer')));
    expect(h.core.settings.privateKeyboard, isTrue);
    expect(composer().enableIMEPersonalizedLearning, isFalse);
    await tester.runAsync(() => h.core.settings.update(privateKeyboard: false));
    await tester.pump();
    expect(composer().enableIMEPersonalizedLearning, isTrue);
  });

  testWidgets('back in front, the composer has the focus without a tap', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await _openConversation(tester);
    bool focused() => tester.widget<TextField>(find.byKey(const Key('composer'))).focusNode!.hasFocus;
    expect(focused(), isFalse);
    for (final state in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused, AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await tester.pump();
    expect(focused(), isTrue);
    // The core reconnects on resume: let that finish before the harness is torn down.
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
    await tester.pump();
  });

  testWidgets('the composer sends, and the message waits as pending', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await _openConversation(tester);
    await tester.enterText(find.byKey(const Key('composer')), 'On my way');
    await tester.pump();
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('send')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(find.text('On my way'), findsOneWidget);
    expect(find.text('Waiting for the server'), findsOneWidget);
    expect(h.core.chat.pending('s-1').single.text, 'On my way');
  });

  testWidgets('Stop while offline is queued and says so', (tester) async {
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('stop-button')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(find.textContaining('Stop queued'), findsOneWidget);
    expect(h.core.queuedCount, 1);
  });

  testWidgets('allowStop: false takes Stop away; letting go of it brings it back', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() => h.core.applyPolicy({
          'policy': {'allowStop': false},
        }));
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    expect(find.text('Luna'), findsOneWidget);
    expect(find.byKey(const Key('stop-button')), findsNothing);
    expect(h.device.stopAllowed.last, isFalse);
    // A press that still arrives (a stale notification, a queued one) is dropped.
    await tester.runAsync(() => h.core.safeStop(SafeStopSource.notification));
    expect(h.core.queuedCount, 0);

    await tester.runAsync(() => h.core.applyPolicy({'policy': null}));
    await tester.pump();
    expect(find.byKey(const Key('stop-button')), findsOneWidget);
    expect(h.device.stopAllowed.last, isTrue);
  });

  testWidgets('the app lock hides the chats until unlocked, but Stop stays reachable', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() => h.core.settings.update(appLock: true));
    var asked = 0;
    var allow = false;
    await tester.pumpWidget(CompanionApp(core: h.core, authenticate: () async {
      asked++;
      return allow;
    }));
    await tester.pump();
    await tester.pump();
    expect(find.text('Luna'), findsNothing);
    expect(find.byKey(const Key('stop-button')), findsOneWidget);
    expect(asked, 1);
    allow = true;
    await tester.tap(find.byKey(const Key('unlock')));
    await tester.pumpAndSettle();
    expect(find.text('Luna'), findsOneWidget);
  });

  testWidgets('the lock also hides a conversation opened on top of home (a notification tap), and keeps the app out of the app switcher', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() => h.core.settings.update(appLock: true));
    final hidden = <bool>[];
    var allow = false;
    await tester.pumpWidget(CompanionApp(
      core: h.core,
      authenticate: () async => allow,
      hideFromRecents: (v) async => hidden.add(v),
    ));
    await tester.pump();
    await tester.pump();
    expect(hidden, [true]);
    // A notification tap opens the conversation while the app is still locked.
    h.notifier.onTap!(const OpenSession('s-1'));
    await tester.pumpAndSettle();
    expect(find.text('Did you finish?'), findsNothing);
    expect(find.byKey(const Key('unlock')), findsOneWidget);
    allow = true;
    await tester.tap(find.byKey(const Key('unlock')));
    await tester.pumpAndSettle();
    expect(find.text('Did you finish?'), findsOneWidget);
    // Turning the lock off lets the app switcher show the app again.
    await tester.runAsync(() => h.core.settings.update(appLock: false));
    await tester.pump();
    expect(hidden, [true, false]);
  });

  testWidgets('typing indicator shows in home list and conversation, yields to stream, and clears', (tester) async {
    final h = await _harness(tester);
    await tester.runAsync(() => h.core.chat.applyBatch(SyncBatchFrame(
          seq: 3,
          requestId: null,
          sessions: const [thread1],
          messages: const [],
          cursor: 'c2',
          more: false,
        )));
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();

    // Expand Luna so session and thread tiles are visible.
    await tester.tap(find.text('Luna'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('character-typing-p/luna')), findsNothing);
    expect(find.byKey(const Key('session-typing-s-1')), findsNothing);
    expect(find.byKey(const Key('thread-typing-s-t1')), findsNothing);

    // Typing in a thread marks both the character and the thread on HomeScreen.
    h.core.chat.applyTyping(const TypingFrame(seq: 10, sessionId: 's-t1', typing: true));
    await tester.pump();
    expect(find.byKey(const Key('character-typing-p/luna')), findsOneWidget);
    expect(find.byKey(const Key('thread-typing-s-t1')), findsOneWidget);
    expect(find.byKey(const Key('session-typing-s-1')), findsNothing);

    h.core.chat.applyTyping(const TypingFrame(seq: 11, sessionId: 's-t1', typing: false));
    await tester.pump();
    expect(find.byKey(const Key('character-typing-p/luna')), findsNothing);

    // Open the main conversation and start typing there.
    await tester.tap(find.text('Evening').last);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('typing-indicator')), findsNothing);
    expect(find.byKey(const Key('typing-status')), findsNothing);

    h.core.chat.applyTyping(const TypingFrame(seq: 12, sessionId: 's-1', typing: true));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.byKey(const Key('typing-indicator')), findsOneWidget);
    expect(find.byKey(const Key('typing-status')), findsOneWidget);

    // Once text deltas arrive, the streaming bubble replaces the dots bubble while header stays.
    h.core.chat.applyDelta(const StreamDeltaFrame(seq: 13, sessionId: 's-1', messageId: 'm-live', delta: 'Hi'));
    await tester.pump();
    expect(find.byKey(const Key('typing-indicator')), findsNothing);
    expect(find.byKey(const ValueKey('stream-m-live')), findsOneWidget);
    expect(find.byKey(const Key('typing-status')), findsOneWidget);

    // When the turn finishes, typing status clears.
    h.core.chat.applyTyping(const TypingFrame(seq: 14, sessionId: 's-1', typing: false));
    await tester.pump();
    expect(find.byKey(const Key('typing-status')), findsNothing);
    expect(find.byKey(const Key('typing-indicator')), findsNothing);
  });
}
