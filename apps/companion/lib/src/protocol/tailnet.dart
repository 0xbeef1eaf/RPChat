/// App-local userspace Tailnet (`tsnet`) client bridge for Flutter mobile (Android + iOS).
///
/// Connects to the native `TailnetChannel` (backed by `rp_tsnet.aar` on Android and
/// `RpTsnet.xcframework` on iOS, built from `native/rp-tsnet-mobile` via `gomobile bind`).
/// No system Tailscale VPN app, Android `VpnService` permission, or iOS `NetworkExtension`
/// is required: the `tsnet` node runs in-process inside the companion app, yielding direct
/// peer-to-peer LAN connections when on the same network and Tailscale-coordinated
/// WireGuard connections when remote.
library;

import 'dart:async';

import 'package:flutter/services.dart';

/// Returns true if [host] is a Tailscale MagicDNS name (`*.ts.net`) or a Tailscale CGNAT IPv4
/// address (`100.64.0.0/10`).
bool isTailnetHost(String host) {
  var h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.substring(1, h.length - 1);
  }
  while (h.endsWith('.')) {
    h = h.substring(0, h.length - 1);
  }
  if (h.isEmpty) return false;
  if (h.endsWith('.ts.net')) return true;
  final parts = h.split('.');
  if (parts.length == 4) {
    final a = int.tryParse(parts[0]);
    final b = int.tryParse(parts[1]);
    final c = int.tryParse(parts[2]);
    final d = int.tryParse(parts[3]);
    if (a != null && b != null && c != null && d != null) {
      return a == 100 && b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
    }
  }
  return false;
}

/// An active localhost TCP tunnel forwarded over the app-local userspace tailnet.
class MobileTailnetTunnel {
  const MobileTailnetTunnel({required this.localUrl, required this.close});

  /// Local `wss://127.0.0.1:<ephemeralPort><path>` URL forwarding through the tailnet.
  final String localUrl;

  /// Stops the embedded tailnet dialer and frees its local port.
  final Future<void> Function() close;
}

abstract interface class MobileTailnet {
  /// Emits Tailscale interactive sign-in URLs whenever the phone's app-local node needs login.
  Stream<String> get authUrls;

  /// Whether the native `rp_tsnet` library (`rp_tsnet.aar` / `RpTsnet.xcframework`) is bundled.
  Future<bool> available();

  /// Starts the embedded app-local `tsnet` node and opens a localhost tunnel to [remoteUrl].
  Future<MobileTailnetTunnel> openTunnel(
    Uri remoteUrl, {
    required String hostname,
    String controlUrl = '',
    String authKey = '',
    Duration timeout = const Duration(minutes: 2),
  });

  /// Stops any active embedded `tsnet` dialer.
  Future<void> stop();

  /// Opens a Tailscale sign-in URL in the platform's browser.
  Future<bool> openAuthUrl(String url);
}

/// No-op implementation used in unit tests without native bindings.
class NoMobileTailnet implements MobileTailnet {
  const NoMobileTailnet();

  @override
  Stream<String> get authUrls => const Stream.empty();

  @override
  Future<bool> available() async => false;

  @override
  Future<MobileTailnetTunnel> openTunnel(
    Uri remoteUrl, {
    required String hostname,
    String controlUrl = '',
    String authKey = '',
    Duration timeout = const Duration(minutes: 2),
  }) =>
      Future.error(StateError('Embedded mobile tailnet is unavailable'));

  @override
  Future<void> stop() async {}

  @override
  Future<bool> openAuthUrl(String url) async => false;
}

/// PlatformChannel-backed [MobileTailnet] talking to Android `TailnetChannel.kt` and iOS
/// `TailnetChannel` in `AppDelegate.swift`.
class PlatformMobileTailnet implements MobileTailnet {
  PlatformMobileTailnet();

  static const MethodChannel _methods = MethodChannel('app.rpchat.companion/tailnet');
  static const EventChannel _events = EventChannel('app.rpchat.companion/tailnet-events');

  final StreamController<String> _authController = StreamController<String>.broadcast();
  StreamSubscription<Object?>? _eventSub;
  Completer<String>? _pendingReady;

  @override
  Stream<String> get authUrls => _authController.stream;

  void _ensureListening() {
    if (_eventSub != null) return;
    try {
      _eventSub = _events.receiveBroadcastStream().listen(
        (raw) {
          if (raw is! Map) return;
          final type = raw['type'] as String?;
          if (type == 'auth-url') {
            final url = raw['url'] as String?;
            if (url != null && url.isNotEmpty && !_authController.isClosed) {
              _authController.add(url);
            }
          } else if (type == 'ready') {
            final localAddr = raw['localAddr'] as String?;
            final waiter = _pendingReady;
            if (waiter != null && !waiter.isCompleted) {
              if (localAddr != null && localAddr.isNotEmpty) {
                waiter.complete(localAddr);
              } else {
                waiter.completeError(StateError('Embedded tailnet ready event missing localAddr'));
              }
            }
          } else if (type == 'error') {
            final msg = (raw['message'] as String?) ?? 'Embedded tailnet error';
            final waiter = _pendingReady;
            if (waiter != null && !waiter.isCompleted) {
              waiter.completeError(StateError(msg));
            }
          }
        },
        onError: (Object err) {
          final waiter = _pendingReady;
          if (waiter != null && !waiter.isCompleted) {
            waiter.completeError(err);
          }
        },
      );
    } on Object {
      // No native EventChannel bound (e.g. headless Dart tests).
    }
  }

  @override
  Future<bool> available() async {
    try {
      return (await _methods.invokeMethod<bool>('available')) ?? false;
    } on Object {
      return false;
    }
  }

  @override
  Future<MobileTailnetTunnel> openTunnel(
    Uri remoteUrl, {
    required String hostname,
    String controlUrl = '',
    String authKey = '',
    Duration timeout = const Duration(minutes: 2),
  }) async {
    _ensureListening();

    final prev = _pendingReady;
    if (prev != null && !prev.isCompleted) {
      prev.completeError(StateError('Superseded by a newer tailnet dial request'));
    }

    final waiter = Completer<String>();
    _pendingReady = waiter;

    final port = remoteUrl.hasPort ? remoteUrl.port : (remoteUrl.scheme == 'wss' ? 443 : 80);
    final host = remoteUrl.host.contains(':') && !remoteUrl.host.startsWith('[')
        ? '[${remoteUrl.host}]'
        : remoteUrl.host;
    final remote = '$host:$port';

    try {
      await _methods.invokeMethod<Object?>('start', <String, Object?>{
        'remote': remote,
        'hostname': hostname,
        'controlUrl': controlUrl,
        'authKey': authKey,
      });
    } on Object {
      if (identical(_pendingReady, waiter)) _pendingReady = null;
      rethrow;
    }

    late final String localAddr;
    try {
      localAddr = await waiter.future.timeout(timeout);
    } on Object {
      if (identical(_pendingReady, waiter)) _pendingReady = null;
      await stop();
      rethrow;
    }
    if (identical(_pendingReady, waiter)) _pendingReady = null;

    final sep = localAddr.lastIndexOf(':');
    if (sep <= 0) {
      await stop();
      throw StateError('Invalid local tunnel address: $localAddr');
    }
    final localHost = localAddr.substring(0, sep);
    final localPort = int.tryParse(localAddr.substring(sep + 1));
    if (localPort == null || localPort <= 0) {
      await stop();
      throw StateError('Invalid local tunnel port in $localAddr');
    }

    final localUri = remoteUrl.replace(host: localHost, port: localPort);
    return MobileTailnetTunnel(localUrl: localUri.toString(), close: stop);
  }

  @override
  Future<void> stop() async {
    final waiter = _pendingReady;
    _pendingReady = null;
    if (waiter != null && !waiter.isCompleted) {
      waiter.completeError(StateError('Embedded tailnet stopped'));
    }
    try {
      await _methods.invokeMethod<void>('stop');
    } on Object {
      // Best effort.
    }
  }

  @override
  Future<bool> openAuthUrl(String url) async {
    try {
      return (await _methods.invokeMethod<bool>('openUrl', <String, Object?>{'url': url})) ?? false;
    } on Object {
      return false;
    }
  }
}
