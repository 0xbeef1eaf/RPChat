import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_COMPANION_SETTINGS, type AppSettings, type CompanionPairing, type CompanionPushInput, type CompanionStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { formatRelative } from '../../lib/format';
import { toast } from '../../store/actions';
import { Modal } from '../common/Modal';
import { QrCode } from '../common/QrCode';

interface CompanionSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
}

/** Settings → Companion: the phone app's gateway, pairing a phone, and the paired phones. */
export function CompanionSection({ settings, onPatch }: CompanionSectionProps) {
  const companion = settings.companion ?? DEFAULT_COMPANION_SETTINGS;
  const patch = (p: Partial<AppSettings['companion']>) => onPatch({ companion: { ...companion, ...p } });
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [pairing, setPairing] = useState<CompanionPairing | null>(null);
  const [now, setNow] = useState(Date.now());
  const [publicUrl, setPublicUrl] = useState(companion.publicUrl);

  useEffect(() => setPublicUrl(companion.publicUrl), [companion.publicUrl]);

  const load = useCallback(async () => {
    try {
      setStatus(await api().companion.status());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 3000);
    return () => window.clearInterval(t);
  }, [load, companion.enabled, companion.port, companion.publicUrl]);

  // The countdown, and closing the dialog once the phone has paired or the code ran out.
  useEffect(() => {
    if (!pairing) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [pairing]);
  const left = pairing ? Math.max(0, Date.parse(pairing.expiresAt) - now) : 0;
  // The code is used up once a phone presents it: close the dialog then (the pairing question follows).
  const [sawLive, setSawLive] = useState(false);
  useEffect(() => {
    if (!pairing) {
      setSawLive(false);
      return;
    }
    if (status?.pairing) setSawLive(true);
    else if (sawLive && status && left > 0) {
      setPairing(null);
      toast('info', 'The phone read the code. Confirm the pairing when asked.');
    }
  }, [pairing, status, sawLive, left]);

  const pair = async () => {
    try {
      setNow(Date.now());
      setPairing(await api().companion.pair());
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const closePairing = () => {
    setPairing(null);
    void api().companion.cancelPairing().catch(() => undefined);
  };

  const revoke = async (id: string, name: string) => {
    if (!window.confirm(`Revoke ${name}? It will be refused from now on. To use it again, pair it again.`)) return;
    try {
      setStatus(await api().companion.revoke(id));
      toast('info', `${name} revoked.`);
    } catch (err) {
      toast('error', errorMessage(err));
    }
  };

  const mm = Math.floor(left / 60_000);
  const ss = Math.floor((left % 60_000) / 1000);

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        The rpchat companion app shows your chats on your phone, lets you write from there, shows notifications from characters and has a Stop button. Your phone talks to this computer directly, end-to-end encrypted, over Tailscale or your own tunnel. Every character is available on a paired phone.
      </p>

      <div className="field-grid">
        <div className="field">
          <span className="field-label">Gateway</span>
          <label className="check">
            <input type="checkbox" checked={companion.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
            Let paired phones connect
          </label>
          <span className="field-hint">Off by default. Off, nothing listens and no phone can connect.</span>
        </div>
        <div className="field">
          <label htmlFor="companion-port">Port</label>
          <input
            id="companion-port"
            type="number"
            min={1}
            max={65535}
            defaultValue={companion.port}
            key={companion.port}
            onBlur={(e) => {
              const v = Number(e.target.value);
              if (!Number.isInteger(v) || v < 1 || v > 65535) {
                toast('error', 'The port must be 1 to 65535');
                return;
              }
              if (v !== companion.port) void patch({ port: v });
            }}
          />
          <span className="field-hint">Default {DEFAULT_COMPANION_SETTINGS.port}. It listens on your Tailscale address, or on 127.0.0.1 for a tunnel.</span>
        </div>
        <div className="field">
          <label htmlFor="companion-url">Tunnel URL (optional)</label>
          <input
            id="companion-url"
            type="text"
            value={publicUrl}
            placeholder={settings.web.callbackBaseUrl || 'https://desk.example.ts.net'}
            onChange={(e) => setPublicUrl(e.target.value)}
            onBlur={() => {
              const next = publicUrl.trim();
              if (next && !/^https:\/\//i.test(next)) {
                toast('error', 'The tunnel URL must start with https://');
                setPublicUrl(companion.publicUrl);
                return;
              }
              if (next !== companion.publicUrl) void patch({ publicUrl: next });
            }}
          />
          <span className="field-hint">
            A tunnel of yours that forwards to this port. Empty: the web callback URL is used when set (Integrations → Web access), through its tunnel.
          </span>
        </div>
        <div className="field">
          <label htmlFor="companion-expiry">Forget a phone unused for (days)</label>
          <input
            id="companion-expiry"
            type="number"
            min={1}
            max={3650}
            defaultValue={companion.pairingExpiryDays}
            key={companion.pairingExpiryDays}
            onBlur={(e) => {
              const v = Math.round(Number(e.target.value));
              if (Number.isFinite(v) && v >= 1 && v !== companion.pairingExpiryDays) void patch({ pairingExpiryDays: v });
            }}
          />
          <span className="field-hint">Default {DEFAULT_COMPANION_SETTINGS.pairingExpiryDays}. A forgotten phone has to pair again.</span>
        </div>
      </div>

      <div className="card" style={{ padding: '10px 14px' }}>
        <div className="row" style={{ marginBottom: 6 }}>
          <h3 className="grow">Status</h3>
          <button type="button" className="btn btn-sm btn-primary" disabled={!companion.enabled || !status?.running} onClick={() => void pair()}>
            Pair a phone
          </button>
        </div>
        {status ? (
          <dl className="kv small">
            <dt>Gateway</dt>
            <dd>{status.running ? `listening on ${status.hosts.join(', ')} port ${status.port}` : companion.enabled ? <span className="muted">not running</span> : <span className="muted">off</span>}</dd>
            {status.error ? (
              <>
                <dt>Error</dt>
                <dd>{status.error}</dd>
              </>
            ) : null}
            <dt>Tailscale</dt>
            <dd>{status.tailscale.detected ? `detected (${status.tailscale.ip})` : <span className="muted">not detected: install Tailscale on this computer and the phone, or use a tunnel</span>}</dd>
            <dt>Endpoints</dt>
            <dd className="mono">{status.endpoints.join(' · ')}</dd>
          </dl>
        ) : (
          <span className="muted small">Status unavailable.</span>
        )}
      </div>

      <div className="card" style={{ padding: '10px 14px' }}>
        <h3 style={{ marginBottom: 6 }}>Paired phones</h3>
        {status && status.devices.length > 0 ? (
          <table className="table small">
            <thead>
              <tr>
                <th>Name</th>
                <th>Platform</th>
                <th>Last seen</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {status.devices.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td>
                  <td>{d.platform}{d.appVersion ? ` (app ${d.appVersion})` : ''}</td>
                  <td>{d.online ? 'now' : d.lastSeen ? formatRelative(d.lastSeen) : 'never'}</td>
                  <td>
                    {d.online ? 'online' : <span className="muted">offline</span>}
                    {d.battery ? ` · ${Math.round(d.battery.level * 100)}%${d.battery.charging ? ' charging' : ''}` : ''}
                    {d.push ? ` · push (${d.push === 'apns' ? 'APNs' : 'FCM'})` : ''}
                  </td>
                  <td>
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => void revoke(d.id, d.name)}>
                      Revoke
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <span className="muted small">No phone is paired yet.</span>
        )}
      </div>

      <PushCard status={status} onStatus={setStatus} />

      {pairing ? (
        <Modal title="Pair a phone" onClose={closePairing}>
          <div className="stack">
            <p className="small">Open the rpchat companion app on your phone and scan this code. Then confirm the pairing on this computer.</p>
            <div className="row" style={{ justifyContent: 'center' }}>
              <QrCode value={pairing.qr} size={240} label="Scan with the rpchat companion app" />
            </div>
            <p className="small muted" style={{ textAlign: 'center' }}>
              {left > 0 ? `Valid for ${mm}:${String(ss).padStart(2, '0')}. It works once.` : 'This code has expired. Make a new one.'}
            </p>
            <p className="small muted">The phone will try: {pairing.endpoints.join(' · ')}</p>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              {left === 0 ? (
                <button type="button" className="btn" onClick={() => void pair()}>
                  New code
                </button>
              ) : null}
              <button type="button" className="btn" onClick={closePairing}>
                Close
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}

/** Settings → Companion → Push: the user's own APNs key and FCM service account. Stored as secrets, never shown again. */
function PushCard({ status, onStatus }: { status: CompanionStatus | null; onStatus: (s: CompanionStatus) => void }) {
  const push = status?.push;
  const [apns, setApns] = useState({ key: '', keyId: '', teamId: '', bundleId: 'app.rpchat.companion', production: true });
  const [fcm, setFcm] = useState({ serviceAccount: '', projectId: '' });
  const [busy, setBusy] = useState(false);

  const save = async (input: CompanionPushInput, done: string) => {
    setBusy(true);
    try {
      onStatus(await api().companion.setPush(input));
      toast('info', done);
      if (input.apns !== undefined) setApns((a) => ({ ...a, key: '' }));
      if (input.fcm !== undefined) setFcm({ serviceAccount: '', projectId: '' });
    } catch (err) {
      toast('error', errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" style={{ padding: '10px 14px' }}>
      <h3 style={{ marginBottom: 6 }}>Push</h3>
      <p className="muted small">
        Wakes a phone that is not connected when a character writes. The push says only "New message"; the phone then fetches the text from this computer. This computer sends it straight to Apple or Google with your own keys. Nothing goes through an rpchat server. At most one push per phone per minute, and none while Stop has hushed the characters. An Android phone with the background connection on needs no push.
      </p>
      <div className="field-grid">
        <div className="field">
          <span className="field-label">iPhone (APNs)</span>
          <span className="field-hint">
            {push?.apns.configured ? `Stored for ${push.apns.bundleId} (${push.apns.production ? 'production' : 'sandbox'}). Paste again to replace it.` : 'Not set. From your Apple developer account: Keys → a key with Apple Push Notifications service.'}
          </span>
          <textarea rows={3} className="mono" placeholder="-----BEGIN PRIVATE KEY----- (the .p8 file)" value={apns.key} onChange={(e) => setApns({ ...apns, key: e.target.value })} />
          <div className="row" style={{ gap: 8 }}>
            <input type="text" placeholder="Key id" value={apns.keyId} onChange={(e) => setApns({ ...apns, keyId: e.target.value })} />
            <input type="text" placeholder="Team id" value={apns.teamId} onChange={(e) => setApns({ ...apns, teamId: e.target.value })} />
            <input type="text" placeholder="Bundle id" value={apns.bundleId} onChange={(e) => setApns({ ...apns, bundleId: e.target.value })} />
          </div>
          <label className="check">
            <input type="checkbox" checked={apns.production} onChange={(e) => setApns({ ...apns, production: e.target.checked })} />
            Production (TestFlight and installed builds). Off: the sandbox, for builds run from Xcode.
          </label>
          <div className="row" style={{ gap: 8 }}>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || !apns.key.trim()} onClick={() => void save({ apns }, 'APNs key stored.')}>
              Save
            </button>
            {push?.apns.configured ? (
              <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void save({ apns: null }, 'APNs key removed.')}>
                Remove
              </button>
            ) : null}
          </div>
        </div>
        <div className="field">
          <span className="field-label">Android (FCM, optional)</span>
          <span className="field-hint">
            {push?.fcm.configured ? `Stored for project ${push.fcm.projectId}. Paste again to replace it.` : 'Not set. Only for an app built with your own Firebase project: Project settings → Service accounts → Generate new private key.'}
          </span>
          <textarea rows={3} className="mono" placeholder='{ "type": "service_account", ... }' value={fcm.serviceAccount} onChange={(e) => setFcm({ ...fcm, serviceAccount: e.target.value })} />
          <input type="text" placeholder="Project id (empty: the one in the JSON)" value={fcm.projectId} onChange={(e) => setFcm({ ...fcm, projectId: e.target.value })} />
          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy || !fcm.serviceAccount.trim()}
              onClick={() => void save({ fcm: { serviceAccount: fcm.serviceAccount, ...(fcm.projectId.trim() ? { projectId: fcm.projectId.trim() } : {}) } }, 'FCM service account stored.')}
            >
              Save
            </button>
            {push?.fcm.configured ? (
              <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void save({ fcm: null }, 'FCM service account removed.')}>
                Remove
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
