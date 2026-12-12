import { useEffect } from 'react';
import { api } from '../api';
import { trackAppActivity } from '../lib/activity';
import { bootstrap, navigate, openSettings } from '../store/actions';
import { useAppState } from '../store/store';
import { ActionLogView } from '../views/ActionLogView';
import { ChatView } from '../views/ChatView';
import { EditorView } from '../views/editor/EditorView';
import { PacksView } from '../views/PacksView';
import { SandboxView } from '../views/SandboxView';
import { SdkReferenceView } from '../views/SdkReferenceView';
import { SettingsView } from '../views/SettingsView';
import { MemoriesPanel } from './memory/MemoriesPanel';
import { CliInstallModal } from './packs/CliInstallModal';
import { PermissionModal } from './modals/PermissionModal';
import { UiPromptModal } from './modals/UiPromptModal';
import { Sidebar } from './Sidebar';
import { ErrorBoundary } from './common/ErrorBoundary';
import { Toasts } from './common/Toasts';
import { TailnetPath } from './settings/TailnetPath';

const SHORTCUTS: Record<string, Parameters<typeof navigate>[0]> = { '1': 'chat', '2': 'packs', '3': 'editor', '4': 'settings', '5': 'log', '6': 'sdk', '7': 'sandbox' };

export function App() {
  const route = useAppState((s) => s.route);
  const booting = useAppState((s) => s.booting);
  const bootError = useAppState((s) => s.bootError);
  const serverStatus = useAppState((s) => s.serverStatus);
  const editorVisited = useAppState((s) => s.editor.visited);

  useEffect(() => {
    void bootstrap();
  }, []);

  // The app's own idle timer: main only learns that the user is here if we tell it (see lib/activity).
  useEffect(
    () =>
      trackAppActivity(window, {
        send: (kind) => void api().app.activity(kind).catch(() => undefined),
      }),
    [],
  );

  // Ctrl/Cmd + 1..7 switches views.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const r = SHORTCUTS[e.key];
      if (r) {
        e.preventDefault();
        navigate(r);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (booting) {
    return (
      <div className="boot">
        <span className="spinner" /> Starting…
      </div>
    );
  }

  return (
    <div className="app">
      <Sidebar />
      <main className="main">
        {serverStatus && serverStatus.state !== 'connected' ? (
          <div className="callout callout-warning row" style={{ margin: 12, alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <span>
              <strong>Server {serverStatus.state}:</strong>{' '}
              {serverStatus.tailnetAuthUrl
                ? 'Sign in to Tailscale to authorize this desktop node.'
                : serverStatus.state === 'unpaired'
                  ? 'Pair this desktop client with an rpchat server to load characters, sessions, settings and policy.'
                  : serverStatus.lastError ?? 'Reconnecting to the rpchat server…'}
              {serverStatus.state !== 'unpaired' && !serverStatus.tailnetAuthUrl ? <TailnetPath path={serverStatus.tailnetPath} compact /> : null}
            </span>
            <div className="row" style={{ gap: 8 }}>
              {serverStatus.tailnetAuthUrl ? (
                <a className="btn btn-primary btn-sm" href={serverStatus.tailnetAuthUrl} target="_blank" rel="noreferrer">
                  Sign in to Tailscale
                </a>
              ) : null}
              <button type="button" className="btn btn-primary btn-sm" onClick={() => openSettings('server')}>
                Server settings
              </button>
            </div>
          </div>
        ) : null}
        {bootError ? (
          <div className="callout callout-danger" style={{ margin: 12 }}>
            Some data failed to load: {bootError}
          </div>
        ) : null}
        <ErrorBoundary label="This view" resetKey={route}>
          {route === 'chat' ? <ChatView /> : null}
          {route === 'packs' ? <PacksView /> : null}
          {editorVisited ? <EditorView active={route === 'editor'} /> : null}
          {route === 'settings' ? <SettingsView /> : null}
          {route === 'log' ? <ActionLogView /> : null}
          {route === 'sdk' ? <SdkReferenceView /> : null}
          {route === 'sandbox' ? <SandboxView /> : null}
        </ErrorBoundary>
      </main>
      <MemoriesPanel />
      <PermissionModal />
      <UiPromptModal />
      <CliInstallModal />
      <Toasts />
    </div>
  );
}
