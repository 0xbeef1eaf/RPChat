/// The phone's identity (its static X25519 key and device id) and the stored pairing.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';
import '../protocol/connection.dart';
import '../store/store.dart';

/// The phone's long-term identity. Generated once, kept in the secure store.
class Identity {
  Identity(this.key, this.deviceId, this.signing);
  final NoiseKeyPair key;
  final String deviceId;

  /// The Ed25519 key that signs trusted captures (X25519 cannot sign). Kept next to the static
  /// key; its public half goes in every `hello` as `signingKey`.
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

/// A paired desktop.
class Pairing {
  const Pairing({required this.desktopKey, required this.endpoints, required this.name, required this.pairedAt, this.lastEndpoint});

  /// The desktop's static public key, base64url.
  final String desktopKey;
  final List<String> endpoints;
  final String name;
  final int pairedAt;
  final String? lastEndpoint;

  Uint8List get desktopKeyBytes => fromBase64Url(desktopKey);

  /// Endpoints with the last one that worked first.
  List<String> get orderedEndpoints {
    final l = [...endpoints];
    final last = lastEndpoint;
    if (last != null && l.remove(last)) l.insert(0, last);
    return l;
  }

  Pairing withLastEndpoint(String ep) =>
      Pairing(desktopKey: desktopKey, endpoints: endpoints, name: name, pairedAt: pairedAt, lastEndpoint: ep);

  Map<String, Object?> toJson() => {
        'desktopKey': desktopKey,
        'endpoints': endpoints,
        'name': name,
        'pairedAt': pairedAt,
        if (lastEndpoint != null) 'lastEndpoint': lastEndpoint,
      };

  factory Pairing.fromJson(Map<String, Object?> j) => Pairing(
        desktopKey: j['desktopKey']! as String,
        endpoints: (j['endpoints']! as List).cast<String>(),
        name: j['name']! as String,
        pairedAt: j['pairedAt']! as int,
        lastEndpoint: j['lastEndpoint'] as String?,
      );

  factory Pairing.fromQr(QrPayload qr, int now) =>
      Pairing(desktopKey: qr.desktop, endpoints: qr.endpoints, name: qr.name, pairedAt: now);
}

/// Where the pairing lives: the secure store, next to the key it belongs with.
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

/// The message 1 payload for pairing with [qr].
Future<Uint8List> pairingPayloadFor(QrPayload qr, Identity me) async =>
    encodePairingPayload(await pairingProof(qr.code, me.key.publicKey, fromBase64Url(qr.desktop)));

/// User-facing text for why pairing or the connection ended.
String describeEnd(ConnectionEnd end) => switch (end) {
      ConnectionEnd.revoked => 'The desktop unpaired this phone.',
      ConnectionEnd.unknownDevice => 'The desktop no longer knows this phone. Pair it again.',
      ConnectionEnd.rejected => 'Pairing was declined on the desktop.',
      ConnectionEnd.badPairing => 'The pairing code was wrong or has expired. Show a new code on the desktop.',
      ConnectionEnd.unsupportedVersion => 'The desktop and this app speak different protocol versions. Update both.',
      ConnectionEnd.unreachable => "Couldn't reach the desktop. Check that both are on the same tailnet or tunnel.",
    };
