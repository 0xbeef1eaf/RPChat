import { useCallback, useEffect, useState } from 'react';
import type { AppSettings, WebCallbackStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { useAppState } from '../../store/store';
import { StringListEditor } from '../common/StringListEditor';
import { ManagedBadge, useManaged } from './Managed';

interface IntegrationsSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
  NumberField: (props: { id: string; label: string; value: number; hint?: string; min?: number; step?: number; path?: string; onCommit: (v: number) => void }) => React.JSX.Element;
}

export function IntegrationsSection({ settings, onPatch, NumberField }: IntegrationsSectionProps) {
  const web = settings.web;
  const desktop = settings.desktop;
  const webManaged = useManaged('web.allowlist');
  const launchManaged = useManaged('desktop.launchAllowlist');

  return (
    <div className="stack" style={{ gap: 22 }}>
      <section>
        <h3>Web access</h3>
        <p className="field-hint" style={{ marginBottom: 8 }}>
          Hostnames <code>sdk.web.fetch</code> / <code>rss</code> may reach (<code>example.com</code> or <code>*.example.com</code>). Leave it
          empty to allow any http(s) site; with entries, other hosts fail with PERMISSION_DENIED and the character is told to ask you.
          Weather (open-meteo) is always allowed.
        </p>
        <div className="field-grid">
          <div className="field" style={{ gridColumn: '1 / -1' }}>
            <label htmlFor="web-allow">
              Allowlist
              <ManagedBadge show={webManaged} />
            </label>
            <StringListEditor id="web-allow" values={web.allowlist} disabled={webManaged} placeholder="*.wikipedia.org" onChange={(allowlist) => onPatch({ web: { ...web, allowlist } })} />
          </div>
          <NumberField id="web-max" label="Max response size (KiB)" path="web.maxBytes" value={Math.round(web.maxBytes / 1024)} min={16} onCommit={(v) => onPatch({ web: { ...web, maxBytes: Math.round(v) * 1024 } })} />
        </div>
        <CallbacksEditor settings={settings} onPatch={onPatch} NumberField={NumberField} />
      </section>

      <section>
        <h3>Desktop launch allowlist</h3>
        <p className="field-hint" style={{ marginBottom: 8 }}>
          Executable names <code>sdk.desktop.launch</code> may start. Leave it empty to allow any app; with entries, other apps fail with
          PERMISSION_DENIED and the character is told to ask you.
        </p>
        <StringListEditor id="launch-allow" values={desktop.launchAllowlist} placeholder="firefox" onChange={(launchAllowlist) => onPatch({ desktop: { ...desktop, launchAllowlist } })} />
      </section>
    </div>
  );
}

/**
 * `sdk.web.callbackUrl`: where the public URLs come from, the local port a tunnel forwards to, and
 * every live callback with a Revoke button.
 */
function CallbacksEditor({ settings, onPatch, NumberField }: IntegrationsSectionProps) {
  const web = settings.web;
  const characters = useAppState((s) => s.characters);
  const [status, setStatus] = useState<WebCallbackStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [base, setBase] = useState(web.callbackBaseUrl);
  useEffect(() => setBase(web.callbackBaseUrl), [web.callbackBaseUrl]);

  const refresh = useCallback(async () => {
    try {
      setStatus(await api().settings.webCallbacks());
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [
    refresh,
    web.callbackBaseUrl,
    web.callbackPort,
    settings.companion?.enabled,
    settings.companion?.connection,
    settings.companion?.cloudflareHostname,
    settings.companion?.cloudflareLabel,
    settings.companion?.cloudflareZone,
  ]);

  const revoke = async (characterRef: string, id: string) => {
    try {
      setStatus(await api().settings.revokeWebCallback(characterRef, id));
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  const nameOf = (ref: string) => characters.find((c) => c.ref === ref)?.name ?? ref;
  const port = status?.port ?? web.callbackPort;
  const source =
    status?.source === 'settings'
      ? 'your base URL'
      : status?.source === 'cloudflare'
        ? 'your Cloudflare tunnel (Settings → Companion)'
        : status?.source === 'cloudflared'
          ? 'a Cloudflare quick tunnel (a new address each time the app starts)'
          : status?.cloudflaredAvailable
            ? 'a Cloudflare quick tunnel, started when a character first asks'
            : 'nothing yet: set a base URL or install cloudflared';

  return (
    <div className="stack" style={{ marginTop: 14 }}>
      <h4>Callback URLs</h4>
      <p className="field-hint">
        A character can ask for a public address with <code>sdk.web.callbackUrl</code>, so a service can call it back (a webhook, a QR
        pairing). You are asked the first time. Requests go to a small server on <code>127.0.0.1:{port}</code> that serves nothing else.
        To use your own tunnel, forward it to that port and paste its https address below (Tailscale: <code>tailscale funnel {port}</code>;
        ngrok: <code>ngrok http {port}</code>). Leave it empty to use your Cloudflare tunnel from Settings → Companion when set up, or a
        Cloudflare quick tunnel when <code>cloudflared</code> is installed (a quick tunnel&apos;s address changes every time the app starts).
      </p>
      <div className="field-grid">
        <div className="field">
          <label htmlFor="web-cb-base">Base URL</label>
          <input
            id="web-cb-base"
            type="url"
            className="mono"
            value={base}
            placeholder="https://my-machine.tail1234.ts.net"
            onChange={(e) => setBase(e.target.value)}
            onBlur={() => {
              if (base.trim() !== web.callbackBaseUrl) void onPatch({ web: { ...web, callbackBaseUrl: base.trim() } });
            }}
          />
        </div>
        <NumberField id="web-cb-port" label="Callback port" path="web.callbackPort" value={web.callbackPort} min={1024} onCommit={(v) => onPatch({ web: { ...web, callbackPort: Math.round(v) } })} />
      </div>
      <span className="field-hint">
        Public addresses come from {source}.{status?.baseUrl ? <> Now: <code>{status.baseUrl}</code></> : null}
      </span>
      {status?.error || error ? <div className="callout callout-danger">{status?.error ?? error}</div> : null}
      {status && status.callbacks.length === 0 ? <span className="muted small">No callback URLs.</span> : null}
      {status?.callbacks.map((c) => (
        <div key={`${c.characterRef} ${c.id}`} className="provider-row">
          <div className="item-text">
            <span className="item-title">
              {nameOf(c.characterRef)} · {c.id}
            </span>
            <span className="item-sub mono">{c.url ?? 'no public address right now'}</span>
            <span className="item-sub">
              {c.calls} call{c.calls === 1 ? '' : 's'}
              {c.lastCalledAt ? `, last ${new Date(c.lastCalledAt).toLocaleString()}` : ''}
            </span>
          </div>
          <button type="button" className="btn btn-sm btn-danger" onClick={() => revoke(c.characterRef, c.id)}>
            Revoke
          </button>
        </div>
      ))}
      <div>
        <button type="button" className="btn btn-sm" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
    </div>
  );
}
