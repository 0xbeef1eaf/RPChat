import { useMemo } from 'react';
import type { AppRestrictions } from '@rp/shared';
import { formatRelative } from '../lib/format';
import type { Session } from '@rp/shared';
import { closeThread, createSession, navigate, openSession, setThreadMuted } from '../store/actions';
import type { RouteName } from '../store/state';
import { useAppState } from '../store/store';
import { Avatar } from './common/Avatar';
import { TypingDots } from './chat/TypingDots';

/** `needs`: the restriction a route depends on — the entry is hidden while the policy withholds it. */
const NAV: Array<{ route: RouteName; label: string; needs?: keyof AppRestrictions }> = [
  { route: 'chat', label: 'Chat' },
  { route: 'packs', label: 'Packs' },
  { route: 'editor', label: 'Pack editor', needs: 'allowPackEditor' },
  { route: 'settings', label: 'Settings' },
  { route: 'log', label: 'Action log', needs: 'allowActionLog' },
  { route: 'sdk', label: 'SDK reference' },
  { route: 'sandbox', label: 'Sandbox', needs: 'allowSandbox' },
];

export function Sidebar() {
  const route = useAppState((s) => s.route);
  const characters = useAppState((s) => s.characters);
  const sessions = useAppState((s) => s.sessions);
  const activeSessionId = useAppState((s) => s.activeSessionId);
  const runtime = useAppState((s) => s.runtime);
  const unread = useAppState((s) => s.unread);
  const appVersion = useAppState((s) => s.appVersion);
  const pendingPermissions = useAppState((s) => s.permissionRequests.length);
  const restrictions = useAppState((s) => s.restrictions);

  // A route the policy withholds is not offered at all; main refuses its channels either way.
  const nav = useMemo(() => NAV.filter((n) => !n.needs || restrictions[n.needs]), [restrictions]);

  // What the character said while the user was on another view — the Chat entry carries the total.
  const unreadTotal = useMemo(() => Object.values(unread).reduce((sum, n) => sum + n, 0), [unread]);

  const characterByRef = useMemo(() => new Map(characters.map((c) => [c.ref, c])), [characters]);

  const typingCharacters = useMemo(() => {
    const refs = new Set<string>();
    for (const s of sessions) {
      if (runtime[s.id]?.turnId != null) refs.add(s.characterRef);
    }
    return refs;
  }, [sessions, runtime]);

  // Threads (`sdk.chat.threads`) sit under their main session; archived ones are not listed.
  const { mains, threadsOf } = useMemo(() => {
    const byParent = new Map<string, Session[]>();
    for (const s of sessions) {
      if (!s.parentId || s.thread?.archived) continue;
      const list = byParent.get(s.parentId) ?? [];
      list.push(s);
      byParent.set(s.parentId, list);
    }
    for (const list of byParent.values()) list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { mains: sessions.filter((s) => !s.parentId), threadsOf: byParent };
  }, [sessions]);

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <span className="brand">rpchat</span>
      </div>
      <nav className="nav" aria-label="Main">
        {nav.map((n) => (
          <button
            key={n.route}
            type="button"
            className="nav-item"
            aria-current={route === n.route ? 'page' : undefined}
            onClick={() => navigate(n.route)}
          >
            {n.label}
            {n.route === 'chat' && pendingPermissions > 0 ? <span className="badge badge-warning">{pendingPermissions}</span> : null}
            {n.route === 'chat' && route !== 'chat' && unreadTotal > 0 ? (
              <span className="badge badge-accent" title={`${unreadTotal} new message(s) while you were elsewhere`}>
                {unreadTotal}
              </span>
            ) : null}
          </button>
        ))}
      </nav>

      <div className="sidebar-section sidebar-characters">
        <div className="sidebar-section-title">
          <span>Characters</span>
        </div>
        <div className="sidebar-list">
          {characters.length === 0 ? (
            <div className="muted small" style={{ padding: '2px 8px' }}>
              No packs installed.
            </div>
          ) : (
            characters.map((c) => {
              const typing = typingCharacters.has(c.ref);
              return (
                <div key={c.ref} className="char-item" onDoubleClick={() => createSession(c.ref)}>
                  <Avatar name={c.name} url={c.avatarUrl} />
                  <div className="item-text">
                    <span className="item-title">{c.name}</span>
                    <span className={typing ? 'item-sub typing-label' : 'item-sub'}>
                      {typing ? 'typing…' : (c.tagline ?? c.packName)}
                    </span>
                  </div>
                  {typing ? <TypingDots size="sm" /> : null}
                  <button
                    type="button"
                    className="btn btn-icon btn-sm"
                    title={`Open chat with ${c.name}`}
                    aria-label={`Open chat with ${c.name}`}
                    onClick={() => createSession(c.ref)}
                  >
                    ›
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>

      <div className="sidebar-section sidebar-sessions">
        <div className="sidebar-section-title">
          <span>Sessions</span>
        </div>
        <div className="sidebar-list">
          {mains.length === 0 ? (
            <div className="muted small" style={{ padding: '2px 8px' }}>
              No sessions yet.
            </div>
          ) : (
            mains.map((s) => {
              const c = characterByRef.get(s.characterRef);
              const running = runtime[s.id]?.turnId != null;
              const unseen = unread[s.id] ?? 0;
              const threads = threadsOf.get(s.id) ?? [];
              return (
                <div key={s.id} className="session-group">
                <button
                  type="button"
                  className="session-item"
                  aria-current={s.id === activeSessionId && route === 'chat' ? 'true' : undefined}
                  onClick={() => openSession(s.id)}
                >
                  <Avatar name={c?.name ?? '?'} url={c?.avatarUrl} />
                  <div className="item-text">
                    <span className="item-title">{s.title}</span>
                    <span className={running ? 'item-sub typing-label' : 'item-sub'}>
                      {running ? 'typing…' : (s.lastMessagePreview ?? c?.name ?? s.characterRef)}
                    </span>
                  </div>
                  {unseen > 0 ? (
                    <span className="badge badge-accent" title={`${unseen} message(s) you have not read`}>
                      {unseen}
                    </span>
                  ) : null}
                  {running ? <TypingDots size="sm" /> : <span className="item-meta">{formatRelative(s.updatedAt)}</span>}
                </button>
                {threads.length > 0 ? (
                  <div className="thread-list" role="group" aria-label={`Threads of ${c?.name ?? s.title}`}>
                    {threads.map((t) => {
                      const threadUnseen = unread[t.id] ?? 0;
                      const threadRunning = runtime[t.id]?.turnId != null;
                      const muted = t.thread?.muted === true;
                      return (
                        <div key={t.id} className="thread-item" aria-current={t.id === activeSessionId && route === 'chat' ? 'true' : undefined}>
                          <button
                            type="button"
                            className="thread-open"
                            onClick={() => openSession(t.id)}
                            title={threadRunning ? `${c?.name ?? t.title} is typing…` : (t.lastMessagePreview ?? t.title)}
                          >
                            <span className="thread-icon" aria-hidden="true">{t.thread?.icon ?? '#'}</span>
                            <span className="item-title">{t.title}</span>
                            {threadUnseen > 0 ? <span className="badge badge-accent">{threadUnseen}</span> : null}
                            {threadRunning ? <TypingDots size="sm" label={`${t.title} is typing`} /> : null}
                          </button>
                          <button
                            type="button"
                            className="btn btn-icon btn-sm thread-action"
                            aria-pressed={muted}
                            title={muted ? 'Unmute: notifications for this thread come back' : 'Mute: no notifications for this thread'}
                            aria-label={muted ? `Unmute ${t.title}` : `Mute ${t.title}`}
                            onClick={() => void setThreadMuted(t.id, !muted)}
                          >
                            {muted ? '🔕' : '🔔'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-icon btn-sm thread-action"
                            title={`Close ${t.title}: it is archived, and ${c?.name ?? 'the character'} can open it again`}
                            aria-label={`Close ${t.title}`}
                            onClick={() => void closeThread(t.id)}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                </div>
              );
            })
          )}
        </div>
      </div>
      <div className="sidebar-footer">{appVersion ? `v${appVersion}` : ''}</div>
    </aside>
  );
}
