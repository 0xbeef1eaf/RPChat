import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_TOYS_SETTINGS, TOYS_MAX_DURATION_MAX_MS, TOYS_MAX_DURATION_MIN_MS, type AppSettings, type ToysStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { toast } from '../../store/actions';

interface ToysSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
}

/** Settings → Toys: `sdk.toys` through Intiface, the user's caps, and the global stop. */
export function ToysSection({ settings, onPatch }: ToysSectionProps) {
  const toys = settings.toys ?? DEFAULT_TOYS_SETTINGS;
  const patch = (p: Partial<AppSettings['toys']>) => onPatch({ toys: { ...toys, ...p } });
  const [url, setUrl] = useState(toys.serverUrl);
  const [status, setStatus] = useState<ToysStatus | null>(null);
  const [busy, setBusy] = useState(false);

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
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [load, toys.enabled, toys.serverUrl]);

  const stopAll = async () => {
    try {
      const r = await api().toys.stopAll();
      toast('info', r.sent ? 'Stopped every toy.' : r.cancelled > 0 ? `Cancelled ${r.cancelled} pattern(s); not connected, so nothing was sent.` : 'Nothing to stop: not connected.');
    } catch (err) {
      toast('error', `Could not stop the toys: ${errorMessage(err)}`);
    }
    void load();
  };

  const connect = async () => {
    setBusy(true);
    try {
      setStatus(await api().toys.connect());
    } catch (err) {
      toast('error', errorMessage(err));
      void load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        Characters with <code>sdk.toys</code> can drive your toys through Intiface Central (intiface.com). Start its server, pair your toys there, then switch this on. The caps below apply to every command. A character cannot change them.
      </p>

      <div className="row" style={{ gap: 8 }}>
        <button type="button" className="btn btn-danger" onClick={() => void stopAll()}>
          Stop all toys
        </button>
        <span className="muted small grow">Also in the tray menu. Stops every toy and cancels every pattern.</span>
      </div>

      <div className="field-grid">
        <div className="field">
          <span className="field-label">Connection</span>
          <label className="check">
            <input type="checkbox" checked={toys.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
            Let characters use my toys
          </label>
          <span className="field-hint">Off by default. Turning it off stops every toy and disconnects.</span>
        </div>
        <div className="field">
          <label htmlFor="toys-url">Intiface server address</label>
          <input
            id="toys-url"
            type="text"
            value={url}
            placeholder={DEFAULT_TOYS_SETTINGS.serverUrl}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => {
              const next = url.trim() || DEFAULT_TOYS_SETTINGS.serverUrl;
              if (!/^wss?:\/\//i.test(next)) {
                toast('error', 'The address must start with ws:// or wss://');
                setUrl(toys.serverUrl);
                return;
              }
              if (next !== toys.serverUrl) void patch({ serverUrl: next });
            }}
          />
          <span className="field-hint">Default {DEFAULT_TOYS_SETTINGS.serverUrl} (this computer). A server on another device works too, for example your phone over a VPN.</span>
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
        <div className="row" style={{ marginBottom: 6 }}>
          <h3 className="grow">Status</h3>
          <button type="button" className="btn btn-sm" disabled={!toys.enabled || busy || status?.connected === true} onClick={() => void connect()}>
            {busy ? 'Connecting…' : status?.connected ? 'Connected' : 'Connect'}
          </button>
        </div>
        {status ? (
          <dl className="kv small">
            <dt>Server</dt>
            <dd>{status.connected ? `${status.serverName ?? 'connected'} (${status.serverUrl})` : toys.enabled ? <span className="muted">not connected</span> : <span className="muted">off</span>}</dd>
            {status.lastError && !status.connected ? (
              <>
                <dt>Last error</dt>
                <dd>{status.lastError}</dd>
              </>
            ) : null}
            <dt>Toys</dt>
            <dd>{status.devices.length > 0 ? status.devices.map((d) => `${d.name} (${d.features.join(', ') || 'no features'})`).join(' · ') : <span className="muted">none</span>}</dd>
            <dt>Playing</dt>
            <dd>{status.playing}</dd>
          </dl>
        ) : (
          <span className="muted small">Status unavailable.</span>
        )}
      </div>
    </div>
  );
}
