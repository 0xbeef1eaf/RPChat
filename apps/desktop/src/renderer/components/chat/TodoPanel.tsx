import { useCallback, useEffect, useState } from 'react';
import type { TodoItem, TodoList, TodoUserAction } from '@rp/shared';
import { todoActive } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { formatRelative } from '../../lib/format';
import { useAppState } from '../../store/store';

/** A character's to-do list (`sdk.todo`), kept fresh by `todo:changed`. */
export function useTodoList(characterRef: string): { list: TodoList | null; error: string | null; reload: () => Promise<void>; setList: (l: TodoList) => void } {
  const [list, setList] = useState<TodoList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setList(await api().todo.list(characterRef));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [characterRef]);
  useEffect(() => {
    void reload();
    return api().todo.onChanged((ref) => {
      if (ref === characterRef) void reload();
    });
  }, [characterRef, reload]);
  return { list, error, reload, setList };
}

/** "due in 2 hours", "snoozed until 14:30", "overdue". */
function dueText(item: TodoItem, now: number): string | null {
  if (item.snoozedUntil && Date.parse(item.snoozedUntil) > now) {
    return `snoozed until ${new Date(item.snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }
  if (!item.due) return null;
  const due = Date.parse(item.due);
  const when = new Date(item.due).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return due < now ? `overdue (was ${when})` : `due ${when}`;
}

function stepText(s: NonNullable<TodoItem['steps']>[number]): string {
  const sets = s.sets && s.reps ? ` ${s.sets}×${s.reps}` : s.sets ? ` ${s.sets} sets` : s.reps ? ` ×${s.reps}` : '';
  return `${s.title}${sets}${s.restSec ? `, ${s.restSec} s rest` : ''}`;
}

/** A proof item's badge: what its check wants, or just that there is one. */
function proofBadge(item: TodoItem): string | null {
  if (!item.proof) return null;
  return item.proof.label ? `proof: ${item.proof.label}` : 'proof';
}

interface TodoPanelProps {
  characterRef: string;
  characterName: string;
  onClose: () => void;
}

/** The character's to-do list under its chat: tick, snooze within the limits, "can't do it", delete unlocked items. */
export function TodoPanel({ characterRef, characterName, onClose }: TodoPanelProps) {
  const { list, error, setList } = useTodoList(characterRef);
  // The policy (`app.allowRemoveTodos`) can leave "done" as the only way to close an item.
  const canRemove = useAppState((s) => s.restrictions.allowRemoveTodos);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const now = Date.now();

  const act = async (item: TodoItem, action: TodoUserAction) => {
    setBusy(item.id);
    setActionError(null);
    try {
      setList(await api().todo.act(characterRef, item.id, action));
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const toggleOpen = (item: TodoItem) => {
    const next = opened === item.id ? null : item.id;
    setOpened(next);
    // Opening the details tells the character (todo-opened); closing them does not.
    if (next) void api().todo.act(characterRef, item.id, 'open').catch(() => undefined);
  };

  const remove = async (item: TodoItem) => {
    setBusy(item.id);
    setActionError(null);
    try {
      setList(await api().todo.remove(characterRef, item.id));
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const open = list?.items.filter(todoActive) ?? [];
  const closed = list?.items.filter((i) => !todoActive(i)) ?? [];

  return (
    <div className="session-panel">
      <div className="session-panel-inner">
        <div className="row">
          <h3 className="grow">{characterName}’s to-do list</h3>
          {closed.length > 0 ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setShowClosed((v) => !v)}>
              {showClosed ? 'Hide done' : `Show done (${closed.length})`}
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        {error ? <div className="callout callout-danger small">{error}</div> : null}
        {actionError ? <div className="callout callout-warning small">{actionError}</div> : null}
        {list === null ? (
          <div className="row muted small">
            <span className="spinner" /> Loading…
          </div>
        ) : open.length === 0 ? (
          <p className="muted small">Nothing to do right now.</p>
        ) : (
          <div className="stack" style={{ gap: 6 }}>
            {open.map((item) => {
              const due = dueText(item, now);
              const snoozesLeft = item.snooze ? item.snooze.maxTimes - item.snoozedTimes : 0;
              const proof = proofBadge(item);
              const checking = item.status === 'checking';
              return (
                <div key={item.id} className="cap-row" style={{ alignItems: 'flex-start' }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy !== null || checking}
                    onClick={() => void act(item, 'done')}
                    title={checking ? 'Checking…' : item.proof ? `Done: ${characterName} checks it first` : 'Done'}
                    aria-label={item.progress && item.progress.done + 1 < item.progress.of ? `Count one: ${item.title}` : `Done: ${item.title}`}
                  >
                    {checking ? <span className="spinner" /> : '✓'}
                  </button>
                  <div className="item-text grow">
                    <button type="button" className="item-title todo-title" onClick={() => toggleOpen(item)} aria-expanded={opened === item.id}>
                      {item.title}
                      {item.progress ? <span className="todo-progress muted">{` ${item.progress.done} / ${item.progress.of}`}</span> : null}
                      {item.locked ? <span className="badge" style={{ marginLeft: 6 }} title="You can't delete this one">locked</span> : null}
                      {proof ? <span className="badge" style={{ marginLeft: 6 }}>{proof}</span> : null}
                    </button>
                    <span className="item-sub">
                      {[due, item.steps?.length ? `${item.steps.length} step${item.steps.length === 1 ? '' : 's'}` : null, item.discreetTitle ? `on the phone: “${item.discreetTitle}”` : null]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                    {checking ? <span className="item-sub">checking…</span> : null}
                    {!checking && item.checkFailed ? <span className="item-sub todo-check-failed">not yet: {item.checkFailed.why}</span> : null}
                    {opened === item.id ? (
                      <div className="small" style={{ marginTop: 6 }}>
                        {item.notes ? <p style={{ whiteSpace: 'pre-wrap', margin: '0 0 6px' }}>{item.notes}</p> : null}
                        {item.steps?.length ? (
                          <ol style={{ margin: 0, paddingLeft: 18 }}>
                            {item.steps.map((s) => (
                              <li key={s.id}>{stepText(s)}</li>
                            ))}
                          </ol>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  {item.snooze ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null || checking || snoozesLeft <= 0}
                      onClick={() => void act(item, 'snooze')}
                      title={snoozesLeft > 0 ? `${item.snooze.minutes} minutes later (${snoozesLeft} left)` : 'No snoozes left'}
                    >
                      Snooze
                    </button>
                  ) : null}
                  {canRemove ? (
                    <button type="button" className="btn btn-sm" disabled={busy !== null || checking} onClick={() => void act(item, 'decline')}>
                      Can’t do it
                    </button>
                  ) : null}
                  {canRemove && !item.locked ? (
                    <button type="button" className="btn btn-sm btn-ghost" disabled={busy !== null} onClick={() => void remove(item)} title="Delete">
                      ✕
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
        {showClosed && closed.length > 0 ? (
          <div className="stack" style={{ gap: 4 }}>
            {closed.map((item) => (
              <div key={item.id} className="cap-row muted small">
                <span className="grow">
                  {item.status === 'done' ? '✓' : '✗'} {item.title}
                </span>
                <span>
                  {item.status === 'done' ? 'done' : item.status === 'failed' ? 'missed' : 'can’t do'}
                  {item.status === 'failed' ? '' : item.closedBy === 'phone' ? ' on the phone' : item.closedBy === 'character' ? ` by ${characterName}` : ''}
                  {item.closedAt ? ` ${formatRelative(item.closedAt)}` : ''}
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
