import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../calendar/calendar_model.dart';
import '../core/companion.dart';
import 'common.dart';

const _weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const _months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

String _ymd(DateTime d) => '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

String _formatTime(BuildContext context, CalEvent e) {
  if (e.allDay) return 'All day';
  final l = MaterialLocalizations.of(context);
  final s = e.startsAt;
  final startText = l.formatTimeOfDay(TimeOfDay.fromDateTime(s), alwaysUse24HourFormat: true);
  if (e.end == null) return startText;
  final end = e.endsAt;
  final sameDay = s.year == end.year && s.month == end.month && s.day == end.day;
  final endText = l.formatTimeOfDay(TimeOfDay.fromDateTime(end), alwaysUse24HourFormat: true);
  return sameDay ? '$startText – $endText' : '$startText – ${l.formatShortMonthDay(end)} $endText';
}

/// Normal month calendar for a single character (when opened from a conversation with [characterRef])
/// or as an overview across all characters (when opened from the Chats bar).
class CalendarScreen extends StatefulWidget {
  const CalendarScreen({super.key, this.characterRef, this.initialRef});

  /// Scopes the calendar to one character (opened from inside their conversation).
  final String? characterRef;

  /// Initial character filter when opened in global overview mode.
  final String? initialRef;

  @override
  State<CalendarScreen> createState() => _CalendarScreenState();
}

class _CalendarScreenState extends State<CalendarScreen> {
  late DateTime _month;
  late DateTime _selected;
  String? _filterRef;
  bool? _permitted;

  String? get _scopedRef => widget.characterRef ?? _filterRef;

  @override
  void initState() {
    super.initState();
    final now = DateTime.now();
    _selected = DateTime(now.year, now.month, now.day);
    _month = DateTime(now.year, now.month, 1);
    _filterRef = widget.initialRef;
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

  void _shiftMonth(int delta) {
    setState(() {
      _month = DateTime(_month.year, _month.month + delta, 1);
    });
  }

  void _goToday() {
    final now = DateTime.now();
    setState(() {
      _selected = DateTime(now.year, now.month, now.day);
      _month = DateTime(now.year, now.month, 1);
    });
  }

  void _selectDay(DateTime day) {
    setState(() {
      _selected = DateTime(day.year, day.month, day.day);
      _month = DateTime(day.year, day.month, 1);
    });
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([core.calendar, core.chat]),
      builder: (context, _) {
        final fixedRef = widget.characterRef;
        final fixedName = fixedRef == null ? null : (core.chat.character(fixedRef)?.name ?? core.calendar.of(fixedRef)?.name ?? fixedRef);
        final allChars = <({String ref, String name})>[];
        final seen = <String>{};
        for (final c in core.chat.characters) {
          if (seen.add(c.ref)) allChars.add((ref: c.ref, name: c.name));
        }
        for (final cal in core.calendar.calendars) {
          if (seen.add(cal.ref)) allChars.add((ref: cal.ref, name: cal.name));
        }
        allChars.sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));

        if (fixedRef == null && _filterRef != null && !seen.contains(_filterRef)) {
          _filterRef = null;
        }
        final activeRef = _scopedRef;
        final eventDays = core.calendar.eventDaysInMonth(_month.year, _month.month, characterRef: activeRef);
        final dayEvents = core.calendar.eventsOn(_selected, characterRef: activeRef);
        final activeCal = activeRef == null ? null : core.calendar.of(activeRef);
        final canAdd = activeRef != null || allChars.isNotEmpty;

        return Scaffold(
          appBar: companionAppBar(
            context,
            title: Text(fixedName != null ? '$fixedName · Calendar' : 'Calendar'),
          ),
          floatingActionButton: canAdd
              ? FloatingActionButton(
                  key: const Key('calendar-add-event'),
                  tooltip: 'Add event',
                  onPressed: () => _openEventDialog(
                    context,
                    core,
                    initialDate: _selected,
                    targetRef: activeRef,
                    characters: allChars,
                  ),
                  child: const Icon(Icons.add),
                )
              : null,
          body: ListView(
            key: const Key('calendar-list'),
            padding: const EdgeInsets.only(bottom: 88),
            children: [
              if (fixedRef == null && allChars.length > 1)
                Padding(
                  padding: const EdgeInsets.fromLTRB(16, 8, 16, 0),
                  child: DropdownButton<String?>(
                    key: const Key('calendar-character'),
                    value: _filterRef,
                    isExpanded: true,
                    items: [
                      const DropdownMenuItem<String?>(value: null, child: Text('All characters')),
                      for (final c in allChars) DropdownMenuItem<String?>(value: c.ref, child: Text(c.name)),
                    ],
                    onChanged: (r) => setState(() => _filterRef = r),
                  ),
                ),
              _MonthGrid(
                month: _month,
                selected: _selected,
                eventDays: eventDays,
                onPrev: () => _shiftMonth(-1),
                onNext: () => _shiftMonth(1),
                onToday: _goToday,
                onSelect: _selectDay,
              ),
              const Divider(height: 1),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 4),
                child: Row(children: [
                  Expanded(
                    child: Text(
                      MaterialLocalizations.of(context).formatFullDate(_selected),
                      key: const Key('calendar-selected-date'),
                      style: Theme.of(context).textTheme.titleSmall,
                    ),
                  ),
                  Text(
                    dayEvents.isEmpty ? 'No events' : '${dayEvents.length} event${dayEvents.length == 1 ? '' : 's'}',
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                ]),
              ),
              if (dayEvents.isEmpty)
                const Padding(
                  padding: EdgeInsets.fromLTRB(16, 8, 16, 16),
                  child: Text('No events on this day. Tap + to add one.'),
                )
              else
                for (final item in dayEvents)
                  ListTile(
                    key: ValueKey('event-${item.event.id}'),
                    leading: Icon(item.event.answers.isEmpty ? Icons.event_outlined : Icons.touch_app_outlined),
                    title: Text(item.event.title),
                    subtitle: Text([
                      _formatTime(context, item.event),
                      if (activeRef == null) item.name,
                      if (item.event.description != null) item.event.description!,
                    ].join(' · '), maxLines: 2, overflow: TextOverflow.ellipsis),
                    trailing: item.event.device ? const Icon(Icons.phone_android, size: 18) : null,
                    onTap: () => _showEventSheet(context, core, item.ref, item.name, item.event, allChars),
                  ),
              if (activeRef != null)
                _PhoneCalendarTile(
                  ref: activeRef,
                  name: fixedName ?? activeCal?.name ?? core.chat.character(activeRef)?.name ?? activeRef,
                  cal: activeCal,
                  permitted: _permitted,
                  onPermission: (ok) => setState(() => _permitted = ok),
                ),
            ],
          ),
        );
      },
    );
  }

  Future<void> _showEventSheet(
    BuildContext context,
    Companion core,
    String ref,
    String characterName,
    CalEvent e,
    List<({String ref, String name})> characters,
  ) async {
    final messenger = ScaffoldMessenger.of(context);
    final action = await showModalBottomSheet<Object>(
      context: context,
      isScrollControlled: true,
      builder: (c) => SafeArea(
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(children: [
              Expanded(child: Text(e.title, style: Theme.of(c).textTheme.titleLarge)),
              IconButton(
                key: const Key('event-edit'),
                tooltip: 'Edit',
                icon: const Icon(Icons.edit_outlined),
                onPressed: () => Navigator.pop(c, 'edit'),
              ),
              if (core.canDeleteCalendarEvents)
                IconButton(
                  key: const Key('event-delete'),
                  tooltip: 'Delete',
                  icon: const Icon(Icons.delete_outline),
                  onPressed: () => Navigator.pop(c, 'delete'),
                ),
            ]),
            const SizedBox(height: 4),
            Text('${MaterialLocalizations.of(c).formatMediumDate(e.startsAt)} · ${_formatTime(c, e)}'),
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
    if (!context.mounted || action == null) return;
    if (action is CalAnswer) {
      await core.sendEvent(answerEvent(ref, e, action));
      messenger.showSnackBar(SnackBar(content: Text(core.online ? '"${action.label}" sent.' : '"${action.label}" queued. It goes out when the server is reachable.')));
    } else if (action == 'edit') {
      await _openEventDialog(context, core, initialDate: e.startsAt, targetRef: ref, characters: characters, existing: e);
    } else if (action == 'delete' && core.canDeleteCalendarEvents) {
      await core.editCalendar(eventRemoveEdit(ref, e.id));
      messenger.showSnackBar(SnackBar(content: Text('Removed "${e.title}".')));
    }
  }

  Future<void> _openEventDialog(
    BuildContext context,
    Companion core, {
    required DateTime initialDate,
    String? targetRef,
    required List<({String ref, String name})> characters,
    CalEvent? existing,
  }) async {
    var chosenRef = targetRef ?? (characters.isNotEmpty ? characters.first.ref : null);
    if (chosenRef == null) return;
    final titleCtrl = TextEditingController(text: existing?.title ?? '');
    final descCtrl = TextEditingController(text: existing?.description ?? '');
    var date = DateTime(initialDate.year, initialDate.month, initialDate.day);
    var allDay = existing?.allDay ?? false;
    var startTime = existing != null && !existing.allDay ? TimeOfDay.fromDateTime(existing.startsAt) : const TimeOfDay(hour: 9, minute: 0);
    var endTime = existing != null && !existing.allDay && existing.end != null
        ? TimeOfDay.fromDateTime(existing.endsAt)
        : TimeOfDay(hour: (startTime.hour + 1) % 24, minute: startTime.minute);
    var hasEnd = existing == null || existing.end != null;
    final l = MaterialLocalizations.of(context);
    final messenger = ScaffoldMessenger.of(context);

    final ok = await showDialog<bool>(
      context: context,
      builder: (c) => StatefulBuilder(
        builder: (c, setDialogState) => AlertDialog(
          title: Text(existing == null ? 'New event' : 'Edit event'),
          content: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              if (targetRef == null && characters.length > 1)
                DropdownButton<String>(
                  key: const Key('event-character'),
                  value: chosenRef,
                  isExpanded: true,
                  items: [for (final ch in characters) DropdownMenuItem(value: ch.ref, child: Text(ch.name))],
                  onChanged: (v) => setDialogState(() => chosenRef = v ?? chosenRef),
                ),
              TextField(
                key: const Key('event-title'),
                controller: titleCtrl,
                enableIMEPersonalizedLearning: !core.settings.privateKeyboard,
                maxLength: 200,
                decoration: const InputDecoration(labelText: 'Title', hintText: 'Dinner, check-in, appointment…'),
              ),
              ListTile(
                key: const Key('event-date'),
                contentPadding: EdgeInsets.zero,
                title: const Text('Date'),
                trailing: Text(l.formatMediumDate(date)),
                onTap: () async {
                  final picked = await showDatePicker(
                    context: c,
                    initialDate: date,
                    firstDate: DateTime(date.year - 1, 1, 1),
                    lastDate: DateTime(date.year + 5, 12, 31),
                  );
                  if (picked != null) setDialogState(() => date = picked);
                },
              ),
              SwitchListTile(
                key: const Key('event-all-day'),
                contentPadding: EdgeInsets.zero,
                title: const Text('All day'),
                value: allDay,
                onChanged: (v) => setDialogState(() => allDay = v),
              ),
              if (!allDay) ...[
                ListTile(
                  key: const Key('event-start-time'),
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Start time'),
                  trailing: Text(l.formatTimeOfDay(startTime, alwaysUse24HourFormat: true)),
                  onTap: () async {
                    final picked = await showTimePicker(context: c, initialTime: startTime);
                    if (picked != null) {
                      setDialogState(() {
                        startTime = picked;
                        if (endTime.hour * 60 + endTime.minute <= startTime.hour * 60 + startTime.minute) {
                          endTime = TimeOfDay(hour: (startTime.hour + 1).clamp(0, 23), minute: startTime.minute);
                        }
                      });
                    }
                  },
                ),
                ListTile(
                  key: const Key('event-end-time'),
                  contentPadding: EdgeInsets.zero,
                  title: const Text('End time'),
                  trailing: Text(hasEnd ? l.formatTimeOfDay(endTime, alwaysUse24HourFormat: true) : 'None'),
                  onTap: () async {
                    final picked = await showTimePicker(context: c, initialTime: endTime);
                    if (picked != null) {
                      setDialogState(() {
                        hasEnd = true;
                        endTime = picked;
                      });
                    }
                  },
                ),
              ],
              TextField(
                key: const Key('event-description'),
                controller: descCtrl,
                enableIMEPersonalizedLearning: !core.settings.privateKeyboard,
                maxLines: 3,
                maxLength: 500,
                decoration: const InputDecoration(labelText: 'Notes (optional)'),
              ),
            ]),
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
            FilledButton(
              key: const Key('event-save'),
              onPressed: () {
                if (titleCtrl.text.trim().isEmpty) return;
                Navigator.pop(c, true);
              },
              child: const Text('Save'),
            ),
          ],
        ),
      ),
    );
    if (ok != true) return;
    final title = titleCtrl.text.trim();
    if (title.isEmpty) return;
    final ref = chosenRef!;

    String startStr;
    String? endStr;
    if (allDay) {
      startStr = _ymd(date);
    } else {
      final startDt = DateTime(date.year, date.month, date.day, startTime.hour, startTime.minute);
      startStr = startDt.toUtc().toIso8601String();
      if (hasEnd) {
        var endDt = DateTime(date.year, date.month, date.day, endTime.hour, endTime.minute);
        if (!endDt.isAfter(startDt)) endDt = endDt.add(const Duration(days: 1));
        endStr = endDt.toUtc().toIso8601String();
      }
    }

    final edit = existing == null
        ? eventAddEdit(ref, title: title, start: startStr, end: endStr, allDay: allDay, description: descCtrl.text)
        : eventUpdateEdit(ref, existing.id, title: title, start: startStr, end: endStr, allDay: allDay, description: descCtrl.text);
    await core.editCalendar(edit);
    if (mounted) {
      _selectDay(date);
      messenger.showSnackBar(SnackBar(content: Text(existing == null ? 'Added "$title".' : 'Saved "$title".')));
    }
  }
}

class _MonthGrid extends StatelessWidget {
  const _MonthGrid({
    required this.month,
    required this.selected,
    required this.eventDays,
    required this.onPrev,
    required this.onNext,
    required this.onToday,
    required this.onSelect,
  });

  final DateTime month;
  final DateTime selected;
  final Set<DateTime> eventDays;
  final VoidCallback onPrev;
  final VoidCallback onNext;
  final VoidCallback onToday;
  final ValueChanged<DateTime> onSelect;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final first = DateTime(month.year, month.month, 1);
    final offset = first.weekday - 1; // Monday = 0
    final daysInMonth = DateTime(month.year, month.month + 1, 0).day;
    final totalCells = ((offset + daysInMonth + 6) ~/ 7) * 7;

    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 12),
      child: Column(children: [
        Row(children: [
          IconButton(key: const Key('calendar-prev-month'), tooltip: 'Previous month', icon: const Icon(Icons.chevron_left), onPressed: onPrev),
          Expanded(
            child: Text(
              '${_months[month.month - 1]} ${month.year}',
              key: const Key('calendar-month-label'),
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.titleMedium,
            ),
          ),
          TextButton(key: const Key('calendar-today'), onPressed: onToday, child: const Text('Today')),
          IconButton(key: const Key('calendar-next-month'), tooltip: 'Next month', icon: const Icon(Icons.chevron_right), onPressed: onNext),
        ]),
        const SizedBox(height: 4),
        Row(children: [
          for (final w in _weekdays)
            Expanded(
              child: Text(w, textAlign: TextAlign.center, style: Theme.of(context).textTheme.labelSmall?.copyWith(color: scheme.onSurfaceVariant)),
            ),
        ]),
        const SizedBox(height: 4),
        GridView.builder(
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(crossAxisCount: 7, mainAxisExtent: 44),
          itemCount: totalCells,
          itemBuilder: (context, index) {
            final day = DateTime(month.year, month.month, 1 + index - offset);
            final inMonth = day.month == month.month;
            final isToday = day == today;
            final isSelected = day == selected;
            final hasEvents = inMonth && eventDays.contains(day);
            return InkWell(
              key: Key('calendar-day-${_ymd(day)}'),
              borderRadius: BorderRadius.circular(8),
              onTap: () => onSelect(day),
              child: Container(
                margin: const EdgeInsets.all(2),
                decoration: BoxDecoration(
                  color: isSelected ? scheme.primaryContainer : null,
                  border: isToday ? Border.all(color: scheme.primary, width: 1.5) : null,
                  borderRadius: BorderRadius.circular(8),
                ),
                child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
                  Text(
                    '${day.day}',
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: isToday || isSelected ? FontWeight.w600 : FontWeight.normal,
                      color: isSelected
                          ? scheme.onPrimaryContainer
                          : inMonth
                              ? scheme.onSurface
                              : scheme.onSurfaceVariant.withValues(alpha: 0.45),
                    ),
                  ),
                  if (hasEvents)
                    Container(
                      key: Key('calendar-dot-${_ymd(day)}'),
                      width: 5,
                      height: 5,
                      margin: const EdgeInsets.only(top: 2),
                      decoration: BoxDecoration(color: scheme.primary, shape: BoxShape.circle),
                    ),
                ]),
              ),
            );
          },
        ),
      ]),
    );
  }
}

class _PhoneCalendarTile extends StatelessWidget {
  const _PhoneCalendarTile({required this.ref, required this.name, required this.cal, required this.permitted, required this.onPermission});
  final String ref;
  final String name;
  final CharacterCalendar? cal;
  final bool? permitted;
  final void Function(bool ok) onPermission;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final mode = cal?.mode ?? PhoneCalendarMode.marked;
    final marked = cal?.events.any((e) => e.device) ?? false;
    final waiting = permitted == false && (mode == PhoneCalendarMode.all || (mode == PhoneCalendarMode.marked && marked));
    Future<void> choose(PhoneCalendarMode m) async {
      final messenger = ScaffoldMessenger.of(context);
      final ok = await core.setPhoneCalendarMode(ref, m);
      if (m != PhoneCalendarMode.off) onPermission(ok);
      if (!ok) messenger.showSnackBar(const SnackBar(content: Text('Calendar access was not allowed.')));
    }

    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      const Divider(height: 1),
      Padding(
        padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
        child: Text("In the phone's calendar", style: Theme.of(context).textTheme.titleSmall),
      ),
      ListTile(
        title: Text('A separate calendar named $name'),
        subtitle: const Text('Discreet titles are used there when the character set them.'),
        trailing: DropdownButton<PhoneCalendarMode>(
          key: const Key('phone-calendar-mode'),
          value: mode,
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
          title: Text('$name wants to add events to your calendar.'),
          trailing: TextButton(onPressed: () => choose(mode), child: const Text('Allow')),
        ),
    ]);
  }
}
