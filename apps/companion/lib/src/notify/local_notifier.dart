/// [Notifier] on Android and iOS, with flutter_local_notifications.
///
/// On iOS there is no per-notification "private" flag: the phone's **Show Previews** setting
/// decides what the lock screen shows. The avatar is attached as an image. Desktop notifications
/// show without their buttons there (iOS needs button sets declared at start); a tap opens the app.
///
/// Message notifications on Android carry a Reply that takes text in the notification; the text
/// is sent like a message typed in the chat. iOS shows no Reply (a tap opens the chat).
///
/// Action buttons and Reply do not open the app. Android delivers those taps to a
/// background isolate ([onBackgroundNoticeResponse]); it hands them to the main isolate through
/// a named port, or, when the app's isolate is gone, appends them to a file the app reads on
/// start ([drainQueuedTaps]).
library;

import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:ui';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:path_provider/path_provider.dart';

import 'notices.dart';

const _portName = 'companion.notice-taps';
const _queueFile = 'notice-taps.jsonl';

const _messagesChannel = AndroidNotificationChannel(
  'messages',
  'Messages',
  description: 'New messages from your characters.',
  importance: Importance.high,
);

const _desktopChannel = AndroidNotificationChannel(
  'desktop',
  'From the server',
  description: 'Notifications your characters send to this phone.',
  importance: Importance.high,
);

@pragma('vm:entry-point')
Future<void> onBackgroundNoticeResponse(NotificationResponse r) async {
  final msg = jsonEncode({'payload': r.payload, 'actionId': r.actionId, 'input': r.input});
  final port = IsolateNameServer.lookupPortByName(_portName);
  if (port != null) {
    port.send(msg);
    return;
  }
  WidgetsFlutterBinding.ensureInitialized();
  DartPluginRegistrant.ensureInitialized();
  final dir = await getApplicationSupportDirectory();
  await File('${dir.path}/$_queueFile').writeAsString('$msg\n', mode: FileMode.append, flush: true);
}

/// Taps that arrived while the app's isolate was not running.
Future<List<NoticeTap>> drainQueuedTaps() async {
  final dir = await getApplicationSupportDirectory();
  final f = File('${dir.path}/$_queueFile');
  if (!await f.exists()) return const [];
  final lines = await f.readAsLines();
  await f.delete();
  return [
    for (final l in lines)
      if (l.trim().isNotEmpty) ?_decode(l),
  ];
}

NoticeTap? _decode(String line) {
  try {
    final m = jsonDecode(line) as Map;
    return NoticeTap.parse(m['payload'] as String?, m['actionId'] as String?, m['input'] as String?);
  } on Object {
    return null;
  }
}

class LocalNotifier implements Notifier {
  final _plugin = FlutterLocalNotificationsPlugin();
  final _port = ReceivePort();
  final Map<String, Set<int>> _desktopByCharacter = {};

  /// Shortcuts pushed this run: id → name and picture, so an unchanged one is not pushed again.
  final Map<String, String> _conversations = {};
  static const _conversationsChannel = MethodChannel('app.rpchat.companion/conversations');

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  IOSFlutterLocalNotificationsPlugin? get _ios =>
      _plugin.resolvePlatformSpecificImplementation<IOSFlutterLocalNotificationsPlugin>();

  @override
  Future<void> init(void Function(NoticeTap tap) onTap) async {
    IsolateNameServer.removePortNameMapping(_portName);
    IsolateNameServer.registerPortWithName(_port.sendPort, _portName);
    _port.listen((m) {
      final t = m is String ? _decode(m) : null;
      if (t != null) onTap(t);
    });
    await _plugin.initialize(
      settings: const InitializationSettings(
        android: AndroidInitializationSettings('ic_stat_companion'),
        // Asked after pairing (requestPermission), not at start.
        iOS: DarwinInitializationSettings(requestAlertPermission: false, requestSoundPermission: false, requestBadgePermission: false),
      ),
      onDidReceiveNotificationResponse: (r) {
        final t = NoticeTap.parse(r.payload, r.actionId, r.input);
        if (t != null) onTap(t);
      },
      onDidReceiveBackgroundNotificationResponse: onBackgroundNoticeResponse,
    );
    await _android?.createNotificationChannel(_messagesChannel);
    await _android?.createNotificationChannel(_desktopChannel);
  }

  @override
  Future<bool> permitted() async {
    final ios = _ios;
    if (ios != null) return (await ios.checkPermissions())?.isEnabled ?? false;
    return await _android?.areNotificationsEnabled() ?? true;
  }

  @override
  Future<bool> requestPermission() async {
    final ios = _ios;
    if (ios != null) return await ios.requestPermissions(alert: true, sound: true, badge: true) ?? false;
    return await _android?.requestNotificationsPermission() ?? true;
  }

  /// iOS moves an attached file into its own store, so each notification gets a copy of the avatar.
  Future<List<DarwinNotificationAttachment>?> _attachment(String? avatarPath, int id) async {
    if (avatarPath == null || !Platform.isIOS) return null;
    try {
      final src = File(avatarPath);
      final head = await src.openRead(0, 12).fold<List<int>>([], (a, b) => a..addAll(b));
      final ext = _imageExtension(head);
      if (ext == null) return null;
      final dir = await getTemporaryDirectory();
      final copy = await src.copy('${dir.path}/notice-$id.$ext');
      return [DarwinNotificationAttachment(copy.path, identifier: 'avatar')];
    } on Object {
      return null;
    }
  }

  @override
  Future<NoticeTap?> launchTap() async {
    final d = await _plugin.getNotificationAppLaunchDetails();
    final r = d?.notificationResponse;
    if (d == null || !d.didNotificationLaunchApp || r == null) return null;
    return NoticeTap.parse(r.payload, r.actionId, r.input);
  }

  /// Pushes the conversation's sharing shortcut (Android 11+), once per name and picture.
  /// True when the notification can name it.
  Future<bool> _publishConversation(String id, String name, String? iconPath) async {
    if (!Platform.isAndroid) return false;
    final key = '$name\u0000${iconPath ?? ''}';
    final pushed = _conversations[id];
    // A notice without the picture (not fetched yet) keeps the shortcut that has one.
    if (pushed == key || (iconPath == null && pushed != null && pushed.startsWith('$name\u0000'))) return true;
    try {
      final ok = await _conversationsChannel.invokeMethod<bool>('publish', {'id': id, 'name': name, 'iconPath': iconPath}) ?? false;
      if (ok) _conversations[id] = key;
      return ok;
    } on Object {
      return false;
    }
  }

  /// A message notification is a conversation with the character: Android 11+ shows the
  /// character's picture in place of the app icon (the app icon becomes a small badge on it).
  /// Before that, or when the shortcut cannot be pushed, the picture shows next to the message.
  @override
  Future<void> showMessage(MessageNotice n) async {
    final shortcutId = 'session:${n.sessionId}';
    final hasShortcut = await _publishConversation(shortcutId, n.sender, n.avatarPath);
    final character = Person(key: shortcutId, name: n.sender, icon: n.avatarPath == null ? null : BitmapFilePathAndroidIcon(n.avatarPath!));
    await _plugin.show(
      id: n.notificationId,
      title: n.title,
      body: n.body,
      payload: n.payload,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          _messagesChannel.id,
          _messagesChannel.name,
          channelDescription: _messagesChannel.description,
          importance: Importance.high,
          priority: Priority.high,
          category: AndroidNotificationCategory.message,
          visibility: NotificationVisibility.private,
          styleInformation: MessagingStyleInformation(
            const Person(name: 'You', key: 'me'),
            conversationTitle: n.title == n.sender ? null : n.title,
            groupConversation: false,
            messages: [Message(n.body, DateTime.now(), character)],
          ),
          shortcutId: hasShortcut ? shortcutId : null,
          autoCancel: true,
          actions: [
            for (final a in n.actions) AndroidNotificationAction(a.id, a.label, cancelNotification: true, showsUserInterface: a.opensApp),
            const AndroidNotificationAction(
              replyActionId,
              'Reply',
              inputs: [AndroidNotificationActionInput(label: 'Message')],
              semanticAction: SemanticAction.reply,
              cancelNotification: true,
            ),
          ],
        ),
        iOS: DarwinNotificationDetails(
          threadIdentifier: 'session:${n.sessionId}',
          attachments: await _attachment(n.avatarPath, n.notificationId),
        ),
      ),
    );
  }

  @override
  Future<void> showDesktop(DesktopNotice n) async {
    final ref = n.characterRef;
    if (ref != null && !n.id.startsWith('todo:') && !n.id.startsWith('lock:')) {
      _desktopByCharacter.putIfAbsent(ref, () => <int>{}).add(n.notificationId);
    }
    await _plugin.show(
      id: n.notificationId,
      title: n.title,
      body: n.body,
      payload: n.payload,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          _desktopChannel.id,
          _desktopChannel.name,
          channelDescription: _desktopChannel.description,
          importance: Importance.high,
          priority: Priority.high,
          visibility: NotificationVisibility.private,
          styleInformation: BigTextStyleInformation(n.body),
          largeIcon: n.avatarPath == null ? null : FilePathAndroidBitmap(n.avatarPath!),
          autoCancel: true,
          actions: [for (final a in n.actions) AndroidNotificationAction(a.id, a.label)],
        ),
        iOS: DarwinNotificationDetails(
          threadIdentifier: n.characterRef == null ? 'desktop' : 'character:${n.characterRef}',
          attachments: await _attachment(n.avatarPath, n.notificationId),
        ),
      ),
    );
  }

  @override
  Future<void> cancelSession(String sessionId) => _plugin.cancel(id: notificationIdFor('session:$sessionId'));

  @override
  Future<void> cancelCharacter(String characterRef) async {
    final ids = _desktopByCharacter.remove(characterRef);
    if (ids == null) return;
    for (final id in ids) {
      await _plugin.cancel(id: id);
    }
  }
}

/// png, jpg or gif from the first bytes; null for anything iOS might not attach.
String? _imageExtension(List<int> b) {
  if (b.length >= 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4e && b[3] == 0x47) return 'png';
  if (b.length >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff) return 'jpg';
  if (b.length >= 4 && b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x38) return 'gif';
  return null;
}
