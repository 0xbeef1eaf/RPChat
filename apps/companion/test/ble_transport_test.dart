// The real UniversalBleTransport over a fake universal_ble platform: a scan must keep running.
import 'package:companion/src/toys/ble.dart';
import 'package:companion/src/toys/toy_protocol.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:universal_ble/universal_ble.dart';

class _FakePlatform extends UniversalBlePlatform {
  final calls = <String>[];
  bool scanning = false;

  @override
  Future<void> startScan({ScanFilter? scanFilter, PlatformConfig? platformConfig}) async {
    calls.add('start');
    scanning = true;
  }

  @override
  Future<void> stopScan() async {
    calls.add('stop');
    scanning = false;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

void main() {
  late _FakePlatform platform;
  setUp(() {
    platform = _FakePlatform();
    UniversalBle.setInstance(platform);
  });

  Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

  test('a scan stays on and reports what it sees (the stop before it lands first)', () async {
    final transport = UniversalBleTransport();
    final seen = <ToyAdvert>[];
    var closed = false;
    transport.scan().listen(seen.add, onDone: () => closed = true);
    await settle();
    expect(platform.calls, ['stop', 'start']);
    expect(platform.scanning, isTrue);
    platform.updateScanResult(BleDevice(deviceId: 'AA:BB', name: 'LVS-Diamo'));
    await settle();
    expect(seen.map((a) => a.name), ['LVS-Diamo']);
    expect(closed, isFalse);

    await transport.stopScan();
    expect(platform.scanning, isFalse);
    expect(closed, isTrue);
  });

  test('a second scan replaces the first and keeps running', () async {
    final transport = UniversalBleTransport();
    var firstClosed = false;
    transport.scan().listen((_) {}, onDone: () => firstClosed = true);
    final seen = <String?>[];
    transport.scan().listen((a) => seen.add(a.name));
    await settle();
    expect(firstClosed, isTrue);
    expect(platform.scanning, isTrue);
    expect(platform.calls.last, 'start');
    platform.updateScanResult(BleDevice(deviceId: 'CC:DD', name: 'LVS-Lush'));
    await settle();
    expect(seen, ['LVS-Lush']);
  });

  test('stopping before the scan got going leaves the radio off', () async {
    final transport = UniversalBleTransport();
    transport.scan().listen((_) {});
    await transport.stopScan();
    await settle();
    expect(platform.scanning, isFalse);
  });
}
