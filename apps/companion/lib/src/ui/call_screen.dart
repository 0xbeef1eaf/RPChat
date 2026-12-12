/// The call screen for `sdk.voice.call` (`voice-call`): an incoming call from a character (picture,
/// name, Decline, Answer), then the call in progress with its time and a Hang up button that is
/// always there. Back hangs up too. It says how the call ended and closes itself.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../abilities/voice_call.dart';

/// How long the screen says how the call ended before it closes.
const callEndedShownFor = Duration(milliseconds: 1500);

/// Opens [CallScreen] on the app's navigator, one call at a time.
class NavigatorCallUi implements CallUi {
  NavigatorCallUi(this.navigator);

  final GlobalKey<NavigatorState> navigator;

  @override
  void show(CallSession call) {
    final nav = navigator.currentState;
    if (nav == null) return;
    final route = MaterialPageRoute<void>(fullscreenDialog: true, builder: (_) => CallScreen(call: call));
    void closeWhenEnded() {
      if (call.phase != CallPhase.ended) return;
      call.removeListener(closeWhenEnded);
      Timer(callEndedShownFor, () {
        if (route.isActive) navigator.currentState?.removeRoute(route);
      });
    }

    call.addListener(closeWhenEnded);
    unawaited(nav.push(route));
  }
}

const _endedText = {
  'hung-up': 'Call ended',
  'ended': 'They hung up',
  'time-limit': 'Call ended: time is up',
  'stopped': 'Call ended: Stop',
  'driving': 'Call ended: driving',
  'lost': 'Call lost',
  'declined': 'Declined',
  'unanswered': 'Missed call',
  'microphone': 'The microphone could not be opened',
};

class CallScreen extends StatefulWidget {
  const CallScreen({super.key, required this.call});
  final CallSession call;

  @override
  State<CallScreen> createState() => _CallScreenState();
}

class _CallScreenState extends State<CallScreen> {
  Timer? _tick;

  CallSession get call => widget.call;

  @override
  void initState() {
    super.initState();
    call.addListener(_changed);
    _tick = Timer.periodic(const Duration(seconds: 1), (_) {
      if (call.phase == CallPhase.connected && mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    call.removeListener(_changed);
    _tick?.cancel();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  String _elapsed() {
    final at = call.answeredAt;
    if (at == null) return '0:00';
    final s = DateTime.now().difference(at).inSeconds;
    return '${s ~/ 60}:${(s % 60).toString().padLeft(2, '0')}';
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final phase = call.phase;
    final status = switch (phase) {
      CallPhase.ringing => 'is calling…',
      CallPhase.connected => _elapsed(),
      CallPhase.ended => _endedText[call.endedReason] ?? 'Call ended',
    };
    final picture = call.picture;
    return PopScope(
      canPop: phase == CallPhase.ended,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop) return;
        // Back declines a ringing call and hangs up one in progress.
        phase == CallPhase.ringing ? call.decline() : call.hangUp();
      },
      child: Scaffold(
        body: SafeArea(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 48),
            child: Column(
              children: [
                const Spacer(),
                CircleAvatar(
                  radius: 64,
                  backgroundImage: picture == null ? null : MemoryImage(picture),
                  child: picture == null ? Text(call.name.characters.first.toUpperCase(), style: const TextStyle(fontSize: 48)) : null,
                ),
                const SizedBox(height: 20),
                Text(call.name, key: const Key('call-name'), style: Theme.of(context).textTheme.headlineSmall, textAlign: TextAlign.center),
                const SizedBox(height: 8),
                Text(status, key: const Key('call-status'), style: TextStyle(color: scheme.onSurfaceVariant)),
                const Spacer(flex: 2),
                if (phase == CallPhase.ringing)
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                    children: [
                      _RoundButton(key: const Key('call-decline'), icon: Icons.call_end, label: 'Decline', color: Colors.red, onPressed: call.decline),
                      _RoundButton(key: const Key('call-answer'), icon: Icons.call, label: 'Answer', color: Colors.green, onPressed: call.answer),
                    ],
                  )
                else if (phase == CallPhase.connected)
                  _RoundButton(key: const Key('call-hangup'), icon: Icons.call_end, label: 'Hang up', color: Colors.red, onPressed: call.hangUp),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _RoundButton extends StatelessWidget {
  const _RoundButton({super.key, required this.icon, required this.label, required this.color, required this.onPressed});
  final IconData icon;
  final String label;
  final Color color;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          FilledButton(
            onPressed: onPressed,
            style: FilledButton.styleFrom(backgroundColor: color, foregroundColor: Colors.white, shape: const CircleBorder(), padding: const EdgeInsets.all(20)),
            child: Icon(icon, size: 32),
          ),
          const SizedBox(height: 8),
          Text(label),
        ],
      );
}
