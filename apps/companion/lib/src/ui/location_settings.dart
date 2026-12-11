/// The location part of Settings: the switch, the two-step Android permission, "Set home to
/// here", and the active geofences with a way to clear them.
library;

import 'package:material_ui/material_ui.dart';

import '../location/fences.dart';
import '../location/location_platform.dart';
import 'common.dart';

class LocationSettings extends StatelessWidget {
  const LocationSettings({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final loc = core.location;
    return ListenableBuilder(
      listenable: Listenable.merge([core, core.settings, loc]),
      builder: (context, _) {
        final on = core.settings.location;
        final fences = loc.fences;
        // The policy can keep the characters' fences: then only they remove them.
        final canClear = core.canClearGeofences;
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          SwitchListTile(
            key: const Key('setting-location'),
            title: const Text('Location for characters'),
            subtitle: const Text('Characters can ask where this phone is (rounded to about 100 m) and set geofences. '
                'Turning it off removes every geofence.'),
            value: on,
            onChanged: unlessPinned(core, 'location', (want) => want ? _turnOn(context) : core.setLocationEnabled(false)),
          ),
          if (on) ...[
            ListTile(
              key: const Key('location-access'),
              leading: Icon(loc.access == LocationAccess.always ? Icons.check_circle_outline : Icons.warning_amber_outlined),
              title: Text(switch (loc.access) {
                LocationAccess.always => 'Location: allowed all the time',
                LocationAccess.whileInUse => 'Location: only while the app is open',
                LocationAccess.denied => 'Location: not allowed',
              }),
              subtitle: Text(switch (loc.access) {
                LocationAccess.always => 'Geofences work while the app is closed.',
                LocationAccess.whileInUse => 'Geofences need "Allow all the time". Tap to set it.',
                LocationAccess.denied => 'Tap to allow location.',
              }),
              onTap: loc.access == LocationAccess.always ? null : () => _fixAccess(context),
            ),
            ListTile(
              key: const Key('location-home'),
              leading: const Icon(Icons.home_outlined),
              title: const Text('Home'),
              subtitle: Text(loc.homeSet ? 'Set. It stays on this phone and is never sent.' : 'Not set. Characters can measure from home once you set it.'),
              trailing: TextButton(
                key: const Key('set-home'),
                onPressed: () => _setHome(context),
                child: const Text('Set home to here'),
              ),
            ),
            ListTile(
              title: Text(fences.isEmpty ? 'No active geofences' : 'Active geofences (${fences.length})'),
              subtitle: Text(canClear
                  ? 'Crossings tell the character only "entered", "left" or "stayed", never where you are.'
                  : 'Crossings tell the character only "entered", "left" or "stayed", never where you are. '
                      'Kept by ${core.policy.byLine}: only the characters remove them.'),
              trailing: fences.isEmpty || !canClear
                  ? null
                  : TextButton(key: const Key('clear-fences'), onPressed: () => _clearAll(context), child: const Text('Clear all')),
            ),
            for (final f in fences) _FenceTile(fence: f, removable: canClear),
          ],
        ]);
      },
    );
  }

  Future<void> _turnOn(BuildContext context) async {
    final core = CompanionScope.of(context);
    final messenger = ScaffoldMessenger.of(context);
    var access = await core.location.refreshAccess();
    if (!access.any) {
      await core.requestLocationPermission();
      access = core.location.access;
    }
    if (!access.any) {
      messenger.showSnackBar(const SnackBar(content: Text('Location stays off: Android did not allow it.')));
      return;
    }
    await core.setLocationEnabled(true);
    if (access != LocationAccess.always && context.mounted) await _explainBackground(context);
  }

  Future<void> _fixAccess(BuildContext context) async {
    final core = CompanionScope.of(context);
    if (!core.location.access.any) {
      await core.requestLocationPermission();
      if (!core.location.access.any || !context.mounted) return;
    }
    if (core.location.access != LocationAccess.always) await _explainBackground(context);
  }

  /// Android 10+ grants "all the time" only on its own settings page, as a second step.
  Future<void> _explainBackground(BuildContext context) async {
    final core = CompanionScope.of(context);
    final go = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('One more step for geofences'),
        content: const Text('Geofences are watched by Android while the app is closed. For that, Android needs '
            'location "Allow all the time".\n\n'
            'On the next screen, choose Location, then "Allow all the time". Then come back here.\n\n'
            'Without it, characters can still ask where you are while the app is open.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Not now')),
          FilledButton(onPressed: () => Navigator.pop(c, true), child: const Text('Open settings')),
        ],
      ),
    );
    if (go == true) await core.requestLocationPermission(background: true);
  }

  Future<void> _setHome(BuildContext context) async {
    final core = CompanionScope.of(context);
    final messenger = ScaffoldMessenger.of(context);
    try {
      await core.location.setHomeHere();
      messenger.showSnackBar(const SnackBar(content: Text('Home set. It stays on this phone.')));
    } on LocationUnavailable catch (e) {
      messenger.showSnackBar(SnackBar(content: Text('Could not set home: ${e.message}.')));
    }
  }

  Future<void> _clearAll(BuildContext context) async {
    final core = CompanionScope.of(context);
    final yes = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Clear every geofence?'),
        content: const Text('Characters stop hearing about crossings until they set new ones.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Clear')),
        ],
      ),
    );
    if (yes == true) await core.location.clearFences();
  }
}

class _FenceTile extends StatelessWidget {
  const _FenceTile({required this.fence, required this.removable});
  final Fence fence;
  final bool removable;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final who = core.chat.character(fence.characterRef)?.name ?? fence.characterRef;
    final where = switch (fence.centerKind) {
      CenterKind.home => 'around home',
      CenterKind.here => 'around where you were',
      CenterKind.point => 'around a place',
    };
    final what = fence.on.map((t) => t.wire).join(', ');
    final until = fence.expiresAt == null ? '' : ' · until ${_time(fence.expiresAt!)}';
    return ListTile(
      key: Key('fence-${fence.id}'),
      dense: true,
      leading: const Icon(Icons.radio_button_unchecked),
      title: Text('$who: ${fence.localId}'),
      subtitle: Text('${fence.radiusM} m $where · $what$until'),
      trailing: removable
          ? IconButton(
              tooltip: 'Remove',
              icon: const Icon(Icons.close),
              onPressed: () => core.location.removeFence(fence.id),
            )
          : null,
    );
  }

  static String _time(int ms) {
    final d = DateTime.fromMillisecondsSinceEpoch(ms);
    String two(int n) => n.toString().padLeft(2, '0');
    return '${d.year}-${two(d.month)}-${two(d.day)} ${two(d.hour)}:${two(d.minute)}';
  }
}
