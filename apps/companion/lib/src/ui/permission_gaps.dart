/// The features the server policy turns on that Android has not given the permissions for: a
/// list with a fix button each (Settings → policy card), and a banner on the home screen.
library;

import 'package:material_ui/material_ui.dart';

import '../core/companion.dart';
import '../core/permission_gaps.dart';
import 'common.dart';
import 'settings_screen.dart';

/// Each gap with what is missing and a button that asks for it.
class PermissionGapList extends StatelessWidget {
  const PermissionGapList({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    // Its own listener: it sits under const widgets that do not rebuild when the core changes.
    return ListenableBuilder(listenable: core, builder: (context, _) => _build(context, core));
  }

  Widget _build(BuildContext context, Companion core) {
    final gaps = core.permissionGaps;
    if (gaps.isEmpty) return const SizedBox.shrink();
    final theme = Theme.of(context);
    return Column(
      key: const Key('permission-gaps'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const SizedBox(height: 12),
        Text('The policy turns these on, but the app is missing permissions:', style: theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.error)),
        for (final g in gaps)
          ListTile(
            key: Key('permission-gap-${g.setting}'),
            contentPadding: EdgeInsets.zero,
            dense: true,
            leading: Icon(Icons.warning_amber_rounded, color: theme.colorScheme.error),
            title: Text(g.title),
            subtitle: Text(g.problem),
            trailing: g.fix == null
                ? null
                : TextButton(
                    key: Key('permission-fix-${g.setting}'),
                    onPressed: () => core.fixPermission(g.fix!),
                    child: Text(g.fixLabel),
                  ),
          ),
        if (gaps.where((g) => g.fix != null).length > 1)
          Align(
            alignment: Alignment.centerRight,
            child: FilledButton.tonal(
              key: const Key('permission-fix-all'),
              onPressed: () => _fixAll(core.permissionGaps, core.fixPermission),
              child: const Text('Fix all'),
            ),
          ),
      ],
    );
  }
}

/// One after the other: each may show a system dialog or screen.
Future<void> _fixAll(List<PermissionGap> gaps, Future<void> Function(PermissionFix) fix) async {
  final seen = <PermissionFix>{};
  for (final g in gaps) {
    final f = g.fix;
    if (f == null || !seen.add(f)) continue;
    await fix(f);
  }
}

/// Home screen: tells the user the policy cannot work as set, and takes them to Settings.
class PermissionGapBanner extends StatelessWidget {
  const PermissionGapBanner({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(listenable: core, builder: (context, _) => _build(context, core));
  }

  Widget _build(BuildContext context, Companion core) {
    final gaps = core.permissionGaps;
    if (gaps.isEmpty) return const SizedBox.shrink();
    final n = gaps.length;
    return MaterialBanner(
      key: const Key('permission-gap-banner'),
      leading: Icon(Icons.admin_panel_settings_outlined, color: Theme.of(context).colorScheme.error),
      content: Text(n == 1
          ? 'The server policy turns on ${gaps.first.title}, but the app is missing a permission for it.'
          : 'The server policy turns on $n features the app is missing permissions for.'),
      actions: [
        TextButton(
          key: const Key('permission-gap-review'),
          onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const SettingsScreen())),
          child: const Text('Fix'),
        ),
      ],
    );
  }
}
