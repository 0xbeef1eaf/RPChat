// The camera screen locks the capture orientation to how the phone is held (the hold-orientation
// channel driven as Android would), not to the screen: with auto-rotate off a photo taken sideways
// was tagged portrait and showed on its side everywhere the EXIF tag is honoured.
import 'dart:async';

import 'package:camera_platform_interface/camera_platform_interface.dart';
import 'package:companion/src/device/hold_orientation.dart';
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
  Future<void> lockCaptureOrientation(int cameraId, DeviceOrientation orientation) async => calls.add('lock ${orientation.name}');

  @override
  Future<XFile> takePicture(int cameraId) async {
    calls.add('photo');
    return XFile('/tmp/does-not-exist.jpg');
  }

  @override
  Future<void> startVideoCapturing(VideoCaptureOptions options) async => calls.add('record');

  @override
  Future<void> dispose(int cameraId) async {}
}

const _back = CameraDescription(name: 'back', lensDirection: CameraLensDirection.back, sensorOrientation: 90);
const _hold = MethodChannel(HoldOrientation.channelName);

void main() {
  late _FakeCameras fake;
  late List<bool> enabled;
  late int angle;

  setUp(() {
    fake = _FakeCameras();
    CameraPlatform.instance = fake;
    enabled = [];
    angle = -1;
  });

  Future<void> open(WidgetTester tester, CaptureRequest request) async {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(_hold, (call) async {
      if (call.method == 'setEnabled') enabled.add((call.arguments as Map)['on'] as bool);
      if (call.method == 'angle') return angle;
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(_hold, null));
    await tester.pumpWidget(MaterialApp(home: CameraScreen(request: request, cameras: () async => const [_back])));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
  }

  test('maps the sensor angle to the orientation CameraX expects', () {
    expect(orientationForAngle(-1), isNull);
    expect(orientationForAngle(0), DeviceOrientation.portraitUp);
    expect(orientationForAngle(30), DeviceOrientation.portraitUp);
    expect(orientationForAngle(340), DeviceOrientation.portraitUp);
    expect(orientationForAngle(90), DeviceOrientation.landscapeRight); // left side up: Surface.ROTATION_270
    expect(orientationForAngle(180), DeviceOrientation.portraitDown);
    expect(orientationForAngle(270), DeviceOrientation.landscapeLeft); // right side up: Surface.ROTATION_90
  });

  testWidgets('a photo taken sideways is locked to how the phone is held, the sensor only runs while open', (tester) async {
    angle = 270;
    await open(tester, const CaptureRequest());
    expect(enabled, [true]);
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    await tester.pump();
    expect(fake.calls, ['lock landscapeLeft', 'photo']);
    await tester.pumpWidget(const SizedBox());
    expect(enabled, [true, false]);
  });

  testWidgets('a recording is locked too', (tester) async {
    angle = 90;
    await open(tester, const CaptureRequest(video: true, seconds: 5));
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    await tester.pump();
    expect(fake.calls.take(2), ['lock landscapeRight', 'record']);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('flat or unknown: the plugin’s own orientation is left alone', (tester) async {
    await open(tester, const CaptureRequest());
    await tester.tap(find.byKey(const Key('camera-shutter')));
    await tester.pump();
    await tester.pump();
    expect(fake.calls, ['photo']);
  });
}
