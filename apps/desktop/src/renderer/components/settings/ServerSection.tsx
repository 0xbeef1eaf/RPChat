import { useCallback, useEffect, useState } from 'react';
import type { CompanionPairing, ConnectedClientInfo, ServerPolicyStatus, TailnetAdminStatus, TailnetDeviceInfo } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { reportError, toast } from '../../store/actions';
import { useAppState } from '../../store/store';
import { ConfirmDialog, Modal } from '../common/Modal';
import { QrCode } from '../common/QrCode';

export function ServerSection() {
  const status = useAppState((s) => s.serverStatus);
  const [pairingInput, setPairingInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [clients, setClients] = useState<ConnectedClientInfo[]>([]);
  const [policyStatus, setPolicyStatus] = useState<ServerPolicyStatus | null>(null);
  const [policyText, setPolicyText] = useState('');
  const [tailnetAdmin, setTailnetAdmin] = useState<TailnetAdminStatus | null>(null);
  const [tailnetDevices, setTailnetDevices] = useState<TailnetDeviceInfo[]>([]);
  const [invite, setInvite] = useState<CompanionPairing | null>(null);
  const [now, setNow] = useState(Date.now());
  const [revoking, setRevoking] = useState<ConnectedClientInfo | null>(null);

  const connected = status?.state === 'connected';
  const isAdmin = status?.isAdmin === true;

  const loadServerData = useCallback(async () => {
    if (!connected) {
      setClients([]);
      setPolicyStatus(null);
      setTailnetAdmin(null);
      setTailnetDevices([]);
      return;
    }
    try {
      const [c, p, tnAdmin] = await Promise.all([
        api().server.clients(),
        api().server.getPolicy(),
        api().server.tailnetAdminStatus().catch(() => null),
      ]);
      setClients(c);
      setPolicyStatus(p);
      setPolicyText(p.policy ? JSON.stringify(p.policy, null, 2) : '');
      setTailnetAdmin(tnAdmin);
      if (tnAdmin?.configured && isAdmin) {
        const devs = await api().server.tailnetDevices().catch(() => []);
        setTailnetDevices(devs);
      } else {
        setTailnetDevices([]);
      }
    } catch (err) {
      console.warn('Failed to load server details', err);
    }
  }, [connected, isAdmin]);

  useEffect(() => {
    void loadServerData();
  }, [loadServerData, status?.policyRevision, status?.isAdmin]);

  useEffect(() => {
    if (!invite) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [invite]);

  const inviteLeftMs = invite ? Math.max(0, Date.parse(invite.expiresAt) - now) : 0;

  const handleStartDevicePair = async () => {
    setBusy(true);
    try {
      const next = await api().companion.pair();
      setNow(Date.now());
      setInvite(next);
    } catch (err) {
      reportError('Could not create pairing invite', err);
    } finally {
      setBusy(false);
    }
  };

  const handleCloseInvite = async () => {
    setInvite(null);
    await api().companion.cancelPairing().catch(() => undefined);
    await loadServerData();
  };

  const handleSetClientAdmin = async (deviceId: string, grant: boolean) => {
    setBusy(true);
    try {
      await api().server.setClientAdmin(deviceId, grant);
      toast('info', grant ? `Granted server admin to ${deviceId}` : `Revoked server admin from ${deviceId}`);
      await loadServerData();
    } catch (err) {
      reportError(grant ? 'Could not grant admin permission' : 'Could not revoke admin permission', err);
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeClient = async (client: ConnectedClientInfo) => {
    setRevoking(null);
    setBusy(true);
    try {
      await api().companion.revoke(client.deviceId);
      toast('info', `Revoked ${client.name}`);
      await loadServerData();
    } catch (err) {
      reportError('Could not revoke device', err);
    } finally {
      setBusy(false);
    }
  };

  const handleApproveTailnetDevice = async (idOrName: string) => {
    setBusy(true);
    try {
      const dev = await api().server.tailnetApprove(idOrName);
      toast('success', `Approved tailnet device ${dev.hostname || dev.name}`);
      await loadServerData();
    } catch (err) {
      reportError('Could not approve tailnet device', err);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTailnetDevice = async (idOrName: string) => {
    setBusy(true);
    try {
      await api().server.tailnetDelete(idOrName);
      toast('info', `Removed tailnet device ${idOrName}`);
      await loadServerData();
    } catch (err) {
      reportError('Could not remove tailnet device', err);
    } finally {
      setBusy(false);
    }
  };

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
      <h2>Server &amp; devices</h2>
      <p className="muted small" style={{ marginBottom: 12 }}>
        The rpchat server owns characters, conversations, state, memories, settings, and policy. Desktop and Android clients connect over an
        app-local userspace Tailscale network (direct peer-to-peer on LAN, Tailscale-coordinated when away) with pinned TLS WebSocket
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
          {connected ? (
            <>
              {' '}
              <span className={isAdmin ? 'badge badge-accent' : 'badge'}>{isAdmin ? 'Server Admin' : 'Standard client'}</span>
            </>
          ) : null}
        </div>
        {connected && !isAdmin ? (
          <div className="small muted" style={{ marginTop: 6 }}>
            This desktop does not have server admin permission, so changes to packs, server settings, character state, memories, and policy are blocked.
            To grant admin on the server, run: <code>rpchat-server admin grant {status?.deviceId ?? '<deviceId>'}</code>
          </div>
        ) : null}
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

      <div className="row wrap" style={{ gap: 8, marginBottom: 16 }}>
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
            Unpair this desktop
          </button>
        ) : null}
      </div>

      <details className="callout" open={!status?.paired} style={{ marginBottom: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
          {status?.paired ? 'Pair with a different server' : 'Pair this desktop with a server'}
        </summary>
        <div className="field" style={{ marginTop: 10 }}>
          <label htmlFor="server-pair-json">
            Paste pairing JSON from <code>rpchat-server pair</code> (use <code>rpchat-server pair --admin</code> to grant this desktop admin access)
          </label>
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
      </details>

      {connected ? (
        <>
          <div className="row" style={{ marginTop: 18, marginBottom: 8, alignItems: 'center' }}>
            <h3 className="grow" style={{ margin: 0 }}>
              Paired devices
            </h3>
            {isAdmin ? (
              <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void handleStartDevicePair()}>
                Pair phone or desktop…
              </button>
            ) : null}
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void loadServerData()}>
              Refresh
            </button>
          </div>
          <p className="muted small" style={{ marginBottom: 10 }}>
            Every desktop and phone paired with <strong>{status?.serverName ?? 'this server'}</strong>. Phones and other desktops scan a server pairing
            QR code directly — no local desktop gateway or tunnel is needed.
          </p>
          {clients.length === 0 ? (
            <p className="muted small">No devices paired yet.</p>
          ) : (
            <div className="provider-list" style={{ marginBottom: 16 }}>
              {clients.map((c) => {
                const isThisDesktop = c.deviceId === status?.deviceId;
                return (
                  <div key={c.deviceId} className="provider-row">
                    <div className="item-text">
                      <span className="item-title">
                        {c.name} {isThisDesktop ? <span className="badge">this desktop</span> : null}{' '}
                        <span className="badge">{c.clientKind}</span>{' '}
                        <span className={c.online ? 'badge badge-accent' : 'badge'}>{c.online ? 'online' : 'offline'}</span>{' '}
                        {c.isAdmin ? <span className="badge badge-success">admin</span> : null}
                      </span>
                      <span className="item-sub">
                        {c.platform} · v{c.appVersion} · {c.deviceId}
                        {c.abilities.length > 0 ? ` · ${c.abilities.join(', ')}` : ''}
                      </span>
                    </div>
                    {isAdmin ? (
                      <div className="row" style={{ gap: 6 }}>
                        {c.clientKind !== 'phone' ? (
                          c.isAdmin ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => void handleSetClientAdmin(c.deviceId, false)}
                            >
                              Revoke admin
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busy}
                              onClick={() => void handleSetClientAdmin(c.deviceId, true)}
                            >
                              Grant admin
                            </button>
                          )
                        ) : null}
                        {!isThisDesktop ? (
                          <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => setRevoking(c)}>
                            Revoke
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}

          <h3 style={{ marginTop: 18, marginBottom: 8 }}>Tailnet devices &amp; approval</h3>
          {tailnetAdmin?.configured ? (
            <>
              <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span className="muted small">
                  Managed via <code>{tailnetAdmin.provider}</code> — pairing invites automatically embed single-use pre-authorized auth keys.
                </span>
              </div>
              {!isAdmin ? (
                <p className="muted small" style={{ marginBottom: 16 }}>
                  Server admin permission is required to view and approve tailnet devices.
                </p>
              ) : tailnetDevices.length === 0 ? (
                <p className="muted small" style={{ marginBottom: 16 }}>
                  No tailnet devices reported.
                </p>
              ) : (
                <div className="provider-list" style={{ marginBottom: 16 }}>
                  {tailnetDevices.map((d) => (
                    <div key={d.id} className="provider-row">
                      <div className="item-text">
                        <span className="item-title">
                          {d.hostname || d.name}{' '}
                          <span className={d.authorized ? 'badge badge-accent' : 'badge'}>
                            {d.authorized ? 'approved' : 'pending approval'}
                          </span>
                        </span>
                        <span className="item-sub">
                          {d.addresses.join(', ') || d.id}
                          {d.tags.length > 0 ? ` · ${d.tags.join(', ')}` : ''}
                        </span>
                      </div>
                      <div className="row" style={{ gap: 6 }}>
                        {!d.authorized ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={busy}
                            onClick={() => void handleApproveTailnetDevice(d.id)}
                          >
                            Approve
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busy}
                          onClick={() => void handleDeleteTailnetDevice(d.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <p className="muted small" style={{ marginBottom: 16 }}>
              Tailnet Admin API is not configured on the server yet. Run <code>rpchat-server init</code> on the server to configure Tailscale OAuth
              for automatic node approval and zero-login QR pairing.
            </p>
          )}

          <h3 style={{ marginTop: 18, marginBottom: 8 }}>Server policy</h3>
          <p className="muted small" style={{ marginBottom: 8 }}>
            Active policy revision: {policyStatus?.revision ?? 0}. Saving a policy here immediately pushes <code>config.sync</code> to every connected
            desktop and phone client.
          </p>
          <div className="field">
            <textarea
              rows={8}
              value={policyText}
              disabled={!isAdmin}
              onChange={(e) => setPolicyText(e.target.value)}
              placeholder="No active policy JSON on the server."
              style={{ fontFamily: 'monospace', fontSize: 12 }}
            />
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={busy || !isAdmin || !policyText.trim()}
                onClick={() => void handleSavePolicy()}
              >
                Apply policy
              </button>
              <button type="button" className="btn btn-sm" disabled={busy || !isAdmin} onClick={() => void loadTemplate()}>
                Load template
              </button>
              {policyStatus?.present ? (
                <button type="button" className="btn btn-danger btn-sm" disabled={busy || !isAdmin} onClick={() => void handleClearPolicy()}>
                  Clear policy
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}

      <details className="callout" open={!status?.paired} style={{ marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Tailscale network setup (how server, desktop &amp; phone connect)</summary>
        <ol className="small muted" style={{ margin: '10px 0 6px 18px', lineHeight: 1.55 }}>
          <li>
            <strong>Create a Tailscale account</strong> at <code>https://login.tailscale.com</code> (or run Headscale via <code>TS_CONTROL_URL</code>).
          </li>
          <li>
            <strong>Run <code>rpchat-server init</code></strong> on the server with a Tailscale OAuth client (scopes: <code>auth_keys</code> +{' '}
            <code>devices:core</code>, plus optional <code>dns</code> + <code>policy_file</code> for automatic MagicDNS &amp; ACL setup).
          </li>
          <li>
            <strong>Pair devices</strong>: scan the QR code from <em>Pair phone or desktop…</em> above (or run <code>rpchat-server pair</code> on the
            server). No separate Tailscale VPN app is needed on desktop or phone.
          </li>
        </ol>
      </details>

      {invite ? (
        <Modal title="Pair a phone or desktop" onClose={() => void handleCloseInvite()}>
          <div className="stack" style={{ alignItems: 'center', gap: 12 }}>
            {inviteLeftMs > 0 ? (
              <>
                <QrCode value={invite.qr} size={240} label="Server pairing QR code" />
                <p className="small muted" style={{ textAlign: 'center', margin: 0 }}>
                  Scan this QR code in the Android companion app, or copy the JSON below to pair another desktop. Expires in{' '}
                  <strong>{Math.ceil(inviteLeftMs / 1000)}s</strong>.
                </p>
                <div className="row" style={{ gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => {
                      void navigator.clipboard?.writeText(invite.qr);
                      toast('info', 'Copied pairing JSON');
                    }}
                  >
                    Copy pairing JSON
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => void handleCloseInvite()}>
                    Done
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="small muted">This pairing code has expired.</p>
                <div className="row" style={{ gap: 8 }}>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handleStartDevicePair()}>
                    Generate new code
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => void handleCloseInvite()}>
                    Close
                  </button>
                </div>
              </>
            )}
          </div>
        </Modal>
      ) : null}

      {revoking ? (
        <ConfirmDialog
          title={`Revoke ${revoking.name}?`}
          message="This disconnects the device and invalidates its token. It will need a new pairing code to reconnect."
          confirmLabel="Revoke"
          danger
          onConfirm={() => void handleRevokeClient(revoking)}
          onCancel={() => setRevoking(null)}
        />
      ) : null}
    </section>
  );
}
