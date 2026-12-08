/// Settings → Toys: pair Bluetooth toys with this phone, remember them, and decide whether the
/// desktop may use them (off by default), under the phone's own caps.
library;

import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../abilities/toys.dart';
import '../core/companion.dart';
import '../toys/ble.dart';
import '../toys/toy_manager.dart';
import '../toys/toy_protocol.dart';
import 'common.dart';

/// The row in Settings that opens [ToysScreen].
class ToysSettingsTile extends StatelessWidget {
  const ToysSettingsTile({super.key, required this.core});
  final Companion core;

  @override
  Widget build(BuildContext context) {
    final n = core.toys.toys.length;
    return ListTile(
      key: const Key('setting-toys'),
      leading: const Icon(Icons.bluetooth),
      title: const Text('Toys'),
      subtitle: Text(n == 0
          ? 'Pair a Bluetooth toy (Lovense) with this phone.'
          : '$n paired · ${core.settings.phoneToys ? 'the desktop may use them' : 'the desktop may not use them'}'),
      trailing: const Icon(Icons.chevron_right),
      onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ToysScreen(core: core))),
    );
  }
}

class ToysScreen extends StatefulWidget {
  const ToysScreen({super.key, required this.core});
  final Companion core;

  @override
  State<ToysScreen> createState() => _ToysScreenState();
}

class _ToysScreenState extends State<ToysScreen> {
  final List<ToyAdvert> _found = [];
  StreamSubscription<ToyAdvert>? _scan;
  Timer? _scanEnd;
  bool _scanning = false;
  String? _pairing;
  String? _error;
  BleState? _ble;

  Companion get core => widget.core;
  ToyManager get toys => core.toys;

  @override
  void initState() {
    super.initState();
    unawaited(_checkBle());
  }

  @override
  void dispose() {
    unawaited(_stopScan(update: false));
    super.dispose();
  }

  Future<void> _checkBle() async {
    final s = await toys.ble.state();
    if (mounted) setState(() => _ble = s);
  }

  Future<void> _startScan() async {
    setState(() => _error = null);
    if (await toys.ble.state() == BleState.unauthorized && !await toys.ble.requestPermission()) {
      if (mounted) setState(() => _error = 'Allow "Nearby devices" for Companion to find toys.');
      return;
    }
    final state = await toys.ble.state();
    if (!mounted) return;
    setState(() => _ble = state);
    if (state != BleState.ready) {
      setState(() => _error = state == BleState.off ? 'Turn Bluetooth on first.' : 'Bluetooth is not available.');
      return;
    }
    setState(() {
      _found.clear();
      _scanning = true;
    });
    _scan = toys.scan().listen((a) {
      if (mounted) setState(() => _found.add(a));
    }, onError: (Object e) {
      if (mounted) setState(() => _error = 'Scanning failed: $e');
    });
    _scanEnd = Timer(const Duration(seconds: 20), () => unawaited(_stopScan()));
  }

  Future<void> _stopScan({bool update = true}) async {
    _scanEnd?.cancel();
    _scanEnd = null;
    await _scan?.cancel();
    _scan = null;
    if (_scanning) await toys.stopScan();
    _scanning = false;
    if (update && mounted) setState(() {});
  }

  Future<void> _pair(ToyAdvert a) async {
    await _stopScan();
    setState(() {
      _pairing = a.deviceId;
      _error = null;
    });
    try {
      final t = await toys.pair(a);
      if (!mounted) return;
      setState(() => _found.removeWhere((f) => f.deviceId == a.deviceId));
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('${t.name} paired.')));
    } on Object catch (e) {
      if (mounted) setState(() => _error = "Couldn't pair: $e");
    } finally {
      if (mounted) setState(() => _pairing = null);
    }
  }

  /// A short buzz at the toy's cap (or 30%, if lower), so the user knows which toy is which.
  Future<void> _tryIt(RememberedToy t) async {
    final cap = ToyCaps(core.settings.toysMaxStrength, core.settings.toysMaxMs).forToy(t).maxStrength;
    await toys.setStrength(t.id, cap < 0.3 ? cap : 0.3);
    await Future<void>.delayed(const Duration(milliseconds: 700));
    await toys.stop(t.id);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Toys')),
      body: ListenableBuilder(
        listenable: Listenable.merge([toys, core.settings]),
        builder: (context, _) {
          final s = core.settings;
          final cs = Theme.of(context).colorScheme;
          return ListView(children: [
            SwitchListTile(
              key: const Key('toys-desktop'),
              secondary: const Icon(Icons.computer),
              title: const Text('Let the desktop use these toys'),
              subtitle: const Text('Characters can buzz them, under the caps below and the desktop\'s. Never while you are driving. Stop ends everything, and so does losing the desktop.'),
              value: s.phoneToys,
              onChanged: unlessPinned(core, 'phoneToys', core.setPhoneToys),
            ),
            ListTile(
              key: const Key('toys-cap-strength'),
              title: Text('Strongest: ${(s.toysMaxStrength * 100).round()}%'),
              subtitle: Slider(
                value: s.toysMaxStrength,
                min: 0.05,
                max: 1,
                divisions: 19,
                onChanged: unlessPinned(core, 'toysMaxStrength', (v) => core.setToyCaps(maxStrength: v)),
              ),
            ),
            ListTile(
              key: const Key('toys-cap-duration'),
              title: const Text('Longest run'),
              trailing: DropdownButton<int>(
                value: toyCapChoicesMs.contains(s.toysMaxMs) ? s.toysMaxMs : 600000,
                items: [for (final ms in toyCapChoicesMs) DropdownMenuItem(value: ms, child: Text(ms < 60000 ? '${ms ~/ 1000} s' : '${ms ~/ 60000} min'))],
                onChanged: unlessPinned(core, 'toysMaxMs', (ms) => core.setToyCaps(maxMs: ms)),
              ),
            ),
            const Divider(),
            ListTile(title: Text('Paired toys', style: Theme.of(context).textTheme.titleSmall)),
            if (toys.toys.isEmpty) const ListTile(dense: true, title: Text('None yet. Switch a toy on and scan.')),
            for (final t in toys.toys)
              ListTile(
                key: Key('toy-${t.id}'),
                leading: Icon(toys.isConnected(t.id) ? Icons.bluetooth_connected : Icons.bluetooth_disabled),
                title: Text(t.name),
                subtitle: Text([
                  toys.isConnected(t.id)
                      ? 'Connected${toys.battery(t.id) != null ? ' · battery ${toys.battery(t.id)}%' : ''}'
                      : toys.isConnecting(t.id)
                          ? 'Connecting…'
                          : 'Not connected',
                  ?toyCapsSummary(t),
                ].join(' · ')),
                trailing: PopupMenuButton<String>(
                  onSelected: (v) async {
                    switch (v) {
                      case 'connect':
                        await toys.connect(t.id).catchError((Object e) {
                          if (mounted) setState(() => _error = "Couldn't connect: $e");
                        });
                      case 'try':
                        await _tryIt(t);
                      case 'caps':
                        if (mounted) await showDialog<void>(context: context, builder: (_) => ToyCapsDialog(core: core, toy: t));
                      case 'forget':
                        await toys.forget(t.id);
                    }
                  },
                  itemBuilder: (_) => [
                    if (!toys.isConnected(t.id)) const PopupMenuItem(value: 'connect', child: Text('Connect')),
                    if (toys.isConnected(t.id)) const PopupMenuItem(value: 'try', child: Text('Try it')),
                    const PopupMenuItem(value: 'caps', child: Text('Caps for this toy')),
                    const PopupMenuItem(value: 'forget', child: Text('Forget')),
                  ],
                ),
              ),
            const Divider(),
            ListTile(
              key: const Key('toys-scan'),
              leading: _scanning ? const SizedBox(width: 24, height: 24, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.bluetooth_searching),
              title: Text(_scanning ? 'Looking for toys…' : 'Scan for toys'),
              subtitle: Text('Supported: ${toyProtocols.map((p) => p.brand).join(', ')}. Close the brand\'s own app first: a toy talks to one phone app at a time.'),
              onTap: _scanning ? _stopScan : _startScan,
            ),
            for (final a in _found)
              ListTile(
                key: Key('found-${a.deviceId}'),
                contentPadding: const EdgeInsets.only(left: 72, right: 16),
                title: Text(a.name ?? a.deviceId),
                subtitle: Text(toyProtocols.firstWhere((p) => p.matches(a)).brand),
                trailing: _pairing == a.deviceId ? const SizedBox(width: 24, height: 24, child: CircularProgressIndicator(strokeWidth: 2)) : TextButton(onPressed: _pairing == null ? () => _pair(a) : null, child: const Text('Pair')),
              ),
            if (_error != null) ListTile(title: Text(_error!, style: TextStyle(color: cs.error))),
            if (_ble == BleState.unsupported) ListTile(title: Text('This phone has no Bluetooth LE.', style: TextStyle(color: cs.error))),
          ]);
        },
      ),
    );
  }
}

/// "max 40% · 30 s" for a toy with caps of its own, null when it uses the phone's global ones.
String? toyCapsSummary(RememberedToy t) {
  final parts = [
    if (t.maxStrength case final s?) 'max ${(s * 100).round()}%',
    if (t.maxDurationMs case final ms?) 'max ${_duration(ms)}',
  ];
  return parts.isEmpty ? null : parts.join(', ');
}

String _duration(int ms) => ms < 60000 ? '${ms ~/ 1000} s' : '${ms ~/ 60000} min';

/// The strength choices for a toy's own cap (null: the phone's global cap).
const toyStrengthChoices = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0];

/// The duration choices for a toy's own cap, ms (null: the phone's global cap).
const toyDurationChoicesMs = [5000, 10000, ...toyCapChoicesMs];

/// One toy's own caps: a strength and a longest run, each "Phone's cap" (unset) by default. What
/// applies is the stricter of these and the phone's global caps (and the desktop's).
class ToyCapsDialog extends StatelessWidget {
  const ToyCapsDialog({super.key, required this.core, required this.toy});
  final Companion core;
  final RememberedToy toy;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([core.toys, core.settings]),
      builder: (context, _) {
        final t = core.toys.byId(toy.id) ?? toy;
        final s = core.settings;
        final applies = ToyCaps(s.toysMaxStrength, s.toysMaxMs).forToy(t);
        return AlertDialog(
          title: Text('Caps for ${t.name}'),
          content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Strongest'),
              trailing: DropdownButton<double?>(
                key: const Key('toy-cap-strength'),
                value: toyStrengthChoices.contains(t.maxStrength) ? t.maxStrength : null,
                items: [
                  DropdownMenuItem<double?>(value: null, child: Text("Phone's (${(s.toysMaxStrength * 100).round()}%)")),
                  for (final v in toyStrengthChoices) DropdownMenuItem<double?>(value: v, child: Text('${(v * 100).round()}%')),
                ],
                onChanged: (v) => core.setToyCapsFor(t.id, maxStrength: v, clearStrength: v == null),
              ),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Longest run'),
              trailing: DropdownButton<int?>(
                key: const Key('toy-cap-duration'),
                value: toyDurationChoicesMs.contains(t.maxDurationMs) ? t.maxDurationMs : null,
                items: [
                  DropdownMenuItem<int?>(value: null, child: Text("Phone's (${_duration(s.toysMaxMs)})")),
                  for (final ms in toyDurationChoicesMs) DropdownMenuItem<int?>(value: ms, child: Text(_duration(ms))),
                ],
                onChanged: (ms) => core.setToyCapsFor(t.id, maxMs: ms, clearDuration: ms == null),
              ),
            ),
            Text('Applies: ${(applies.maxStrength * 100).round()}% for at most ${_duration(applies.maxDurationMs)}, and never more than the desktop allows.',
                style: Theme.of(context).textTheme.bodySmall),
          ]),
          actions: [TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Done'))],
        );
      },
    );
  }
}
