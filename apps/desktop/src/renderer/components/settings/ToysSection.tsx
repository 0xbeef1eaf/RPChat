import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_TOYS_SETTINGS, TOYS_MAX_DURATION_MAX_MS, TOYS_MAX_DURATION_MIN_MS, type AppSettings, type ToysSettings, type ToysStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { toast } from '../../store/actions';
import { statusLine, toyCapsText } from '../../lib/toys';

interface ToysSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
}

/**
 * Settings → Toys: `sdk.toys` drives Bluetooth toys paired with the phone companion app.
 * Desktop holds the global safety caps, the live phone toy status, and the global stop.
 */
export function ToysSection({ settings, onPatch }: ToysSectionProps) {
  const toys: ToysSettings = settings.toys ?? DEFAULT_TOYS_SETTINGS;
  const patch = (p: Partial<ToysSettings>) => onPatch({ toys: { ...toys, ...p } });
  const [status, setStatus] = useState<ToysStatus | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await api().toys.status());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [load, toys.maxStrength, toys.maxDurationMs]);

  const stopAll = async () => {
    try {
      const r = await api().toys.stopAll();
      toast('info', r.phones > 0 ? 'Stopped every toy on your phone.' : 'No phone with toys connected.');
    } catch (err) {
      toast('error', `Could not stop the toys: ${errorMessage(err)}`);
    }
    void load();
  };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        Characters with <code>sdk.toys</code> drive Bluetooth toys paired with your phone in the RPChat companion app. Pair your toys and switch on{' '}
        <em>Let the desktop use these toys</em> on the phone&rsquo;s Toys screen. The caps below apply on top of your phone&rsquo;s own caps — the stricter one always wins, and a character cannot change them.
      </p>

      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn btn-danger" onClick={() => void stopAll()}>
          Stop all toys
        </button>
        <span className="muted small grow">Also in the tray menu. Stops every toy on every connected phone.</span>
      </div>

      <div className="field-grid">
        <div className="field">
          <label htmlFor="toys-strength">Maximum strength: {Math.round(toys.maxStrength * 100)}%</label>
          <input id="toys-strength" type="range" min={0} max={1} step={0.05} value={toys.maxStrength} onChange={(e) => void patch({ maxStrength: Number(e.target.value) })} />
          <span className="field-hint">Stronger commands are lowered to this before sending to your phone.</span>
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
          <h3 className="grow">Phone toys</h3>
          <button type="button" className="btn btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>
        <p className="small" style={{ margin: '0 0 8px' }}>
          {statusLine(status)}
        </p>
        {status && Array.isArray(status.devices) && status.devices.length > 0 ? (
          <ul className="stack small" style={{ listStyle: 'none', padding: 0, margin: 0, gap: 6 }}>
            {status.devices.map((toy) => (
              <li key={toy.id} className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                <span className="grow">
                  {toy.name}
                  <span className="muted">
                    {toy.device ? ` · ${toy.device}` : ''}
                    {Array.isArray(toy.features) && toy.features.length > 0 ? ` · ${toy.features.join(', ')}` : ''}
                    {toy.battery !== undefined ? ` · ${toy.battery}% battery` : ''}
                  </span>
                </span>
                <span className="muted small">{toyCapsText(toys, toy)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <p className="muted small" style={{ margin: '8px 0 0' }}>
          Toys and per-toy caps are managed on your phone&rsquo;s Toys screen.
        </p>
      </div>
    </div>
  );
}
