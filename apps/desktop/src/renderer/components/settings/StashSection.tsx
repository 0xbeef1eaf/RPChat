import { useCallback, useEffect, useState } from 'react';
import { DEFAULT_STASH_DENY, DEFAULT_STASH_SETTINGS, type AppSettings, type StashSettings, type StashStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { toast } from '../../store/actions';

interface StashSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
}

/** One deny entry per line, trimmed and lower-cased, without duplicates or blank lines. */
export function parseDenyList(text: string): string[] {
  return [...new Set(text.split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l.length > 0))];
}

function statusText(s: StashStatus | null): string {
  if (!s) return 'Checking…';
  if (!s.enabled) return 'Off.';
  if (!s.hasKey) return 'On, but no API key is set: characters cannot reach it yet.';
  if (!s.registered) return 'Starting…';
  if (s.ok) return `Connected${s.version ? ` to Stash ${s.version}` : ''}: ${s.scenes ?? 0} scenes, ${s.images ?? 0} images.`;
  return `Stash did not answer: ${s.error ?? 'unknown error'}`;
}

/**
 * Settings → Media sources → Stash: the user's Stash library as the `rpchat.stash/library` media
 * source. The server talks to Stash; the API key goes there once and is never shown again.
 */
export function StashSection({ settings, onPatch }: StashSectionProps) {
  const stash: StashSettings = settings.stash ?? DEFAULT_STASH_SETTINGS;
  const patch = (p: Partial<StashSettings>) => onPatch({ stash: { ...stash, ...p } });
  const [status, setStatus] = useState<StashStatus | null>(null);
  const [key, setKey] = useState('');
  const [deny, setDeny] = useState(stash.deny.join('\n'));

  useEffect(() => setDeny(stash.deny.join('\n')), [stash.deny]);

  const load = useCallback(async () => {
    try {
      setStatus(await api().stash.status());
    } catch (err) {
      setStatus({ enabled: stash.enabled, url: stash.url, hasKey: false, registered: false, ok: false, error: errorMessage(err) });
    }
  }, [stash.enabled, stash.url]);

  useEffect(() => {
    void load();
  }, [load, stash.enabled, stash.url, stash.deny]);

  const saveKey = async (value: string | null) => {
    try {
      setStatus(await api().stash.setApiKey(value));
      setKey('');
      toast('info', value ? 'Stash API key saved on the server.' : 'Stash API key removed.');
    } catch (err) {
      toast('error', `Could not save the key: ${errorMessage(err)}`);
    }
  };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <p className="muted small">
        Lets characters search your Stash library through <code>sdk.mediaSources</code> (source <code>rpchat.stash/library</code>): scenes and pictures with their titles, studios, performers and tags, played straight from
        the files on the server. Everything from it counts as explicit.
      </p>

      <label className="row" style={{ gap: 8 }}>
        <input type="checkbox" checked={stash.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
        <span>Use my Stash library</span>
      </label>
      <p className="small" role="status">
        {statusText(status)}{' '}
        <button type="button" className="btn btn-sm" onClick={() => void load()}>
          Test
        </button>
      </p>

      <div className="field-grid">
        <div className="field">
          <label htmlFor="stash-url">Stash address</label>
          <input
            id="stash-url"
            type="url"
            defaultValue={stash.url}
            key={stash.url}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== stash.url) void patch({ url: v });
            }}
          />
          <span className="field-hint">As the server reaches it, e.g. http://127.0.0.1:9999.</span>
        </div>
        <div className="field">
          <label htmlFor="stash-key">API key</label>
          <div className="row" style={{ gap: 8 }}>
            <input id="stash-key" type="password" autoComplete="off" placeholder={status?.hasKey ? 'Saved (enter a new one to replace it)' : 'Not set'} value={key} onChange={(e) => setKey(e.target.value)} />
            <button type="button" className="btn" disabled={!key.trim()} onClick={() => void saveKey(key.trim())}>
              Save
            </button>
            {status?.hasKey ? (
              <button type="button" className="btn" onClick={() => void saveKey(null)}>
                Remove
              </button>
            ) : null}
          </div>
          <span className="field-hint">Stash → Settings → Security → API key. Kept encrypted on the server; it never comes back here.</span>
        </div>
      </div>

      <div className="field">
        <label htmlFor="stash-deny">Never show</label>
        <textarea id="stash-deny" rows={8} value={deny} onChange={(e) => setDeny(e.target.value)} onBlur={() => {
          const next = parseDenyList(deny);
          if (next.join('\n') !== stash.deny.join('\n')) void patch({ deny: next });
        }} />
        <span className="field-hint">
          One word or phrase per line. Anything whose tags, title, details, studio, performers or file path contain one (whole words, any case) never reaches a character.{' '}
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void patch({ deny: [...new Set([...stash.deny, ...DEFAULT_STASH_DENY])] })}>
            Add the defaults back
          </button>
        </span>
      </div>
    </div>
  );
}
