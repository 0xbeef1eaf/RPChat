import 'package:material_ui/material_ui.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import 'common.dart';

/// Shown until the phone is paired.
class PairScreen extends StatefulWidget {
  const PairScreen({super.key});

  @override
  State<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends State<PairScreen> {
  bool _busy = false;
  String? _error;

  Future<void> _pair(String text) async {
    final core = CompanionScope.of(context);
    setState(() {
      _busy = true;
      _error = null;
    });
    final r = await core.pair(text);
    if (!mounted) return;
    setState(() {
      _busy = false;
      _error = r.error;
    });
    if (r.ok) {
      // Android 13+: ask for notifications now that there is something to notify about.
      if (!await core.notifier.permitted()) await core.notifier.requestPermission();
    }
  }

  Future<void> _scan() async {
    final text = await Navigator.of(context).push<String>(MaterialPageRoute(builder: (_) => const ScanScreen()));
    if (text != null) await _pair(text);
  }

  Future<void> _paste() async {
    final c = TextEditingController();
    final text = await showDialog<String>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Paste the pairing code'),
        content: TextField(controller: c, maxLines: 4, enableIMEPersonalizedLearning: false, autocorrect: false, enableSuggestions: false, decoration: const InputDecoration(hintText: '{"v":1,…}')),
        actions: [
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(ctx, c.text), child: const Text('Pair')),
        ],
      ),
    );
    if (text != null && text.trim().isNotEmpty) await _pair(text);
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final notice = core.notice;
    return Scaffold(
      appBar: AppBar(title: const Text('Companion')),
      body: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          if (notice != null)
            Card(child: Padding(padding: const EdgeInsets.all(12), child: Text(notice, key: const Key('pair-notice')))),
          const SizedBox(height: 12),
          Text('Pair with your desktop', style: Theme.of(context).textTheme.headlineSmall),
          const SizedBox(height: 12),
          const Text('On the desktop, open Settings → Companion → Pair a phone, then scan the code it shows.'),
          const SizedBox(height: 8),
          const Text('Both need to be on the same tailnet, or the desktop needs a tunnel.'),
          const SizedBox(height: 24),
          if (_busy) ...[
            const Center(child: CircularProgressIndicator()),
            const SizedBox(height: 12),
            const Text('Confirm the pairing on the desktop.', textAlign: TextAlign.center),
          ] else ...[
            FilledButton.icon(
              key: const Key('scan'),
              onPressed: _scan,
              icon: const Icon(Icons.qr_code_scanner),
              label: const Text('Scan the code'),
            ),
            const SizedBox(height: 8),
            TextButton(onPressed: _paste, child: const Text('Paste the code instead')),
          ],
          if (_error != null) ...[
            const SizedBox(height: 16),
            Text(_error!, key: const Key('pair-error'), style: TextStyle(color: Theme.of(context).colorScheme.error)),
          ],
        ]),
      ),
    );
  }
}

/// The camera, until a QR code is read.
class ScanScreen extends StatefulWidget {
  const ScanScreen({super.key});

  @override
  State<ScanScreen> createState() => _ScanScreenState();
}

class _ScanScreenState extends State<ScanScreen> {
  final _controller = MobileScannerController(formats: const [BarcodeFormat.qrCode]);
  bool _done = false;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Scan the code')),
        body: MobileScanner(
          controller: _controller,
          onDetect: (capture) {
            if (_done) return;
            for (final b in capture.barcodes) {
              final v = b.rawValue;
              if (v != null && v.isNotEmpty) {
                _done = true;
                Navigator.of(context).pop(v);
                return;
              }
            }
          },
        ),
      );
}
