// Notification mapping: which messages notify, with what, and how taps are read back.
import 'package:companion/src/notify/notices.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

void main() {
  group('noticeFor', () {
    MessageNotice? n(Message m, {String? visible, bool fg = true, bool initial = false}) =>
        noticeFor(m, characterName: 'Luna', visibleSessionId: visible, appInForeground: fg, initialSync: initial, avatarPath: '/a.png');

    test('an assistant message notifies with the name, the real text and the avatar', () {
      final r = n(msg('m1', content: 'Come here. **Now.**'))!;
      expect(r.title, 'Luna');
      expect(r.body, 'Come here. **Now.**');
      expect(r.avatarPath, '/a.png');
      expect(r.payload, 'session:s-1');
    });

    test('a message with buttons carries the first two as actions (Reply is third); the chat has them all', () {
      final buttons = [for (var i = 1; i <= 5; i++) MessageButton(id: 'b$i', label: 'Choice $i')];
      final r = n(msg('m9', buttons: buttons))!;
      expect([for (final a in r.actions) a.id], ['b1', 'b2']);
      expect(r.actions.first.label, 'Choice 1');
      final tap = NoticeTap.parse(r.payload, 'b2')! as MessageButtonTap;
      expect(tap.event.toJson(), {'messageId': 'm9', 'buttonId': 'b2'});
      final open = NoticeTap.parse(r.payload, null)! as OpenSession;
      expect(open.sessionId, 's-1');
      expect(n(msg('m'))!.actions, isEmpty);
    });

    test('user and system messages do not', () {
      expect(n(msg('m', role: MessageRole.user)), isNull);
      expect(n(msg('m', role: MessageRole.system)), isNull);
    });

    test('not while that conversation is on screen with the app in front', () {
      expect(n(msg('m'), visible: 's-1'), isNull);
      expect(n(msg('m'), visible: 's-2'), isNotNull);
      expect(n(msg('m'), visible: 's-1', fg: false), isNotNull);
    });

    test('in a thread: its title follows the name, and a muted thread stays quiet', () {
      MessageNotice? t(SessionThread thread) =>
          noticeFor(msg('m'), characterName: 'Luna', visibleSessionId: null, appInForeground: false, initialSync: false, thread: thread);
      expect(t(const SessionThread(id: 'p', title: 'Practice'))!.title, 'Luna · Practice');
      expect(t(const SessionThread(id: 'p', title: 'Practice'))!.sender, 'Luna');
      expect(t(const SessionThread(id: 'p', title: 'Practice', muted: true)), isNull);
    });

    test('in a group chat: a cast member\'s message is from them, titled "Mika (the girls ♡)"', () {
      const thread = SessionThread(id: 'girls', title: 'the girls ♡', cast: [CastMember(id: 'mika', name: 'Mika')]);
      MessageNotice? t(Message m) => noticeFor(m, characterName: 'Nyx', visibleSessionId: null, appInForeground: false, initialSync: false, thread: thread);
      final mika = Message(id: 'm1', sessionId: 's-1', role: MessageRole.assistant, content: 'omg hi', createdAt: '2026-12-06T10:00:00Z', as: 'mika');
      expect(t(mika)!.title, 'Mika (the girls ♡)');
      expect(t(mika)!.sender, 'Mika');
      expect(t(msg('m2'))!.title, 'Nyx · the girls ♡');
    });

    test('not on the first full sync, and not for empty text', () {
      expect(n(msg('m'), initial: true), isNull);
      expect(n(msg('m', content: '   ')), isNull);
    });

    test('a message that is only a clip (or pictures) notifies with what it carries', () {
      const clip = MessageAttachment(kind: AttachmentKind.video, blob: 'home:p%2Fluna/videos/a.mp4', mime: 'video/mp4', size: 4700000, name: 'a.mp4');
      const pic = MessageAttachment(kind: AttachmentKind.image, blob: 'home:p%2Fluna/images/a.png', mime: 'image/png', size: 9);
      expect(n(msg('m', content: '', attachments: [clip]))!.body, '🎬 Video');
      expect(n(msg('m', content: '', attachments: [clip, pic, pic]))!.body, '🎬 Video · 📷 2 pictures');
      // With text, the text is the notification.
      expect(n(msg('m', content: 'and moving ♡', attachments: [clip]))!.body, 'and moving ♡');
    });

    test('one notification id per conversation, stable and positive', () {
      final a = n(msg('m1'))!.notificationId;
      final b = n(msg('m2'))!.notificationId;
      expect(a, b);
      expect(a, greaterThan(0));
      expect(notificationIdFor('session:s-1'), a);
      expect(notificationIdFor('session:s-2'), isNot(a));
    });
  });

  group('parseShowArgs', () {
    test('reads the gateway contract', () {
      final d = parseShowArgs({
        'id': '3f2b8c1e-0000-4000-8000-000000000000',
        'title': 'Luna',
        'body': '',
        'characterRef': 'p/luna',
        'actions': [
          {'id': 'yes', 'label': 'Yes'},
          {'id': 'no.thanks', 'label': 'No thanks'},
        ],
      });
      expect(d.title, 'Luna');
      expect(d.body, '');
      expect(d.characterRef, 'p/luna');
      expect(d.actions.map((a) => '${a.id}=${a.label}'), ['yes=Yes', 'no.thanks=No thanks']);
      expect(d.payload, 'desktop:3f2b8c1e-0000-4000-8000-000000000000');
    });

    test('rejects what Android or the protocol cannot take', () {
      Map<String, Object?> base([Map<String, Object?> extra = const {}]) => {'id': 'n', 'title': 't', 'body': 'b', ...extra};
      expect(() => parseShowArgs({'title': 't'}), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs({'id': 'n', 'title': ''}), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs(base({'body': 5})), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs(base({'characterRef': 'x'})), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs(base({'actions': 'x'})), throwsA(isA<InvalidArgs>()));
      final four = [for (var i = 0; i < 4; i++) {'id': 'a$i', 'label': 'A'}];
      expect(() => parseShowArgs(base({'actions': four})), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs(base({'actions': [{'id': 'has space', 'label': 'A'}]})), throwsA(isA<InvalidArgs>()));
      expect(() => parseShowArgs(base({'actions': [{'id': 'a', 'label': ''}]})), throwsA(isA<InvalidArgs>()));
      expect(
          () => parseShowArgs(base({
                'actions': [
                  {'id': 'a', 'label': 'A'},
                  {'id': 'a', 'label': 'B'},
                ]
              })),
          throwsA(isA<InvalidArgs>()));
    });
  });

  group('NoticeTap.parse', () {
    test('a message notification opens its conversation', () {
      final t = NoticeTap.parse('session:s-1', null);
      expect(t, isA<OpenSession>());
      expect((t! as OpenSession).sessionId, 's-1');
    });

    test('text typed into Reply is sent to that conversation; an empty reply only opens it', () {
      final plain = NoticeTap.parse('session:s-1', replyActionId, '  on my way ')! as NoticeReply;
      expect((plain.sessionId, plain.text), ('s-1', 'on my way'));
      final withButtons = NoticeTap.parse('message:["s-2","m9"]', replyActionId, 'ok')! as NoticeReply;
      expect((withButtons.sessionId, withButtons.text), ('s-2', 'ok'));
      expect(NoticeTap.parse('session:s-1', replyActionId, '  '), isA<OpenSession>());
      expect(NoticeTap.parse('session:s-1', replyActionId), isA<OpenSession>());
    });

    test('a button that happens to be called like Reply is left off the notification', () {
      final m = msg('m9', buttons: const [MessageButton(id: replyActionId, label: 'Clash'), MessageButton(id: 'b1', label: 'One')]);
      final r = noticeFor(m, characterName: 'Luna', visibleSessionId: null, appInForeground: false, initialSync: false)!;
      expect([for (final a in r.actions) a.id], ['b1']);
    });

    test('an action on a desktop notification becomes notify-action', () {
      final t = NoticeTap.parse('desktop:n-1', 'ok')! as DesktopAction;
      expect(t.event.toJson(), {'notificationId': 'n-1', 'actionId': 'ok'});
    });

    test('a tap on the body of a desktop notification sends nothing', () {
      expect(NoticeTap.parse('desktop:n-1', null), isA<OpenDesktopNotice>());
      expect(NoticeTap.parse('desktop:n-1', ''), isA<OpenDesktopNotice>());
    });

    test('unknown payloads are ignored', () {
      expect(NoticeTap.parse(null, null), isNull);
      expect(NoticeTap.parse('other', 'x'), isNull);
      expect(NoticeTap.parse('message:not json', 'x'), isNull);
      expect(NoticeTap.parse('message:["only-one"]', 'x'), isNull);
    });
  });
}
