/// `alert`: a full-screen alert, over the lock screen too (`sdk.phone.alert({ title, text?,
/// asset?, buttons, timeoutMs? })`). Needs "Full-screen notifications" (Android 14+ asks for it in
/// the system settings). A button tap goes back like a notification's (`notify-action`, with the
/// alert's id as `notificationId`). Refused while driving; Stop takes every alert down.
library;

import 'dart:async';
import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, NotifyActionEventData;

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import 'ability.dart';
import 'args.dart';

const alertAbility = 'alert';
const alertMaxButtons = 3;
const alertMinMs = 5000;
const alertMaxMs = 600000;
const alertDefaultMs = 60000;

class AlertAbility with AbilityHooks implements Ability {
  AlertAbility({required this.extras, required this.caps, required this.on, required this.drivingGuard, required this.fetchBlob, required this.sendEvent});

  final PhoneExtras extras;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;
  final Future<void> Function(EventData data, {String? id}) sendEvent;
  StreamSubscription<Object?>? _taps;

  @override
  String get name => alertAbility;

  @override
  bool get enabled => on() && caps().fullScreenIntent;

  @override
  Future<void> start() async {
    _taps ??= extras.alertActions.listen((a) => unawaited(sendEvent(NotifyActionEventData(notificationId: a.id, actionId: a.actionId))));
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'show':
        if (!on()) switchedOff('Full-screen alerts');
        if (!caps().fullScreenIntent) notPermitted('the phone does not let Companion show full-screen alerts', 'no-permission');
        drivingGuard.check(name);
        final id = stringArg(args, 'id', max: 100);
        if (id == null || id.isEmpty) invalid('id is required');
        final title = stringArg(args, 'title', max: 80) ?? '';
        if (title.isEmpty) invalid('title is required');
        final text = stringArg(args, 'text', max: 500);
        final raw = args['buttons'] ?? const [];
        if (raw is! List || raw.length > alertMaxButtons) invalid('buttons must be a list of at most $alertMaxButtons { id, label }');
        final buttons = <AlertButton>[];
        for (final (i, b) in raw.indexed) {
          if (b is! Map || b['id'] is! String || (b['id'] as String).isEmpty || (b['id'] as String).length > 64) invalid('buttons[$i].id must be a short string');
          final label = b['label'] is String && (b['label'] as String).trim().isNotEmpty ? (b['label'] as String).trim() : b['id'] as String;
          buttons.add((id: b['id'] as String, label: label.length > 30 ? label.substring(0, 30) : label));
        }
        final timeoutMs = intArg(args, 'timeoutMs', min: alertMinMs, max: alertMaxMs) ?? alertDefaultMs;
        File? image;
        final blob = stringArg(args, 'blob', max: 128);
        if (blob != null && blob.isNotEmpty) {
          image = await fetchBlob(blob, const Duration(seconds: 50));
          if (image == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the picture did not arrive from the server', details: {'reason': 'blob'});
        }
        try {
          await extras.showAlert(id: id, title: title, text: text, imagePath: image?.path, buttons: buttons, timeoutMs: timeoutMs, ring: args['ring'] != false);
        } on Object catch (e) {
          throw AbilityError(ErrorCodes.capabilityFailed, 'the alert could not be shown: $e');
        }
        return {'id': id, 'timeoutMs': timeoutMs};
      case 'hide':
        await extras.dismissAlert(stringArg(args, 'id', max: 100));
        return {'hidden': true};
      default:
        unknownMethod(name, method);
    }
  }

  @override
  Future<void> onSafeStop() => extras.dismissAlert(null);
}
