import 'dart:async';
import 'dart:math';

import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show LockChangeReason, LockRequestKind;

import '../core/companion.dart';
import '../lock/lock_model.dart';
import '../lock/memory_clear.dart';
import 'common.dart';

/// "1d 4h", "3h 20m", "12m 5s".
String lockDuration(int ms) {
  if (ms <= 0) return '0s';
  final s = ms ~/ 1000;
  final d = s ~/ 86400, h = (s % 86400) ~/ 3600, m = (s % 3600) ~/ 60, sec = s % 60;
  if (d > 0) return h > 0 ? '${d}d ${h}h' : '${d}d';
  if (h > 0) return m > 0 ? '${h}h ${m}m' : '${h}h';
  if (m > 0) return m < 10 && sec > 0 ? '${m}m ${sec}s' : '${m}m';
  return '${sec}s';
}

/// Formats an unlock timestamp in local time, e.g. "Dec 10, 18:00".
String lockDateTime(int epochMs) {
  final d = DateTime.fromMillisecondsSinceEpoch(epochMs).toLocal();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  final hh = d.hour.toString().padLeft(2, '0');
  final mm = d.minute.toString().padLeft(2, '0');
  return '${months[d.month - 1]} ${d.day}, $hh:$mm';
}

const _lengths = <int>[
  30 * 60000, 3600000, 2 * 3600000, 4 * 3600000, 8 * 3600000, 12 * 3600000, //
  86400000, 2 * 86400000, 3 * 86400000, 7 * 86400000, 14 * 86400000, 30 * 86400000,
];

const _hardLimits = <int>[
  3600000, 6 * 3600000, 12 * 3600000, 86400000, 2 * 86400000, 3 * 86400000, //
  7 * 86400000, 14 * 86400000, 30 * 86400000, 60 * 86400000, 90 * 86400000,
];

/// The combination lock: set it up, start or accept a session, see the time, ask the keyholder,
/// open it when allowed, and the emergency release.
class LockScreen extends StatefulWidget {
  const LockScreen({super.key, this.characterRef});

  /// When opened from a character's settings page, pre-selects that character and shows their
  /// lock permission toggle and chosen lock settings.
  final String? characterRef;

  @override
  State<LockScreen> createState() => _LockScreenState();
}

class _LockScreenState extends State<LockScreen> {
  Timer? _clock;

  @override
  void initState() {
    super.initState();
    _clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void dispose() {
    _clock?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      appBar: companionAppBar(context, title: const Text('Lock')),
      body: ListenableBuilder(
        listenable: Listenable.merge([core.lock, core.settings, core.chat]),
        builder: (context, _) {
          final lock = core.lock;
          final now = lock.now();
          return ListView(padding: const EdgeInsets.all(12), children: [
            if (lock.reveal case final r?) _RevealCard(reveal: r),
            if (lock.setup case final st?)
              _SetupCard(setup: st)
            else if (lock.session case final s?)
              _SessionCard(session: s, now: now)
            else if (!lock.ready)
              const _ConfigureCard()
            else ...[
              if (lock.proposal case final p?) _ProposalCard(proposal: p),
              if (lock.proposal == null) _StartCard(characterRef: widget.characterRef),
            ],
            const SizedBox(height: 12),
            _LockSettings(characterRef: widget.characterRef),
          ]);
        },
      ),
    );
  }
}

String _keyholderName(Companion core, String? ref) => ref == null ? 'Your own timer' : core.chat.character(ref)?.name ?? ref;

void _say(BuildContext context, String text) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));

/// Shows the combination in large digits.
class CombinationText extends StatelessWidget {
  const CombinationText(this.code, {super.key});
  final String code;

  @override
  Widget build(BuildContext context) => Center(
        child: SelectableText(
          code,
          key: const Key('lock-code'),
          style: Theme.of(context).textTheme.displayMedium?.copyWith(fontFeatures: const [FontFeature.tabularFigures()], letterSpacing: 8),
        ),
      );
}

class _RevealCard extends StatelessWidget {
  const _RevealCard({required this.reveal});
  final LockReveal reveal;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final why = switch (reveal.reason) {
      LockChangeReason.emergency => 'Emergency release.',
      LockChangeReason.keyholder => 'Your keyholder released you.',
      LockChangeReason.maxReached => 'Your hard limit was reached.',
      _ => 'Your time is up.',
    };
    return Card(
      key: const Key('lock-reveal'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text('$why The combination is:', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 12),
          CombinationText(reveal.code),
          const SizedBox(height: 12),
          const Text('It stays here until you dismiss it. A new session sets a new combination.'),
          Align(
            alignment: Alignment.centerRight,
            child: TextButton(key: const Key('lock-reveal-dismiss'), onPressed: core.lock.dismissReveal, child: const Text('Dismiss')),
          ),
        ]),
      ),
    );
  }
}

/// Setting a new combination: show it, then clear the wearer's memory, then it counts.
class _SetupCard extends StatelessWidget {
  const _SetupCard({required this.setup});
  final LockSetup setup;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final digits = core.lock.config?.digits ?? setup.code.length;
    return Card(
      key: const Key('lock-setup'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text(setup.relock ? 'Set a new combination' : 'Set the combination', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 8),
          Text('Set your ${core.lock.config?.name ?? 'lock'} to this code, close it and scramble the dials. '
              'Then press the button: the app flashes and reads out other numbers so this one fades from memory.'),
          const SizedBox(height: 16),
          CombinationText(setup.code),
          const SizedBox(height: 16),
          FilledButton.icon(
            key: const Key('lock-setup-done'),
            icon: const Icon(Icons.lock_outline),
            label: const Text('It is set and closed: clear my memory'),
            onPressed: () async {
              final done = await Navigator.of(context).push<bool>(MaterialPageRoute(
                fullscreenDialog: true,
                builder: (_) => MemoryClearScreen(
                  plan: MemoryClearPlan.make(digits: digits, code: setup.code, durationMs: core.settings.memoryClearMs),
                  speech: core.speech,
                ),
              ));
              if (done == true) await core.lock.confirmSet();
            },
          ),
          TextButton(
            key: const Key('lock-setup-cancel'),
            onPressed: () async {
              final ok = await _confirm(context, 'Cancel?',
                  setup.relock ? 'The old combination stays in use and the hygiene opening goes on.' : 'No session starts. Set your lock back to a code you know.');
              if (ok) await core.lock.cancelSetup();
            },
            child: const Text('Cancel'),
          ),
        ]),
      ),
    );
  }
}

Future<bool> _confirm(BuildContext context, String title, String body, {String yes = 'Yes'}) async =>
    await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('No')),
          FilledButton(key: const Key('confirm-yes'), onPressed: () => Navigator.pop(c, true), child: Text(yes)),
        ],
      ),
    ) ==
    true;

class _SessionCard extends StatelessWidget {
  const _SessionCard({required this.session, required this.now});
  final LockSession session;
  final int now;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final s = session;
    final state = s.state(now);
    final theme = Theme.of(context);
    final left = s.effectiveEndsAt(now) - now;
    final timeText = switch (state) {
      LockPhase.unlockable => 'You may open it now.',
      LockPhase.waiting => 'Time is up. Waiting for ${_keyholderName(core, s.keyholder)} to release you.',
      LockPhase.hygiene => 'Open for hygiene. Re-lock within ${lockDuration((s.hygieneRelockBy ?? now) - now)}.',
      LockPhase.locked => s.hidden ? 'Time left: hidden' : 'Time left: ${lockDuration(left)}',
    };
    return Card(
      key: const Key('lock-session'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            if (s.keyholder case final ref?) CharacterAvatar(characterRef: ref) else const CircleAvatar(child: Icon(Icons.timer_outlined)),
            const SizedBox(width: 12),
            Expanded(child: Text(_keyholderName(core, s.keyholder), style: theme.textTheme.titleMedium)),
            if (s.frozen) const Chip(label: Text('Frozen'), avatar: Icon(Icons.ac_unit, size: 16)),
          ]),
          const SizedBox(height: 16),
          Text(timeText, key: const Key('lock-time'), style: theme.textTheme.headlineSmall),
          const SizedBox(height: 4),
          Text('Hard limit: ${lockDuration(s.maxEndsAt - now)} from now. Locked for ${lockDuration(now - s.startedAt)}.', style: theme.textTheme.bodySmall),
          const SizedBox(height: 16),
          if (state == LockPhase.unlockable)
            FilledButton.icon(
              key: const Key('lock-open'),
              icon: const Icon(Icons.lock_open),
              label: const Text('Show the combination and end'),
              onPressed: () => core.lock.openAndEnd(),
            ),
          if (state == LockPhase.hygiene) ...[
            const Text('The combination:'),
            CombinationText(s.code),
            const SizedBox(height: 8),
            FilledButton.icon(
              key: const Key('lock-relock'),
              icon: const Icon(Icons.lock_outline),
              label: const Text('Lock it again with a new combination'),
              onPressed: () => core.lock.beginRelock(),
            ),
          ],
          if (s.hygieneAllowed(now))
            FilledButton.tonalIcon(
              key: const Key('lock-hygiene-open'),
              icon: const Icon(Icons.shower_outlined),
              label: Text('Open for hygiene (${lockDuration(s.hygieneDurationMs ?? 0)})'),
              onPressed: () async {
                if (await _confirm(context, 'Open for hygiene?',
                    'The combination is shown now. Lock it again within ${lockDuration(s.hygieneDurationMs ?? 0)}; the app then sets a new one.',
                    yes: 'Open')) {
                  await core.lock.openForHygiene();
                }
              },
            ),
          if (s.keyholder != null && (state == LockPhase.locked || state == LockPhase.waiting)) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 8, children: [
              OutlinedButton(
                key: const Key('lock-ask-hygiene'),
                onPressed: () => _ask(context, LockRequestKind.hygiene),
                child: const Text('Ask for a hygiene opening'),
              ),
              OutlinedButton(
                key: const Key('lock-ask-release'),
                onPressed: () => _ask(context, LockRequestKind.release),
                child: const Text('Ask to be released'),
              ),
            ]),
          ],
          const SizedBox(height: 16),
          if (state != LockPhase.unlockable) _EmergencyButton(session: s),
        ]),
      ),
    );
  }

  Future<void> _ask(BuildContext context, LockRequestKind kind) async {
    final core = CompanionScope.of(context);
    final note = TextEditingController();
    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(kind == LockRequestKind.hygiene ? 'Ask for a hygiene opening' : 'Ask to be released'),
        content: TextField(
          key: const Key('lock-ask-note'),
          controller: note,
          maxLength: LockLimits.maxNote,
          decoration: const InputDecoration(hintText: 'A note (optional)'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          FilledButton(key: const Key('lock-ask-send'), onPressed: () => Navigator.pop(c, true), child: const Text('Ask')),
        ],
      ),
    );
    if (ok != true) return;
    await core.lock.request(kind, note: note.text);
    if (context.mounted) _say(context, core.online ? 'Asked.' : 'Queued. It is sent when the desktop is reachable.');
  }
}

/// Always there, always works: a confirmation, a 10-second countdown, then the combination.
class _EmergencyButton extends StatelessWidget {
  const _EmergencyButton({required this.session});
  final LockSession session;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    return OutlinedButton.icon(
      key: const Key('lock-emergency'),
      style: OutlinedButton.styleFrom(foregroundColor: scheme.error),
      icon: const Icon(Icons.warning_amber),
      label: const Text('Emergency release'),
      onPressed: () async {
        final ok = await showDialog<bool>(context: context, barrierDismissible: false, builder: (_) => const _EmergencyDialog());
        if (ok == true) await core.lock.emergencyRelease();
      },
    );
  }
}

class _EmergencyDialog extends StatefulWidget {
  const _EmergencyDialog();
  @override
  State<_EmergencyDialog> createState() => _EmergencyDialogState();
}

class _EmergencyDialogState extends State<_EmergencyDialog> {
  static const seconds = 10;
  int _left = seconds;
  Timer? _t;

  @override
  void initState() {
    super.initState();
    _t = Timer.periodic(const Duration(seconds: 1), (t) {
      setState(() => _left = (_left - 1).clamp(0, seconds));
      if (_left == 0) t.cancel();
    });
  }

  @override
  void dispose() {
    _t?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
        title: const Text('Emergency release'),
        content: const Text('This ends the session now and shows the combination. Your keyholder is told it was an emergency. '
            'It works without the desktop.'),
        actions: [
          TextButton(key: const Key('lock-emergency-cancel'), onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
          FilledButton(
            key: const Key('lock-emergency-confirm'),
            style: FilledButton.styleFrom(backgroundColor: Theme.of(context).colorScheme.error),
            onPressed: _left == 0 ? () => Navigator.pop(context, true) : null,
            child: Text(_left == 0 ? 'Release now' : 'Release in $_left s'),
          ),
        ],
      );
}

class _ProposalCard extends StatelessWidget {
  const _ProposalCard({required this.proposal});
  final LockProposal proposal;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final t = proposal.terms;
    final hard = core.settings.lockMaxMs;
    final String length;
    if (t.unlockAt != null) {
      length = t.hidden ? 'a time kept hidden' : 'until ${lockDateTime(t.unlockAt!)}';
    } else if (t.minMs != null && t.maxMs != null && t.maxMs! > t.minMs!) {
      final lo = lockDuration(t.minMs!.clamp(LockLimits.minSessionMs, hard));
      final hi = lockDuration(t.maxMs!.clamp(LockLimits.minSessionMs, hard));
      length = 'between $lo and $hi${t.hidden ? ' (timer hidden)' : ''}';
    } else if (t.hidden) {
      length = 'a length kept hidden';
    } else {
      length = lockDuration(t.durationMs.clamp(LockLimits.minSessionMs, hard));
    }
    return Card(
      key: const Key('lock-proposal'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            CharacterAvatar(characterRef: proposal.characterRef),
            const SizedBox(width: 12),
            Expanded(child: Text('${_keyholderName(core, proposal.characterRef)} wants to hold your lock', style: Theme.of(context).textTheme.titleMedium)),
          ]),
          if (proposal.message case final m?) Padding(padding: const EdgeInsets.only(top: 12), child: Text('"$m"')),
          const SizedBox(height: 12),
          Text('For $length${t.requireKeyholder ? ', then until they release you' : ''}. Your hard limit (${lockDuration(hard)}) still applies, '
              'and the emergency release always works.'),
          const SizedBox(height: 12),
          Row(mainAxisAlignment: MainAxisAlignment.end, children: [
            TextButton(key: const Key('lock-proposal-decline'), onPressed: () => core.lock.answerProposal(false), child: const Text('Decline')),
            const SizedBox(width: 8),
            FilledButton(key: const Key('lock-proposal-accept'), onPressed: () => core.lock.answerProposal(true), child: const Text('Accept')),
          ]),
        ]),
      ),
    );
  }
}

class _ConfigureCard extends StatefulWidget {
  const _ConfigureCard();
  @override
  State<_ConfigureCard> createState() => _ConfigureCardState();
}

class _ConfigureCardState extends State<_ConfigureCard> {
  final _name = TextEditingController(text: 'Combination lock');
  int _digits = LockLimits.defaultDigits;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Card(
      key: const Key('lock-configure'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text('Your combination lock', style: Theme.of(context).textTheme.titleLarge),
          const SizedBox(height: 8),
          const Text('Any lock or key box whose combination you can reset yourself. The app makes up each new code and keeps it until the session ends.'),
          TextField(key: const Key('lock-name'), controller: _name, decoration: const InputDecoration(labelText: 'Name')),
          const SizedBox(height: 12),
          Row(children: [
            const Text('Digits'),
            const SizedBox(width: 12),
            DropdownButton<int>(
              key: const Key('lock-digits'),
              value: _digits,
              items: [for (var d = LockLimits.minDigits; d <= LockLimits.maxDigits; d++) DropdownMenuItem(value: d, child: Text('$d'))],
              onChanged: (v) => setState(() => _digits = v ?? _digits),
            ),
          ]),
          const SizedBox(height: 12),
          FilledButton(
            key: const Key('lock-configure-save'),
            onPressed: () => core.lock.configure(LockConfig(name: _name.text, digits: _digits)),
            child: const Text('Save'),
          ),
        ]),
      ),
    );
  }
}

/// The wearer's own start: a keyholder (or none), how long, and the options.
/// When the selected character has configured lock settings (`sdk.lock.setSettings`), those
/// settings (min/max time, hidden timer, wait for keyholder) pre-fill the card.
class _StartCard extends StatefulWidget {
  const _StartCard({this.characterRef});
  final String? characterRef;

  @override
  State<_StartCard> createState() => _StartCardState();
}

class _StartCardState extends State<_StartCard> {
  String? _keyholder;
  String? _appliedPresetFor;
  LockPreset? _appliedPreset;
  int _min = 3600000;
  int _max = 3600000;
  int? _presetInitialMs;
  int? _presetUnlockAt;
  bool _hidden = false;
  bool _requireKeyholder = false;
  bool _initialized = false;

  void _applyPreset(LockPreset preset, int hard) {
    final lo = preset.minMs.clamp(LockLimits.minSessionMs, hard);
    final hi = max(lo, preset.maxMs.clamp(LockLimits.minSessionMs, hard));
    _min = lo;
    _max = hi;
    _presetInitialMs = preset.initialMs?.clamp(LockLimits.minSessionMs, hard);
    _presetUnlockAt = preset.unlockAt;
    _hidden = preset.hidden;
    _requireKeyholder = preset.requireKeyholder;
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final hard = core.settings.lockMaxMs;
    final characters = core.chat.characters;
    if (!_initialized) {
      _initialized = true;
      if (widget.characterRef != null && characters.any((c) => c.ref == widget.characterRef)) {
        _keyholder = widget.characterRef;
      }
    }
    if (_keyholder != null && !characters.any((c) => c.ref == _keyholder)) _keyholder = null;
    final preset = _keyholder == null ? null : core.lock.characterSettings[_keyholder!];
    if (_keyholder != _appliedPresetFor || preset != _appliedPreset) {
      _appliedPresetFor = _keyholder;
      _appliedPreset = preset;
      if (preset != null) {
        _applyPreset(preset, hard);
      } else {
        _presetInitialMs = null;
        _presetUnlockAt = null;
      }
    }
    final lengthSet = <int>{
      for (final l in _lengths)
        if (l <= hard) l,
      if (_min <= hard) _min,
      if (_max <= hard) _max,
    };
    final lengths = lengthSet.toList()..sort();
    if (!lengths.contains(_min)) _min = lengths.first;
    if (!lengths.contains(_max) || _max < _min) _max = _min;
    DropdownButton<int> pick(Key key, int value, ValueChanged<int> set, {int from = 0}) => DropdownButton<int>(
          key: key,
          value: value,
          items: [for (final l in lengths) if (l >= from) DropdownMenuItem(value: l, child: Text(lockDuration(l)))],
          onChanged: (v) => setState(() {
            _presetInitialMs = null;
            _presetUnlockAt = null;
            set(v ?? value);
          }),
        );
    final hasPresetUnlock = _presetUnlockAt != null && _presetUnlockAt! > core.lock.now();
    return Card(
      key: const Key('lock-start'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Text('Start a session', style: Theme.of(context).textTheme.titleLarge),
          if (preset != null && _keyholder != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                'Using ${_keyholderName(core, _keyholder)}\'s lock settings (your hard limit still applies).',
                key: const Key('lock-preset-banner'),
                style: Theme.of(context).textTheme.bodySmall,
              ),
            ),
          if (hasPresetUnlock && _keyholder != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                _hidden
                    ? 'Unlock time: hidden (chosen by ${_keyholderName(core, _keyholder)})'
                    : 'Unlocks at: ${lockDateTime(_presetUnlockAt!)} (calculated when started)',
                key: const Key('lock-preset-unlock-at'),
                style: Theme.of(context).textTheme.bodyMedium,
              ),
            )
          else if (_presetInitialMs != null && _keyholder != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(
                _hidden
                    ? 'Initial time: hidden (chosen by ${_keyholderName(core, _keyholder)})'
                    : 'Initial time: ${lockDuration(_presetInitialMs!)}',
                key: const Key('lock-preset-initial'),
                style: Theme.of(context).textTheme.bodyMedium,
              ),
            ),
          const SizedBox(height: 8),
          Row(children: [
            const Text('Keyholder'),
            const SizedBox(width: 12),
            Expanded(
              child: DropdownButton<String?>(
                key: const Key('lock-keyholder'),
                isExpanded: true,
                value: _keyholder,
                items: [
                  const DropdownMenuItem<String?>(value: null, child: Text('None (my own timer)')),
                  for (final c in characters) DropdownMenuItem<String?>(value: c.ref, child: Text(c.name)),
                ],
                onChanged: (v) => setState(() {
                  _keyholder = v;
                  _appliedPresetFor = null;
                  _appliedPreset = null;
                }),
              ),
            ),
          ]),
          Row(children: [
            const Text('Between'),
            const SizedBox(width: 8),
            pick(const Key('lock-min'), _min, (v) {
              _min = v;
              if (_max < v) _max = v;
            }),
            const SizedBox(width: 8),
            const Text('and'),
            const SizedBox(width: 8),
            pick(const Key('lock-max'), _max, (v) => _max = v, from: _min),
          ]),
          SwitchListTile(
            key: const Key('lock-hidden'),
            contentPadding: EdgeInsets.zero,
            title: const Text('Hide the timer from me'),
            value: _hidden,
            onChanged: (v) => setState(() => _hidden = v),
          ),
          SwitchListTile(
            key: const Key('lock-require-keyholder'),
            contentPadding: EdgeInsets.zero,
            title: const Text('At the end, wait for the keyholder'),
            subtitle: Text('Until they release you, or your hard limit (${lockDuration(hard)}).'),
            value: _requireKeyholder && _keyholder != null,
            onChanged: _keyholder == null ? null : (v) => setState(() => _requireKeyholder = v),
          ),
          const SizedBox(height: 8),
          FilledButton.icon(
            key: const Key('lock-start-button'),
            icon: const Icon(Icons.casino_outlined),
            label: const Text('Make up a combination'),
            onPressed: () {
              final int length;
              final int? unlockAt = hasPresetUnlock ? _presetUnlockAt : null;
              if (unlockAt != null) {
                length = max(LockLimits.minSessionMs, unlockAt - core.lock.now());
              } else if (_presetInitialMs != null) {
                length = _presetInitialMs!;
              } else {
                length = _min == _max ? _min : _min + (Random.secure().nextDouble() * (_max - _min)).round();
              }
              core.lock.begin(LockTerms(
                keyholder: _keyholder,
                durationMs: length,
                unlockAt: unlockAt,
                minMs: unlockAt == null && _presetInitialMs == null && _min != _max ? _min : null,
                maxMs: unlockAt == null && _presetInitialMs == null && _min != _max ? _max : null,
                hidden: _hidden,
                requireKeyholder: _requireKeyholder && _keyholder != null,
              ));
            },
          ),
        ]),
      ),
    );
  }
}

class _LockSettings extends StatelessWidget {
  const _LockSettings({this.characterRef});
  final String? characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final s = core.settings;
    final busy = core.lock.session != null || core.lock.setup != null;
    final ref = characterRef;
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      if (ref != null)
        SwitchListTile(
          key: const Key('setting-character-lock'),
          title: Text('Allow ${_keyholderName(core, ref)} to use this lock'),
          subtitle: const Text('Can suggest using the lock, decide its settings, get notified when locked, and control it.'),
          value: s.lockAllowedFor(ref),
          onChanged: s.characterPermissionLocked('lock') ? null : (v) => core.setCharacterPermission(ref, 'lock', v),
        )
      else
        SwitchListTile(
          key: const Key('setting-phone-lock'),
          title: const Text('Allow characters to use this lock by default'),
          subtitle: const Text('Characters can suggest using the lock, decide its settings, get notified when locked, and control it. You can also set this per character.'),
          value: s.phoneLock,
          onChanged: unlessPinned(core, 'phoneLock', core.setPhoneLock),
        ),
      ListTile(
        key: const Key('setting-lock-hard-limit'),
        title: const Text('Hard limit'),
        subtitle: const Text('No session lasts longer, whatever the keyholder does. Applies to sessions started after a change.'),
        trailing: DropdownButton<int>(
          value: _hardLimits.contains(s.lockMaxMs) ? s.lockMaxMs : null,
          hint: Text(lockDuration(s.lockMaxMs)),
          items: [for (final l in _hardLimits) DropdownMenuItem(value: l, child: Text(lockDuration(l)))],
          onChanged: unlessPinned(core, 'lockMaxMs', (v) => s.update(lockMaxMs: v)),
        ),
      ),
      ListTile(
        key: const Key('setting-memory-clear'),
        title: const Text('Clear memory for'),
        subtitle: const Text('Numbers flashed and read aloud after you set a combination.'),
        trailing: DropdownButton<int>(
          value: s.memoryClearMs,
          items: [for (final l in const [10000, 20000, 30000, 45000, 60000]) DropdownMenuItem(value: l, child: Text(lockDuration(l)))],
          onChanged: unlessPinned(core, 'memoryClearMs', (v) => s.update(memoryClearMs: v)),
        ),
      ),
      if (core.lock.config case final c?)
        ListTile(
          key: const Key('lock-forget'),
          title: Text('${c.name} (${c.digits} digits)'),
          trailing: TextButton(onPressed: busy ? null : core.lock.forgetLock, child: const Text('Change')),
        ),
    ]);
  }
}

/// Full screen: random numbers flash in large type and other numbers are read aloud until the
/// plan ends. The real combination is never among them. It cannot be skipped (it is short).
class MemoryClearScreen extends StatefulWidget {
  const MemoryClearScreen({super.key, required this.plan, required this.speech});
  final MemoryClearPlan plan;
  final Speech speech;

  @override
  State<MemoryClearScreen> createState() => _MemoryClearScreenState();
}

class _MemoryClearScreenState extends State<MemoryClearScreen> {
  Timer? _flash;
  int _i = 0;
  bool _running = true;

  @override
  void initState() {
    super.initState();
    _flash = Timer.periodic(const Duration(milliseconds: MemoryClearLimits.flashMs), (t) {
      if (!mounted) return;
      if (_i + 1 >= widget.plan.flashes.length) {
        t.cancel();
        _finish();
        return;
      }
      setState(() => _i++);
    });
    unawaited(_speak());
  }

  Future<void> _speak() async {
    for (final n in widget.plan.spoken) {
      if (!_running || !mounted) return;
      final spoke = await widget.speech.speak(MemoryClearPlan.speakable(n));
      // No voice on this phone: the flashes alone do the job.
      if (!spoke) return;
    }
  }

  void _finish() {
    if (!_running) return;
    _running = false;
    unawaited(widget.speech.stop());
    if (mounted) Navigator.of(context).pop(true);
  }

  @override
  void dispose() {
    _running = false;
    _flash?.cancel();
    unawaited(widget.speech.stop());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final plan = widget.plan;
    final progress = (_i + 1) / plan.flashes.length;
    return PopScope(
      canPop: false,
      child: Scaffold(
        backgroundColor: Colors.black,
        body: SafeArea(
          child: Column(children: [
            LinearProgressIndicator(value: progress),
            const SizedBox(height: 24),
            const Text('Clearing memory…', style: TextStyle(color: Colors.white70)),
            Expanded(
              child: Center(
                child: Text(
                  plan.flashes[_i],
                  key: const Key('memory-flash'),
                  style: TextStyle(
                    color: Colors.primaries[_i % Colors.primaries.length].shade200,
                    fontSize: 72,
                    fontWeight: FontWeight.bold,
                    fontFeatures: const [FontFeature.tabularFigures()],
                    letterSpacing: 6,
                  ),
                ),
              ),
            ),
          ]),
        ),
      ),
    );
  }
}
