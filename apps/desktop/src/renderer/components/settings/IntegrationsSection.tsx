import { useCallback, useEffect, useState } from 'react';
import type { AppSettings, MessagingChannel, TelegramChat, WebCallbackStatus } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { channelForEditing, channelForSaving, channelOwner, channelSummary } from '../../lib/messaging';
import { useAppState } from '../../store/store';
import { StringListEditor } from '../common/StringListEditor';
import { ManagedBadge, useManaged } from './Managed';

interface IntegrationsSectionProps {
  settings: AppSettings;
  onPatch: (patch: Partial<AppSettings>) => Promise<boolean>;
  NumberField: (props: { id: string; label: string; value: number; hint?: string; min?: number; step?: number; path?: string; onCommit: (v: number) => void }) => React.JSX.Element;
}

const KINDS: Array<{ value: MessagingChannel['kind']; label: string; hint: string }> = [
  { value: 'discord', label: 'Discord webhook', hint: 'Webhook URL from the channel settings.' },
  { value: 'slack', label: 'Slack webhook', hint: 'Incoming webhook URL.' },
  { value: 'telegram', label: 'Telegram bot', hint: 'The bot token from @BotFather, plus the chat to send to.' },
  { value: 'generic-json', label: 'Generic JSON POST', hint: 'POSTs {"text": …} to the URL.' },
  { value: 'command', label: 'Command', hint: 'Runs a command template with {text} and {channel}.' },
];

export function IntegrationsSection({ settings, onPatch, NumberField }: IntegrationsSectionProps) {
  const web = settings.web;
  const desktop = settings.desktop;
  const channels = settings.messaging?.channels ?? [];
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

      <section>
        <h3>Messaging channels</h3>
        <p className="field-hint" style={{ marginBottom: 8 }}>
          Where <code>sdk.messaging.send(channel, text)</code> can deliver. Sending is marked dangerous and audited; without channels the
          character gets a NOT_FOUND error pointing here. Pick a <em>character</em> for a channel to make it that character&apos;s own
          thread: only it can use the channel, and <code>sdk.messaging.notify(text)</code> sends there. With one Telegram bot per character
          (each with its own name and picture, set in <code>@BotFather</code>), every character gets a chat of its own.
        </p>
        <ChannelsEditor channels={channels} onChange={(list) => onPatch({ messaging: { ...settings.messaging, channels: list } })} />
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

function ChannelsEditor({ channels, onChange }: { channels: MessagingChannel[]; onChange: (c: MessagingChannel[]) => Promise<boolean> }) {
  const [editing, setEditing] = useState<MessagingChannel | null>(null);
  const [isNew, setIsNew] = useState(false);
  const characters = useAppState((s) => s.characters);

  const save = async () => {
    if (!editing) return;
    const clean = channelForSaving(editing);
    if (!clean.name) return;
    const next = isNew ? [...channels.filter((c) => c.name !== clean.name), clean] : channels.map((c) => (c.name === editing.name ? clean : c));
    if (await onChange(next)) setEditing(null);
  };

  return (
    <div className="stack">
      {channels.length === 0 && !editing ? <span className="muted small">No channels configured.</span> : null}
      {channels.map((c) => (
        <div key={c.name} className="provider-row">
          <div className="item-text">
            <span className="item-title">
              {c.name}
              {c.character ? <span className="muted small"> · {channelOwner(c, characters)}&apos;s own</span> : null}
            </span>
            <span className="item-sub">{channelSummary(c)}</span>
          </div>
          <button type="button" className="btn btn-sm" onClick={() => (setEditing(channelForEditing(c)), setIsNew(false))} disabled={editing !== null}>
            Edit
          </button>
          <button type="button" className="btn btn-sm btn-danger" onClick={() => onChange(channels.filter((x) => x.name !== c.name))} disabled={editing !== null}>
            Remove
          </button>
        </div>
      ))}
      {editing ? (
        <div className="card stack" style={{ padding: '10px 12px' }}>
          <div className="field-grid">
            <div className="field">
              <label htmlFor="ch-name">Name</label>
              <input id="ch-name" type="text" value={editing.name} disabled={!isNew} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="ch-kind">Kind</label>
              <select id="ch-kind" value={editing.kind} onChange={(e) => setEditing({ ...editing, kind: e.target.value as MessagingChannel['kind'] })}>
                {KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
              <span className="field-hint">{KINDS.find((k) => k.value === editing.kind)?.hint}</span>
            </div>
            <div className="field">
              <label htmlFor="ch-character">Character</label>
              <select id="ch-character" value={editing.character ?? ''} onChange={(e) => setEditing({ ...editing, character: e.target.value || undefined })}>
                <option value="">Shared by every character</option>
                {characters.map((c) => (
                  <option key={c.ref} value={c.ref}>
                    {c.name} ({c.packName})
                  </option>
                ))}
                {editing.character && !characters.some((c) => c.ref === editing.character) ? (
                  <option value={editing.character}>{editing.character} (not installed)</option>
                ) : null}
              </select>
              <span className="field-hint">
                {editing.character
                  ? 'Only this character sees and sends to this channel — its own thread.'
                  : 'Every character can send here, so their messages share one thread.'}
              </span>
            </div>
            {editing.kind === 'command' ? (
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <label htmlFor="ch-cmd">Command</label>
                <input
                  id="ch-cmd"
                  type="text"
                  className="mono"
                  value={editing.command?.command ?? ''}
                  placeholder='notify-send "{channel}" "{text}"'
                  onChange={(e) => setEditing({ ...editing, command: { ...editing.command, command: e.target.value } })}
                />
                <label className="check small">
                  <input type="checkbox" checked={Boolean(editing.command?.shell)} onChange={(e) => setEditing({ ...editing, command: { command: editing.command?.command ?? '', shell: e.target.checked } })} />
                  Run through the platform shell
                </label>
              </div>
            ) : editing.kind === 'telegram' ? (
              <TelegramFields channel={editing} onChange={setEditing} />
            ) : (
              <div className="field" style={{ gridColumn: '1 / -1' }}>
                <label htmlFor="ch-url">URL</label>
                <input id="ch-url" type="url" className="mono" value={editing.url ?? ''} placeholder="https://…" onChange={(e) => setEditing({ ...editing, url: e.target.value })} />
              </div>
            )}
          </div>
          <div className="form-actions">
            <button type="button" className="btn btn-sm" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn-sm btn-primary" onClick={save} disabled={!editing.name.trim()}>
              Save
            </button>
          </div>
        </div>
      ) : (
        <div>
          <button type="button" className="btn btn-sm" onClick={() => (setEditing({ name: '', kind: 'discord' }), setIsNew(true))}>
            Add channel
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Token and recipient for a Telegram bot. Telegram will not tell a bot which chats exist, so the
 * chat id only becomes knowable once someone has written to the bot: "Find chats" asks the bot for
 * its recent updates and offers whatever chats turn up.
 */
function TelegramFields({ channel, onChange }: { channel: MessagingChannel; onChange: (c: MessagingChannel) => void }) {
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [chats, setChats] = useState<TelegramChat[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const token = channel.token ?? '';

  const findChats = async () => {
    setBusy(true);
    setError(null);
    setChats(null);
    try {
      setChats(await api().settings.telegramChats(token));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="field" style={{ gridColumn: '1 / -1' }}>
        <label htmlFor="ch-token">Bot token</label>
        <div className="input-with-btn">
          <input
            id="ch-token"
            type={showToken ? 'text' : 'password'}
            className="mono"
            autoComplete="off"
            value={token}
            placeholder="123456789:AAE…"
            onChange={(e) => onChange({ ...channel, token: e.target.value })}
          />
          <button type="button" className="btn btn-sm" onClick={() => setShowToken((v) => !v)} aria-pressed={showToken}>
            {showToken ? 'Hide' : 'Show'}
          </button>
        </div>
        <span className="field-hint">
          Message <code>@BotFather</code> on Telegram, send <code>/newbot</code>, and it replies with this token.
        </span>
      </div>
      <div className="field" style={{ gridColumn: '1 / -1' }}>
        <label htmlFor="ch-chat">Send to (chat id)</label>
        <div className="input-with-btn">
          <input
            id="ch-chat"
            type="text"
            className="mono"
            value={channel.chatId ?? ''}
            placeholder="123456789 or @mychannel"
            onChange={(e) => onChange({ ...channel, chatId: e.target.value })}
          />
          <button type="button" className="btn btn-sm" onClick={findChats} disabled={busy || !token.trim()}>
            {busy ? 'Looking…' : 'Find chats'}
          </button>
        </div>
        <span className="field-hint">
          Your own chat with the bot, a group it was added to, or <code>@name</code> for a public channel. Say hello to the bot in Telegram
          first, then press Find chats — a bot cannot see a chat that has never written to it.
        </span>
        {error ? <div className="callout callout-danger">{error}</div> : null}
        {chats ? (
          chats.length === 0 ? (
            <span className="field-hint">
              No chats yet. Open Telegram, send the bot any message (or add it to the group and post there), then try again.
            </span>
          ) : (
            <div className="stack" style={{ gap: 4, marginTop: 4 }}>
              {chats.map((c) => (
                <button key={c.id} type="button" className="btn btn-sm" onClick={() => onChange({ ...channel, chatId: c.id })}>
                  {c.title} · {c.type} · <span className="mono">{c.id}</span>
                </button>
              ))}
            </div>
          )
        ) : null}
      </div>
      {channel.character ? (
        <div className="field" style={{ gridColumn: '1 / -1' }}>
          <label className="check">
            <input type="checkbox" checked={channel.receive !== false} onChange={(e) => onChange({ ...channel, receive: e.target.checked ? undefined : false })} />
            Let me reply from Telegram
          </label>
          <span className="field-hint">
            What you write in this chat reaches the character&apos;s chat here, and its answer comes back to the thread. Only this chat is
            listened to; anyone else who messages the bot is ignored. The app has to be running — messages sent while it is closed arrive
            when it starts (Telegram keeps them for a day). In a group, the bot only sees ordinary messages with <em>Group Privacy</em> turned
            off in <code>@BotFather</code> (or when it is a group admin).
          </span>
        </div>
      ) : null}
    </>
  );
}
