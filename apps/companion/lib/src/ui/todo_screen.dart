import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show TodoActionKind;

import '../todo/set_timer.dart';
import '../todo/todo_model.dart';
import 'common.dart';
import 'settings_screen.dart';

/// Every character's open to-do items (`sdk.todo`), or one character's items when opened from
/// inside their conversation ([characterRef]). Shows the discreet title wherever it is set.
class TodoScreen extends StatelessWidget {
  const TodoScreen({super.key, this.characterRef});

  /// Scopes the list to one character when non-null.
  final String? characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([core, core.chat, core.todo]),
      builder: (context, _) {
        final scoped = characterRef;
        final scopedName = scoped == null ? null : (core.chat.character(scoped)?.name ?? scoped);
        final items = scoped != null ? core.todo.itemsOf(scoped) : null;
        final refs = scoped == null ? core.todo.characterRefs : const <String>[];

        return Scaffold(
          appBar: companionAppBar(
            context,
            title: Text(scopedName != null ? '$scopedName · To-do' : 'To-do'),
            actions: [
              if (scoped == null)
                IconButton(
                  tooltip: 'Settings',
                  icon: const Icon(Icons.settings_outlined),
                  onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const SettingsScreen())),
                ),
            ],
          ),
          body: scoped != null
              ? items!.isEmpty
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text('Nothing to do for $scopedName right now.', textAlign: TextAlign.center),
                      ),
                    )
                  : ListView(children: [for (final e in items) TodoTile(entry: e)])
              : refs.isEmpty
                  ? const Center(
                      child: Padding(padding: EdgeInsets.all(24), child: Text('Nothing to do right now.', textAlign: TextAlign.center)),
                    )
                  : ListView(children: [
                      for (final ref in refs) ...[
                        ListTile(
                          leading: CharacterAvatar(characterRef: ref),
                          title: Text(core.chat.character(ref)?.name ?? ref, style: Theme.of(context).textTheme.titleSmall),
                          dense: true,
                        ),
                        for (final e in core.todo.itemsOf(ref)) TodoTile(entry: e),
                        const Divider(height: 1),
                      ],
                    ]),
        );
      },
    );
  }
}

String _when(DateTime t) {
  final l = t.toLocal();
  final now = DateTime.now();
  final hm = '${l.hour.toString().padLeft(2, '0')}:${l.minute.toString().padLeft(2, '0')}';
  if (l.year == now.year && l.month == now.month && l.day == now.day) return hm;
  return '${l.day}/${l.month} $hm';
}

/// "due 14:30", "overdue", "snoozed until 15:00".
String? dueLabel(TodoEntry e, DateTime now) {
  if (e.snoozedAt(now)) return 'snoozed until ${_when(e.snoozedUntil!)}';
  final d = e.due;
  if (d == null) return null;
  return d.isBefore(now) ? 'overdue (${_when(d)})' : 'due ${_when(d)}';
}

class TodoTile extends StatelessWidget {
  const TodoTile({super.key, required this.entry});
  final TodoEntry entry;

  @override
  Widget build(BuildContext context) {
    final e = entry;
    final due = dueLabel(e, DateTime.now());
    final sub = [
      ?due,
      if (e.steps.isNotEmpty) '${e.steps.length} step${e.steps.length == 1 ? '' : 's'}',
      if (e.proof == TodoProof.photo) 'photo proof',
      if (e.proof == TodoProof.webcam) 'webcam proof (on the computer)',
    ].join(' · ');
    return ListTile(
      key: Key('todo-${e.characterRef}-${e.id}'),
      contentPadding: const EdgeInsets.only(left: 16, right: 8),
      leading: IconButton(
        key: Key('tick-${e.id}'),
        tooltip: 'Done',
        icon: Icon(e.canTickHere ? Icons.check_box_outline_blank : Icons.desktop_windows_outlined),
        onPressed: () => tick(context, e),
      ),
      title: Text(e.progressText == null ? e.shownTitle : '${e.shownTitle}  ·  ${e.progressText}'),
      subtitle: sub.isEmpty ? null : Text(sub),
      trailing: e.locked ? const Icon(Icons.lock_outline, size: 18) : null,
      onTap: () => openTodo(context, e),
    );
  }
}

void _say(BuildContext context, String text) => ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(text)));

/// Ticks an item: explains the webcam rule, and asks before ticking a photo item without the photo.
Future<bool> tick(BuildContext context, TodoEntry e) async {
  final core = CompanionScope.of(context);
  if (!e.canTickHere) {
    _say(context, refusal(e, TodoActionKind.done)!);
    return false;
  }
  // A tick that only counts one needs no photo yet: the last one does.
  if (e.proof == TodoProof.photo && !e.tickCounts) {
    final yes = await showDialog<bool>(
      context: context,
      builder: (c) => AlertDialog(
        title: const Text('Photo proof'),
        content: const Text('Photo proof needs the camera update, which is not in this app yet. Tick it without a photo? The character is told the photo is missing.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          TextButton(key: const Key('tick-anyway'), onPressed: () => Navigator.pop(c, true), child: const Text('Tick it')),
        ],
      ),
    );
    if (yes != true) return false;
  }
  final no = await core.todoAction(e.characterRef, e.id, TodoActionKind.done);
  if (no != null && context.mounted) _say(context, no);
  return no == null;
}

void openTodo(BuildContext context, TodoEntry e) {
  final core = CompanionScope.of(context);
  unawaited(core.todoAction(e.characterRef, e.id, TodoActionKind.open));
  Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => TodoDetailScreen(characterRef: e.characterRef, id: e.id)));
}

/// One item: notes, steps with the set timer, and the actions.
class TodoDetailScreen extends StatelessWidget {
  const TodoDetailScreen({super.key, required this.characterRef, required this.id});
  final String characterRef;
  final String id;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([core, core.todo]),
      builder: (context, _) {
        final e = core.todo.find(characterRef, id);
        if (e == null) {
          return Scaffold(appBar: companionAppBar(context, title: const Text('To-do')), body: const Center(child: Text('This item is closed.')));
        }
        final due = dueLabel(e, DateTime.now());
        return Scaffold(
          appBar: companionAppBar(context, title: Text(e.shownTitle)),
          body: ListView(padding: const EdgeInsets.all(16), children: [
            if (due != null) Text(due, style: Theme.of(context).textTheme.labelLarge),
            if (e.notes != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(e.notes!)),
            if (e.locked) Padding(padding: const EdgeInsets.only(top: 8), child: Text(core.canRemoveTodos ? 'Locked: it can only be ticked, snoozed or declined.' : 'Locked: it can only be ticked or snoozed.')),
            if (e.steps.isNotEmpty) ...[
              const SizedBox(height: 16),
              Text('Steps', style: Theme.of(context).textTheme.titleMedium),
              for (final s in e.steps)
                ListTile(
                  dense: true,
                  title: Text(s.title),
                  subtitle: Text([if (s.volume.isNotEmpty) s.volume, if (s.restSec != null) '${s.restSec} s rest'].join(' · ')),
                ),
              FilledButton.tonalIcon(
                key: const Key('start-workout'),
                icon: const Icon(Icons.timer_outlined),
                label: const Text('Start the set timer'),
                onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => WorkoutScreen(entry: e))),
              ),
            ],
            const SizedBox(height: 24),
            Wrap(spacing: 8, runSpacing: 8, children: [
              FilledButton.icon(
                key: const Key('detail-done'),
                icon: const Icon(Icons.check),
                label: const Text('Done'),
                onPressed: e.canTickHere
                    ? () async {
                        final nav = Navigator.of(context);
                        if (await tick(context, e)) nav.pop();
                      }
                    : null,
              ),
              if (e.canSnoozeAtAll)
                OutlinedButton.icon(
                  key: const Key('detail-snooze'),
                  icon: const Icon(Icons.snooze),
                  label: Text(e.canSnooze ? 'Snooze ${e.snoozeMinutes} min (${e.snoozesLeft} left)' : 'No snoozes left'),
                  onPressed: e.canSnooze ? () => core.todoAction(characterRef, id, TodoActionKind.snooze) : null,
                ),
              if (core.canRemoveTodos)
              OutlinedButton.icon(
                key: const Key('detail-decline'),
                icon: const Icon(Icons.block),
                label: const Text('Can’t do it'),
                onPressed: () async {
                  final nav = Navigator.of(context);
                  final no = await core.todoAction(characterRef, id, TodoActionKind.decline);
                  if (no == null) nav.pop();
                },
              ),
            ]),
            if (!e.canTickHere) Padding(padding: const EdgeInsets.only(top: 12), child: Text(refusal(e, TodoActionKind.done)!)),
          ]),
        );
      },
    );
  }
}

/// The set timer: tap per set, rest countdown, step by step.
class WorkoutScreen extends StatefulWidget {
  const WorkoutScreen({super.key, required this.entry, this.hooks = const SetTimerHooks()});
  final TodoEntry entry;

  /// Where a beat track would plug in (`media.playPlaylist` with bpm; not built yet).
  final SetTimerHooks hooks;

  @override
  State<WorkoutScreen> createState() => _WorkoutScreenState();
}

class _WorkoutScreenState extends State<WorkoutScreen> {
  late final SetTimer timer = SetTimer(widget.entry.steps, hooks: widget.hooks);
  Timer? _ticker;

  @override
  void initState() {
    super.initState();
    _ticker = Timer.periodic(const Duration(seconds: 1), (_) => timer.tick());
  }

  @override
  void dispose() {
    _ticker?.cancel();
    timer.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final text = Theme.of(context).textTheme;
    return Scaffold(
      appBar: companionAppBar(context, title: Text(widget.entry.shownTitle)),
      body: ListenableBuilder(
        listenable: timer,
        builder: (context, _) {
          final step = timer.step;
          return Padding(
            padding: const EdgeInsets.all(24),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              LinearProgressIndicator(value: timer.totalSets == 0 ? 1 : timer.doneSets / timer.totalSets),
              const SizedBox(height: 24),
              if (timer.phase == SetPhase.finished) ...[
                Text('All done', style: text.headlineMedium, textAlign: TextAlign.center),
                const SizedBox(height: 24),
                FilledButton(
                  key: const Key('workout-tick'),
                  onPressed: () async {
                    final nav = Navigator.of(context);
                    if (await tick(context, widget.entry)) {
                      nav.popUntil((r) => r.isFirst);
                    }
                  },
                  child: const Text('Tick it off'),
                ),
              ] else ...[
                Text(step!.title, style: text.headlineMedium, textAlign: TextAlign.center),
                Text('Set ${timer.set} of ${timer.setsInStep}${step.reps != null ? ' · ${step.reps} reps' : ''}', style: text.titleMedium, textAlign: TextAlign.center),
                const Spacer(),
                if (timer.phase == SetPhase.resting)
                  Text('Rest ${timer.restLeft.inSeconds} s', key: const Key('rest-left'), style: text.displayMedium, textAlign: TextAlign.center),
                const Spacer(),
                FilledButton(
                  key: const Key('set-tap'),
                  style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(72)),
                  onPressed: timer.tap,
                  child: Text(timer.phase == SetPhase.resting ? 'Skip rest' : 'Set done'),
                ),
                TextButton(onPressed: timer.restartStep, child: const Text('Restart this step')),
              ],
            ]),
          );
        },
      ),
    );
  }
}
