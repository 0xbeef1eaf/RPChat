/**
 * Settings → Server → Policy: the policy the rpchat server pushes to every client it serves.
 *
 * Everyone connected can read it, in the same form the machine policy dialog uses; only a Server Admin can change, apply or clear it.
 * The server validates and enforces whatever is applied — greying the form out here is the courtesy, not the check.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { PolicyFile, ServerPolicyStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { prettyJson } from '../../lib/format';
import type { PolicyDraft } from '../../lib/policy';
import { policyDraftFrom, policyDraftProblems, policyDraftToFile } from '../../lib/policy';
import { reportError, toast } from '../../store/actions';
import { useAppState } from '../../store/store';
import { ConfirmDialog } from '../common/Modal';
import type { PolicyTabId } from './PolicyEditor';
import { PolicyForm, PolicySummary } from './PolicyEditor';

/** What a server-pushed policy actually does on a client: quitting, restrictions, forced settings and the phones. The rest is rpchatd's, per machine. */
const SERVER_POLICY_TABS: readonly PolicyTabId[] = ['app', 'settings', 'phones', 'review'];

export function ServerPolicySection() {
  const status = useAppState((s) => s.serverStatus);
  const connected = status?.state === 'connected';
  const isAdmin = connected && status?.isAdmin === true;

  const [policyStatus, setPolicyStatus] = useState<ServerPolicyStatus | null>(null);
  /** The server's policy as a draft — what Revert goes back to. */
  const [base, setBase] = useState<PolicyDraft | null>(null);
  const [draft, setDraft] = useState<PolicyDraft | null>(null);
  const [tab, setTab] = useState<PolicyTabId>('app');
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const adopt = useCallback((next: ServerPolicyStatus) => {
    setPolicyStatus(next);
    const d = policyDraftFrom(next.policy ?? { version: 1 });
    setBase(d);
    setDraft(d);
  }, []);

  const load = useCallback(async () => {
    if (!connected) {
      setPolicyStatus(null);
      setBase(null);
      setDraft(null);
      return;
    }
    try {
      adopt(await api().server.getPolicy());
      setLoadError(null);
    } catch (err) {
      setLoadError(errorMessage(err));
    }
  }, [adopt, connected]);

  // Re-read on every revision the server pushes, so a reader sees an admin's change as it lands.
  useEffect(() => {
    void load();
  }, [load, status?.policyRevision, status?.isAdmin]);

  const file = useMemo(() => (draft ? policyDraftToFile(draft) : null), [draft]);
  const baseFile = useMemo(() => (base ? policyDraftToFile(base) : null), [base]);
  const dirty = file !== null && baseFile !== null && prettyJson(file) !== prettyJson(baseFile);
  const problems = useMemo(() => (draft && isAdmin ? policyDraftProblems(draft) : []), [draft, isAdmin]);

  const apply = async () => {
    if (!file) return;
    setBusy(true);
    try {
      adopt(await api().server.setPolicy(`${prettyJson(file)}\n`));
      toast('success', 'Server policy applied and pushed to every connected client');
    } catch (err) {
      reportError('The server refused the policy', err);
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setConfirmClear(false);
    setBusy(true);
    try {
      adopt(await api().server.clearPolicy());
      toast('info', 'Server policy cleared');
    } catch (err) {
      reportError('Could not clear the server policy', err);
    } finally {
      setBusy(false);
    }
  };

  const startFromCurrent = async () => {
    setBusy(true);
    try {
      setDraft(policyDraftFrom(JSON.parse(await api().system.policyTemplate()) as PolicyFile));
      toast('info', 'Filled in from the current settings — review and apply');
    } catch (err) {
      reportError('Could not read the current settings', err);
    } finally {
      setBusy(false);
    }
  };

  if (!connected) {
    return (
      <section className="section">
        <h2>Server policy</h2>
        <p className="muted small">Connect to a server (Settings → Server &amp; devices) to see the policy it enforces.</p>
      </section>
    );
  }

  return (
    <section className="section">
      <div className="row" style={{ marginBottom: 6, alignItems: 'center' }}>
        <h2 className="grow" style={{ margin: 0 }}>
          Server policy
        </h2>
        <span className={isAdmin ? 'badge badge-accent' : 'badge'}>{isAdmin ? 'Editable · Server Admin' : 'Read only'}</span>
      </div>
      <p className="muted small" style={{ marginBottom: 10 }}>
        What <strong>{status?.serverName ?? 'the server'}</strong> enforces on every desktop and phone it serves.{' '}
        {policyStatus?.present ? (
          <>
            Revision {policyStatus.revision}
            {policyStatus.managedBy ? (
              <>
                , managed by <strong>{policyStatus.managedBy}</strong>
              </>
            ) : null}
            .
          </>
        ) : (
          'No policy is set, so nothing is forced or restricted.'
        )}{' '}
        Applying a change pushes it to every connected client at once.
      </p>

      {!isAdmin ? (
        <div className="callout small" style={{ marginBottom: 12 }}>
          You can read this policy but not change it — that needs Server Admin. Grant it on the server with{' '}
          <code>rpchat-server admin grant {status?.deviceId ?? '<deviceId>'}</code>.
        </div>
      ) : null}
      {loadError ? (
        <div className="callout callout-danger small" style={{ marginBottom: 12 }}>
          Could not read the server policy: {loadError}
        </div>
      ) : null}

      {isAdmin ? (
        <div className="field">
          <label htmlFor="server-policy-managed-by">Managed by</label>
          <input
            id="server-policy-managed-by"
            type="text"
            placeholder="IT, your name, a team — shown to users wherever a setting is managed"
            value={draft?.managedBy ?? ''}
            disabled={busy || !draft}
            onChange={(e) => draft && setDraft({ ...draft, managedBy: e.target.value })}
          />
        </div>
      ) : null}

      <PolicyForm
        draft={draft}
        setDraft={setDraft}
        disabled={busy || !isAdmin}
        tab={tab}
        onTab={setTab}
        tabs={SERVER_POLICY_TABS}
        scope="server"
        loadingLabel="Reading the server policy…"
        review={
          file ? (
            <div className="stack" style={{ gap: 10 }}>
              <p className="field-hint" style={{ margin: 0 }}>
                {isAdmin ? 'Exactly what Apply sends to the server.' : 'The policy as the server holds it.'} Keys left to the user are simply absent.
              </p>
              <pre className="code policy-json">{prettyJson(file)}</pre>
            </div>
          ) : null
        }
      />

      <PolicySummary draft={draft} />

      {problems.length > 0 ? (
        <div className="callout callout-warning small" style={{ marginTop: 10 }}>
          <strong>Fix these before applying:</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {isAdmin ? (
        <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
          <button type="button" className="btn btn-primary btn-sm" disabled={busy || !draft || !dirty || problems.length > 0} onClick={() => void apply()}>
            {busy ? 'Working…' : 'Apply policy'}
          </button>
          <button type="button" className="btn btn-sm" disabled={busy || !dirty} onClick={() => setDraft(base)}>
            Revert
          </button>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void startFromCurrent()}>
            Start from current settings
          </button>
          {policyStatus?.present ? (
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => setConfirmClear(true)}>
              Clear policy
            </button>
          ) : null}
          {dirty ? <span className="muted small">Unapplied changes</span> : null}
        </div>
      ) : null}

      {confirmClear ? (
        <ConfirmDialog
          title="Clear the server policy?"
          message="Every client is released at once: forced settings become the users' again and every restriction is lifted."
          confirmLabel="Clear policy"
          danger
          onConfirm={() => void clear()}
          onCancel={() => setConfirmClear(false)}
        />
      ) : null}
    </section>
  );
}
