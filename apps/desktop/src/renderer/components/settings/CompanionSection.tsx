import { useCallback, useEffect, useState } from 'react';
import { COMPANION_CONNECTIONS, DEFAULT_COMPANION_SETTINGS, tunnelLabelFrom, type AppSettings, type CompanionActiveConnection, type CompanionConnection, type CompanionDeviceGuard, type CompanionPairing, type CompanionPushInput, type CompanionStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { formatRelative } from '../../lib/format';
import { toast } from '../../store/actions';
import { Modal } from '../common/Modal';
import { QrCode } from '../common/QrCode';

const CONNECTION_LABELS: Record<CompanionConnection, string> = {
  auto: 'Automatic: Cloudflare when cloudflared is set up, else Tailscale',
  tailscale: 'Tailscale',
  cloudflare: 'Cloudflare tunnel (named)',
  'quick-tunnel': 'Cloudflare quick tunnel (temporary)',
  'own-url': 'My own tunnel URL',
};

const ACTIVE_LABELS: Record<CompanionActiveConnection, string> = {
  tailscale: 'Tailscale',
  cloudflare: 'Cloudflare tunnel',
  'quick-tunnel': 'Cloudflare quick tunnel',
  'own-url': 'Your own tunnel URL',
};

function randomLabel(): string {
  return tunnelLabelFrom(crypto.getRandomValues(new Uint8Array(8)));
}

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
  const [hostname, setHostname] = useState(companion.cloudflareHostname ?? '');
  const [token, setToken] = useState('');
  const [domain, setDomain] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [suggested] = useState(randomLabel);

  useEffect(() => setPublicUrl(companion.publicUrl), [companion.publicUrl]);
  useEffect(() => setHostname(companion.cloudflareHostname ?? ''), [companion.cloudflareHostname]);

  /** Runs one of the Cloudflare actions, showing its error (cloudflared's own words) as a toast. */
  const act = async (name: string, fn: () => Promise<CompanionStatus>, done?: string) => {
    setBusy(name);
    try {
      setStatus(await fn());
      if (done) toast('info', done);
      return true;
    } catch (err) {
      toast('error', errorMessage(err));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const tunnel = status?.tunnel;
  const mode = companion.connection ?? 'auto';
  const showCloudflare = mode === 'cloudflare' || (mode === 'auto' && tunnel?.active === 'cloudflare');
  const loginFlavour = Boolean(tunnel?.originCert) && !tunnel?.tokenSet;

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
  }, [load, companion.enabled, companion.port, companion.publicUrl, companion.connection, companion.cloudflareHostname]);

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
        The rpchat companion app shows your chats on your phone, lets you write from there, shows notifications from characters and has a Stop button. Your phone talks to this computer end-to-end encrypted, through a Cloudflare tunnel, Tailscale or your own tunnel. Every character is available on a paired phone.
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
          <span className="field-hint">Default {DEFAULT_COMPANION_SETTINGS.port}. It listens on your Tailscale address, and on 127.0.0.1 for a tunnel.</span>
        </div>
        <div className="field">
          <label htmlFor="companion-connection">Connection</label>
          <select id="companion-connection" value={mode} onChange={(e) => void patch({ connection: e.target.value as CompanionConnection })}>
            {COMPANION_CONNECTIONS.map((c) => (
              <option key={c} value={c}>
                {CONNECTION_LABELS[c]}
              </option>
            ))}
          </select>
          <span className="field-hint">
            {tunnel ? (
              <>
                In use: {ACTIVE_LABELS[tunnel.active]} ({tunnel.reason}).
              </>
            ) : null}{' '}
            Tailscale is listed as a fallback whenever it is running.
          </span>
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

      {tunnel ? (
        <div className="card" style={{ padding: '10px 14px' }}>
          <div className="row" style={{ marginBottom: 6 }}>
            <h3 className="grow">cloudflared</h3>
            {tunnel.cloudflared.source !== 'managed' && tunnel.cloudflared.install.state !== 'unsupported' ? (
              <button type="button" className="btn btn-sm" disabled={busy !== null || tunnel.cloudflared.install.state === 'downloading'} onClick={() => void act('install', () => api().companion.installCloudflared(), 'cloudflared is installed.')}>
                {tunnel.cloudflared.install.state === 'downloading' ? 'Downloading…' : `Install cloudflared ${tunnel.cloudflared.pinned}`}
              </button>
            ) : null}
          </div>
          <p className="small">
            {tunnel.cloudflared.source === 'none'
              ? 'Not installed. Install it here (a pinned, checksum-verified download) or with your package manager.'
              : `${tunnel.cloudflared.version ? `Version ${tunnel.cloudflared.version}` : 'Installed'} (${tunnel.cloudflared.source === 'managed' ? "the app's own copy" : 'from your PATH'}: ${tunnel.cloudflared.path}).`}
            {tunnel.cloudflared.install.state === 'downloading' && tunnel.cloudflared.install.total
              ? ` Downloading ${Math.round(((tunnel.cloudflared.install.received ?? 0) / tunnel.cloudflared.install.total) * 100)}%.`
              : ''}
            {tunnel.cloudflared.install.state === 'failed' ? ` The last download failed: ${tunnel.cloudflared.install.error}` : ''}
          </p>

          {showCloudflare ? (
            <div className="stack" style={{ gap: 10, marginTop: 8 }}>
              {loginFlavour ? (
                <>
                  <p className="small">
                    cloudflared is logged in ({tunnel.originCert}). The app makes a tunnel called rpchat-companion and gives it a random address that stays the same.
                  </p>
                  {!tunnel.zone && !tunnel.hostname ? (
                    <div className="field">
                      <label htmlFor="companion-cf-domain">Domain (only if asked)</label>
                      <input id="companion-cf-domain" type="text" value={domain} placeholder="example.com" onChange={(e) => setDomain(e.target.value)} />
                      <span className="field-hint">The domain you picked when you ran cloudflared tunnel login. The app tries to look it up first.</span>
                    </div>
                  ) : null}
                  <div className="row" style={{ gap: 8 }}>
                    <span className="grow small">{tunnel.hostname ? <span className="mono">{tunnel.hostname}</span> : <span className="muted">Not set up yet.</span>}</span>
                    <button type="button" className="btn btn-sm btn-primary" disabled={busy !== null} onClick={() => void act('setup', () => api().companion.setupCloudflare(domain.trim() || undefined), 'The Cloudflare tunnel is set up.')}>
                      {busy === 'setup' ? 'Setting up…' : tunnel.hostname ? 'Set up again' : 'Set up tunnel'}
                    </button>
                    {tunnel.hostname ? (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => {
                          if (!window.confirm('Make a new random address? Paired phones will not find this computer any more and must be paired again.')) return;
                          void act('new', () => api().companion.newCloudflareAddress(), 'New address set. Pair your phones again.');
                        }}
                      >
                        New address
                      </button>
                    ) : null}
                  </div>
                </>
              ) : null}

              <div className="field-grid">
                <div className="field">
                  <label htmlFor="companion-cf-token">Tunnel token{tunnel.tokenSet ? ' (saved)' : ''}</label>
                  <div className="row" style={{ gap: 8 }}>
                    <input
                      id="companion-cf-token"
                      className="grow"
                      type="password"
                      autoComplete="off"
                      value={token}
                      placeholder={tunnel.tokenSet ? '•••••••• saved' : 'eyJ…'}
                      onChange={(e) => setToken(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null || !token.trim()}
                      onClick={() =>
                        void act('token', () => api().companion.setCloudflareToken(token), 'Tunnel token saved.').then((ok) => {
                          if (ok) setToken('');
                        })
                      }
                    >
                      Save
                    </button>
                    {tunnel.tokenSet ? (
                      <button type="button" className="btn btn-sm btn-danger" disabled={busy !== null} onClick={() => void act('token', () => api().companion.setCloudflareToken(null), 'Tunnel token removed.')}>
                        Remove
                      </button>
                    ) : null}
                  </div>
                  <span className="field-hint">
                    {loginFlavour ? 'Not needed while cloudflared is logged in. ' : ''}From the Cloudflare Zero Trust dashboard (Networks → Tunnels). You can paste the whole install command. It is kept encrypted on this computer.
                  </span>
                </div>
                {tunnel.tokenSet || !loginFlavour ? (
                  <div className="field">
                    <label htmlFor="companion-cf-host">Public hostname</label>
                    <input
                      id="companion-cf-host"
                      type="text"
                      value={hostname}
                      placeholder={`${suggested}.example.com`}
                      onChange={(e) => setHostname(e.target.value)}
                      onBlur={() => {
                        const next = hostname.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
                        if (next !== (companion.cloudflareHostname ?? '')) void patch({ cloudflareHostname: next });
                      }}
                    />
                    <span className="field-hint">
                      The hostname you gave the tunnel in the dashboard, with service http://127.0.0.1:{status?.port ?? companion.port}. A hard-to-guess name is best, for example{' '}
                      <button type="button" className="btn btn-sm btn-ghost mono" onClick={() => void navigator.clipboard?.writeText(suggested).then(() => toast('info', 'Copied.'))}>
                        {suggested}
                      </button>
                      .
                    </span>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          {mode === 'quick-tunnel' ? (
            <p className="small" style={{ marginTop: 8 }}>
              A quick tunnel needs no account, but its address changes every time the app starts. After a restart, pair your phone again. Use it for testing; for every day, use a named tunnel.
            </p>
          ) : null}
        </div>
      ) : null}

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
            {tunnel ? (
              <>
                <dt>Connection</dt>
                <dd>
                  {ACTIVE_LABELS[tunnel.active]} ({tunnel.reason})
                  {tunnel.state !== 'off' ? ` · ${tunnel.state === 'connected' ? 'connected' : tunnel.state === 'starting' ? 'starting…' : 'error'}` : ''}
                  {tunnel.quickUrl ? <span className="mono"> · {tunnel.quickUrl}</span> : null}
                </dd>
                {tunnel.error ? (
                  <>
                    <dt>Tunnel</dt>
                    <dd>{tunnel.error}</dd>
                  </>
                ) : null}
                {tunnel.dnsWarning ? (
                  <>
                    <dt>Old address</dt>
                    <dd>{tunnel.dnsWarning}</dd>
                  </>
                ) : null}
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
                    {d.guard ? (
                      <div className={d.guard.problems?.length ? 'callout-danger small' : 'muted small'} title={(d.guard.problems ?? []).join('\n')}>
                        {companionGuardLine(d.guard)}
                      </div>
                    ) : null}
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

/** Pure: Settings → Companion's line about what the policy engaged on one phone. */
export function companionGuardLine(g: CompanionDeviceGuard): string {
  const owner =
    g.deviceOwner === 'owner'
      ? [g.uninstallBlocked ? 'no uninstall' : '', g.forceStopBlocked ? 'no force stop' : '', g.permissionsLocked ? `${g.permissionsLocked} permission${g.permissionsLocked === 1 ? '' : 's'} locked` : '', g.safeBootBlocked ? 'no safe mode' : '', g.factoryResetBlocked ? 'no factory reset' : '', g.debuggingBlocked ? 'no USB debugging' : '']
          .filter(Boolean)
          .join(', ') || 'device owner, nothing blocked'
      : g.deviceOwner === 'none'
        ? 'not the device owner'
        : 'no device-owner support';
  const problems = g.problems?.length ? ` — ${g.problems.length} problem${g.problems.length === 1 ? '' : 's'} (hover)` : '';
  return `Policy ${g.applied ? 'applied' : 'not applied'} · ${owner}${problems}`;
}
