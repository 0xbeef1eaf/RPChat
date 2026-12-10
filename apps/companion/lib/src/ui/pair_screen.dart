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
        content: TextField(controller: c, maxLines: 4, enableIMEPersonalizedLearning: false, autocorrect: false, enableSuggestions: false, decoration: const InputDecoration(hintText: '{"v":2,…}')),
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
    return Scaffold(
      appBar: AppBar(title: const Text('Companion')),
      body: ListenableBuilder(
        listenable: core,
        builder: (context, _) {
          final notice = core.notice;
          return SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              if (notice != null)
                Card(child: Padding(padding: const EdgeInsets.all(12), child: Text(notice, key: const Key('pair-notice')))),
              const TailnetAuthCard(),
              const SizedBox(height: 12),
              Text('Pair with your server', style: Theme.of(context).textTheme.headlineSmall),
              const SizedBox(height: 12),
              const Text('On your server, run `rpchat-server pair` (or open Settings → Server → Pair phone or desktop… in the desktop app) and scan the QR code.'),
              const SizedBox(height: 8),
              const Text(
                'Connects over an app-local Tailscale network by default (direct peer-to-peer on the same Wi-Fi, Tailscale-coordinated when away) — no separate Tailscale VPN app required.',
              ),
              const SizedBox(height: 24),
              if (_busy) ...[
                const Center(child: CircularProgressIndicator()),
                const SizedBox(height: 12),
                Text(
                  core.tailnetAuthUrl != null
                      ? 'Tap "Sign in to Tailscale" above to finish connecting.'
                      : 'Connecting and confirming pairing with the server…',
                  textAlign: TextAlign.center,
                ),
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
              const SizedBox(height: 24),
              const Card(
                child: ExpansionTile(
                  key: Key('tailscale-setup-guide'),
                  leading: Icon(Icons.hub_outlined),
                  title: Text('Tailscale network setup'),
                  subtitle: Text('How to set up Tailscale for your server & phone'),
                  childrenPadding: EdgeInsets.fromLTRB(16, 0, 16, 16),
                  children: [
                    Align(
                      alignment: Alignment.centerLeft,
                      child: Text(
                        '1. Create or sign in to a free Tailscale account at login.tailscale.com '
                        '(or configure your own Headscale server with TS_CONTROL_URL).\n\n'
                        '2. In the Tailscale Admin Console → DNS, make sure MagicDNS is enabled so '
                        'your server receives a *.ts.net hostname.\n\n'
                        '3. Recommended — Server-managed approval: configure a Tailscale OAuth '
                        'client (TS_OAUTH_CLIENT_ID + TS_OAUTH_CLIENT_SECRET) or Headscale API key '
                        '(HEADSCALE_API_KEY + TS_CONTROL_URL) in /etc/rpchat-server/env. The server '
                        'then embeds a single-use pre-authorized key inside each `rpchat-server pair` '
                        'QR code so this phone joins automatically with zero Tailscale login.\n\n'
                        '4. Without API credentials, start rpchat-server, open the login URL from '
                        '`rpchat-server status`, scan `rpchat-server pair`, and tap "Sign in to '
                        'Tailscale" here when prompted.',
                      ),
                    ),
                  ],
                ),
              ),
            ]),
          );
        },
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
