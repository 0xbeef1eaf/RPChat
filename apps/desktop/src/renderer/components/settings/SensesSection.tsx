import { useCallback, useEffect, useState } from 'react';
import type { AppSettings, OwnCalendarInfo, PresenceSnapshot } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { formatDuration } from '../../lib/format';
import { StringListEditor } from '../common/StringListEditor';
import { ManagedBadge, useManaged } from './Managed';
import { toast } from '../../store/actions';

interface SensesSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
  NumberField: (props: { id: string; label: string; value: number; hint?: string; min?: number; step?: number; path?: string; onCommit: (v: number) => void }) => React.JSX.Element;
}

export function SensesSection({ settings, onPatch, NumberField }: SensesSectionProps) {
  const senses = settings.senses;
  const promptManaged = useManaged('senses.includeInPrompt');
  const calendarsManaged = useManaged('senses.calendarSources');
  const watchManaged = useManaged('senses.watchDirs');
  const patch = (p: Partial<AppSettings['senses']>) => onPatch({ senses: { ...senses, ...p } });

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        What characters with the <code>presence</code> capability can sense: two idle timers (the whole machine, and this app on its
        own), the active window, what is playing, battery and screen lock. Nothing leaves your machine except through the prompt to
        your configured LLM provider.
      </p>
      <LiveSnapshot auto={senses.liveSnapshotAutoRefresh} onAutoChange={(liveSnapshotAutoRefresh) => void patch({ liveSnapshotAutoRefresh })} />
      <div className="field-grid">
        <div className="field">
          <span className="field-label">
            Prompt
            <ManagedBadge show={promptManaged} />
          </span>
          <label className="check">
            <input type="checkbox" checked={senses.includeInPrompt} disabled={promptManaged} onChange={(e) => patch({ includeInPrompt: e.target.checked })} />
            Include a one-line presence summary in every prompt
          </label>
          <span className="field-hint">Only while the presence module is on under Settings → Permissions.</span>
        </div>
        <NumberField id="senses-poll" label="Poll interval (ms)" path="senses.pollMs" value={senses.pollMs} min={1000} step={500} hint="How often the host samples presence while something needs it." onCommit={(v) => patch({ pollMs: Math.round(v) })} />
        <NumberField
          id="senses-idle"
          label="Idle threshold (seconds)"
          path="senses.idleThresholdMs"
          value={Math.round(senses.idleThresholdMs / 1000)}
          min={10}
          hint="No input anywhere on the machine for this long counts as away (user-idle / user-back events)."
          onCommit={(v) => patch({ idleThresholdMs: Math.round(v) * 1000 })}
        />
        <NumberField
          id="senses-app-idle"
          label="App idle threshold (seconds)"
          path="senses.appIdleThresholdMs"
          value={Math.round(senses.appIdleThresholdMs / 1000)}
          min={10}
          hint="Nothing done in rpchat itself for this long counts as away from the app, even while you work elsewhere (app-idle / app-back events)."
          onCommit={(v) => patch({ appIdleThresholdMs: Math.round(v) * 1000 })}
        />
      </div>
      <div className="field">
        <label htmlFor="senses-calendars">
          Calendar sources
          <ManagedBadge show={calendarsManaged} />
        </label>
        <span className="field-hint">ICS files or http(s) URLs read by sdk.calendar (cached 5 min).</span>
        <StringListEditor id="senses-calendars" values={senses.calendarSources} disabled={calendarsManaged} placeholder="/home/me/calendar.ics or https://…/basic.ics" onChange={(calendarSources) => patch({ calendarSources })} />
      </div>
      <OwnCalendars />
      <div className="field">
        <label htmlFor="senses-watch">
          Watched directories
          <ManagedBadge show={watchManaged} />
        </label>
        <span className="field-hint">Directories that raise file-added events (e.g. your Downloads folder). Dotfiles and partial downloads are ignored.</span>
        <StringListEditor id="senses-watch" values={senses.watchDirs} disabled={watchManaged} placeholder="/home/me/Downloads" onChange={(watchDirs) => patch({ watchDirs })} />
      </div>
    </div>
  );
}

function LiveSnapshot({ auto, onAutoChange }: { auto: boolean; onAutoChange: (auto: boolean) => void }) {
  const [snap, setSnap] = useState<PresenceSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSnap(await api().senses.snapshot());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!auto) return;
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [auto, load]);

  return (
    <div className="card" style={{ padding: '10px 14px' }}>
      <div className="row" style={{ marginBottom: 6 }}>
        <h3 className="grow">Live snapshot</h3>
        <label className="check small">
          <input type="checkbox" checked={auto} onChange={(e) => onAutoChange(e.target.checked)} /> auto-refresh
        </label>
        <button type="button" className="btn btn-sm" onClick={load}>
          Refresh
        </button>
      </div>
      {error ? <div className="callout callout-danger small">{error}</div> : null}
      {snap ? (
        <dl className="kv small">
          <dt>Time</dt>
          <dd>
            {snap.localTime} ({snap.dayPart})
          </dd>
          <dt>User</dt>
          <dd>{snap.atKeyboard ? 'at keyboard' : `away for ${formatDuration(snap.idleMs)}`} · idle {formatDuration(snap.idleMs)}</dd>
          <dt>In the app</dt>
          <dd>{snap.inApp ? 'yes' : 'no'} · last used {formatDuration(snap.appIdleMs)} ago</dd>
          <dt>Active window</dt>
          <dd>{snap.activeWindow ? `"${snap.activeWindow.title}" (${snap.activeWindow.app})` : <span className="muted">unknown on this platform</span>}</dd>
          <dt>Playing</dt>
          <dd>
            {snap.nowPlaying ? `${snap.nowPlaying.title}${snap.nowPlaying.artist ? ` — ${snap.nowPlaying.artist}` : ''} (${snap.nowPlaying.status})` : <span className="muted">nothing</span>}
          </dd>
          <dt>Power</dt>
          <dd>
            {snap.batteryPercent !== null ? `${snap.batteryPercent}%` : <span className="muted">no battery info</span>}
            {snap.onBattery === true ? ' · on battery' : snap.onBattery === false ? ' · plugged in' : ''}
          </dd>
          <dt>Screen</dt>
          <dd>{snap.screenLocked === null ? <span className="muted">unknown</span> : snap.screenLocked ? 'locked' : 'unlocked'}</dd>
          <dt>Chat window</dt>
          <dd>
            {snap.chatVisible == null ? <span className="muted">unknown</span> : snap.chatVisible ? 'shown' : 'hidden'}
            {snap.chatFocused === true ? ' · focused' : snap.chatFocused === false ? ' · not focused' : ''}
          </dd>
          <dt>Calls</dt>
          <dd>
            {snap.inCall == null ? <span className="muted">unknown</span> : snap.inCall ? 'on a call' : 'no call'}
            {snap.screenSharing === true ? ' · sharing the screen' : snap.screenSharing === false ? ' · not sharing' : ''}
            {snap.cameraInUseBy ? ` · camera: ${snap.cameraInUseBy}` : ''}
          </dd>
          <dt>Last message</dt>
          <dd>{snap.sinceLastMessageMs === null ? <span className="muted">—</span> : `${formatDuration(snap.sinceLastMessageMs)} ago`}</dd>
        </dl>
      ) : !error ? (
        <div className="row muted small">
          <span className="spinner" /> Sampling…
        </div>
      ) : null}
    </div>
  );
}

/** The calendars characters write to (`sdk.calendar.create`), with the links to subscribe to them. */
function OwnCalendars() {
  const [calendars, setCalendars] = useState<OwnCalendarInfo[] | null>(null);
  const load = useCallback(async () => {
    try {
      setCalendars(await api().senses.ownCalendars());
    } catch {
      setCalendars([]);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast('success', 'Copied');
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };
  if (!calendars || calendars.length === 0) return null;
  return (
    <div className="field">
      <span className="field-label">Characters' own calendars</span>
      <span className="field-hint">
        Events your characters add with sdk.calendar.create. Subscribe to one in a calendar app on this computer (Thunderbird, GNOME Calendar,
        Apple Calendar) with its webcal link, or open its .ics file. The link works while rpchat runs. Web calendars such as Google Calendar cannot
        reach it.
      </span>
      <ul className="plain-list" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {calendars.map((c) => (
          <li key={`${c.packId}/${c.characterId}`} className="stack" style={{ gap: 4, padding: '6px 0' }}>
            <span>
              <strong>{c.name}</strong> <span className="muted small">· {c.events} event{c.events === 1 ? '' : 's'}</span>
            </span>
            <span className="row wrap" style={{ gap: 6 }}>
              <code className="grow" style={{ overflowWrap: 'anywhere' }}>{c.webcalUrl}</code>
              <button type="button" className="btn btn-sm" onClick={() => void copy(c.webcalUrl)}>
                Copy link
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void copy(c.file)}>
                Copy file path
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
