/// The companion's own camera screen for trusted captures. There is no gallery and no import:
/// the file comes straight from the camera into the app's private storage. The desktop's
/// overlay text is shown over the viewfinder; it is not burned into the file.
///
/// A countdown (off / 3 / 5 / 10 s, remembered in the settings; a request may suggest its own) runs
/// before the shot or the recording, for hands-free poses. While the screen is open the volume keys
/// (and Bluetooth selfie remotes, which send volume-up) are the shutter.
///
/// Before each shot the capture orientation is locked to how the phone is held ([HoldOrientation]),
/// not to the screen's rotation, so a photo taken sideways with auto-rotate off is tagged right.
/// The viewfinder still follows the screen.
library;

import 'dart:async';
import 'dart:io';

import 'package:camera/camera.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../device/hold_orientation.dart';
import '../device/volume_keys.dart';
import '../media/media.dart';

/// Opens [CameraScreen] on the app's navigator and moves the result into the app's media folder.
class NavigatorCaptureUi implements CaptureUi {
  NavigatorCaptureUi(this.navigator, {required this.newPath, this.characterName, this.countdown, this.setCountdown});

  final GlobalKey<NavigatorState> navigator;

  /// A fresh file path in the app's media folder, for an extension.
  final Future<String> Function(String extension) newPath;

  /// The character's name for a ref, for the screen's title.
  final String? Function(String? ref)? characterName;

  /// The user's remembered countdown in seconds, and where a new pick is kept.
  final int Function()? countdown;
  final void Function(int seconds)? setCountdown;

  Route<CapturedMedia>? _open;

  @override
  void cancel() {
    final route = _open;
    final nav = navigator.currentState;
    if (route == null || nav == null || !route.isActive) return;
    nav.removeRoute(route);
  }

  @override
  Future<CapturedMedia?> capture(CaptureRequest request) async {
    final nav = navigator.currentState;
    if (nav == null) return null;
    final route = _open = MaterialPageRoute<CapturedMedia>(
      fullscreenDialog: true,
      builder: (_) => CameraScreen(
        request: request,
        who: characterName?.call(request.characterRef),
        countdown: countdown?.call() ?? 0,
        onCountdownChanged: setCountdown,
      ),
    );
    final CapturedMedia? shot;
    try {
      shot = await nav.push<CapturedMedia>(route);
    } finally {
      if (identical(_open, route)) _open = null;
    }
    final taken = shot;
    if (taken == null) return null;
    final dest = await newPath(taken.mime.startsWith('video/') ? 'mp4' : 'jpg');
    final File moved;
    try {
      moved = await File(taken.path).rename(dest);
    } on FileSystemException {
      final copy = await File(taken.path).copy(dest);
      await File(taken.path).delete().catchError((_) => File(taken.path));
      return CapturedMedia(path: copy.path, mime: taken.mime, takenAt: taken.takenAt, durationMs: taken.durationMs);
    }
    return CapturedMedia(path: moved.path, mime: taken.mime, takenAt: taken.takenAt, durationMs: taken.durationMs);
  }
}

/// The countdowns the camera screen offers, in seconds (0: none).
const countdownChoices = [0, 3, 5, 10];

class CameraScreen extends StatefulWidget {
  const CameraScreen({super.key, required this.request, this.who, this.cameras, this.countdown = 0, this.onCountdownChanged, this.volumeKeys, this.holdOrientation, this.tick});
  final CaptureRequest request;
  final String? who;

  /// The user's remembered countdown in seconds (the request's own suggestion wins).
  final int countdown;

  /// The user picked another countdown on this screen.
  final void Function(int seconds)? onCountdownChanged;

  /// The volume keys as a shutter (default: [VolumeKeys.platform]).
  final VolumeKeys? volumeKeys;

  /// How the phone is held, for the capture orientation (default: [HoldOrientation.platform]).
  final HoldOrientation? holdOrientation;

  /// Each second of the countdown (default: a click and a light haptic).
  final void Function()? tick;

  /// Tests: the cameras to offer instead of asking the plugin.
  final Future<List<CameraDescription>> Function()? cameras;

  @override
  State<CameraScreen> createState() => _CameraScreenState();
}

class _CameraScreenState extends State<CameraScreen> {
  CameraController? _controller;
  List<CameraDescription> _cams = const [];
  CameraLensDirection? _lens;
  bool _switching = false;
  String? _error;
  CapturedMedia? _taken;
  bool _busy = false;
  bool _recording = false;
  int _left = 0;
  Timer? _timer;

  /// The countdown picked for this shot, in seconds (0: none).
  late int _countdown;

  /// Seconds left of a running countdown (null: none running).
  int? _counting;
  Timer? _countTimer;

  late final VolumeKeys _keys;
  late final HoldOrientation _hold;
  StreamSubscription<String>? _keySub;

  CaptureRequest get r => widget.request;

  /// The choices the countdown button steps through (with the request's own, if it is another).
  List<int> get _countdownChoices => ({...countdownChoices, _countdown}.toList()..sort());

  @override
  void initState() {
    super.initState();
    _countdown = (r.countdownSeconds ?? widget.countdown).clamp(0, maxCountdownSeconds);
    _keys = widget.volumeKeys ?? VolumeKeys.platform;
    _keySub = _keys.presses.listen((_) => _volumeKey());
    unawaited(_keys.setEnabled(true));
    _hold = widget.holdOrientation ?? HoldOrientation.platform;
    unawaited(_hold.setEnabled(true));
    unawaited(_open());
  }

  /// A volume key (or a selfie remote): the shutter, while the viewfinder is up.
  void _volumeKey() {
    if (!mounted || _taken != null || _error != null || _controller == null || _busy || _switching) return;
    unawaited(_shutter());
  }

  void _nextCountdown() {
    final choices = _countdownChoices;
    final next = choices[(choices.indexOf(_countdown) + 1) % choices.length];
    setState(() => _countdown = next);
    widget.onCountdownChanged?.call(next);
  }

  void _tick() {
    final t = widget.tick;
    if (t != null) return t();
    unawaited(HapticFeedback.selectionClick());
    unawaited(SystemSound.play(SystemSoundType.click));
  }

  void _startCountdown() {
    setState(() => _counting = _countdown);
    _tick();
    _countTimer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (!mounted) return t.cancel();
      final left = (_counting ?? 0) - 1;
      if (left <= 0) {
        t.cancel();
        _countTimer = null;
        setState(() => _counting = null);
        unawaited(_fire());
        return;
      }
      setState(() => _counting = left);
      _tick();
    });
  }

  void _cancelCountdown() {
    _countTimer?.cancel();
    _countTimer = null;
    setState(() => _counting = null);
  }

  Future<void> _open() async {
    try {
      final cams = await (widget.cameras ?? availableCameras)();
      if (cams.isEmpty) throw CameraException('none', 'This phone has no camera');
      _cams = cams;
      await _use(r.front == true ? CameraLensDirection.front : CameraLensDirection.back);
    } on CameraException catch (e) {
      if (mounted) setState(() => _error = e.code == 'CameraAccessDenied' ? 'Camera access is off for Companion.' : (e.description ?? e.code));
    } on Object catch (e) {
      if (mounted) setState(() => _error = '$e');
    }
  }

  /// Opens the first camera facing [want] (any camera when the phone has none that way).
  Future<void> _use(CameraLensDirection want) async {
    final cam = _cams.firstWhere((c) => c.lensDirection == want, orElse: () => _cams.first);
    final c = CameraController(cam, ResolutionPreset.high, enableAudio: r.video);
    await c.initialize();
    if (!mounted) {
      await c.dispose();
      return;
    }
    setState(() {
      _controller = c;
      _lens = cam.lensDirection;
    });
  }

  /// Whether the phone has cameras facing both ways.
  bool get _canFlip => _cams.any((c) => c.lensDirection == CameraLensDirection.front) && _cams.any((c) => c.lensDirection != CameraLensDirection.front);

  /// The front/back button: closes this camera and opens the one facing the other way.
  Future<void> _flip() async {
    final old = _controller;
    if (old == null || _busy || _recording || _switching || _counting != null) return;
    setState(() {
      _switching = true;
      _controller = null;
    });
    try {
      await old.dispose();
      await _use(_lens == CameraLensDirection.front ? CameraLensDirection.back : CameraLensDirection.front);
    } on CameraException catch (e) {
      if (mounted) setState(() => _error = e.description ?? e.code);
    } on Object catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _switching = false);
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _countTimer?.cancel();
    unawaited(_keySub?.cancel());
    unawaited(_keys.setEnabled(false));
    unawaited(_hold.setEnabled(false));
    unawaited(_controller?.dispose());
    super.dispose();
  }

  /// The shutter (button or volume key): cancels a running countdown, stops a recording, or
  /// starts the countdown (when one is picked) or the shot.
  Future<void> _shutter() async {
    if (_controller == null || _busy) return;
    if (_counting != null) return _cancelCountdown();
    if (_recording) return _stopVideo();
    if (_countdown > 0) return _startCountdown();
    return _fire();
  }

  /// Locks the capture orientation to how the phone is held now. Unknown (flat, no sensor): the
  /// plugin's own choice, the screen's rotation, is left alone.
  Future<void> _lockToHold(CameraController c) async {
    final held = await _hold.current();
    if (held == null) return;
    try {
      await c.lockCaptureOrientation(held);
    } on Object {
      // A camera that cannot lock still takes the picture as the screen says.
    }
  }

  /// Takes the photo, or starts the recording.
  Future<void> _fire() async {
    final c = _controller;
    if (c == null || _busy || !mounted) return;
    if (!r.video) {
      setState(() => _busy = true);
      final at = DateTime.now().millisecondsSinceEpoch;
      try {
        await _lockToHold(c);
        final f = await c.takePicture();
        setState(() => _taken = CapturedMedia(path: f.path, mime: 'image/jpeg', takenAt: at));
      } on Object catch (e) {
        setState(() => _error = 'The photo failed: $e');
      } finally {
        if (mounted) setState(() => _busy = false);
      }
      return;
    }
    if (_recording) return;
    final at = DateTime.now().millisecondsSinceEpoch;
    try {
      await _lockToHold(c);
      await c.startVideoRecording();
    } on Object catch (e) {
      setState(() => _error = 'Recording failed: $e');
      return;
    }
    setState(() {
      _recording = true;
      _left = r.seconds ?? 10;
      _startedAt = at;
    });
    _timer = Timer.periodic(const Duration(seconds: 1), (t) {
      if (!mounted) return t.cancel();
      setState(() => _left--);
      if (_left <= 0) unawaited(_stopVideo());
    });
  }

  int _startedAt = 0;

  Future<void> _stopVideo() async {
    final c = _controller;
    _timer?.cancel();
    if (c == null || !_recording) return;
    setState(() {
      _recording = false;
      _busy = true;
    });
    try {
      final f = await c.stopVideoRecording();
      final ms = DateTime.now().millisecondsSinceEpoch - _startedAt;
      setState(() => _taken = CapturedMedia(path: f.path, mime: 'video/mp4', takenAt: _startedAt, durationMs: ms));
    } on Object catch (e) {
      setState(() => _error = 'Recording failed: $e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _retake() async {
    final t = _taken;
    setState(() => _taken = null);
    if (t != null) await File(t.path).delete().catchError((_) => File(t.path));
  }

  @override
  Widget build(BuildContext context) {
    final what = r.video ? 'a video' : 'a photo';
    final title = widget.who == null ? 'Take $what' : '${widget.who} asks for $what';
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: Text(title),
        leading: IconButton(key: const Key('camera-cancel'), icon: const Icon(Icons.close), tooltip: 'Cancel', onPressed: () => Navigator.pop(context)),
      ),
      body: SafeArea(child: _body()),
    );
  }

  Widget _overlay() {
    final o = r.overlay;
    if (o == null) return const SizedBox.shrink();
    return Positioned(
      top: 16,
      left: 16,
      right: 16,
      child: Container(
        key: const Key('camera-overlay'),
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(color: Colors.black54, borderRadius: BorderRadius.circular(10)),
        child: Text(o, textAlign: TextAlign.center, style: const TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.w600)),
      ),
    );
  }

  Widget _body() {
    final err = _error;
    if (err != null) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            Text(err, style: const TextStyle(color: Colors.white), textAlign: TextAlign.center),
            const SizedBox(height: 16),
            FilledButton(onPressed: () => Navigator.pop(context), child: const Text('Close')),
          ]),
        ),
      );
    }
    final taken = _taken;
    if (taken != null) {
      return Column(children: [
        Expanded(
          child: Stack(fit: StackFit.expand, children: [
            if (taken.mime.startsWith('image/'))
              Image.file(File(taken.path), fit: BoxFit.contain)
            else
              Center(
                child: Column(mainAxisSize: MainAxisSize.min, children: [
                  const Icon(Icons.videocam, color: Colors.white, size: 64),
                  Text('Video, ${((taken.durationMs ?? 0) / 1000).round()} s', style: const TextStyle(color: Colors.white)),
                ]),
              ),
            _overlay(),
          ]),
        ),
        Padding(
          padding: const EdgeInsets.all(16),
          child: Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
            OutlinedButton.icon(key: const Key('camera-retake'), onPressed: _retake, icon: const Icon(Icons.refresh), label: const Text('Retake')),
            FilledButton.icon(key: const Key('camera-use'), onPressed: () => Navigator.pop(context, taken), icon: const Icon(Icons.check), label: const Text('Send')),
          ]),
        ),
      ]);
    }
    final c = _controller;
    return Column(children: [
      Expanded(
        child: Stack(fit: StackFit.expand, children: [
          if (c != null && c.value.isInitialized) Center(child: _ScreenPreview(c)) else const Center(child: CircularProgressIndicator()),
          _overlay(),
          if (_counting case final n?)
            Center(
              child: Text(
                '$n',
                key: const Key('camera-countdown'),
                style: const TextStyle(color: Colors.white, fontSize: 144, fontWeight: FontWeight.w700, shadows: [Shadow(blurRadius: 12)]),
              ),
            ),
          if (_recording)
            Positioned(
              bottom: 16,
              left: 0,
              right: 0,
              child: Center(child: Text('● $_left s', style: const TextStyle(color: Colors.redAccent, fontSize: 18))),
            ),
        ]),
      ),
      Padding(
        padding: const EdgeInsets.all(16),
        child: Row(mainAxisAlignment: MainAxisAlignment.center, children: [
          // Same width on both sides, so the shutter stays in the middle.
          SizedBox(
            width: 64,
            child: TextButton.icon(
              key: const Key('camera-timer'),
              style: TextButton.styleFrom(foregroundColor: Colors.white, padding: EdgeInsets.zero),
              onPressed: _busy || _recording || _counting != null ? null : _nextCountdown,
              icon: Icon(_countdown == 0 ? Icons.timer_off_outlined : Icons.timer_outlined),
              label: Text(_countdown == 0 ? 'Off' : '${_countdown}s'),
            ),
          ),
          IconButton.filled(
            key: const Key('camera-shutter'),
            iconSize: 40,
            tooltip: _counting != null ? 'Cancel the countdown' : (r.video ? (_recording ? 'Stop' : 'Record') : 'Take the photo'),
            onPressed: c == null || _busy ? null : _shutter,
            icon: Icon(_counting != null ? Icons.close : (r.video ? (_recording ? Icons.stop : Icons.fiber_manual_record) : Icons.camera_alt)),
          ),
          SizedBox(
            width: 64,
            child: _canFlip
                ? IconButton(
                    key: const Key('camera-flip'),
                    color: Colors.white,
                    iconSize: 32,
                    tooltip: _lens == CameraLensDirection.front ? 'Use the back camera' : 'Use the front camera',
                    onPressed: c == null || _busy || _recording || _switching || _counting != null ? null : _flip,
                    icon: const Icon(Icons.cameraswitch),
                  )
                : null,
          ),
        ]),
      ),
    ]);
  }
}

/// [CameraPreview], turned by the screen's rotation only. The plugin's own preview turns with a
/// locked capture orientation, which here follows how the phone is held and not the screen, so it
/// would show the viewfinder on its side while auto-rotate is off.
class _ScreenPreview extends StatelessWidget {
  const _ScreenPreview(this.controller);
  final CameraController controller;

  static const _turns = {DeviceOrientation.portraitUp: 0, DeviceOrientation.landscapeRight: 1, DeviceOrientation.portraitDown: 2, DeviceOrientation.landscapeLeft: 3};

  @override
  Widget build(BuildContext context) {
    final preview = controller.buildPreview();
    return ValueListenableBuilder<CameraValue>(
      valueListenable: controller,
      builder: (context, value, _) {
        final o = value.deviceOrientation;
        final landscape = o == DeviceOrientation.landscapeLeft || o == DeviceOrientation.landscapeRight;
        final android = !kIsWeb && defaultTargetPlatform == TargetPlatform.android;
        return AspectRatio(
          aspectRatio: landscape ? value.aspectRatio : 1 / value.aspectRatio,
          child: android ? RotatedBox(quarterTurns: _turns[o]!, child: preview) : preview,
        );
      },
    );
  }
}
