/**
 * Side-effecting operations: talk to `window.rp`, then commit results to the
 * store through the pure reducers. Components call these; they never call the
 * API directly except for one-off reads that do not touch shared state.
 */
import type { AppRestrictions, CharacterRef, CliInstallNotice, PackInspection, PermissionDecision, PolicySnapshot, Session, SessionId, UiPromptAnswer } from '@rp/shared';
import { clampChatZoom, cliInstallNoticeText } from '@rp/shared';
import { api, errorMessage } from '../api';
import { truncate } from '../lib/format';
import { applyTheme } from '../lib/theme';
import { newId } from '../lib/ids';
import { ROUTE_NEEDS, applyUiSnapshot, uiSnapshotOf } from '../lib/ui-snapshot';
import {
  applyChatEvent,
  clearExchanges,
  clearUnread,
  closeMemoriesPanel,
  openMemoriesPanel,
  dequeuePermissionRequest,
  dequeueUiPrompt,
  enqueuePermissionRequest,
  enqueueUiPrompt,
  pushToast,
  removeSession as removeSessionReducer,
  removeToast,
  setMessages,
  setQueued,
  setSessions,
  upsertSession,
} from './reducers';
import type { AppState, MemoriesPanelTarget, RouteName, SettingsTab, Toast } from './state';
import { appStore, update } from './store';

export function toast(kind: Toast['kind'], text: string, ttlMs = kind === 'error' ? 8000 : 3500): void {
  const id = newId('toast');
  update((s) => pushToast(s, { id, kind, text }));
  window.setTimeout(() => update((s) => removeToast(s, id)), ttlMs);
}

export function dismissToast(id: string): void {
  update((s) => removeToast(s, id));
}

export function reportError(context: string, err: unknown): void {
  const msg = errorMessage(err);
  console.error(context, err);
  toast('error', `${context}: ${msg}`);
}


export function navigate(route: RouteName): void {
  update((s) => {
    if (s.route === route) return s;
    // The nav hides these, but a stale deep link or a keyboard shortcut must not reach them either.
    const needs = ROUTE_NEEDS[route];
    if (needs && !s.restrictions[needs]) return s;
    const editor = route === 'editor' && !s.editor.visited ? { ...s.editor, visited: true } : s.editor;
    const next = { ...s, route, editor };
    // Coming back to the chat is reading it.
    return route === 'chat' && next.activeSessionId ? clearUnread(next, next.activeSessionId) : next;
  });
}

/** Open the Settings view on one tab (e.g. `openSettings('permissions')` from a pack card). */
export function openSettings(tab: SettingsTab): void {
  update((s) => ({ ...s, settingsTab: tab }));
  navigate('settings');
}

/** The Settings view switched tabs (remembered across a restart). */
export function setSettingsTabShown(tab: SettingsTab): void {
  update((s) => (s.settingsTabShown === tab ? s : { ...s, settingsTabShown: tab }));
}

/** The composer's unsent text for a session changed. */
export function setDraft(sessionId: SessionId, text: string): void {
  update((s) => {
    if ((s.drafts[sessionId] ?? '') === text) return s;
    const drafts = { ...s.drafts };
    if (text.length > 0) drafts[sessionId] = text;
    else delete drafts[sessionId];
    return { ...s, drafts };
  });
}

export function setEditorLocation(patch: Partial<Omit<AppState['editor'], 'visited'>>): void {
  update((s) => ({ ...s, editor: { ...s.editor, ...patch } }));
}

export async function refreshSettings(): Promise<void> {
  const rp = api();
  const [settings, managed] = await Promise.all([
    rp.settings.get(),
    rp.settings.managed().catch((err: unknown) => {
      console.warn('settings.managed failed', err);
      return [] as string[];
    }),
  ]);
  update((s) => ({ ...s, settings, managed }));
  applyTheme(settings.theme);
}

/** What the system policy forbids; permissive defaults when the call fails (main still enforces). */
export async function refreshRestrictions(): Promise<void> {
  const restrictions = await api()
    .app.restrictions()
    .catch((err: unknown) => {
      console.warn('app.restrictions failed', err);
      return null;
    });
  if (restrictions) update((s) => ({ ...s, restrictions }));
}

/**
 * A policy that changed while the app was running (`app.onPolicyChange`): adopt what it now
 * forbids, leave a view it withdrew, and re-read the settings — main resolves the forced values
 * into them, so the managed fields and their values arrive together.
 */
export function applyPolicySnapshot(snapshot: PolicySnapshot): void {
  const before = appStore.getState().restrictions;
  update((s) => {
    const needs = ROUTE_NEEDS[s.route];
    // The view the policy just withheld is open: step back to the chat rather than sit on a
    // screen whose every action main would now refuse.
    const route: RouteName = needs && !snapshot.restrictions[needs] ? 'chat' : s.route;
    return { ...s, restrictions: snapshot.restrictions, managed: snapshot.managed, route };
  });
  const changed = (Object.keys(snapshot.restrictions) as Array<keyof AppRestrictions>).some((k) => snapshot.restrictions[k] !== before[k]);
  if (changed) toast('info', `The system policy changed${snapshot.managedBy ? ` (managed by ${snapshot.managedBy})` : ''}: what this app allows was updated.`, 6000);
  void refreshSettings().catch((err: unknown) => console.warn('settings refresh after a policy change failed', err));
  void enterRequiredSession().catch((err: unknown) => console.warn('entering the required session after a policy change failed', err));
}

export async function refreshCapabilities(): Promise<void> {
  const capabilities = await api().capabilities.list();
  update((s) => ({ ...s, capabilities }));
}

export async function refreshPacks(): Promise<void> {
  const packs = await api().packs.list();
  update((s) => ({ ...s, packs }));
}

export async function refreshCharacters(): Promise<void> {
  const characters = await api().characters.list();
  update((s) => ({ ...s, characters }));
}

export async function refreshSessions(): Promise<void> {
  const sessions = await api().sessions.list();
  update((s) => setSessions(s, sessions));
}

/**
 * A pack was installed, updated or uninstalled — here, in another window, or by the system policy
 * pulling the packs it pins. Re-read everything that came out of it: the packs and characters
 * lists, and the sessions, since an update can rename the character a session talks to and the
 * title that names it.
 */
export async function applyPackChange(): Promise<void> {
  await Promise.all([refreshPacks(), refreshCharacters(), refreshSessions()]);
}

let sessionsRefreshTimer: number | null = null;
function scheduleSessionsRefresh(): void {
  if (sessionsRefreshTimer !== null) return;
  sessionsRefreshTimer = window.setTimeout(() => {
    sessionsRefreshTimer = null;
    refreshSessions().catch((err) => console.error('sessions refresh failed', err));
  }, 250);
}

/**
 * Tell main which conversation is on screen, whenever that changes. Main decides from it whether
 * a character speaking on its own initiative deserves a desktop notification: being in the app
 * with Settings open is not the same as watching that chat.
 */
function watchVisibleSession(): void {
  let reported: string | null | undefined;
  const push = (): void => {
    const state = appStore.getState();
    const visible = state.route === 'chat' ? state.activeSessionId : null;
    if (visible === reported) return;
    reported = visible;
    void api().app.setVisibleSession(visible).catch((err: unknown) => console.warn('app.setVisibleSession failed', err));
  };
  appStore.subscribe(push);
  push();
}

/** Load everything the shell needs and wire the push channels. Idempotent per page load. */
let booted = false;
export async function bootstrap(): Promise<void> {
  if (booted) return;
  booted = true;

  const rp = api();
  rp.chat.onEvent((event) => {
    update((s) => applyChatEvent(s, event));
    if (event.type === 'turn-finished' || event.type === 'message-added' || event.type === 'error' || event.type === 'message-removed' || event.type === 'messages-cleared') {
      scheduleSessionsRefresh();
    }
    if (event.type === 'memory-added' && event.sessionId === appStore.getState().activeSessionId) {
      toast('info', `remembered: ${truncate(event.memory.text, 90)}`, 4500);
    }
  });
  // A pack that changed under the running app (another window installed it, or the policy did):
  // the sidebar, the packs view and the open chat follow it without a restart.
  rp.packs.onChanged(() => {
    void applyPackChange().catch((err: unknown) => console.warn('refresh after a pack change failed', err));
  });
  // A notification about a character's unprompted message opens that conversation.
  rp.app.onShowSession((sessionId) => void openSession(sessionId));
  // `rpchat --install-pack <path>`: a toast for a quiet reinstall or a refusal, the Install dialog otherwise.
  rp.packs.onCliInstall((notice) => applyCliInstallNotice(notice));
  // A policy written, replaced or removed while the app runs, so its restrictions do not wait for a restart.
  rp.app.onPolicyChange((snapshot) => applyPolicySnapshot(snapshot));
  // Authoritative server connection status & live settings pushes (`config.sync`).
  rp.server.onStatus((status) => {
    const prev = appStore.getState().serverStatus?.state;
    update((s) => ({ ...s, serverStatus: status }));
    if (status.state === 'connected' && prev !== 'connected') {
      void Promise.all([refreshSettings(), refreshPacks(), refreshCharacters(), refreshSessions(), refreshCapabilities(), refreshRestrictions()]).catch((err: unknown) =>
        console.warn('refresh after server connect failed', err),
      );
    }
  });
  rp.server.onSettingsChanged((nextSettings) => {
    update((s) => ({ ...s, settings: nextSettings }));
    applyTheme(nextSettings.theme);
  });
  watchVisibleSession();
  rp.permissions.onRequest((request) => update((s) => enqueuePermissionRequest(s, request)));
  rp.ui.onPrompt((request) => update((s) => enqueueUiPrompt(s, request)));

  try {
    const [version, serverStatus] = await Promise.all([
      rp.app.version(),
      rp.server.status().catch(() => null),
      refreshSettings(),
      refreshPacks(),
      refreshCharacters(),
      refreshSessions(),
      refreshCapabilities(),
      refreshRestrictions(),
    ]);
    // Back where the UI was before the last quit or update restart, now that there is something to check it against.
    await restoreUiSnapshot();
    update((s) => ({ ...s, appVersion: version, serverStatus, booting: false, bootError: null }));
    await enterRequiredSession();
    watchUiSnapshot();
  } catch (err) {
    update((s) => ({ ...s, booting: false, bootError: errorMessage(err) }));
  }
  // Now that the shell is up to show them: what `rpchat --install-pack` said before this window
  // was listening (the app started with the flag, or the window was being recreated).
  try {
    for (const notice of await rp.packs.takeCliNotices()) applyCliInstallNotice(notice);
  } catch (err) {
    console.warn('packs.takeCliNotices failed', err);
  }
}

/** Show what an `rpchat --install-pack` request came to (main's `install-pack-flag.ts`). */
export function applyCliInstallNotice(notice: CliInstallNotice): void {
  if (notice.kind === 'confirm') {
    update((s) => ({ ...s, cliInstall: { sourcePath: notice.sourcePath, inspection: notice.inspection } }));
    return;
  }
  const text = cliInstallNoticeText(notice);
  if (!text) return;
  if (notice.kind === 'installed') toast('success', text);
  else {
    if (notice.kind === 'error') console.error(text);
    toast('error', text);
  }
}

/** The Install dialog for an `rpchat --install-pack` request: Install goes through `installPackFromPath`, as on Packs → Install. */
export async function confirmCliInstall(): Promise<void> {
  const pending = appStore.getState().cliInstall;
  if (!pending) return;
  if (await installPackFromPath(pending.sourcePath)) update((s) => (s.cliInstall?.sourcePath === pending.sourcePath ? { ...s, cliInstall: null } : s));
}

export function cancelCliInstall(): void {
  update((s) => ({ ...s, cliInstall: null }));
}

/**
 * `requireCharacterSession`: keep the app inside a conversation. Opens the most recent session,
 * or starts one with the first installed character when there is none, and pins the view to the
 * chat. A no-op unless the policy asks for it, or when no character is installed to talk to.
 */
export async function enterRequiredSession(): Promise<void> {
  const s = appStore.getState();
  if (!s.restrictions.requireCharacterSession) return;
  if (s.route !== 'chat') update((x) => ({ ...x, route: 'chat' }));
  if (s.activeSessionId && s.sessions.some((x) => x.id === s.activeSessionId)) return;
  const newest = [...s.sessions].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  if (newest) {
    await openSession(newest.id);
    return;
  }
  const first = s.characters[0];
  if (first) await createSession(first.ref);
}

/** Put back where the UI was (`app.uiState`); a failure leaves the usual fresh start. */
async function restoreUiSnapshot(): Promise<void> {
  const snapshot = await api()
    .app.uiState()
    .catch((err: unknown) => {
      console.warn('app.uiState failed', err);
      return null;
    });
  if (!snapshot) return;
  update((s) => applyUiSnapshot(s, snapshot));
  const active = appStore.getState().activeSessionId;
  if (active) await loadMessages(active);
}

/** Hand main where the UI is whenever that changes, a moment after it settles, so a quit at any time finds it there. */
let uiSnapshotWatched = false;
function watchUiSnapshot(): void {
  if (uiSnapshotWatched) return;
  uiSnapshotWatched = true;
  let sent = JSON.stringify(uiSnapshotOf(appStore.getState()));
  let timer: number | null = null;
  const flush = (): void => {
    timer = null;
    const snapshot = uiSnapshotOf(appStore.getState());
    const json = JSON.stringify(snapshot);
    if (json === sent) return;
    sent = json;
    // `api()` throws synchronously when the bridge is gone (a window closing, or a test torn down
    // before this debounce fired), which `.catch` would not see.
    try {
      void api().app.saveUiState(snapshot).catch((err: unknown) => console.warn('app.saveUiState failed', err));
    } catch (err) {
      console.warn('app.saveUiState failed', err);
    }
  };
  appStore.subscribe(() => {
    if (timer === null) timer = window.setTimeout(flush, 300);
  });
}

export async function openSession(sessionId: SessionId): Promise<void> {
  update((s) => clearUnread({ ...s, activeSessionId: sessionId, route: 'chat' }, sessionId));
  await loadMessages(sessionId);
}

/** Load a session's transcript and queue into the store, unless they are there already. */
async function loadMessages(sessionId: SessionId): Promise<void> {
  if (appStore.getState().messages[sessionId]) return;
  try {
    // The queue comes along with the transcript: a window that has just loaded missed the
    // `queue-changed` events, and a message still waiting to be said belongs on screen.
    const [messages, queued] = await Promise.all([api().sessions.messages(sessionId), api().chat.queued(sessionId)]);
    update((s) => setQueued(setMessages(s, sessionId, messages), sessionId, queued));
  } catch (err) {
    reportError('Could not load messages', err);
  }
}

/** Re-fetch a session's transcript (used after a turn ended in error to resync). */
export async function reloadMessages(sessionId: SessionId): Promise<void> {
  const messages = await api().sessions.messages(sessionId);
  update((s) => setMessages(s, sessionId, messages));
}

/** Opens the character's chat; the engine keeps one session per character, so this creates it only the first time. */
export async function createSession(characterRef: CharacterRef): Promise<Session | null> {
  try {
    const session = await api().sessions.create({ characterRef });
    update((s) => upsertSession(s, session));
    await openSession(session.id);
    return session;
  } catch (err) {
    reportError('Could not start a chat', err);
    return null;
  }
}

export async function saveSession(session: Session): Promise<boolean> {
  try {
    const saved = await api().sessions.update(session);
    update((s) => upsertSession(s, saved));
    return true;
  } catch (err) {
    reportError('Could not save session', err);
    return false;
  }
}

export async function deleteSession(sessionId: SessionId): Promise<void> {
  try {
    await api().sessions.remove(sessionId);
    update((s) => removeSessionReducer(s, sessionId));
  } catch (err) {
    reportError('Could not delete session', err);
  }
}

/** A tap on a button under a chat message: the character gets `message-button` (`kind: 'chat'`). */
export async function tapButton(sessionId: SessionId, messageId: string, buttonId: string): Promise<void> {
  try {
    await api().chat.tapButton(sessionId, messageId, buttonId);
  } catch (err) {
    reportError('Could not send that tap', err);
  }
}

/** Mute or unmute a character's thread: no notifications for it. */
export async function setThreadMuted(sessionId: SessionId, muted: boolean): Promise<void> {
  try {
    const session = await api().sessions.setThreadMuted(sessionId, muted);
    update((s) => upsertSession(s, session));
  } catch (err) {
    reportError('Could not change the thread', err);
  }
}

/** Close a character's thread: it is archived (the character can open it again). */
export async function closeThread(sessionId: SessionId): Promise<void> {
  try {
    const session = await api().sessions.closeThread(sessionId);
    update((s) => {
      const next = upsertSession(s, session);
      // Leave a closed thread for its main conversation.
      return next.activeSessionId === sessionId && session.parentId ? { ...next, activeSessionId: session.parentId } : next;
    });
  } catch (err) {
    reportError('Could not close the thread', err);
  }
}

export async function deleteMessage(sessionId: SessionId, messageId: string): Promise<void> {
  try {
    await api().sessions.removeMessage(sessionId, messageId);
  } catch (err) {
    reportError('Could not delete message', err);
  }
}

/** Replace one message's text (server admins). Resolves whether it saved; the change arrives as `message-updated`. */
export async function editMessage(sessionId: SessionId, messageId: string, text: string): Promise<boolean> {
  try {
    await api().sessions.editMessage(sessionId, messageId, text);
    return true;
  } catch (err) {
    reportError('Could not edit message', err);
    return false;
  }
}

export async function resetSessionState(sessionId: SessionId): Promise<void> {
  try {
    await api().sessions.resetState(sessionId);
    toast('success', 'Session state reset');
  } catch (err) {
    reportError('Could not reset session state', err);
  }
}

export async function resetCharacterState(characterRef: string, name: string): Promise<void> {
  try {
    await api().characters.resetState(characterRef);
    toast('success', `${name} was reset`);
  } catch (err) {
    reportError(`Could not reset ${name}`, err);
  }
}

export async function clearHistory(sessionId: SessionId): Promise<void> {
  try {
    await api().sessions.clearMessages(sessionId);
    toast('success', 'History cleared');
  } catch (err) {
    reportError('Could not clear history', err);
  }
}

export async function sendMessage(sessionId: SessionId, text: string): Promise<void> {
  try {
    await api().chat.send(sessionId, text);
  } catch (err) {
    reportError('Send failed', err);
  }
}

/**
 * Take back a message that is still queued. The engine answers `false` when the turn already
 * took it, which is nothing to report: by then it is in the transcript, where Delete removes it.
 */
export async function unqueueMessage(sessionId: SessionId, messageId: string): Promise<void> {
  try {
    await api().chat.unqueue(sessionId, messageId);
  } catch (err) {
    reportError('Could not remove the queued message', err);
  }
}

/** Throw away the character's last reply and ask for another one from the same history. */
export async function retryTurn(sessionId: SessionId): Promise<void> {
  try {
    await api().chat.retry(sessionId);
  } catch (err) {
    reportError('Retry failed', err);
  }
}

export async function abortTurn(sessionId: SessionId): Promise<void> {
  try {
    await api().chat.abort(sessionId);
  } catch (err) {
    reportError('Abort failed', err);
  }
}

/**
 * Change the chat text scale and remember it. The store is updated first so the transcript
 * resizes on the keypress rather than a settings round-trip later; a write that fails puts the
 * old scale back, so what is on screen is always what is stored.
 */
export async function setChatZoom(zoom: number): Promise<void> {
  const chatZoom = clampChatZoom(zoom);
  const before = appStore.getState().settings;
  if (!before || before.chatZoom === chatZoom) return;
  update((s) => (s.settings ? { ...s, settings: { ...s.settings, chatZoom } } : s));
  try {
    const next = await api().settings.update({ chatZoom });
    update((s) => ({ ...s, settings: next }));
  } catch (err) {
    update((s) => (s.settings ? { ...s, settings: { ...s.settings, chatZoom: before.chatZoom } } : s));
    reportError('Could not save the chat text size', err);
  }
}

export async function respondPermission(requestId: string, decision: PermissionDecision): Promise<void> {
  update((s) => dequeuePermissionRequest(s, requestId));
  try {
    await api().permissions.respond(requestId, decision);
  } catch (err) {
    reportError('Could not send permission decision', err);
  }
}

export async function respondUiPrompt(promptId: string, answer: UiPromptAnswer): Promise<void> {
  update((s) => dequeueUiPrompt(s, promptId));
  try {
    await api().ui.respondPrompt(promptId, answer);
  } catch (err) {
    reportError('Could not answer prompt', err);
  }
}

/** Step 1 of installing: pick a source and read it without installing. */
export async function pickAndInspectPack(kind: 'file' | 'directory'): Promise<{ sourcePath: string; inspection: PackInspection } | null> {
  try {
    const sourcePath = await api().packs.pickInstallSource(kind);
    if (!sourcePath) return null;
    const inspection = await api().packs.inspect(sourcePath);
    return { sourcePath, inspection };
  } catch (err) {
    reportError('Could not read pack', err);
    return null;
  }
}

/** Step 2: install a previously inspected source. */
export async function installPackFromPath(sourcePath: string): Promise<boolean> {
  try {
    const pack = await api().packs.install(sourcePath);
    await Promise.all([refreshPacks(), refreshCharacters()]);
    toast('success', `Installed ${pack.manifest.name} ${pack.manifest.version}`);
    return true;
  } catch (err) {
    reportError('Install failed', err);
    return false;
  }
}

export async function uninstallPack(packId: string): Promise<void> {
  try {
    await api().packs.uninstall(packId);
    await Promise.all([refreshPacks(), refreshCharacters(), refreshSessions()]);
    toast('info', 'Pack removed');
  } catch (err) {
    reportError('Uninstall failed', err);
  }
}

export async function setPackEnabled(packId: string, enabled: boolean): Promise<void> {
  try {
    const view = await api().packs.setEnabled(packId, enabled);
    await Promise.all([refreshPacks(), refreshCharacters(), refreshSessions()]);
    toast('info', `${view.manifest.name} ${enabled ? 'enabled' : 'disabled'}`);
  } catch (err) {
    reportError(enabled ? 'Could not enable the pack' : 'Could not disable the pack', err);
  }
}

export async function closeAllMedia(): Promise<void> {
  try {
    await api().media.closeAll();
  } catch (err) {
    reportError('Could not close media', err);
  }
}

export function openMemories(target: MemoriesPanelTarget): void {
  update((s) => openMemoriesPanel(s, target));
}

export function closeMemories(): void {
  update((s) => closeMemoriesPanel(s));
}

/** Forget the captured model traffic of a session (Model traffic drawer → Clear). */
export function clearModelTraffic(sessionId: SessionId): void {
  update((s) => clearExchanges(s, sessionId));
}
