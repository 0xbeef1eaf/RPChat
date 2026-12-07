import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../calendar/calendar_model.dart';
import '../core/companion.dart';
import 'common.dart';

/// Grid days left to right, Monday first (the data's day 0 is Sunday).
const _gridDays = [1, 2, 3, 4, 5, 6, 0];
const _dayShort = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const _hourHeight = 22.0;
const _gutter = 30.0;

Color _colorOf(int? argb, ColorScheme scheme) => argb == null ? scheme.secondaryContainer : Color(argb);

Color _onColor(Color c) => c.computeLuminance() > 0.5 ? Colors.black : Colors.white;

/// The characters' calendars: the week grid, one-off changes and their own events.
class CalendarScreen extends StatefulWidget {
  const CalendarScreen({super.key, this.initialRef});
  final String? initialRef;

  @override
  State<CalendarScreen> createState() => _CalendarScreenState();
}

class _CalendarScreenState extends State<CalendarScreen> {
  String? _ref;
  bool? _permitted;

  @override
  void initState() {
    super.initState();
    _ref = widget.initialRef;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_permitted == null) unawaited(_checkPermission());
  }

  Future<void> _checkPermission() async {
    final core = CompanionScope.of(context);
    bool ok;
    try {
      ok = await core.phoneCalendar.calendar.permitted();
    } on Object {
      ok = false;
    }
    if (mounted) setState(() => _permitted = ok);
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      appBar: companionAppBar(context, title: const Text('Calendar')),
      body: ListenableBuilder(
        listenable: core.calendar,
        builder: (context, _) {
          final all = core.calendar.calendars;
          if (all.isEmpty) {
            return const Center(
              child: Padding(
                padding: EdgeInsets.all(24),
                child: Text('No calendars yet. A character shows up here once it sets one up.', textAlign: TextAlign.center),
              ),
            );
          }
          final cal = all.firstWhere((c) => c.ref == _ref, orElse: () => all.first);
          return ListView(
            key: const Key('calendar-list'),
            padding: const EdgeInsets.only(bottom: 32),
            children: [
              if (all.length > 1)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                  child: DropdownButton<String>(
                    key: const Key('calendar-character'),
                    value: cal.ref,
                    isExpanded: true,
                    items: [for (final c in all) DropdownMenuItem(value: c.ref, child: Text(c.name))],
                    onChanged: (r) => setState(() => _ref = r),
                  ),
                ),
              _NowCard(cal: cal),
              if (cal.shownWeek != null) _WeekGrid(cal: cal, week: cal.shownWeek!),
              _Changes(cal: cal),
              _Events(cal: cal),
              _PhoneCalendarTile(cal: cal, permitted: _permitted, onPermission: (ok) => setState(() => _permitted = ok)),
            ],
          );
        },
      ),
    );
  }
}

class _NowCard extends StatelessWidget {
  const _NowCard({required this.cal});
  final CharacterCalendar cal;

  @override
  Widget build(BuildContext context) {
    final now = cal.shownWeek?.situationAt(DateTime.now());
    final scheme = Theme.of(context).colorScheme;
    final color = _colorOf(now?.color, scheme);
    return Card(
      margin: const EdgeInsets.fromLTRB(16, 12, 16, 4),
      color: now == null ? null : color,
      child: ListTile(
        key: const Key('calendar-now'),
        title: Text(now == null ? 'Nothing planned right now' : now.label, style: TextStyle(color: now == null ? null : _onColor(color))),
        subtitle: Text(
          now?.override != null ? 'One-off change${now!.override!.note == null ? '' : ': ${now.override!.note}'}' : 'Now, for ${cal.name}',
          style: TextStyle(color: now == null ? null : _onColor(color)),
        ),
      ),
    );
  }
}

class _Section extends StatelessWidget {
  const _Section(this.title, {this.trailing});
  final String title;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) => Padding(
        padding: const EdgeInsets.fromLTRB(16, 16, 8, 4),
        child: Row(children: [
          Expanded(child: Text(title, style: Theme.of(context).textTheme.titleMedium)),
          ?trailing,
        ]),
      );
}

/// The regular week as coloured blocks. Press and hold a block to move it, or its bottom edge to
/// change its length; tap it for details.
class _WeekGrid extends StatefulWidget {
  const _WeekGrid({required this.cal, required this.week});
  final CharacterCalendar cal;
  final CalWeek week;

  @override
  State<_WeekGrid> createState() => _WeekGridState();
}

class _WeekGridState extends State<_WeekGrid> {
  WeekBlock? _drag;
  bool _resize = false;
  Offset _delta = Offset.zero;

  (int day, int start, int end) _dragged(WeekBlock b, double colWidth) {
    final minutes = (_delta.dy / _hourHeight * 60).round();
    if (_resize) return (b.day, b.start, b.end + minutes);
    final col = _gridDays.indexOf(b.day) + (_delta.dx / colWidth).round();
    return (_gridDays[col.clamp(0, 6)], b.start + minutes, b.end + minutes);
  }

  Future<void> _finish(WeekBlock b, double colWidth) async {
    final (day, start, _) = _dragged(b, colWidth);
    final edit = _resize ? blockEdit(widget.cal.ref, b, end: b.end + (_delta.dy / _hourHeight * 60).round()) : blockEdit(widget.cal.ref, b, day: day, start: start);
    setState(() {
      _drag = null;
      _delta = Offset.zero;
    });
    if (edit == null) return;
    final core = CompanionScope.of(context);
    final messenger = ScaffoldMessenger.of(context);
    await core.editCalendar(edit);
    messenger.showSnackBar(SnackBar(content: Text('Sent to ${widget.cal.name}. It shows as changed once they take it.')));
  }

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final now = DateTime.now();
    final today = now.weekday % 7;
    final weekStart = weekStartOf(now);
    return Column(children: [
      const _Section('The week'),
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8),
        child: LayoutBuilder(builder: (context, box) {
          final colWidth = (box.maxWidth - _gutter) / 7;
          return Column(children: [
            Row(children: [
              const SizedBox(width: _gutter),
              for (final d in _gridDays)
                Container(
                  width: colWidth,
                  alignment: Alignment.center,
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  decoration: d == today ? BoxDecoration(color: scheme.primaryContainer, borderRadius: BorderRadius.circular(6)) : null,
                  child: Text(_dayShort[d], style: TextStyle(fontWeight: d == today ? FontWeight.bold : FontWeight.normal)),
                ),
            ]),
            SizedBox(
              height: _hourHeight * 24,
              child: Stack(children: [
                for (var h = 0; h <= 24; h += 3)
                  Positioned(
                    top: h * _hourHeight - (h == 24 ? 12 : 0),
                    left: 0,
                    width: _gutter,
                    child: Text(h.toString().padLeft(2, '0'), style: Theme.of(context).textTheme.labelSmall),
                  ),
                Positioned(
                  left: _gutter + _gridDays.indexOf(today) * colWidth,
                  top: 0,
                  width: colWidth,
                  height: _hourHeight * 24,
                  child: ColoredBox(color: scheme.primaryContainer.withValues(alpha: 0.35)),
                ),
                for (final b in widget.week.blocks) _block(b, colWidth, scheme, today),
                for (final o in widget.week.overridesIn(weekStart)) ..._override(o, weekStart, colWidth, scheme),
                Positioned(
                  left: _gutter + _gridDays.indexOf(today) * colWidth,
                  width: colWidth,
                  top: (now.hour * 60 + now.minute) / 60 * _hourHeight,
                  child: Container(height: 2, color: scheme.error),
                ),
              ]),
            ),
          ]);
        }),
      ),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 0),
        child: Text('Press and hold a block to move it, or its bottom edge to change its length.', style: Theme.of(context).textTheme.bodySmall),
      ),
    ]);
  }

  Widget _block(WeekBlock b, double colWidth, ColorScheme scheme, int today) {
    final dragging = identical(_drag, b);
    final (day, start, end) = dragging ? _dragged(b, colWidth) : (b.day, b.start, b.end);
    final s = start.clamp(0, minutesPerDay - 15);
    final e = end.clamp(s + 15, minutesPerDay);
    final color = _colorOf(b.color ?? widget.week.colorOf(b.situation), scheme);
    final pending = widget.cal.pending.any((p) => p.id == b.id);
    void startDrag(bool resize) => setState(() {
          _drag = b;
          _resize = resize;
          _delta = Offset.zero;
        });
    void move(LongPressMoveUpdateDetails d) => setState(() => _delta = d.offsetFromOrigin);
    return Positioned(
      key: ValueKey('block-${b.id}'),
      left: _gutter + _gridDays.indexOf(day) * colWidth + 1,
      width: colWidth - 2,
      top: s / 60 * _hourHeight,
      height: (e - s) / 60 * _hourHeight,
      child: Opacity(
        opacity: dragging ? 0.75 : 1,
        child: GestureDetector(
          onTap: () => _showBlock(b),
          onLongPressStart: (_) => startDrag(false),
          onLongPressMoveUpdate: move,
          onLongPressEnd: (_) => _finish(b, colWidth),
          child: Container(
            decoration: BoxDecoration(
              color: color,
              borderRadius: BorderRadius.circular(4),
              border: pending || b.day == today ? Border.all(color: pending ? scheme.tertiary : scheme.primary, width: 2) : null,
            ),
            padding: const EdgeInsets.all(2),
            child: Stack(children: [
              Text(b.label, maxLines: 2, overflow: TextOverflow.clip, style: TextStyle(fontSize: 9, color: _onColor(color))),
              Positioned(
                left: 0,
                right: 0,
                bottom: 0,
                height: 10,
                child: GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onLongPressStart: (_) => startDrag(true),
                  onLongPressMoveUpdate: move,
                  onLongPressEnd: (_) => _finish(b, colWidth),
                ),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  /// An override, cut into one box per day it touches this week.
  List<Widget> _override(WeekOverride o, DateTime weekStart, double colWidth, ColorScheme scheme) {
    final out = <Widget>[];
    final color = _colorOf(o.color ?? widget.week.colorOf(o.situation), scheme);
    for (var i = 0; i < 7; i++) {
      final dayStart = DateTime(weekStart.year, weekStart.month, weekStart.day + i);
      final dayEnd = DateTime(weekStart.year, weekStart.month, weekStart.day + i + 1);
      final from = o.from.toLocal().isAfter(dayStart) ? o.from.toLocal() : dayStart;
      final until = o.until.toLocal().isBefore(dayEnd) ? o.until.toLocal() : dayEnd;
      if (!until.isAfter(from)) continue;
      final top = from.difference(dayStart).inMinutes / 60 * _hourHeight;
      final height = until.difference(from).inMinutes / 60 * _hourHeight;
      out.add(Positioned(
        key: ValueKey('override-${o.id}-$i'),
        left: _gutter + _gridDays.indexOf(dayStart.weekday % 7) * colWidth + colWidth * 0.35,
        width: colWidth * 0.65 - 1,
        top: top,
        height: height,
        child: IgnorePointer(
          child: Container(
            decoration: BoxDecoration(
              color: color.withValues(alpha: 0.85),
              borderRadius: BorderRadius.circular(4),
              border: Border.all(color: o.pending ? scheme.tertiary : scheme.onSurface, width: o.pending ? 2 : 1),
            ),
          ),
        ),
      ));
    }
    return out;
  }

  Future<void> _showBlock(WeekBlock b) async {
    final core = CompanionScope.of(context);
    final messenger = ScaffoldMessenger.of(context);
    final remove = await showModalBottomSheet<bool>(
      context: context,
      builder: (c) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, children: [
          ListTile(title: Text(b.label), subtitle: Text('${_dayShort[b.day]} ${formatHhmm(b.start)}–${formatHhmm(b.end)}')),
          ListTile(
            key: const Key('block-remove'),
            leading: const Icon(Icons.delete_outline),
            title: const Text('Remove this block'),
            onTap: () => Navigator.pop(c, true),
          ),
        ]),
      ),
    );
    if (remove != true) return;
    await core.editCalendar(blockRemoveEdit(widget.cal.ref, b));
    messenger.showSnackBar(SnackBar(content: Text('Sent to ${widget.cal.name}.')));
  }
}

String _when(BuildContext context, DateTime from, DateTime until, {bool allDay = false}) {
  final l = MaterialLocalizations.of(context);
  final day = l.formatMediumDate(from);
  if (allDay) {
    final last = until.subtract(const Duration(days: 1));
    return last.isAfter(from) ? '$day – ${l.formatMediumDate(last)}' : day;
  }
  final t1 = l.formatTimeOfDay(TimeOfDay.fromDateTime(from), alwaysUse24HourFormat: true);
  final t2 = l.formatTimeOfDay(TimeOfDay.fromDateTime(until), alwaysUse24HourFormat: true);
  final sameDay = from.year == until.year && from.month == until.month && from.day == until.day;
  return sameDay ? '$day, $t1–$t2' : '$day, $t1 – ${l.formatMediumDate(until)}, $t2';
}

/// One-off changes: the ones still to come, with remove, and "Add a one-off change".
class _Changes extends StatelessWidget {
  const _Changes({required this.cal});
  final CharacterCalendar cal;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final week = cal.shownWeek ?? const CalWeek();
    final now = DateTime.now();
    final list = [for (final o in week.overrides) if (o.until.isAfter(now)) o]..sort((a, b) => a.from.compareTo(b.from));
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      _Section('One-off changes',
          trailing: TextButton.icon(
            key: const Key('override-add'),
            onPressed: () => _addOverride(context, core, cal),
            icon: const Icon(Icons.add),
            label: const Text('Add'),
          )),
      if (list.isEmpty) const ListTile(dense: true, title: Text('None coming up.')),
      for (final o in list)
        ListTile(
          key: ValueKey('override-row-${o.id}'),
          leading: CircleAvatar(radius: 8, backgroundColor: _colorOf(o.color ?? week.colorOf(o.situation), Theme.of(context).colorScheme)),
          title: Text(o.note ?? o.label ?? week.labelOf(o.situation)),
          subtitle: Text('${_when(context, o.from.toLocal(), o.until.toLocal())}${o.pending ? ' · waiting for ${cal.name}' : ''}'),
          trailing: o.pending && o.id.startsWith('pending-')
              ? null
              : IconButton(
                  tooltip: 'Remove',
                  icon: const Icon(Icons.close),
                  onPressed: () => core.editCalendar(overrideRemoveEdit(cal.ref, o.id)),
                ),
        ),
    ]);
  }
}

Future<void> _addOverride(BuildContext context, Companion core, CharacterCalendar cal) async {
  final week = cal.shownWeek ?? const CalWeek();
  final situations = week.situations;
  final now = DateTime.now();
  var from = const TimeOfDay(hour: 18, minute: 0);
  var until = const TimeOfDay(hour: 23, minute: 0);
  // Tonight by default; once tonight's evening is over, tomorrow's (a change already past is not shown).
  var date = DateTime(now.year, now.month, now.day);
  if (!DateTime(date.year, date.month, date.day, until.hour, until.minute).isAfter(now)) date = DateTime(now.year, now.month, now.day + 1);
  String? situation = situations.isEmpty ? null : situations.first.id;
  final note = TextEditingController();
  final situationText = TextEditingController();
  final l = MaterialLocalizations.of(context);
  final messenger = ScaffoldMessenger.of(context);

  final ok = await showDialog<bool>(
    context: context,
    builder: (c) => StatefulBuilder(
      builder: (c, setState) => AlertDialog(
        title: const Text('A one-off change'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (situations.isNotEmpty)
              DropdownButton<String>(
                key: const Key('override-situation'),
                value: situation,
                isExpanded: true,
                items: [for (final s in situations) DropdownMenuItem(value: s.id, child: Text(s.label))],
                onChanged: (v) => setState(() => situation = v),
              )
            else
              TextField(controller: situationText, enableIMEPersonalizedLearning: !core.settings.privateKeyboard, decoration: const InputDecoration(labelText: 'Situation')),
            TextField(
              key: const Key('override-note'),
              controller: note,
              enableIMEPersonalizedLearning: !core.settings.privateKeyboard,
              maxLength: 200,
              decoration: const InputDecoration(labelText: 'Note', hintText: "Someone's home tonight"),
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Day'),
              trailing: Text(l.formatMediumDate(date)),
              onTap: () async {
                final d = await showDatePicker(context: c, initialDate: date, firstDate: date.subtract(const Duration(days: 1)), lastDate: date.add(const Duration(days: 365)));
                if (d != null) setState(() => date = d);
              },
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('From'),
              trailing: Text(l.formatTimeOfDay(from, alwaysUse24HourFormat: true)),
              onTap: () async {
                final t = await showTimePicker(context: c, initialTime: from);
                if (t != null) setState(() => from = t);
              },
            ),
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: const Text('Until'),
              subtitle: until.hour * 60 + until.minute <= from.hour * 60 + from.minute ? const Text('The next day') : null,
              trailing: Text(l.formatTimeOfDay(until, alwaysUse24HourFormat: true)),
              onTap: () async {
                final t = await showTimePicker(context: c, initialTime: until);
                if (t != null) setState(() => until = t);
              },
            ),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
          FilledButton(key: const Key('override-send'), onPressed: () => Navigator.pop(c, true), child: const Text('Send')),
        ],
      ),
    ),
  );
  if (ok != true) return;
  final s = situation ?? situationText.text.trim();
  if (s.isEmpty) return;
  final start = DateTime(date.year, date.month, date.day, from.hour, from.minute);
  var end = DateTime(date.year, date.month, date.day, until.hour, until.minute);
  if (!end.isAfter(start)) end = end.add(const Duration(days: 1));
  await core.editCalendar(overrideAddEdit(cal.ref, from: start, until: end, situation: s.length > 64 ? s.substring(0, 64) : s, note: note.text));
  messenger.showSnackBar(SnackBar(content: Text('Sent to ${cal.name}.')));
}

/// The character's own events: tap one to see it and answer it.
class _Events extends StatelessWidget {
  const _Events({required this.cal});
  final CharacterCalendar cal;

  @override
  Widget build(BuildContext context) {
    final now = DateTime.now();
    final upcoming = [for (final e in cal.events) if (e.endsAt.isAfter(now)) e];
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const _Section('Plans'),
      if (upcoming.isEmpty) const ListTile(dense: true, title: Text('Nothing planned.')),
      for (final e in upcoming)
        ListTile(
          key: ValueKey('event-${e.id}'),
          leading: Icon(e.answers.isEmpty ? Icons.event_outlined : Icons.touch_app_outlined),
          title: Text(e.title),
          subtitle: Text(_when(context, e.startsAt, e.endsAt, allDay: e.allDay)),
          trailing: e.device ? const Icon(Icons.phone_android, size: 18) : null,
          onTap: () => _showEvent(context, e),
        ),
    ]);
  }

  Future<void> _showEvent(BuildContext context, CalEvent e) async {
    final core = CompanionScope.of(context);
    final messenger = ScaffoldMessenger.of(context);
    final answer = await showModalBottomSheet<CalAnswer>(
      context: context,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(e.title, style: Theme.of(c).textTheme.titleLarge),
            const SizedBox(height: 4),
            Text(_when(c, e.startsAt, e.endsAt, allDay: e.allDay)),
            if (e.discreetTitle != null) Text('In the phone calendar: ${e.discreetTitle}', style: Theme.of(c).textTheme.bodySmall),
            if (e.description != null) Padding(padding: const EdgeInsets.only(top: 12), child: Text(e.description!)),
            if (e.answers.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(top: 16),
                child: Wrap(spacing: 8, runSpacing: 8, children: [
                  for (final a in e.answers)
                    FilledButton.tonal(key: ValueKey('answer-${a.id}'), onPressed: () => Navigator.pop(c, a), child: Text(a.label)),
                ]),
              ),
          ]),
        ),
      ),
    );
    if (answer == null) return;
    await core.sendEvent(answerEvent(cal.ref, e, answer));
    messenger.showSnackBar(SnackBar(content: Text(core.online ? '"${answer.label}" sent.' : '"${answer.label}" queued. It goes out when the desktop is reachable.')));
  }
}

class _PhoneCalendarTile extends StatelessWidget {
  const _PhoneCalendarTile({required this.cal, required this.permitted, required this.onPermission});
  final CharacterCalendar cal;
  final bool? permitted;
  final void Function(bool ok) onPermission;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final marked = cal.events.any((e) => e.device);
    final waiting = permitted == false && (cal.mode == PhoneCalendarMode.all || (cal.mode == PhoneCalendarMode.marked && marked));
    Future<void> choose(PhoneCalendarMode m) async {
      final messenger = ScaffoldMessenger.of(context);
      final ok = await core.setPhoneCalendarMode(cal.ref, m);
      if (m != PhoneCalendarMode.off) onPermission(ok);
      if (!ok) messenger.showSnackBar(const SnackBar(content: Text('Calendar access was not allowed.')));
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const _Section("In the phone's calendar"),
      ListTile(
        title: Text('A separate calendar named ${cal.name}'),
        subtitle: const Text('Discreet titles are used there when the character set them.'),
        trailing: DropdownButton<PhoneCalendarMode>(
          key: const Key('phone-calendar-mode'),
          value: cal.mode,
          items: const [
            DropdownMenuItem(value: PhoneCalendarMode.off, child: Text('Off')),
            DropdownMenuItem(value: PhoneCalendarMode.marked, child: Text('Chosen events')),
            DropdownMenuItem(value: PhoneCalendarMode.all, child: Text('All events')),
          ],
          onChanged: (m) => m == null ? null : choose(m),
        ),
      ),
      if (waiting)
        ListTile(
          key: const Key('phone-calendar-allow'),
          leading: const Icon(Icons.info_outline),
          title: Text('${cal.name} wants to add events to your calendar.'),
          trailing: TextButton(onPressed: () => choose(cal.mode), child: const Text('Allow')),
        ),
    ]);
  }
}
