import { useCallback, useEffect, useState } from 'react';
import type { ConnectedClientInfo, ServerPolicyStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { reportError, toast } from '../../store/actions';
import { useAppState } from '../../store/store';

export function ServerSection() {
  const status = useAppState((s) => s.serverStatus);
  const [pairingInput, setPairingInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [clients, setClients] = useState<ConnectedClientInfo[]>([]);
  const [policyStatus, setPolicyStatus] = useState<ServerPolicyStatus | null>(null);
  const [policyText, setPolicyText] = useState('');

  const connected = status?.state === 'connected';

  const loadServerData = useCallback(async () => {
    if (!connected) {
      setClients([]);
      setPolicyStatus(null);
      return;
    }
    try {
      const [c, p] = await Promise.all([api().server.clients(), api().server.getPolicy()]);
      setClients(c);
      setPolicyStatus(p);
      setPolicyText(p.policy ? JSON.stringify(p.policy, null, 2) : '');
    } catch (err) {
      console.warn('Failed to load server details', err);
    }
  }, [connected]);

  useEffect(() => {
    void loadServerData();
  }, [loadServerData, status?.policyRevision]);

  const handlePair = async () => {
    if (!pairingInput.trim()) return;
    setBusy(true);
    try {
      await api().server.pair(pairingInput.trim());
      setPairingInput('');
      toast('success', 'Paired and connected to server');
    } catch (err) {
      reportError('Could not pair with server', err);
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async () => {
    setBusy(true);
    try {
      await api().server.connect();
      toast('success', 'Connected to server');
    } catch (err) {
      reportError('Could not connect to server', err);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    try {
      await api().server.disconnect();
      toast('info', 'Disconnected from server');
    } catch (err) {
      reportError('Could not disconnect', err);
    } finally {
      setBusy(false);
    }
  };

  const handleUnpair = async () => {
    setBusy(true);
    try {
      await api().server.unpair();
      toast('info', 'Unpaired from server');
    } catch (err) {
      reportError('Could not unpair', err);
    } finally {
      setBusy(false);
    }
  };

  const handleSavePolicy = async () => {
    setBusy(true);
    try {
      const next = await api().server.setPolicy(policyText);
      setPolicyStatus(next);
      toast('success', 'Server policy updated and pushed to all connected clients');
    } catch (err) {
      reportError('Invalid server policy', err);
    } finally {
      setBusy(false);
    }
  };

  const handleClearPolicy = async () => {
    setBusy(true);
    try {
      const next = await api().server.clearPolicy();
      setPolicyStatus(next);
      setPolicyText('');
      toast('info', 'Server policy cleared');
    } catch (err) {
      reportError('Could not clear server policy', err);
    } finally {
      setBusy(false);
    }
  };

  const loadTemplate = async () => {
    try {
      const tpl = await api().system.policyTemplate();
      setPolicyText(tpl);
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  return (
    <section className="section">
      <h2>Server connection</h2>
      <p className="muted small" style={{ marginBottom: 12 }}>
        The rpchat server owns characters, conversations, state, memories, settings and policy. By default, the server and clients connect over an
        app-local userspace Tailscale network (direct peer-to-peer on the same LAN, Tailscale-coordinated when away) with pinned TLS WebSocket
        (<code>wss://</code>) and bearer token authentication.
      </p>

      {status?.tailnetAuthUrl ? (
        <div className="callout callout-warning" style={{ marginBottom: 12 }}>
          <div>
            <strong>Sign in to Tailscale to authorize this desktop</strong>
          </div>
          <p className="small muted" style={{ margin: '6px 0 8px' }}>
            This desktop runs its own isolated Tailscale node (no system Tailscale client needed). Open the link below to join it to your tailnet:
          </p>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <a className="btn btn-primary btn-sm" href={status.tailnetAuthUrl} target="_blank" rel="noreferrer">
              Open Tailscale sign-in
            </a>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard?.writeText(status.tailnetAuthUrl!);
                toast('info', 'Copied Tailscale sign-in URL');
              }}
            >
              Copy link
            </button>
          </div>
          <div className="small muted" style={{ marginTop: 6, wordBreak: 'break-all' }}>
            <code>{status.tailnetAuthUrl}</code>
          </div>
        </div>
      ) : null}

      <div className="callout" style={{ marginBottom: 12 }}>
        <div>
          <strong>Status:</strong> {status?.state ?? 'unknown'}
          {status?.serverName ? ` · ${status.serverName}` : ''}
          {status?.activeEndpoint ? ` (${status.activeEndpoint})` : ''}
        </div>
        {status?.managedBy ? (
          <div className="small muted" style={{ marginTop: 4 }}>
            Policy managed by: <strong>{status.managedBy}</strong> (revision {status.policyRevision ?? 0})
          </div>
        ) : null}
        {status?.tlsFingerprint ? (
          <div className="small muted" style={{ marginTop: 4 }}>
            Pinned TLS SHA-256: <code>{status.tlsFingerprint.slice(0, 24)}…</code>
          </div>
        ) : null}
        {status?.lastError ? (
          <div className="small" style={{ marginTop: 4, color: 'var(--danger, #e5534b)' }}>
            {status.lastError}
          </div>
        ) : null}
      </div>

      <div className="row" style={{ gap: 8, marginBottom: 16 }}>
        {status?.paired && !connected ? (
          <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleConnect()}>
            Connect
          </button>
        ) : null}
        {connected ? (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void handleDisconnect()}>
            Disconnect
          </button>
        ) : null}
        {status?.paired ? (
          <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void handleUnpair()}>
            Unpair
          </button>
        ) : null}
      </div>

      <div className="field" style={{ marginBottom: 16 }}>
        <label htmlFor="server-pair-json">Pair with a server (paste pairing JSON from `rpchat-server pair`)</label>
        <textarea
          id="server-pair-json"
          rows={3}
          placeholder='{"v":2,"endpoints":["wss://rpchat-server.tailXXXX.ts.net:47841/ws"],"code":"...","name":"...","tlsFingerprint":"..."}'
          value={pairingInput}
          onChange={(e) => setPairingInput(e.target.value)}
        />
        <div className="row" style={{ marginTop: 8 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !pairingInput.trim()} onClick={() => void handlePair()}>
            Pair &amp; Connect
          </button>
        </div>
      </div>

      <details className="callout" open={!status?.paired} style={{ marginBottom: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Tailscale network setup (how to connect server, desktop &amp; phone)</summary>
        <ol className="small muted" style={{ margin: '10px 0 6px 18px', lineHeight: 1.55 }}>
          <li>
            <strong>Create a Tailscale account</strong> at <code>https://login.tailscale.com</code> (free for personal use) — or use your own
            Headscale server via <code>TS_CONTROL_URL</code>.
          </li>
          <li>
            <strong>Enable MagicDNS</strong> in Tailscale Admin Console → <em>DNS</em> so your server gets a stable <code>*.ts.net</code> address.
          </li>
          <li>
            <strong>Start the headless server</strong> (<code>rpchat-server</code> or the systemd service). It starts its own app-local Tailscale node
            automatically — no root or system <code>tailscaled</code> daemon required. On first run, open the login URL printed by{' '}
            <code>rpchat-server status</code> (or set a reusable <code>TS_AUTHKEY</code> from Admin Console → <em>Settings → Keys</em> in{' '}
            <code>/etc/rpchat-server/env</code> for unattended boot).
          </li>
          <li>
            <strong>Pair this desktop &amp; your phone</strong>: run <code>rpchat-server pair</code> on the server, paste the JSON above (or scan the
            QR code on mobile), and approve the one-time Tailscale sign-in link shown here when prompted. No separate Tailscale VPN app is needed on
            desktop or mobile.
          </li>
        </ol>
      </details>

      {connected ? (
        <>
          <h3 style={{ marginTop: 18, marginBottom: 8 }}>Connected clients</h3>
          {clients.length === 0 ? (
            <p className="muted small">No clients reported yet.</p>
          ) : (
            <div className="provider-list" style={{ marginBottom: 16 }}>
              {clients.map((c) => (
                <div key={c.deviceId} className="provider-row">
                  <div className="item-text">
                    <span className="item-title">
                      {c.name} <span className="badge">{c.clientKind}</span>{' '}
                      <span className={c.online ? 'badge badge-accent' : 'badge'}>{c.online ? 'online' : 'offline'}</span>
                    </span>
                    <span className="item-sub">
                      {c.platform} · {c.deviceId} · abilities: {c.abilities.join(', ') || 'none'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}

          <h3 style={{ marginTop: 18, marginBottom: 8 }}>Server policy</h3>
          <p className="muted small" style={{ marginBottom: 8 }}>
            Active policy revision: {policyStatus?.revision ?? 0}. Saving a policy here immediately pushes <code>config.sync</code> to every connected desktop
            and phone client.
          </p>
          <div className="field">
            <textarea
              rows={8}
              value={policyText}
              onChange={(e) => setPolicyText(e.target.value)}
              placeholder="No active policy JSON on the server."
              style={{ fontFamily: 'monospace', fontSize: 12 }}
            />
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button type="button" className="btn btn-primary btn-sm" disabled={busy || !policyText.trim()} onClick={() => void handleSavePolicy()}>
                Apply policy
              </button>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void loadTemplate()}>
                Load template
              </button>
              {policyStatus?.present ? (
                <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void handleClearPolicy()}>
                  Clear policy
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
