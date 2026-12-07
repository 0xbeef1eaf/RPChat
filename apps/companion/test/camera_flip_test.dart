// The front/back button on the companion's own camera screen, over a fake camera plugin.
import 'dart:async';

import 'package:camera_platform_interface/camera_platform_interface.dart';
import 'package:companion/src/media/media.dart';
import 'package:companion/src/ui/camera_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class _FakeCameras extends CameraPlatform {
  final opened = <CameraLensDirection>[];
  final disposed = <int>[];
  final _init = StreamController<CameraInitializedEvent>.broadcast();
  var _next = 0;

  @override
  Stream<DeviceOrientationChangedEvent> onDeviceOrientationChanged() => const Stream.empty();

  @override
  Future<int> createCameraWithSettings(CameraDescription description, MediaSettings? settings) async {
    opened.add(description.lensDirection);
    return ++_next;
  }

  @override
  Stream<CameraInitializedEvent> onCameraInitialized(int cameraId) => _init.stream.where((e) => e.cameraId == cameraId);

  @override
  Stream<CameraErrorEvent> onCameraError(int cameraId) => StreamController<CameraErrorEvent>().stream; // never errors

  @override
  Future<void> initializeCamera(int cameraId, {ImageFormatGroup imageFormatGroup = ImageFormatGroup.unknown}) async {
    scheduleMicrotask(() => _init.add(CameraInitializedEvent(cameraId, 640, 480, ExposureMode.auto, false, FocusMode.auto, false)));
  }

  @override
  Widget buildPreview(int cameraId) => SizedBox(key: ValueKey('preview-$cameraId'));

  @override
  Future<void> dispose(int cameraId) async => disposed.add(cameraId);
}

const _back = CameraDescription(name: 'back', lensDirection: CameraLensDirection.back, sensorOrientation: 90);
const _front = CameraDescription(name: 'front', lensDirection: CameraLensDirection.front, sensorOrientation: 270);

void main() {
  late _FakeCameras fake;
  setUp(() {
    fake = _FakeCameras();
    CameraPlatform.instance = fake;
  });

  Future<void> open(WidgetTester tester, List<CameraDescription> cams, {bool? front}) async {
    await tester.pumpWidget(MaterialApp(home: CameraScreen(request: CaptureRequest(front: front), cameras: () async => cams)));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
  }

  testWidgets('switches from the back camera to the front one and back', (tester) async {
    await open(tester, const [_back, _front]);
    expect(fake.opened, [CameraLensDirection.back]);
    expect(find.byTooltip('Use the front camera'), findsOneWidget);

    await tester.tap(find.byKey(const Key('camera-flip')));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
    expect(fake.opened, [CameraLensDirection.back, CameraLensDirection.front]);
    expect(fake.disposed, [1]);
    expect(find.byTooltip('Use the back camera'), findsOneWidget);
    expect(find.byKey(const ValueKey('preview-2')), findsOneWidget);

    await tester.tap(find.byKey(const Key('camera-flip')));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
    await tester.pump();
    expect(fake.opened.last, CameraLensDirection.back);
  });

  testWidgets('starts on the front camera when the desktop asked for it', (tester) async {
    await open(tester, const [_back, _front], front: true);
    expect(fake.opened, [CameraLensDirection.front]);
    expect(find.byTooltip('Use the back camera'), findsOneWidget);
  });

  testWidgets('no button on a phone with cameras facing one way only', (tester) async {
    await open(tester, const [_back]);
    expect(find.byKey(const Key('camera-flip')), findsNothing);
    expect(find.byKey(const Key('camera-shutter')), findsOneWidget);
  });
}
