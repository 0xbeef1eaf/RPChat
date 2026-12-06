/// [Notifier] on Android, with flutter_local_notifications.
///
/// Action buttons on desktop notifications do not open the app. Android delivers those taps to a
/// background isolate ([onBackgroundNoticeResponse]); it hands them to the main isolate through
/// a named port, or, when the app's isolate is gone, appends them to a file the app reads on
/// start ([drainQueuedTaps]).
library;

import 'dart:convert';
import 'dart:io';
import 'dart:isolate';
import 'dart:ui';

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
  'From the desktop',
  description: 'Notifications your characters send to this phone.',
  importance: Importance.high,
);

@pragma('vm:entry-point')
Future<void> onBackgroundNoticeResponse(NotificationResponse r) async {
  final msg = jsonEncode({'payload': r.payload, 'actionId': r.actionId});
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
    return NoticeTap.parse(m['payload'] as String?, m['actionId'] as String?);
  } on Object {
    return null;
  }
}

class LocalNotifier implements Notifier {
  final _plugin = FlutterLocalNotificationsPlugin();
  final _port = ReceivePort();

  AndroidFlutterLocalNotificationsPlugin? get _android =>
      _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();

  @override
  Future<void> init(void Function(NoticeTap tap) onTap) async {
    IsolateNameServer.removePortNameMapping(_portName);
    IsolateNameServer.registerPortWithName(_port.sendPort, _portName);
    _port.listen((m) {
      final t = m is String ? _decode(m) : null;
      if (t != null) onTap(t);
    });
    await _plugin.initialize(
      settings: const InitializationSettings(android: AndroidInitializationSettings('ic_stat_companion')),
      onDidReceiveNotificationResponse: (r) {
        final t = NoticeTap.parse(r.payload, r.actionId);
        if (t != null) onTap(t);
      },
      onDidReceiveBackgroundNotificationResponse: onBackgroundNoticeResponse,
    );
    await _android?.createNotificationChannel(_messagesChannel);
    await _android?.createNotificationChannel(_desktopChannel);
  }

  @override
  Future<bool> permitted() async => await _android?.areNotificationsEnabled() ?? true;

  @override
  Future<bool> requestPermission() async => await _android?.requestNotificationsPermission() ?? true;

  @override
  Future<NoticeTap?> launchTap() async {
    final d = await _plugin.getNotificationAppLaunchDetails();
    final r = d?.notificationResponse;
    if (d == null || !d.didNotificationLaunchApp || r == null) return null;
    return NoticeTap.parse(r.payload, r.actionId);
  }

  @override
  Future<void> showMessage(MessageNotice n) => _plugin.show(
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
            styleInformation: BigTextStyleInformation(n.body),
            largeIcon: n.avatarPath == null ? null : FilePathAndroidBitmap(n.avatarPath!),
            autoCancel: true,
          ),
        ),
      );

  @override
  Future<void> showDesktop(DesktopNotice n) => _plugin.show(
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
        ),
      );

  @override
  Future<void> cancelSession(String sessionId) => _plugin.cancel(id: notificationIdFor('session:$sessionId'));
}
