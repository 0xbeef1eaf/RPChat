/// Bluetooth LE for the toys, behind [BleTransport] so tests use a fake and another plugin could
/// replace this one. [UniversalBleTransport] is the real one (the `universal_ble` plugin, BSD-3).
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:universal_ble/universal_ble.dart';

import 'toy_protocol.dart';

/// Whether Bluetooth can be used for toys right now.
enum BleState { ready, off, unauthorized, unsupported, unknown }

abstract interface class BleTransport {
  /// Bluetooth on, permission held, adapter present.
  Future<BleState> state();

  /// Asks for the Bluetooth permissions (Android 12+: nearby devices, without location). True if granted.
  Future<bool> requestPermission();

  /// Every advertisement seen until [stopScan].
  Stream<ToyAdvert> scan();
  Future<void> stopScan();

  /// Connects and discovers the services. Throws when it cannot.
  Future<List<GattService>> connect(String deviceId, {Duration timeout});
  Future<void> disconnect(String deviceId);

  /// Connected (true) and lost (false) for one device.
  Stream<bool> connection(String deviceId);

  Future<void> write(String deviceId, ToyChannel channel, Uint8List data);

  /// Replies on the channel's `rx`, once subscribed. Empty when the channel has none.
  Future<Stream<Uint8List>> replies(String deviceId, ToyChannel channel);
}

class UniversalBleTransport implements BleTransport {
  UniversalBleTransport();

  StreamSubscription<BleDevice>? _scan;
  StreamController<ToyAdvert>? _adverts;

  @override
  Future<BleState> state() async {
    try {
      if (!await UniversalBle.hasPermissions()) return BleState.unauthorized;
      return switch (await UniversalBle.getBluetoothAvailabilityState()) {
        AvailabilityState.poweredOn => BleState.ready,
        AvailabilityState.poweredOff || AvailabilityState.resetting => BleState.off,
        AvailabilityState.unauthorized => BleState.unauthorized,
        AvailabilityState.unsupported => BleState.unsupported,
        AvailabilityState.unknown => BleState.unknown,
      };
    } on Object {
      return BleState.unknown;
    }
  }

  @override
  Future<bool> requestPermission() async {
    try {
      // No location: the manifest declares BLUETOOTH_SCAN with neverForLocation.
      await UniversalBle.requestPermissions(withAndroidFineLocation: false);
      return await UniversalBle.hasPermissions();
    } on Object {
      return false;
    }
  }

  @override
  Stream<ToyAdvert> scan() {
    // Stop the previous scan first, and start this one only after: the plugin queues its commands,
    // so a stop sent late would land after this start and end the new scan straight away.
    final previous = _detach();
    final out = StreamController<ToyAdvert>.broadcast();
    _adverts = out;
    unawaited(() async {
      await previous;
      if (!identical(_adverts, out)) return; // stopped or replaced meanwhile
      _scan = UniversalBle.scanStream.listen((d) => out.add(ToyAdvert(deviceId: d.deviceId, name: d.name, services: d.services, rssi: d.rssi)));
      try {
        await UniversalBle.startScan();
      } on Object catch (e) {
        if (!out.isClosed) out.addError(e);
      }
    }());
    return out.stream;
  }

  @override
  Future<void> stopScan() => _detach();

  /// Ends the current scan, if any: only the subscription and stream it had when called.
  Future<void> _detach() async {
    final scan = _scan;
    final adverts = _adverts;
    _scan = null;
    _adverts = null;
    await scan?.cancel();
    await adverts?.close();
    try {
      await UniversalBle.stopScan();
    } on Object {
      // Not scanning.
    }
  }

  @override
  Future<List<GattService>> connect(String deviceId, {Duration timeout = const Duration(seconds: 15)}) async {
    await UniversalBle.connect(deviceId, timeout: timeout);
    final services = await UniversalBle.discoverServices(deviceId);
    return [
      for (final s in services)
        GattService(s.uuid, [
          for (final c in s.characteristics)
            GattCharacteristic(
              c.uuid,
              write: c.properties.contains(CharacteristicProperty.write),
              writeWithoutResponse: c.properties.contains(CharacteristicProperty.writeWithoutResponse),
              notify: c.properties.contains(CharacteristicProperty.notify),
            ),
        ]),
    ];
  }

  @override
  Future<void> disconnect(String deviceId) async {
    try {
      await UniversalBle.disconnect(deviceId);
    } on Object {
      // Already gone.
    }
  }

  @override
  Stream<bool> connection(String deviceId) => UniversalBle.connectionStream(deviceId);

  @override
  Future<void> write(String deviceId, ToyChannel channel, Uint8List data) =>
      UniversalBle.write(deviceId, channel.service, channel.tx, data, withoutResponse: channel.withoutResponse);

  @override
  Future<Stream<Uint8List>> replies(String deviceId, ToyChannel channel) async {
    final rx = channel.rx;
    if (rx == null) return const Stream.empty();
    await UniversalBle.subscribeNotifications(deviceId, channel.service, rx);
    return UniversalBle.characteristicValueStream(deviceId, rx);
  }
}
