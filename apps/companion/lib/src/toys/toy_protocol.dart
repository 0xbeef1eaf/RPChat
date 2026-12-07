/// How the phone talks to one brand of toy over Bluetooth LE. Each brand is one [ToyProtocol];
/// [toyProtocols] lists them, and the toy manager picks the first that [ToyProtocol.matches] an
/// advertisement. Lovense is the first (its UART text protocol); another brand is one more class.
library;

import 'dart:convert';
import 'dart:typed_data';

/// A toy seen while scanning.
class ToyAdvert {
  const ToyAdvert({required this.deviceId, this.name, this.services = const [], this.rssi});

  /// The platform's Bluetooth id (a MAC address on Android, a UUID on iOS).
  final String deviceId;
  final String? name;

  /// Advertised service UUIDs, full 128-bit lower case.
  final List<String> services;
  final int? rssi;
}

/// One GATT characteristic as discovered after connecting.
class GattCharacteristic {
  const GattCharacteristic(this.uuid, {this.write = false, this.writeWithoutResponse = false, this.notify = false});
  final String uuid;
  final bool write;
  final bool writeWithoutResponse;
  final bool notify;
}

class GattService {
  const GattService(this.uuid, this.characteristics);
  final String uuid;
  final List<GattCharacteristic> characteristics;
}

/// Where commands go (`tx`) and replies come from (`rx`).
class ToyChannel {
  const ToyChannel({required this.service, required this.tx, this.rx, this.withoutResponse = false});
  final String service;
  final String tx;
  final String? rx;

  /// Write without response (faster; what the toy expects when it offers it).
  final bool withoutResponse;
}

/// One brand's protocol. Strengths are 0..1; the protocol turns them into its own steps.
abstract class ToyProtocol {
  const ToyProtocol();

  /// The brand, e.g. "Lovense" (shown in the app; part of the default name).
  String get brand;

  /// Whether a scanned device is one of this brand's toys.
  bool matches(ToyAdvert advert);

  /// The command channel among the discovered services, or null if this is not such a toy.
  ToyChannel? channel(List<GattService> services);

  /// What the toy can do, as the desktop names it (`vibrate`, `rotate`, …), from its model code.
  List<String> features(String? model);

  /// Commands that set every vibrator to [strength] (0..1).
  List<Uint8List> vibrate(double strength);

  /// Commands that stop everything the toy does.
  List<Uint8List> stop();

  /// Asks the toy for its battery level, or null if the brand cannot.
  Uint8List? get batteryQuery;

  /// The battery percent in a reply, or null if the reply is something else.
  int? parseBattery(String reply);

  /// Asks the toy what model it is, or null.
  Uint8List? get identifyQuery;

  /// The model code in a reply to [identifyQuery], or null if the reply is something else.
  String? parseModel(String reply);

  /// A friendly name for a model code, e.g. "Lovense Lush".
  String modelName(String? model, String? advertisedName);
}

/// Every protocol the phone knows, in the order they are tried.
const List<ToyProtocol> toyProtocols = [LovenseProtocol()];

/// The protocol for [brand], if the phone knows it.
ToyProtocol? protocolFor(String brand) {
  for (final p in toyProtocols) {
    if (p.brand == brand) return p;
  }
  return null;
}

/// Lovense toys: a text protocol over a UART-like service. Commands are ASCII ending in `;`:
/// `Vibrate:N;` (N = 0..20, all motors), `Battery;` (answers `85;`), `DeviceType;` (answers
/// `Z:11:0082059AD3BD;`: model letter(s), firmware, address). Older toys use the Nordic UART
/// service; newer ones a `xx300001-00yy-4bd4-bbd5-a6920e4c5653` service with `…0002…` to write and
/// `…0003…` to read. Their advertised names start with `LVS-`.
class LovenseProtocol extends ToyProtocol {
  const LovenseProtocol();

  static const nordicUart = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  static const lovenseSuffix = '-4bd4-bbd5-a6920e4c5653';

  /// The vibrator's steps: Lovense takes 0..20.
  static const maxLevel = 20;

  /// Model letters to names, for the toys whose code is well known. Others show as "Lovense <code>".
  static const models = {
    'A': 'Nora',
    'B': 'Max',
    'C': 'Nora',
    'L': 'Ambi',
    'O': 'Osci',
    'P': 'Edge',
    'S': 'Lush',
    'W': 'Domi',
    'Z': 'Hush',
  };

  @override
  String get brand => 'Lovense';

  static bool _isLovenseService(String uuid) {
    final u = uuid.toLowerCase();
    return u == nordicUart || u.endsWith(lovenseSuffix);
  }

  @override
  bool matches(ToyAdvert advert) {
    final name = advert.name ?? '';
    return name.toUpperCase().startsWith('LVS-') || advert.services.any(_isLovenseService);
  }

  @override
  ToyChannel? channel(List<GattService> services) {
    for (final s in services) {
      if (!_isLovenseService(s.uuid)) continue;
      GattCharacteristic? tx;
      GattCharacteristic? rx;
      for (final c in s.characteristics) {
        if (tx == null && (c.write || c.writeWithoutResponse)) tx = c;
        if (rx == null && c.notify) rx = c;
      }
      if (tx != null) return ToyChannel(service: s.uuid, tx: tx.uuid, rx: rx?.uuid, withoutResponse: tx.writeWithoutResponse);
    }
    return null;
  }

  @override
  List<String> features(String? model) => const ['vibrate'];

  /// `Vibrate:N;` with N = round(strength × 20), clamped to 0..20.
  static int level(double strength) => (strength * maxLevel).round().clamp(0, maxLevel);

  static Uint8List _ascii(String s) => Uint8List.fromList(ascii.encode(s));

  @override
  List<Uint8List> vibrate(double strength) => [_ascii('Vibrate:${level(strength)};')];

  @override
  List<Uint8List> stop() => [_ascii('Vibrate:0;')];

  @override
  Uint8List? get batteryQuery => _ascii('Battery;');

  /// `85;`, or `s85;` while the toy is running.
  @override
  int? parseBattery(String reply) {
    final m = RegExp(r'^s?(\d{1,3});$').firstMatch(reply.trim());
    if (m == null) return null;
    final v = int.parse(m.group(1)!);
    return v <= 100 ? v : null;
  }

  @override
  Uint8List? get identifyQuery => _ascii('DeviceType;');

  /// `Z:11:0082059AD3BD;` → `Z`.
  @override
  String? parseModel(String reply) {
    final m = RegExp(r'^([A-Z]{1,3}):[0-9A-Za-z.]*:[0-9A-Fa-f]*;?$').firstMatch(reply.trim());
    return m?.group(1);
  }

  @override
  String modelName(String? model, String? advertisedName) {
    final known = model == null ? null : models[model];
    if (known != null) return 'Lovense $known';
    if (model != null) return 'Lovense $model';
    return 'Lovense';
  }
}
