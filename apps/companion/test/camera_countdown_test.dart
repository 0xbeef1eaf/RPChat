// The camera screen's countdown and its volume-key shutter, over a fake camera plugin and the
// volume-keys channel driven as Android would.
import 'dart:async';

import 'package:camera_platform_interface/camera_platform_interface.dart';
import 'package:companion/src/abilities/capture_countdown.dart';
import 'package:companion/src/device/hold_orientation.dart';
import 'package:companion/src/device/volume_keys.dart';
import 'package:companion/src/media/media.dart';
import 'package:companion/src/ui/camera_screen.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _FakeCameras extends CameraPlatform {
  final calls = <String>[];
  final _init = StreamController<CameraInitializedEvent>.broadcast();
  var _next = 0;

  @override
  Stream<DeviceOrientationChangedEvent> onDeviceOrientationChanged() => const Stream.empty();

  @override
  Future<int> createCameraWithSettings(CameraDescription description, MediaSettings? settings) async => ++_next;

  @override
  Stream<CameraInitializedEvent> onCameraInitialized(int cameraId) => _init.stream.where((e) => e.cameraId == cameraId);

  @override
  Stream<CameraErrorEvent> onCameraError(int cameraId) => StreamController<CameraErrorEvent>().stream;

  @override
  Future<void> initializeCamera(int cameraId, {ImageFormatGroup imageFormatGroup = ImageFormatGroup.unknown}) async {
    scheduleMicrotask(() => _init.add(CameraInitializedEvent(cameraId, 640, 480, ExposureMode.auto, false, FocusMode.auto, false)));
  }

  @override
  Widget buildPreview(int cameraId) => const SizedBox();

  @override
  Future<XFile> takePicture(int cameraId) async {
    calls.add('photo');
    return XFile('/tmp/does-not-exist.jpg');
  }

  @override
  Future<void> startVideoCapturing(VideoCaptureOptions options) async => calls.add('record');

  @override
  Future<XFile> stopVideoRecording(int cameraId) async {
    calls.add('stop');
    return XFile('/tmp/does-not-exist.mp4');
  }

  @override
  Future<void> dispose(int cameraId) async {}
}

const _back = CameraDescription(name: 'back', lensDirection: CameraLensDirection.back, sensorOrientation: 90);
const _codec = StandardMethodCodec();

void main() {
  late _FakeCameras fake;
  late List<bool> enabled;
  late int ticks;

  setUp(() {
    fake = _FakeCameras();
    CameraPlatform.instance = fake;
    enabled = [];
    ticks = 0;
  });

  /// Sends what Android sends for a volume key press.
  Future<void> press(WidgetTester tester, [String key = 'up']) async {
    await tester.binding.defaultBinaryMessenger.handlePlatformMessage(VolumeKeys.channelName, _codec.encodeMethodCall(MethodCall('press', {'key': key})), (_) {});
    await tester.pump();
  }

  Future<void> open(WidgetTester tester, CaptureRequest request, {int countdown = 0, void Function(int)? changed}) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel(VolumeKeys.channelName), (call) async {
      if (call.method == 'setEnabled') enabled.add((call.arguments as Map)['on'] as bool);
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel(VolumeKeys.channelName), null));
    // The phone lies flat: the capture orientation is left to the plugin (camera_orientation_test).
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel(HoldOrientation.channelName), (call) async => call.method == 'angle' ? -1 : null);
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(const MethodChannel(HoldOrientation.channelName), null));
    await tester.pumpWidget(MaterialApp(
      home: CameraScreen(
        request: request,
        cameras: () async => const [_back],
        countdown: countdown,
        onCountdownChanged: changed,
        volumeKeys: VolumeKeys(),
        tick: () => ticks++,
      ),
    ));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
  }

  test('the marker ability is named for the server', () {
    expect(CaptureCountdownMarker().name, 'capture-countdown');
    expect(captureCountdownAbility, 'capture-countdown');
  });

  test('capture.take args: countdownSeconds is 0..30', () {
    expect(CaptureRequest.fromArgs({'countdownSeconds': 5}).countdownSeconds, 5);
    expect(CaptureRequest.fromArgs({}).countdownSeconds, isNull);
    expect(() => CaptureRequest.fromArgs({'countdownSeconds': 31}), throwsFormatException);
    expect(() => CaptureRequest.fromArgs({'countdownSeconds': -1}), throwsFormatException);
    expect(() => CaptureRequest.fromArgs({'countdownSeconds': '3'}), throwsFormatException);
  });

  testWidgets('counts down, ticking each second, then takes the photo', (tester) async {
    await open(tester, const CaptureRequest(), countdown: 3);
    expect(find.text('3s'), findsOneWidget);
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    expect(find.byKey(const Key('camera-countdown')), findsOneWidget);
    expect(find.text('3'), findsOneWidget);
    expect(ticks, 1);
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('2'), findsOneWidget);
    await tester.pump(const Duration(seconds: 1));
    expect(find.text('1'), findsOneWidget);
    expect(ticks, 3);
    expect(fake.calls, isEmpty);
    await tester.pump(const Duration(seconds: 1));
    await tester.pump();
    expect(find.byKey(const Key('camera-countdown')), findsNothing);
    expect(fake.calls, ['photo']);
  });

  testWidgets('a second tap on the shutter cancels the countdown', (tester) async {
    await open(tester, const CaptureRequest(), countdown: 5);
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump(const Duration(seconds: 2));
    expect(find.text('3'), findsOneWidget);
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    expect(find.byKey(const Key('camera-countdown')), findsNothing);
    await tester.pump(const Duration(seconds: 10));
    expect(fake.calls, isEmpty);
  });

  testWidgets("the request's countdown wins over the remembered one; a new pick is remembered", (tester) async {
    final picked = <int>[];
    await open(tester, const CaptureRequest(countdownSeconds: 10), countdown: 3, changed: picked.add);
    expect(find.text('10s'), findsOneWidget);
    await tester.tap(find.byKey(const Key('camera-timer')));
    await tester.pump();
    expect(find.text('Off'), findsOneWidget);
    expect(picked, [0]);
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    expect(fake.calls, ['photo']);
  });

  testWidgets('a pack countdown that is not one of the choices is offered as well', (tester) async {
    await open(tester, const CaptureRequest(countdownSeconds: 7));
    expect(find.text('7s'), findsOneWidget);
    await tester.tap(find.byKey(const Key('camera-timer')));
    await tester.pump();
    expect(find.text('10s'), findsOneWidget);
  });

  testWidgets('the volume keys are the shutter while the screen is open', (tester) async {
    await open(tester, const CaptureRequest());
    expect(enabled, [true]);
    await press(tester, 'down');
    await tester.pump();
    expect(fake.calls, ['photo']);
    await tester.pumpWidget(const SizedBox());
    expect(enabled, [true, false]);
  });

  testWidgets('a volume key starts the countdown, and another cancels it', (tester) async {
    await open(tester, const CaptureRequest(), countdown: 3);
    await press(tester);
    expect(find.byKey(const Key('camera-countdown')), findsOneWidget);
    await press(tester);
    expect(find.byKey(const Key('camera-countdown')), findsNothing);
    await tester.pump(const Duration(seconds: 5));
    expect(fake.calls, isEmpty);
  });

  testWidgets('video: a press starts recording after the countdown, a second one stops it early', (tester) async {
    await open(tester, const CaptureRequest(video: true, seconds: 30), countdown: 3);
    await press(tester);
    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
    expect(fake.calls, ['record']);
    expect(find.textContaining('● 30 s'), findsOneWidget);
    await tester.pump(const Duration(seconds: 2));
    await press(tester);
    await tester.pump();
    expect(fake.calls, ['record', 'stop']);
    expect(find.byKey(const Key('camera-use')), findsOneWidget);
  });
}
