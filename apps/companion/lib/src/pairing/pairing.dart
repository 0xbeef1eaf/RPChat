/// The phone's identity and stored server pairing (TLS `wss://` + bearer token, with legacy v1 fallback).
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';
import '../protocol/connection.dart';
import '../store/store.dart';

/// Parsed v2 server pairing invite (`{"v":2,"endpoints":["wss://..."],"code":"...","name":"...","tlsFingerprint":"..."}`).
class ServerInvite {
  const ServerInvite({
    required this.endpoints,
    required this.code,
    required this.name,
    this.tlsFingerprint,
    this.tailnetAuthKey,
    this.tailnetControlUrl,
  });

  final List<String> endpoints;
  final String code;
  final String name;
  final String? tlsFingerprint;

  /// Optional short-lived single-use pre-authorized Tailscale/Headscale auth key minted by the server.
  final String? tailnetAuthKey;

  /// Optional custom Tailscale/Headscale control plane URL.
  final String? tailnetControlUrl;
}

/// Parses a v2 TLS+token server invite JSON string, or returns null when the text is not a v2 invite.
ServerInvite? tryParseServerInvite(String text) {
  final Object? raw;
  try {
    raw = jsonDecode(text.trim());
  } on Object {
    return null;
  }
  if (raw is! Map) return null;
  if (raw['v'] != 2) return null;
  final epsRaw = raw['endpoints'];
  final code = raw['code'];
  final name = raw['name'];
  final fp = raw['tlsFingerprint'];
  final tailnetAuthKey = raw['tailnetAuthKey'];
  final tailnetControlUrl = raw['tailnetControlUrl'];
  if (epsRaw is! List || epsRaw.isEmpty || !epsRaw.every((e) => e is String && (e.startsWith('wss://') || e.startsWith('ws://')))) {
    return null;
  }
  if (code is! String || code.length < 8) return null;
  if (name is! String || name.isEmpty) return null;
  if (fp != null && (fp is! String || !RegExp(r'^[0-9a-fA-F]{64}$').hasMatch(fp))) return null;
  if (tailnetAuthKey != null && (tailnetAuthKey is! String || tailnetAuthKey.isEmpty)) return null;
  if (tailnetControlUrl != null &&
      (tailnetControlUrl is! String || !(tailnetControlUrl.startsWith('https://') || tailnetControlUrl.startsWith('http://')))) {
    return null;
  }
  return ServerInvite(
    endpoints: epsRaw.cast<String>(),
    code: code,
    name: name,
    tlsFingerprint: fp is String ? fp.toLowerCase() : null,
    tailnetAuthKey: tailnetAuthKey is String ? tailnetAuthKey : null,
    tailnetControlUrl: tailnetControlUrl is String ? tailnetControlUrl : null,
  );
}

/// The phone's long-term identity. Generated once, kept in the secure store.
class Identity {
  Identity(this.key, this.deviceId, this.signing);
  final NoiseKeyPair key;
  final String deviceId;

  /// The Ed25519 key that signs trusted captures. Kept next to the device id.
  final SigningKey signing;

  static Future<Identity> load(SecretStore secrets) async {
    final stored = await secrets.read('static-key');
    final NoiseKeyPair key;
    if (stored == null) {
      key = await NoiseKeyPair.generate();
      await secrets.write('static-key', base64.encode(key.privateKey));
    } else {
      key = await NoiseKeyPair.fromPrivate(base64.decode(stored));
    }
    var id = await secrets.read('device-id');
    if (id == null) {
      id = randomId('dev-');
      await secrets.write('device-id', id);
    }
    final seed = await secrets.read('signing-key');
    final SigningKey signing;
    if (seed == null) {
      signing = await SigningKey.generate();
      await secrets.write('signing-key', base64.encode(signing.seed));
    } else {
      signing = await SigningKey.fromSeed(base64.decode(seed));
    }
    return Identity(key, id, signing);
  }
}

/// A paired rpchat server (TLS + bearer token, or legacy Noise desktop).
class Pairing {
  const Pairing({
    this.desktopKey = '',
    required this.endpoints,
    required this.name,
    required this.pairedAt,
    this.lastEndpoint,
    this.token,
    this.tlsFingerprint,
    this.tailnetControlUrl,
  });

  /// Legacy v1 static public key (empty for v2 TLS + bearer token pairings).
  final String desktopKey;
  final List<String> endpoints;
  final String name;
  final int pairedAt;
  final String? lastEndpoint;

  /// Per-client bearer token issued by `@rp/server` during pairing.
  final String? token;

  /// Optional pinned SHA-256 hex fingerprint of the server's self-signed TLS certificate.
  final String? tlsFingerprint;

  /// Optional custom Tailscale/Headscale control plane URL learned during pairing.
  final String? tailnetControlUrl;

  bool get usesBearerAuth => (token != null && token!.isNotEmpty) || desktopKey.isEmpty;

  Uint8List get desktopKeyBytes => desktopKey.isEmpty ? Uint8List(0) : fromBase64Url(desktopKey);

  /// Endpoints with the last one that worked first.
  List<String> get orderedEndpoints {
    final l = [...endpoints];
    final last = lastEndpoint;
    if (last != null && l.remove(last)) l.insert(0, last);
    return l;
  }

  Pairing withLastEndpoint(String ep) => Pairing(
        desktopKey: desktopKey,
        endpoints: endpoints,
        name: name,
        pairedAt: pairedAt,
        lastEndpoint: ep,
        token: token,
        tlsFingerprint: tlsFingerprint,
        tailnetControlUrl: tailnetControlUrl,
      );

  Pairing withToken(String issuedToken) => Pairing(
        desktopKey: desktopKey,
        endpoints: endpoints,
        name: name,
        pairedAt: pairedAt,
        lastEndpoint: lastEndpoint,
        token: issuedToken,
        tlsFingerprint: tlsFingerprint,
        tailnetControlUrl: tailnetControlUrl,
      );

  Map<String, Object?> toJson() => {
        if (desktopKey.isNotEmpty) 'desktopKey': desktopKey,
        'endpoints': endpoints,
        'name': name,
        'pairedAt': pairedAt,
        if (lastEndpoint != null) 'lastEndpoint': lastEndpoint,
        if (token != null) 'token': token,
        if (tlsFingerprint != null) 'tlsFingerprint': tlsFingerprint,
        if (tailnetControlUrl != null) 'tailnetControlUrl': tailnetControlUrl,
      };

  factory Pairing.fromJson(Map<String, Object?> j) => Pairing(
        desktopKey: (j['desktopKey'] as String?) ?? '',
        endpoints: (j['endpoints']! as List).cast<String>(),
        name: j['name']! as String,
        pairedAt: j['pairedAt']! as int,
        lastEndpoint: j['lastEndpoint'] as String?,
        token: j['token'] as String?,
        tlsFingerprint: j['tlsFingerprint'] as String?,
        tailnetControlUrl: j['tailnetControlUrl'] as String?,
      );

  factory Pairing.fromQr(QrPayload qr, int now) =>
      Pairing(desktopKey: qr.desktop, endpoints: qr.endpoints, name: qr.name, pairedAt: now);

  factory Pairing.fromServerInvite(ServerInvite invite, int now, {String? token}) => Pairing(
        endpoints: invite.endpoints,
        name: invite.name,
        pairedAt: now,
        token: token,
        tlsFingerprint: invite.tlsFingerprint,
        tailnetControlUrl: invite.tailnetControlUrl,
      );
}

/// Where the pairing lives: the secure store, next to the identity it belongs with.
class PairingRepository {
  PairingRepository(this._secrets);
  final SecretStore _secrets;

  Future<Pairing?> load() async {
    final s = await _secrets.read('pairing');
    if (s == null) return null;
    try {
      return Pairing.fromJson((jsonDecode(s) as Map).cast<String, Object?>());
    } on Object {
      return null;
    }
  }

  Future<void> save(Pairing p) => _secrets.write('pairing', jsonEncode(p.toJson()));

  Future<void> clear() => _secrets.delete('pairing');
}

/// Legacy Noise message 1 payload for v1 QR pairing.
Future<Uint8List> pairingPayloadFor(QrPayload qr, Identity me) async =>
    encodePairingPayload(await pairingProof(qr.code, me.key.publicKey, fromBase64Url(qr.desktop)));

/// User-facing text for why pairing or the connection ended.
String describeEnd(ConnectionEnd end) => switch (end) {
      ConnectionEnd.revoked => 'The server unpaired this phone.',
      ConnectionEnd.unknownDevice => 'The server no longer recognises this phone. Pair it again.',
      ConnectionEnd.rejected => 'Pairing was declined on the server.',
      ConnectionEnd.badPairing => 'The pairing code was wrong or has expired. Show a new code on the server.',
      ConnectionEnd.unsupportedVersion => 'The server and this app speak different protocol versions. Update both.',
      ConnectionEnd.unreachable => "Couldn't reach the server. Check the address and network.",
    };
