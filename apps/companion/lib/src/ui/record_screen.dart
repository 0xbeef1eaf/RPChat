/// The companion's own record screen for voice requests (`record.take`): a character asks for a
/// voice recording and the user records it here, straight from the microphone into the app's
/// private storage (nothing is imported), then sends it, records again, or cancels.
library;

import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';

import '../media/media.dart';

/// Opens [RecordScreen] on the app's navigator, one at a time. The screen records straight into
/// the app's media folder ([newPath]).
class NavigatorRecordUi implements RecordUi {
  NavigatorRecordUi(this.navigator, {required this.recorder, required this.newPath, this.characterName, this.now});

  final GlobalKey<NavigatorState> navigator;
  final VoiceRecorder recorder;

  /// A fresh file path in the app's media folder, for an extension.
  final Future<String> Function(String extension) newPath;

  /// The character's name for a ref, for the screen's title.
  final String? Function(String? ref)? characterName;

  /// The clock, ms since the epoch (tests).
  final int Function()? now;

  Route<CapturedMedia>? _open;

  @override
  void cancel() {
    final route = _open;
    final nav = navigator.currentState;
    if (route == null || nav == null || !route.isActive) return;
    nav.removeRoute(route);
  }

  @override
  Future<CapturedMedia?> record(RecordRequest request) async {
    final nav = navigator.currentState;
    if (nav == null) return null;
    // One record screen at a time: a new request replaces an open one (which answers cancelled).
    cancel();
    final route = _open = MaterialPageRoute<CapturedMedia>(
      fullscreenDialog: true,
      builder: (_) => RecordScreen(request: request, recorder: recorder, newPath: newPath, who: characterName?.call(request.characterRef), now: now),
    );
    try {
      return await nav.push<CapturedMedia>(route);
    } finally {
      if (identical(_open, route)) _open = null;
    }
  }
}

enum _Phase { idle, recording, done }

class RecordScreen extends StatefulWidget {
  const RecordScreen({super.key, required this.request, required this.recorder, required this.newPath, this.who, this.now});
  final RecordRequest request;
  final VoiceRecorder recorder;
  final Future<String> Function(String extension) newPath;
  final String? who;

  /// The clock, ms since the epoch (tests).
  final int Function()? now;

  @override
  State<RecordScreen> createState() => _RecordScreenState();
}

class _RecordScreenState extends State<RecordScreen> {
  _Phase _phase = _Phase.idle;
  bool _busy = false;
  String? _error;
  int _startedAt = 0;
  int _seconds = 0;
  Timer? _timer;
  String? _path;
  CapturedMedia? _taken;
  bool _sent = false;

  RecordRequest get r => widget.request;
  int _now() => (widget.now ?? () => DateTime.now().millisecondsSinceEpoch)();

  @override
  void dispose() {
    _timer?.cancel();
    if (_phase == _Phase.recording) {
      // Closed while recording (Cancel, Stop, the switch turned off): throw the recording away.
      final p = _path;
      unawaited(widget.recorder.cancel().catchError((_) {}).whenComplete(() => p == null ? null : _delete(p)));
    } else if (!_sent) {
      final t = _taken;
      if (t != null) unawaited(_delete(t.path));
    }
    super.dispose();
  }

  Future<void> _delete(String path) async {
    try {
      await File(path).delete();
    } on Object {
      // Gone already.
    }
  }

  Future<void> _start() async {
    if (_busy || _phase != _Phase.idle) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final path = await widget.newPath('m4a');
      await widget.recorder.start(path);
      if (!mounted) {
        await widget.recorder.cancel();
        await _delete(path);
        return;
      }
      _path = path;
      _startedAt = _now();
      setState(() {
        _phase = _Phase.recording;
        _seconds = 0;
      });
      _timer = Timer.periodic(const Duration(seconds: 1), (t) {
        if (!mounted) return t.cancel();
        setState(() => _seconds++);
        if (_seconds >= r.maxSeconds) unawaited(_stop(auto: true));
      });
    } on Object catch (e) {
      if (mounted) setState(() => _error = 'Recording failed: $e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _stop({bool auto = false}) async {
    if (_phase != _Phase.recording || _busy) return;
    _timer?.cancel();
    final maxMs = r.maxSeconds * 1000;
    final ms = auto ? maxMs : (_now() - _startedAt).clamp(0, maxMs);
    setState(() => _busy = true);
    try {
      final path = await widget.recorder.stop();
      if (!mounted) return;
      if (path == null) {
        setState(() {
          _phase = _Phase.idle;
          _error = 'Nothing was recorded.';
        });
        return;
      }
      setState(() {
        _phase = _Phase.done;
        _taken = CapturedMedia(path: path, mime: 'audio/mp4', takenAt: _startedAt, durationMs: ms);
      });
    } on Object catch (e) {
      if (mounted) {
        setState(() {
          _phase = _Phase.idle;
          _error = 'Recording failed: $e';
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _again() async {
    final t = _taken;
    setState(() {
      _taken = null;
      _phase = _Phase.idle;
      _seconds = 0;
    });
    if (t != null) await _delete(t.path);
  }

  void _send() {
    final t = _taken;
    if (t == null) return;
    _sent = true;
    Navigator.pop(context, t);
  }

  static String _clock(int s) => '${s ~/ 60}:${(s % 60).toString().padLeft(2, '0')}';

  @override
  Widget build(BuildContext context) {
    final title = widget.who == null ? 'Record your voice' : '${widget.who} asks for a voice recording';
    final theme = Theme.of(context);
    final shown = _phase == _Phase.done ? ((_taken?.durationMs ?? 0) / 1000).round() : _seconds;
    return Scaffold(
      appBar: AppBar(
        title: Text(title),
        leading: IconButton(key: const Key('record-cancel'), icon: const Icon(Icons.close), tooltip: 'Cancel', onPressed: () => Navigator.pop(context)),
      ),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(children: [
            if (r.reason.isNotEmpty)
              Card(
                key: const Key('record-reason'),
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Text(r.reason, textAlign: TextAlign.center, style: theme.textTheme.titleMedium),
                ),
              ),
            const Spacer(),
            Text(
              '${_clock(shown)} / ${_clock(r.maxSeconds)}',
              key: const Key('record-timer'),
              style: theme.textTheme.displaySmall?.copyWith(color: _phase == _Phase.recording ? Colors.red : null),
            ),
            const SizedBox(height: 32),
            if (_error case final err?) Padding(padding: const EdgeInsets.only(bottom: 16), child: Text(err, style: TextStyle(color: theme.colorScheme.error), textAlign: TextAlign.center)),
            ..._controls(),
            const Spacer(),
          ]),
        ),
      ),
    );
  }

  List<Widget> _controls() {
    switch (_phase) {
      case _Phase.idle:
        return [
          IconButton.filled(
            key: const Key('record-start'),
            iconSize: 64,
            tooltip: 'Record',
            onPressed: _busy ? null : _start,
            icon: const Icon(Icons.mic),
          ),
        ];
      case _Phase.recording:
        return [
          IconButton.filled(
            key: const Key('record-stop'),
            iconSize: 64,
            tooltip: 'Stop',
            style: IconButton.styleFrom(backgroundColor: Colors.red),
            onPressed: _busy ? null : _stop,
            icon: const Icon(Icons.stop),
          ),
        ];
      case _Phase.done:
        return [
          Row(mainAxisAlignment: MainAxisAlignment.spaceEvenly, children: [
            OutlinedButton.icon(key: const Key('record-again'), onPressed: _busy ? null : _again, icon: const Icon(Icons.refresh), label: const Text('Re-record')),
            FilledButton.icon(key: const Key('record-send'), onPressed: _busy ? null : _send, icon: const Icon(Icons.send), label: const Text('Send')),
          ]),
        ];
    }
  }
}
