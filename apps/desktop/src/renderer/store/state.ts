import type {
  AppRestrictions,
  AppSettings,
  CapabilityInfo,
  ChatMessage,
  CharacterSummary,
  InstalledPackView,
  ModelExchange,
  PackInspection,
  PermissionRequest,
  QueuedMessage,
  SerializedError,
  ServerConnectionStatus,
  Session,
  SessionId,
  UiPromptRequest,
} from '@rp/shared';
import { DEFAULT_APP_RESTRICTIONS } from '@rp/shared';

export type RouteName = 'chat' | 'packs' | 'settings' | 'log' | 'sdk' | 'editor' | 'sandbox';

/** Tabs of the Settings view; `openSettings(tab)` jumps straight to one. */
export type SettingsTab =
  | 'server'
  | 'media-sources'
  | 'policy'
  | 'providers'
  | 'engine'
  | 'permissions'
  | 'integrations'
  | 'updates'
  | 'appearance'
  | 'browser'
  | 'desktop-host';

export type EditorSection = 'pack' | 'character' | 'scripts' | 'media' | 'readme' | 'publish';

export interface Toast {
  id: string;
  kind: 'info' | 'error' | 'success';
  text: string;
}

export interface EventMarker {
  id: string;
  at: string;
  event: string;
  subscriptionId: string;
}

/** Per-session transient state driven by the `ChatEvent` stream. */
export interface SessionRuntime {
  /** Id of the turn currently in progress, if any. */
  turnId: string | null;
  /** In a group chat, the cast member writing now (`typing` event); null: the character. */
  typingAs?: string | null;
  /** Character status line (`sdk.chat.setStatus`). */
  status: string | null;
  /** Last engine error for this session; cleared when a new turn starts. */
  error: SerializedError | null;
  /** Inline markers for `event-fired`, newest last (capped). */
  eventMarkers: EventMarker[];
  /** Bumped on `event-fired` so an open Events drawer re-fetches subscriptions. */
  eventsVersion: number;
  /** Captured provider calls (`model-exchange`, only while `settings.debug.showModelTraffic` is on), newest last (capped). */
  exchanges: ModelExchange[];
  /** What the user has sent that no turn has taken yet (`queue-changed`), oldest first. */
  queued: QueuedMessage[];
}

export interface MemoriesPanelTarget {
  characterRef: string;
  /** Open session for the character, enabling "Consolidate now". */
  sessionId?: SessionId;
}

export interface AppState {
  route: RouteName;
  /** A tab the Settings view should switch to on its next render (`openSettings`); it clears the request once adopted. */
  settingsTab: SettingsTab | null;
  /** The tab the Settings view is showing (or last showed), remembered across a restart. */
  settingsTabShown: SettingsTab | null;
  /** Unsent composer text per session, so switching chats or restarting does not lose it. */
  drafts: Record<SessionId, string>;
  appVersion: string;
  /** True until the first data load finished (or failed). */
  booting: boolean;
  bootError: string | null;
  characters: CharacterSummary[];
  /** Live SDK registry (built-in + plugin modules); refreshed after plugin changes. */
  capabilities: CapabilityInfo[];
  packs: InstalledPackView[];
  sessions: Session[];
  activeSessionId: SessionId | null;
  /** Messages per session; a missing key means "not loaded yet". */
  messages: Record<SessionId, ChatMessage[]>;
  runtime: Record<SessionId, SessionRuntime>;
  settings: AppSettings | null;
  /** Connection status of this thin desktop client to the rpchat server. */
  serverStatus: ServerConnectionStatus | null;
  /** Dotted settings paths forced by the system policy (`settings.managed()`). */
  managed: string[];
  /**
   * What the system policy forbids (`app.restrictions()`). The UI hides the matching controls;
   * main refuses the operations regardless, so this is presentation, not enforcement.
   */
  restrictions: AppRestrictions;
  /**
   * Messages that arrived in a session while the user was looking at something else, per
   * session. Cleared when that chat is opened; the sidebar shows the count.
   */
  unread: Record<SessionId, number>;
  /** FIFO queues; the first entry is the one being shown. */
  permissionRequests: PermissionRequest[];
  uiPrompts: UiPromptRequest[];
  toasts: Toast[];
  /**
   * A pack `rpchat --install-pack` asked to install that needs the user's say first (new, or its
   * characters changed): shown in the Install dialog Packs → Install uses, whatever view is open.
   */
  cliInstall: { sourcePath: string; inspection: PackInspection } | null;
  /** Which character's memories panel is open, if any. */
  memoriesPanel: MemoriesPanelTarget | null;
  /** Bumped on every `memory-added` event so open panels re-fetch. */
  memoryVersion: number;
  /** Per character: bumped on `mood-changed` / `routine-changed` so the chat header re-fetches `characters.status`. */
  characterStatusVersion: Record<string, number>;
  /** Pack editor navigation (drafts live in the editor components, which stay mounted). */
  editor: {
    /** Open project key, or null for the project list. */
    projectKey: string | null;
    section: EditorSection;
    /** Character dir when `section` is `character`. */
    characterDir: string | null;
    /** Set once the editor route was visited so it stays mounted (and keeps drafts) afterwards. */
    visited: boolean;
  };
}

export const EMPTY_RUNTIME: SessionRuntime = { turnId: null, status: null, error: null, eventMarkers: [], eventsVersion: 0, exchanges: [], queued: [] };

export function initialState(): AppState {
  return {
    route: 'chat',
    settingsTab: null,
    settingsTabShown: null,
    drafts: {},
    appVersion: '',
    booting: true,
    bootError: null,
    characters: [],
    capabilities: [],
    packs: [],
    sessions: [],
    activeSessionId: null,
    messages: {},
    runtime: {},
    settings: null,
    serverStatus: null,
    managed: [],
    restrictions: { ...DEFAULT_APP_RESTRICTIONS },
    unread: {},
    permissionRequests: [],
    uiPrompts: [],
    toasts: [],
    cliInstall: null,
    memoriesPanel: null,
    memoryVersion: 0,
    characterStatusVersion: {},
    editor: { projectKey: null, section: 'pack', characterDir: null, visited: false },
  };
}

export function runtimeFor(state: AppState, sessionId: SessionId | null): SessionRuntime {
  if (!sessionId) return EMPTY_RUNTIME;
  return state.runtime[sessionId] ?? EMPTY_RUNTIME;
}
