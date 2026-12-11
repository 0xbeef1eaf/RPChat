import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CharacterCalendarEvent, CharacterCalendarEventInput } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { useAppState } from '../../store/store';

/** A character's calendar events, kept fresh by `calendar:changed`. */
export function useCharacterCalendar(characterRef: string): {
  events: CharacterCalendarEvent[] | null;
  error: string | null;
  reload: () => Promise<void>;
  setEvents: (events: CharacterCalendarEvent[]) => void;
} {
  const [events, setEvents] = useState<CharacterCalendarEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setEvents(await api().calendar.list(characterRef));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [characterRef]);
  useEffect(() => {
    void reload();
    return api().calendar.onChanged((ref) => {
      if (ref === characterRef) void reload();
    });
  }, [characterRef, reload]);
  return { events, error, reload, setEvents };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toYmd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function toHm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Local YYYY-MM-DD keys an event falls on (supports all-day multi-day and timed spans). */
function eventDays(ev: CharacterCalendarEvent): string[] {
  if (ev.allDay) {
    const start = ev.start;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start);
    if (!m) return [start];
    const startDate = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    let endDate = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + 1);
    if (ev.end) {
      const em = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ev.end);
      if (em) endDate = new Date(Number(em[1]), Number(em[2]) - 1, Number(em[3]));
    }
    const days: string[] = [];
    const cur = new Date(startDate);
    for (let i = 0; i < 62 && cur < endDate; i++) {
      days.push(toYmd(cur));
      cur.setDate(cur.getDate() + 1);
    }
    return days.length ? days : [start];
  }
  const s = new Date(ev.start);
  if (!Number.isFinite(s.getTime())) return [];
  const startDay = new Date(s.getFullYear(), s.getMonth(), s.getDate());
  const e = ev.end ? new Date(ev.end) : s;
  const endTs = Number.isFinite(e.getTime()) && e > s ? e.getTime() - 1 : s.getTime();
  const last = new Date(endTs);
  const endDay = new Date(last.getFullYear(), last.getMonth(), last.getDate());
  const days: string[] = [];
  const cur = new Date(startDay);
  for (let i = 0; i < 62 && cur <= endDay; i++) {
    days.push(toYmd(cur));
    cur.setDate(cur.getDate() + 1);
  }
  return days;
}

function formatEventTime(ev: CharacterCalendarEvent): string {
  if (ev.allDay) return 'All day';
  const s = new Date(ev.start);
  if (!Number.isFinite(s.getTime())) return ev.start;
  const startStr = s.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (!ev.end) return startStr;
  const e = new Date(ev.end);
  if (!Number.isFinite(e.getTime())) return startStr;
  const sameDay = toYmd(s) === toYmd(e);
  const endStr = sameDay
    ? e.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : e.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `${startStr} – ${endStr}`;
}

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

interface DraftEvent {
  id?: string;
  title: string;
  date: string;
  allDay: boolean;
  startTime: string;
  endTime: string;
  description: string;
}

function emptyDraft(date: string): DraftEvent {
  return { title: '', date, allDay: false, startTime: '09:00', endTime: '10:00', description: '' };
}

function draftFromEvent(ev: CharacterCalendarEvent): DraftEvent {
  if (ev.allDay) {
    return {
      id: ev.id,
      title: ev.title,
      date: ev.start,
      allDay: true,
      startTime: '09:00',
      endTime: '10:00',
      description: ev.description ?? '',
    };
  }
  const s = new Date(ev.start);
  const e = ev.end ? new Date(ev.end) : null;
  return {
    id: ev.id,
    title: ev.title,
    date: Number.isFinite(s.getTime()) ? toYmd(s) : toYmd(new Date()),
    allDay: false,
    startTime: Number.isFinite(s.getTime()) ? toHm(s) : '09:00',
    endTime: e && Number.isFinite(e.getTime()) ? toHm(e) : '',
    description: ev.description ?? '',
  };
}

interface CalendarPanelProps {
  characterRef: string;
  characterName: string;
  onClose: () => void;
}

/** Month calendar inside a character's conversation: view, add, edit, delete, and answer dated & timed events. */
export function CalendarPanel({ characterRef, characterName, onClose }: CalendarPanelProps) {
  const { events, error, setEvents } = useCharacterCalendar(characterRef);
  // The policy (`app.allowDeleteCalendarEvents`) can keep the characters' events from being deleted.
  const canDelete = useAppState((s) => s.restrictions.allowDeleteCalendarEvents);
  const today = useMemo(() => new Date(), []);
  const todayYmd = useMemo(() => toYmd(today), [today]);
  const [viewYear, setViewYear] = useState(today.getFullYear());
  const [viewMonth, setViewMonth] = useState(today.getMonth());
  const [selectedYmd, setSelectedYmd] = useState(todayYmd);
  const [draft, setDraft] = useState<DraftEvent | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [answered, setAnswered] = useState<Record<string, string>>({});

  const byDay = useMemo(() => {
    const map = new Map<string, CharacterCalendarEvent[]>();
    for (const ev of events ?? []) {
      for (const day of eventDays(ev)) {
        const list = map.get(day);
        if (list) list.push(ev);
        else map.set(day, [ev]);
      }
    }
    return map;
  }, [events]);

  const monthCells = useMemo(() => {
    const first = new Date(viewYear, viewMonth, 1);
    const offset = (first.getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const cells: Array<{ ymd: string; day: number; inMonth: boolean }> = [];
    for (let i = -offset; i < daysInMonth + ((7 - ((offset + daysInMonth) % 7)) % 7); i++) {
      const d = new Date(viewYear, viewMonth, 1 + i);
      cells.push({ ymd: toYmd(d), day: d.getDate(), inMonth: d.getMonth() === viewMonth });
    }
    return cells;
  }, [viewYear, viewMonth]);

  const monthLabel = useMemo(
    () => new Date(viewYear, viewMonth, 1).toLocaleDateString([], { month: 'long', year: 'numeric' }),
    [viewYear, viewMonth],
  );

  const selectedLabel = useMemo(() => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(selectedYmd);
    if (!m) return selectedYmd;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString([], {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
    });
  }, [selectedYmd]);

  const dayEvents = byDay.get(selectedYmd) ?? [];

  const shiftMonth = (delta: number) => {
    const d = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(d.getFullYear());
    setViewMonth(d.getMonth());
  };

  const goToday = () => {
    const now = new Date();
    setViewYear(now.getFullYear());
    setViewMonth(now.getMonth());
    setSelectedYmd(toYmd(now));
  };

  const saveDraft = async () => {
    if (!draft) return;
    const title = draft.title.trim();
    if (!title) {
      setActionError('Please enter a title for the event.');
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) {
      setActionError('Please choose a valid date.');
      return;
    }
    let input: CharacterCalendarEventInput;
    if (draft.allDay) {
      input = {
        title,
        start: draft.date,
        end: null,
        allDay: true,
        description: draft.description.trim() || null,
      };
    } else {
      const [y, mo, da] = draft.date.split('-').map(Number);
      const [sh, sm] = (draft.startTime || '09:00').split(':').map(Number);
      const startDate = new Date(y!, mo! - 1, da!, sh ?? 9, sm ?? 0, 0, 0);
      if (!Number.isFinite(startDate.getTime())) {
        setActionError('Please enter a valid start time.');
        return;
      }
      let endIso: string | null = null;
      if (draft.endTime.trim()) {
        const [eh, em] = draft.endTime.split(':').map(Number);
        const endDate = new Date(y!, mo! - 1, da!, eh ?? 10, em ?? 0, 0, 0);
        if (!Number.isFinite(endDate.getTime()) || endDate <= startDate) {
          setActionError('End time must be after start time.');
          return;
        }
        endIso = endDate.toISOString();
      }
      input = {
        title,
        start: startDate.toISOString(),
        end: endIso,
        allDay: false,
        description: draft.description.trim() || null,
      };
    }
    setBusy(true);
    setActionError(null);
    try {
      const next = draft.id
        ? await api().calendar.update(characterRef, draft.id, input)
        : await api().calendar.create(characterRef, input);
      setEvents(next);
      setSelectedYmd(draft.date);
      const [y, mo] = draft.date.split('-').map(Number);
      setViewYear(y!);
      setViewMonth(mo! - 1);
      setDraft(null);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const removeEvent = async (id: string) => {
    setBusy(true);
    setActionError(null);
    try {
      setEvents(await api().calendar.remove(characterRef, id));
      if (draft?.id === id) setDraft(null);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const answerEvent = async (eventId: string, answerId: string) => {
    setBusy(true);
    setActionError(null);
    try {
      await api().calendar.answer(characterRef, eventId, answerId);
      setAnswered((prev) => ({ ...prev, [eventId]: answerId }));
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="session-panel">
      <div className="session-panel-inner">
        <div className="row">
          <h3 className="grow">{characterName}’s calendar</h3>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={busy}
            onClick={() => {
              setActionError(null);
              setDraft(emptyDraft(selectedYmd));
            }}
          >
            + Add event
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        {error ? <div className="callout callout-danger small">{error}</div> : null}
        {actionError ? <div className="callout callout-warning small">{actionError}</div> : null}

        <div className="calendar-layout">
          <div className="calendar-month">
            <div className="row" style={{ marginBottom: 8 }}>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => shiftMonth(-1)} aria-label="Previous month">
                ‹
              </button>
              <strong className="grow" style={{ textAlign: 'center', fontSize: 13 }}>
                {monthLabel}
              </strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={goToday}>
                Today
              </button>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => shiftMonth(1)} aria-label="Next month">
                ›
              </button>
            </div>
            <div className="calendar-grid">
              {WEEKDAYS.map((w) => (
                <div key={w} className="calendar-weekday">
                  {w}
                </div>
              ))}
              {monthCells.map((cell) => {
                const count = byDay.get(cell.ymd)?.length ?? 0;
                const isSelected = cell.ymd === selectedYmd;
                const isToday = cell.ymd === todayYmd;
                return (
                  <button
                    key={cell.ymd}
                    type="button"
                    className={`calendar-day${cell.inMonth ? '' : ' outside'}${isToday ? ' today' : ''}${isSelected ? ' selected' : ''}`}
                    onClick={() => {
                      setSelectedYmd(cell.ymd);
                      if (!cell.inMonth) {
                        const [y, mo] = cell.ymd.split('-').map(Number);
                        setViewYear(y!);
                        setViewMonth(mo! - 1);
                      }
                    }}
                  >
                    <span>{cell.day}</span>
                    {count > 0 ? <span className="calendar-dot" aria-label={`${count} event${count === 1 ? '' : 's'}`} /> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="calendar-agenda grow">
            <div className="row" style={{ marginBottom: 8 }}>
              <strong style={{ fontSize: 13 }} className="grow">
                {selectedLabel}
              </strong>
              <span className="muted small">
                {dayEvents.length === 0 ? 'No events' : `${dayEvents.length} event${dayEvents.length === 1 ? '' : 's'}`}
              </span>
            </div>

            {draft ? (
              <div className="calendar-form stack" style={{ gap: 8, marginBottom: 10 }}>
                <div className="row">
                  <strong style={{ fontSize: 12 }} className="grow">
                    {draft.id ? 'Edit event' : 'New event'}
                  </strong>
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDraft(null)}>
                    Cancel
                  </button>
                </div>
                <input
                  type="text"
                  placeholder="Event title"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                  autoFocus
                />
                <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <label className="small">
                    Date{' '}
                    <input type="date" value={draft.date} onChange={(e) => setDraft({ ...draft, date: e.target.value })} />
                  </label>
                  <label className="small row" style={{ gap: 4 }}>
                    <input
                      type="checkbox"
                      checked={draft.allDay}
                      onChange={(e) => setDraft({ ...draft, allDay: e.target.checked })}
                    />
                    All day
                  </label>
                </div>
                {!draft.allDay ? (
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <label className="small">
                      Start{' '}
                      <input type="time" value={draft.startTime} onChange={(e) => setDraft({ ...draft, startTime: e.target.value })} />
                    </label>
                    <label className="small">
                      End{' '}
                      <input type="time" value={draft.endTime} onChange={(e) => setDraft({ ...draft, endTime: e.target.value })} />
                    </label>
                  </div>
                ) : null}
                <textarea
                  rows={2}
                  placeholder="Notes (optional)"
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void saveDraft()}>
                    {draft.id ? 'Save changes' : 'Create event'}
                  </button>
                </div>
              </div>
            ) : null}

            {events === null ? (
              <div className="row muted small">
                <span className="spinner" /> Loading…
              </div>
            ) : dayEvents.length === 0 ? (
              <p className="muted small">No events on this day. Use “+ Add event” to schedule something.</p>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {dayEvents.map((ev) => (
                  <div key={ev.id} className="cap-row" style={{ alignItems: 'flex-start' }}>
                    <div className="item-text grow">
                      <span className="item-title">
                        {ev.title}
                        <span className="badge" style={{ marginLeft: 6 }}>
                          {formatEventTime(ev)}
                        </span>
                      </span>
                      {ev.description ? (
                        <span className="item-sub" style={{ whiteSpace: 'pre-wrap' }}>
                          {ev.description}
                        </span>
                      ) : null}
                      {ev.answers?.length ? (
                        <div className="row" style={{ gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                          {ev.answers.map((a) => (
                            <button
                              key={a.id}
                              type="button"
                              className={`btn btn-sm${answered[ev.id] === a.id ? ' btn-primary' : ''}`}
                              disabled={busy}
                              onClick={() => void answerEvent(ev.id, a.id)}
                            >
                              {a.label}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        setActionError(null);
                        setDraft(draftFromEvent(ev));
                      }}
                    >
                      Edit
                    </button>
                    {canDelete ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => void removeEvent(ev.id)}
                        title="Delete event"
                      >
                        ✕
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
