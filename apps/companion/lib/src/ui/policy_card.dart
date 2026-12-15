/// Settings → the desktop's system policy for this phone: what it holds, and what Android's
/// device-owner side engaged (docs/system-integration.md "Companion guard").
library;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../core/companion.dart';
import 'common.dart';
import 'permission_gaps.dart';

/// The adb line that makes the app the device owner (a phone with no accounts).
const provisionCommand = 'adb shell dpm set-device-owner app.rpchat.companion/.CompanionAdminReceiver';

class PolicyCard extends StatefulWidget {
  const PolicyCard({super.key});

  @override
  State<PolicyCard> createState() => _PolicyCardState();
}

class _PolicyCardState extends State<PolicyCard> {
  bool _asked = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_asked) return;
    _asked = true;
    final core = CompanionScope.of(context);
    core.refreshDeviceOwner();
    core.refreshPermissions();
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    // The card is const in Settings: listen here, or a new device-owner state would not show.
    return ListenableBuilder(listenable: core, builder: (context, _) => _build(context, core));
  }

  Widget _build(BuildContext context, Companion core) {
    final p = core.policy;
    final o = core.deviceOwnerState;
    final theme = Theme.of(context);
    final pinned = core.settings.heldCount;
    final held = <String>[
      if (pinned > 0) '$pinned setting${pinned == 1 ? '' : 's'} pinned',
      if (!p.allowUnpair) 'unpairing disabled',
      if (!p.allowCharacterOverrides) 'per-character permissions locked',
      if (!p.allowClearGeofences) 'geofences cannot be cleared',
      if (!p.allowDeleteCalendarEvents) 'calendar events cannot be deleted',
      if (!p.allowRemoveTodos) 'to-dos cannot be declined',
      if (!p.allowStop) 'no Stop button',
    ];
    final owner = p.deviceOwner;
    final engaged = <String>[
      if (o.uninstallBlocked) 'cannot be uninstalled',
      if (o.forceStopBlocked) 'cannot be force-stopped or cleared',
      if (o.permissionsLocked > 0) '${o.permissionsLocked} permission${o.permissionsLocked == 1 ? '' : 's'} locked',
      if (o.safeBootBlocked) 'no safe mode',
      if (o.factoryResetBlocked) 'no factory reset',
      if (o.debuggingBlocked) 'no USB debugging',
    ];
    return Card(
      key: const Key('policy-card'),
      margin: const EdgeInsets.fromLTRB(16, 12, 16, 8),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Icon(Icons.admin_panel_settings_outlined, color: theme.colorScheme.tertiary),
            const SizedBox(width: 8),
            Expanded(child: Text(p.active ? 'Managed by ${p.byLine}' : 'Not managed', style: theme.textTheme.titleSmall)),
          ]),
          if (held.isNotEmpty) ...[const SizedBox(height: 8), Text('${held.join(' · ')}.')],
          const PermissionGapList(),
          const SizedBox(height: 8),
          if (!o.supported)
            if (owner != null) const Text('This phone has no device-owner support, so only the settings above are held.')
            else const SizedBox.shrink()
          else if (o.owner)
            Text(engaged.isEmpty ? 'This app is the device owner. Nothing is blocked right now.' : 'This app is the device owner: ${engaged.join(', ')}.')
          else if (owner != null) ...[
            const Text('The policy asks to block uninstalling and force-stopping this app, but it is not the device owner. '
                'Android only allows that while the phone has no accounts: remove them in Settings → Passwords & accounts '
                '(your apps, photos and files stay), run this from a computer with USB debugging on, then add the accounts back:'),
            const SizedBox(height: 6),
            SelectableText(provisionCommand, style: theme.textTheme.bodySmall?.copyWith(fontFamily: 'monospace')),
            Align(
              alignment: Alignment.centerRight,
              child: TextButton(
                onPressed: () => Clipboard.setData(const ClipboardData(text: provisionCommand)),
                child: const Text('Copy'),
              ),
            ),
          ],
          for (final problem in o.problems) Padding(padding: const EdgeInsets.only(top: 4), child: Text(problem, style: TextStyle(color: theme.colorScheme.error))),
          if (o.owner && owner == null)
            Align(
              alignment: Alignment.centerRight,
              child: TextButton(
                key: const Key('release-device-owner'),
                onPressed: () async {
                  final messenger = ScaffoldMessenger.of(context);
                  final yes = await showDialog<bool>(
                    context: context,
                    builder: (c) => AlertDialog(
                      title: const Text('Stop being the device owner?'),
                      content: const Text('The policy no longer asks for it. Only a computer with adb can make this app the device owner again.'),
                      actions: [
                        TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
                        TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Release')),
                      ],
                    ),
                  );
                  if (yes != true) return;
                  final ok = await core.releaseDeviceOwner();
                  messenger.showSnackBar(SnackBar(content: Text(ok ? 'This app is no longer the device owner.' : 'Could not release the device owner.')));
                },
                child: const Text('Release device owner'),
              ),
            ),
        ]),
      ),
    );
  }
}
