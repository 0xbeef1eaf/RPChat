import 'dart:async';

import 'package:flutter/services.dart';
import 'package:local_auth/local_auth.dart';
import 'package:material_ui/material_ui.dart';

import '../core/companion.dart';
import 'call_screen.dart';
import 'camera_screen.dart';
import 'record_screen.dart';
import 'widget_page_screen.dart';
import 'common.dart';
import 'home_screen.dart';
import 'home_tabs.dart';
import 'pair_screen.dart';

/// Locks the app again after this long in the background.
const relockAfter = Duration(seconds: 30);

class CompanionApp extends StatefulWidget {
  const CompanionApp({super.key, required this.core, this.authenticate, this.hideFromRecents});
  final Companion core;

  /// Unlocks the app lock. Defaults to local_auth (biometrics or the phone's PIN).
  final Future<bool> Function()? authenticate;

  /// Keeps the app out of the app switcher (true) or lets Android show it (false). Defaults to
  /// the platform (PrivacyChannel.kt); tests pass a fake.
  final Future<void> Function(bool hidden)? hideFromRecents;

  @override
  State<CompanionApp> createState() => _CompanionAppState();
}

class _CompanionAppState extends State<CompanionApp> with WidgetsBindingObserver {
  final _nav = GlobalKey<NavigatorState>();
  StreamSubscription<String>? _open;
  bool _locked = true;
  bool _authing = false;
  DateTime? _backgroundSince;
  bool? _hiddenFromRecents;

  static const _privacy = MethodChannel('app.rpchat.companion/privacy');

  Companion get core => widget.core;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _open = core.openSessionRequests.listen(_openSession);
    // A tap on a home-screen widget that has a page opens the page (after the app lock).
    core.widgetPages?.openRequest.addListener(_openPageRequest);
    WidgetsBinding.instance.addPostFrameCallback((_) => _openPageRequest());
    // Trusted captures open the app's own camera screen on this navigator.
    core.captureUi ??= NavigatorCaptureUi(
      _nav,
      newPath: core.newMediaPath,
      characterName: (ref) => ref == null ? null : core.chat.character(ref)?.name,
      countdown: () => core.settings.captureCountdownSeconds,
      setCountdown: (s) => unawaited(core.settings.update(captureCountdownSeconds: s)),
    );
    // Voice requests open the app's own record screen on the same navigator.
    if (core.voiceRecorder case final mic?) {
      core.recordUi ??= NavigatorRecordUi(_nav, recorder: mic, newPath: core.newMediaPath, characterName: (ref) => ref == null ? null : core.chat.character(ref)?.name);
    }
    // Voice calls (`sdk.voice.call`) ring on the call screen, on the same navigator.
    core.callUi ??= NavigatorCallUi(_nav);
    core.setForeground(WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed);
    core.settings.addListener(_followAppLock);
    _followAppLock();
  }

  /// With the app lock on, the app switcher shows no picture of the app.
  void _followAppLock() {
    final hidden = core.settings.appLock;
    if (_hiddenFromRecents == hidden) return;
    _hiddenFromRecents = hidden;
    final set = widget.hideFromRecents ?? (h) => _privacy.invokeMethod<void>('setHidden', {'hidden': h});
    unawaited(set(hidden).catchError((Object _) {}));
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    core.settings.removeListener(_followAppLock);
    core.widgetPages?.openRequest.removeListener(_openPageRequest);
    unawaited(_open?.cancel());
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final fg = state == AppLifecycleState.resumed;
    core.setForeground(fg);
    if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      if (_backgroundSince == null) core.enteredBackground();
      _backgroundSince ??= DateTime.now();
    } else if (fg) {
      final since = _backgroundSince;
      _backgroundSince = null;
      if (since != null && DateTime.now().difference(since) > relockAfter && core.settings.appLock) {
        setState(() => _locked = true);
      }
    }
  }

  void _openSession(String sessionId) {
    final nav = _nav.currentState;
    if (nav == null || !core.paired) return;
    nav.popUntil((r) => r.isFirst);
    openConversation(nav.context, sessionId);
  }

  /// The page a home-screen widget asked for, once the app is unlocked and paired.
  void _openPageRequest() {
    final request = core.widgetPages?.openRequest;
    final id = request?.value;
    final nav = _nav.currentState;
    if (id == null || nav == null || !core.paired || (core.settings.appLock && _locked)) return;
    request!.value = null;
    openWidgetPage(nav, id);
  }

  Future<void> _unlock() async {
    if (_authing) return;
    _authing = true;
    try {
      final ok = await (widget.authenticate ??
          () => LocalAuthentication().authenticate(localizedReason: 'Unlock Companion', persistAcrossBackgrounding: true))();
      if (ok && mounted) {
        setState(() => _locked = false);
        WidgetsBinding.instance.addPostFrameCallback((_) => _openPageRequest());
      }
    } on Object {
      // Stay locked.
    } finally {
      _authing = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    return CompanionScope(
      core: core,
      child: MaterialApp(
        title: 'Companion',
        navigatorKey: _nav,
        debugShowCheckedModeBanner: false,
        theme: ThemeData(colorSchemeSeed: Colors.blueGrey, useMaterial3: true),
        darkTheme: ThemeData(colorSchemeSeed: Colors.blueGrey, brightness: Brightness.dark, useMaterial3: true),
        // The lock covers the whole navigator: a conversation, call or camera screen opened on
        // top of home is hidden too (kept alive underneath, out of sight and out of semantics).
        builder: (context, child) => ListenableBuilder(
          listenable: Listenable.merge([core, core.settings]),
          builder: (context, _) {
            final locked = core.ready && core.settings.appLock && _locked;
            return Stack(children: [
              Offstage(offstage: locked, child: TickerMode(enabled: !locked, child: child ?? const SizedBox.shrink())),
              if (locked)
                // Its own navigator, for the overlay that buttons and tooltips need.
                HeroControllerScope.none(
                  child: Navigator(onGenerateRoute: (_) => MaterialPageRoute<void>(builder: (_) => LockScreen(onUnlock: _unlock))),
                ),
            ]);
          },
        ),
        home: ListenableBuilder(
          listenable: Listenable.merge([core, core.settings]),
          builder: (context, _) {
            if (!core.ready) return const Scaffold(body: Center(child: CircularProgressIndicator()));
            return core.paired ? const HomeTabs() : const PairScreen();
          },
        ),
      ),
    );
  }
}

class LockScreen extends StatefulWidget {
  const LockScreen({super.key, required this.onUnlock});
  final Future<void> Function() onUnlock;

  @override
  State<LockScreen> createState() => _LockScreenState();
}

class _LockScreenState extends State<LockScreen> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => widget.onUnlock());
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        // Stop works without unlocking.
        appBar: AppBar(actions: const [StopButton()]),
        body: Center(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            const Icon(Icons.lock_outline, size: 48),
            const SizedBox(height: 16),
            FilledButton(key: const Key('unlock'), onPressed: widget.onUnlock, child: const Text('Unlock')),
          ]),
        ),
      );
}
