import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_TOYS_SETTINGS, TOYS_MAX_DURATION_MAX_MS, TOYS_MAX_DURATION_MIN_MS, migrateToysSettings, type AppSettings, type ToysSettings, type ToysStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { toast } from '../../store/actions';
import { connectionPatch, pairPatch, parseCapField, rowCapsText, serverUrlProblem, statusLine, toyCapPatch, toyRows } from '../../lib/toys';

interface ToysSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
}

/**
 * Settings → Toys: `sdk.toys` through the built-in Bluetooth engine (pair toys here) or, under
 * Advanced, an external Intiface server; the user's caps; and the global stop.
 */
export function ToysSection({ settings, onPatch }: ToysSectionProps) {
  const toys = settings.toys ? migrateToysSettings(settings.toys) : DEFAULT_TOYS_SETTINGS;
  const builtin = toys.connection === 'builtin';
  const patch = (p: Partial<ToysSettings>) => onPatch({ toys: { ...toys, ...p } });
  const [url, setUrl] = useState(toys.serverUrl);
  const [status, setStatus] = useState<ToysStatus | null>(null);
  const [busy, setBusy] = useState<'connect' | 'scan' | null>(null);
  const [advanced, setAdvanced] = useState(!builtin);

  useEffect(() => setUrl(toys.serverUrl), [toys.serverUrl]);

  const load = useCallback(async () => {
    try {
      setStatus(await api().toys.status());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void load();
    // Faster while a scan runs, so found toys show up as they appear.
    const t = window.setInterval(() => void load(), status?.scanning ? 1000 : 3000);
    return () => window.clearInterval(t);
  }, [load, toys.enabled, toys.serverUrl, toys.connection, status?.scanning]);

  const stopAll = async () => {
    try {
      const r = await api().toys.stopAll();
      toast('info', r.sent ? 'Stopped every toy.' : r.cancelled > 0 ? `Cancelled ${r.cancelled} pattern(s); not connected, so nothing was sent.` : 'Nothing to stop: not connected.');
    } catch (err) {
      toast('error', `Could not stop the toys: ${errorMessage(err)}`);
    }
    void load();
  };

  const run = async (what: 'connect' | 'scan') => {
    setBusy(what);
    try {
      setStatus(await (what === 'scan' ? api().toys.scan() : api().toys.connect()));
    } catch (err) {
      toast('error', errorMessage(err));
      void load();
    } finally {
      setBusy(null);
    }
  };

  const rows = toyRows(toys, status);
  const engineMissing = builtin && status?.engine?.state === 'missing';

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        Characters with <code>sdk.toys</code> can drive your Bluetooth toys. RPChat connects to them itself: switch this on, press Scan with your toy switched on nearby, and pair it. The caps below apply to every command, and each paired toy can have lower caps of its own. A character cannot change them.
      </p>

      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn btn-danger" onClick={() => void stopAll()}>
          Stop all toys
        </button>
        <span className="muted small grow">Also in the tray menu. Stops every toy and cancels every pattern.</span>
      </div>

      <div className="field-grid">
        <div className="field">
          <span className="field-label">Toys</span>
          <label className="check">
            <input type="checkbox" checked={toys.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
            Let characters use my toys
          </label>
          <span className="field-hint">Off by default. Turning it off stops every toy and disconnects.</span>
        </div>
        <div className="field">
          <span className="field-label">Connection</span>
          <label className="check">
            <input type="radio" name="toys-connection" checked={builtin} onChange={() => void patch(connectionPatch('builtin'))} />
            Built-in (Bluetooth)
          </label>
          <span className="field-hint">RPChat finds and drives your toys over this computer’s Bluetooth (and USB dongles). No other app needed.</span>
        </div>
        <div className="field">
          <label htmlFor="toys-strength">Maximum strength: {Math.round(toys.maxStrength * 100)}%</label>
          <input id="toys-strength" type="range" min={0} max={1} step={0.05} value={toys.maxStrength} onChange={(e) => void patch({ maxStrength: Number(e.target.value) })} />
          <span className="field-hint">Stronger commands are lowered to this.</span>
        </div>
        <div className="field">
          <label htmlFor="toys-duration">Longest run (seconds)</label>
          <input
            id="toys-duration"
            type="number"
            min={TOYS_MAX_DURATION_MIN_MS / 1000}
            max={TOYS_MAX_DURATION_MAX_MS / 1000}
            defaultValue={Math.round(toys.maxDurationMs / 1000)}
            key={toys.maxDurationMs}
            onBlur={(e) => {
              const v = Number(e.target.value);
              if (Number.isFinite(v) && v > 0 && Math.round(v * 1000) !== toys.maxDurationMs) void patch({ maxDurationMs: Math.round(v * 1000) });
            }}
          />
          <span className="field-hint">One vibrate or one pattern, all its repeats together, stops after this long.</span>
        </div>
      </div>

      <div className="card" style={{ padding: '10px 14px' }}>
        <div className="row" style={{ marginBottom: 6, gap: 8 }}>
          <h3 className="grow">Status</h3>
          {builtin ? (
            <button type="button" className="btn btn-sm" disabled={!toys.enabled || busy !== null || status?.scanning === true || engineMissing} onClick={() => void run('scan')}>
              {busy === 'scan' || status?.scanning ? 'Scanning…' : 'Scan for toys'}
            </button>
          ) : (
            <button type="button" className="btn btn-sm" disabled={!toys.enabled || busy !== null || status?.connected === true} onClick={() => void run('connect')}>
              {busy === 'connect' ? 'Connecting…' : status?.connected ? 'Connected' : 'Connect'}
            </button>
          )}
        </div>
        <p className="small" style={{ margin: '0 0 8px' }}>
          {statusLine(toys, status)}
        </p>
        {builtin ? (
          rows.length > 0 ? (
            <ul className="stack small" style={{ listStyle: 'none', padding: 0, margin: 0, gap: 6 }}>
              {rows.map((row) => (
                <li key={row.name} className="stack" style={{ gap: 4 }}>
                  <div className="row" style={{ gap: 8 }}>
                    <span className="grow">
                      {row.name}
                      <span className="muted">
                        {' '}
                        · {row.paired ? (row.present ? 'paired, connected' : 'paired, not nearby') : 'found, not paired'}
                        {row.features.length > 0 ? ` · ${row.features.join(', ')}` : ''}
                      </span>
                    </span>
                    <button type="button" className="btn btn-sm" onClick={() => void patch(pairPatch(toys, row.name, !row.paired))}>
                      {row.paired ? 'Forget' : 'Pair'}
                    </button>
                  </div>
                  {row.paired ? (
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap', paddingLeft: 12 }}>
                      <label className="row small" style={{ gap: 4 }}>
                        Max strength %
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={5}
                          style={{ width: 64 }}
                          aria-label={`Maximum strength for ${row.name}, percent`}
                          placeholder={String(Math.round(toys.maxStrength * 100))}
                          defaultValue={row.maxStrength !== undefined ? Math.round(row.maxStrength * 100) : ''}
                          key={`s-${row.maxStrength ?? ''}`}
                          onBlur={(e) => {
                            const v = parseCapField(e.target.value, 'percent');
                            if (v === undefined) {
                              toast('error', 'Maximum strength is a percentage from 0 to 100, or empty for the global cap.');
                              e.target.value = row.maxStrength !== undefined ? String(Math.round(row.maxStrength * 100)) : '';
                              return;
                            }
                            if (v !== (row.maxStrength ?? null)) void patch(toyCapPatch(toys, row.name, { maxStrength: v }));
                          }}
                        />
                      </label>
                      <label className="row small" style={{ gap: 4 }}>
                        Longest run (s)
                        <input
                          type="number"
                          min={TOYS_MAX_DURATION_MIN_MS / 1000}
                          max={TOYS_MAX_DURATION_MAX_MS / 1000}
                          style={{ width: 72 }}
                          aria-label={`Longest run for ${row.name}, seconds`}
                          placeholder={String(Math.round(toys.maxDurationMs / 1000))}
                          defaultValue={row.maxDurationMs !== undefined ? Math.round(row.maxDurationMs / 1000) : ''}
                          key={`d-${row.maxDurationMs ?? ''}`}
                          onBlur={(e) => {
                            const v = parseCapField(e.target.value, 'seconds');
                            if (v === undefined) {
                              toast('error', 'Longest run is a number of seconds, or empty for the global cap.');
                              e.target.value = row.maxDurationMs !== undefined ? String(Math.round(row.maxDurationMs / 1000)) : '';
                              return;
                            }
                            if (v !== (row.maxDurationMs ?? null)) void patch(toyCapPatch(toys, row.name, { maxDurationMs: v }));
                          }}
                        />
                      </label>
                      <span className="muted small">{rowCapsText(toys, row)}. Empty uses the global cap.</span>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted small">{toys.enabled ? 'No toys yet. Switch your toy on, keep it close, and press Scan.' : 'Switch toys on above to scan for them.'}</span>
          )
        ) : status ? (
          <dl className="kv small">
            <dt>Toys</dt>
            <dd>{status.devices.length > 0 ? status.devices.map((d) => `${d.name} (${d.features.join(', ') || 'no features'})`).join(' · ') : <span className="muted">none</span>}</dd>
            <dt>Playing</dt>
            <dd>{status.playing}</dd>
          </dl>
        ) : null}
        {builtin ? <p className="muted small" style={{ margin: '8px 0 0' }}>Only paired toys can be used by characters. Toys are recognised by their model name, so two of the same model count as one entry.</p> : null}
      </div>

      <details open={advanced} onToggle={(e) => setAdvanced((e.target as HTMLDetailsElement).open)}>
        <summary className="small">Advanced: use an external Intiface server</summary>
        <div className="field-grid" style={{ marginTop: 8 }}>
          <div className="field">
            <label className="check">
              <input type="radio" name="toys-connection" checked={!builtin} onChange={() => void patch(connectionPatch('external'))} />
              External Intiface server
            </label>
            <span className="field-hint">For Intiface Central, or an engine on another device (for example your phone over a VPN). Toys are then paired in that app, not here.</span>
          </div>
          <div className="field">
            <label htmlFor="toys-url">Server address</label>
            <input
              id="toys-url"
              type="text"
              value={url}
              placeholder={DEFAULT_TOYS_SETTINGS.serverUrl}
              onChange={(e) => setUrl(e.target.value)}
              onBlur={() => {
                const next = url.trim() || DEFAULT_TOYS_SETTINGS.serverUrl;
                const problem = serverUrlProblem(next);
                if (problem) {
                  toast('error', problem);
                  setUrl(toys.serverUrl);
                  return;
                }
                if (next !== toys.serverUrl) void patch({ serverUrl: next });
              }}
            />
            <span className="field-hint">Default {DEFAULT_TOYS_SETTINGS.serverUrl} (Intiface Central on this computer). Kept when you switch back to built-in.</span>
          </div>
        </div>
      </details>
    </div>
  );
}
