import type { PermissionDecision, PermissionRequest } from './capability.js';
import type { AuditEntry, ChatEvent, ChatMessage, CreateSessionInput, QueuedMessage, Session } from './chat.js';
import type { ModelInfo, ProviderConfig } from './llm.js';
import type { DisplayBackendInfo, MediaCommand, MediaWindowEvent, MonitorInfo } from './media.js';
import type { CharacterSummary, InstalledPackRecord, MediaManifest, PackManifest, TagSummary } from './pack.js';
import type { VoicePreview, VoiceStudioState } from './voice.js';
import type { AppSettings, CommandTemplate, CommandTemplates, ToysStatus } from './settings.js';
import type { TodoList, TodoUserAction } from './todo.js';
import type { EmbeddingStatus, MemoryEntry, MemoryImportance } from './memory.js';
import type { EventSubscription, MoodState, OwnCalendarInfo, PresenceSnapshot, RoutineEntry, RoutineStatus, TelegramChat } from './senses.js';
import type { BehaviourTemplate, CreateProjectInput, EditorProject, EditorProjectSummary, EditorValidation, MediaTagSuggestion, SaveCharacterInput, SaveLibraryFileInput, ScriptKind, ScriptProblem, TagMediaOptions } from './editor.js';
import type { PluginInfo } from './plugin.js';
import type { AppRestrictions, ChainAuthorStatus, ChainLink, GuardAttemptRecord, ManagedSettingsPaths, PolicyChain, PolicyFile, PolicySnapshot, RemoteLink, SealMode, SystemIntegrationStatus } from './system.js';
import type { CryptoStatus } from './crypto.js';
import type { BrowserBlock, BrowserBridgeStatus, BrowserExtensionUpdate } from './browser.js';
import type { ServerUpdateStatus, UpdatePackaging, UpdateStatus } from './updates.js';
import type { SandboxRunRequest, SandboxRunResult } from './sandbox.js';
import type { WebCallbackStatus } from './web-callbacks.js';
import type { CompanionPairing, CompanionPushInput, CompanionStatus } from './companion.js';
import type { ConnectedClientInfo, ServerConnectionStatus, ServerPolicyStatus, TailnetAdminStatus, TailnetDeviceInfo } from './server.js';

export type Unsubscribe = () => void;

/** One event on a character's calendar as shown in the chat's Calendar panel. */
export interface CharacterCalendarEvent {
  id: string;
  title: string;
  /** Timed: ISO date-time; allDay: `YYYY-MM-DD`. */
  start: string;
  end?: string;
  allDay: boolean;
  description?: string;
  discreetTitle?: string;
  answers?: Array<{ id: string; label: string }>;
}

/** Input for adding or editing an event in a character's calendar from the desktop UI. */
export interface CharacterCalendarEventInput {
  title: string;
  start: string;
  end?: string | null;
  allDay?: boolean;
  description?: string | null;
}

/** A question raised by `sdk.ui.confirm` / `sdk.ui.choose`, answered by the user in its own window. */
export interface UiPromptRequest {
  promptId: string;
  sessionId: string;
  characterName: string;
  kind: 'confirm' | 'choose' | 'text';
  question: string;
  options?: string[];
  /** `text` prompts. */
  placeholder?: string;
  defaultValue?: string;
  multiline?: boolean;
  /**
   * `text` prompts asked for `sdk.secrets.request`: the field is masked, nothing is pre-filled,
   * and the answer goes to the secret store, never back to the character's code.
   */
  secret?: boolean;
}

export type UiPromptAnswer = boolean | string | null;

/**
 * Where the main window's UI was: the view, the open conversation, the Settings tab, the pack
 * editor's place, the memories panel and the unsent text of each composer. Main stores it as it
 * is; the UI validates it against what exists when it applies it (a session since deleted, a view
 * the policy now withholds), so the field types are deliberately loose.
 */
export interface UiSnapshot {
  route: string;
  activeSessionId: string | null;
  settingsTab: string | null;
  editor: { projectKey: string | null; section: string; characterDir: string | null };
  memoriesPanel: { characterRef: string; sessionId?: string } | null;
  /** Unsent composer text per session id. */
  drafts: Record<string, string>;
}

/**
 * What one prompt window shows. Every pending question — a `prompt`-level capability request or
 * an `sdk.ui` question — gets a window of its own; the page asks `prompts.pending()` for the
 * question it was opened for and answers on the usual `permissions.respond` / `ui.respondPrompt`
 * channel. The names are resolved by main so the window needs no other data loaded.
 */
export type PromptWindowPayload =
  | {
      kind: 'permission';
      request: PermissionRequest;
      /** Display name of the character making the call, falling back to its id. */
      characterName: string;
      /** Display name of its pack, falling back to the pack id. */
      packName: string;
    }
  | { kind: 'ui'; prompt: UiPromptRequest }
  | RestartPromptPayload;

/**
 * The forced-restart countdown (`settings.updates.forceRestart`): not a question but an
 * announcement — the app restarts into `version` at `deadline` (epoch ms) whatever the window
 * does. Its "Restart now" calls `updates.install()`; closing it does not stop the countdown.
 */
export interface RestartPromptPayload {
  kind: 'restart';
  promptId: string;
  version: string;
  packaging: UpdatePackaging;
  deadline: number;
}

/** Options for adding media through the editor. */
export interface AddMediaOptions {
  /** Sub-folder under `media/<kind>/`, e.g. `wallpapers` (its name becomes a tag). */
  subfolder?: string;
  /** Restrict the picker to these kinds (default: all media). */
  kinds?: Array<'image' | 'video' | 'audio'>;
  /** Picker title. */
  title?: string;
}

export interface CapabilityInfo {
  id: string;
  title: string;
  summary: string;
  permission: 'trusted' | 'pack' | 'prompt';
  methods: Array<{ name: string; description: string; dangerous: boolean }>;
}

export interface InstalledPackView extends InstalledPackRecord {
  manifest: PackManifest;
  readme?: string;
  characters: CharacterSummary[];
  /** Tags used across the pack's media, most common first. */
  assetTags: TagSummary[];
  assetCounts: Record<string, number>;
}

/**
 * What a pack contains, computed before installing it (for browsing/comparing packs).
 * Permissions are not part of it: they are app-wide (Settings → Permissions), not per pack.
 */
export interface PackInspection {
  manifest: PackManifest;
  characters: Array<{ id: string; name: string; tagline?: string }>;
  readme?: string;
  assetCounts: Record<string, number>;
  assetTags: TagSummary[];
}

/**
 * What became of an `rpchat --install-pack <path>` request (apps/desktop `install-pack-flag.ts`),
 * for the main window to show: a toast, or — for a pack that is new or brings different characters
 * — the same Install dialog Packs → Install shows, whose button installs `sourcePath`.
 */
export type CliInstallNotice =
  | { kind: 'installed'; name: string; version: string }
  | { kind: 'confirm'; sourcePath: string; inspection: PackInspection }
  | { kind: 'refused'; message: string }
  | { kind: 'error'; message: string };

/** The sentence a `CliInstallNotice` is shown as (a toast, or a desktop notification); null for `confirm`, which is a dialog. */
export function cliInstallNoticeText(notice: CliInstallNotice): string | null {
  switch (notice.kind) {
    case 'installed':
      return `Reinstalled ${notice.name} ${notice.version}`;
    case 'refused':
      return notice.message;
    case 'error':
      return `Install failed: ${notice.message}`;
    default:
      return null;
  }
}

/**
 * The API exposed to renderer windows as `window.rp` by the preload script.
 * Main implements each method as an `ipcMain.handle` on the channel
 * `${namespace}:${method}`; event subscriptions use `ipcRenderer.on`.
 */
export interface IpcApi {
  app: {
    version(): Promise<string>;
    /** Which window this renderer is: main UI, a media overlay or a prompt. */
    windowKind(): Promise<'main' | 'media' | 'prompt'>;
    openPath(path: string): Promise<void>;
    /**
     * Which session's chat the user is actually looking at (null on any other view). A character
     * that speaks on its own initiative is announced with a notification unless its session is
     * the one on screen — being in the app is not the same as watching that conversation.
     */
    setVisibleSession(sessionId: string | null): Promise<void>;
    /**
     * The user just did something in a window of ours (a key, a click, a wheel, the window taking
     * focus): the app's own idle timer, next to the machine-wide one the compositor reports. Sent
     * throttled, so it is one small call per second of actual use at worst, and never while the
     * user is only reading somewhere else. Characters see it as `appIdleMs` / `inApp` and the
     * `app-idle` / `app-back` events.
     */
    activity(kind: 'input' | 'focus'): Promise<void>;
    /** Clicking such a notification asks the UI to open that session. */
    onShowSession(listener: (sessionId: string) => void): Unsubscribe;
    /**
     * Where the main window's UI was left: the snapshot it last saved, carried across a quit or an
     * update restart (main keeps it in `<userData>/data/session-state.json`). Null on a first run.
     */
    uiState(): Promise<UiSnapshot | null>;
    /** The UI saves where it is whenever that changes (debounced), so a quit at any moment finds it. */
    saveUiState(snapshot: UiSnapshot): Promise<void>;
    /**
     * What the root-owned policy's `app` block forbids on this machine, so the UI can hide the
     * controls it would refuse anyway. Cosmetic only: main refuses the guarded channels whatever
     * the renderer shows. Permissive defaults without a policy file.
     */
    restrictions(): Promise<AppRestrictions>;
    /**
     * The bytes behind an `rp-asset://` URL the page may already display, resolved through the
     * same root guard as the protocol itself. The renderer needs them for the work a canvas has
     * to do on an asset (the frame grabs auto-tagging sends to a vision model): `rp-asset:` is
     * not a CORS-enabled scheme, so a media element pointed straight at it either refuses to
     * load with `crossOrigin` set or taints the canvas without it — reading the bytes here and
     * turning them into a same-origin `blob:` URL sidesteps both. Null when the URL is not a
     * well-formed asset URL or resolves to no file.
     */
    readAsset(url: string): Promise<{ mime: string; data: ArrayBuffer } | null>;
    /**
     * The policy changed while the app was running (written, replaced, removed, or pushed by the
     * daemon): the restrictions and managed settings as they are now. The UI applies them at once,
     * so withdrawing e.g. the pack editor takes the view away without a restart.
     */
    onPolicyChange(listener: (snapshot: PolicySnapshot) => void): Unsubscribe;
  };
  packs: {
    list(): Promise<InstalledPackView[]>;
    /** Opens a native file/directory picker, returns the chosen path or null. */
    pickInstallSource(kind: 'file' | 'directory'): Promise<string | null>;
    /** Read a pack directory or .rppack without installing it. */
    inspect(sourcePath: string): Promise<PackInspection>;
    install(sourcePath: string): Promise<InstalledPackView>;
    uninstall(packId: string): Promise<void>;
    exportPack(packId: string, destinationFile: string): Promise<void>;
    /**
     * A pack was installed, updated or uninstalled — by this window, by another one, or by nobody
     * (the system policy pulls the packs it pins). The lists the UI holds (packs, characters and
     * the sessions, whose character an update may have renamed) are stale until it re-reads them,
     * so an updated character does not wait for a restart to speak with its new name and persona.
     */
    onChanged(listener: (packId: string) => void): Unsubscribe;
    /**
     * `rpchat --install-pack` outcomes that arrived before this window was listening (at startup,
     * or while the window was being recreated). Calling it also says the window listens from now
     * on: later ones come through `onCliInstall`.
     */
    takeCliNotices(): Promise<CliInstallNotice[]>;
    onCliInstall(listener: (notice: CliInstallNotice) => void): Unsubscribe;
  };
  capabilities: {
    list(): Promise<CapabilityInfo[]>;
    /** Full generated `sdk.d.ts` (for the "what can characters do" help view). */
    typings(): Promise<string>;
  };
  characters: {
    list(): Promise<CharacterSummary[]>;
    /** Live mood and routine state of a character. */
    status(characterRef: string): Promise<{ mood: MoodState; routine: RoutineStatus; routineEntries: RoutineEntry[] }>;
    /**
     * Start the character over: its long-term state (`sdk.state`, mood, routine), memories, pending
     * timers and the runtime state of its sessions are wiped. Messages and the pack stay. Aborts a
     * running turn first.
     */
    resetState(characterRef: string): Promise<void>;
  };
  events: {
    list(sessionId?: string): Promise<EventSubscription[]>;
    remove(id: string): Promise<void>;
  };
  senses: {
    /** Current presence snapshot as the host sees it (for the settings/debug view). */
    snapshot(): Promise<PresenceSnapshot>;
    /** The characters' own calendars (`sdk.calendar.create`), with the URL and file to subscribe to. */
    ownCalendars(): Promise<OwnCalendarInfo[]>;
  };
  /** Settings → Companion: the phone app's gateway, pairing and paired devices. */
  companion: {
    /** Whether the gateway runs, where, what it advertises, and the paired phones. */
    status(): Promise<CompanionStatus>;
    /** A fresh one-time pairing code (10 minutes, one use) as QR text. Starts the gateway's server when it is enabled. */
    pair(): Promise<CompanionPairing>;
    /** Drop the open pairing code (the dialog was closed). */
    cancelPairing(): Promise<void>;
    /** Revoke a paired phone: its key is refused from now on and a live connection is closed. */
    revoke(deviceId: string): Promise<CompanionStatus>;
    /** Store or delete push credentials (APNs, FCM), checked first; kept in the secret store and never shown again. */
    setPush(input: CompanionPushInput): Promise<CompanionStatus>;
    /** Store (or, with null, delete) the Cloudflare named-tunnel token; it never comes back to the renderer. */
    setCloudflareToken(token: string | null): Promise<CompanionStatus>;
    /**
     * Logged-in cloudflared: create or reuse the `rpchat-companion` tunnel and route its random,
     * stable name. `domain` only when the zone could not be looked up.
     */
    setupCloudflare(domain?: string): Promise<CompanionStatus>;
    /** Logged-in cloudflared: a fresh random name (paired phones must pair again). */
    newCloudflareAddress(): Promise<CompanionStatus>;
    /** Download the pinned cloudflared into userData/bin (sha256 checked). */
    installCloudflared(): Promise<CompanionStatus>;
  };
  /** Settings → Toys (`sdk.toys`: toys paired with the phone companion over Bluetooth). */
  toys: {
    /** Connected phones, their toys and the caps that apply; never throws. */
    status(): Promise<ToysStatus>;
    /** The global stop: stop every toy on every connected phone. Never refused by the policy. */
    stopAll(): Promise<{ stopped: number; phones: number }>;
  };
  /** A character's to-do list (`sdk.todo`), under the character in the chat view. */
  todo: {
    /** The character's items: open ones first (soonest due first), then the recently closed. */
    list(characterRef: string): Promise<TodoList>;
    /** Tick, snooze, decline ("can't do it") or open an item; the character gets the matching event. */
    act(characterRef: string, id: string, action: TodoUserAction): Promise<TodoList>;
    /** Delete an item. Refused for `locked` items. */
    remove(characterRef: string, id: string): Promise<TodoList>;
    /** A character's list changed (by the pack, the user or the phone). */
    onChanged(listener: (characterRef: string) => void): Unsubscribe;
  };
  /** A character's calendar (`sdk.calendar`), inside its conversation in the chat view. */
  calendar: {
    list(characterRef: string): Promise<CharacterCalendarEvent[]>;
    create(characterRef: string, input: CharacterCalendarEventInput): Promise<CharacterCalendarEvent[]>;
    update(characterRef: string, id: string, patch: Partial<CharacterCalendarEventInput>): Promise<CharacterCalendarEvent[]>;
    remove(characterRef: string, id: string): Promise<CharacterCalendarEvent[]>;
    answer(characterRef: string, eventId: string, answerId: string): Promise<void>;
    onChanged(listener: (characterRef: string) => void): Unsubscribe;
  };
  sessions: {
    list(): Promise<Session[]>;
    /** One session per character: returns the character's existing session when it already has one. */
    create(input: CreateSessionInput): Promise<Session>;
    get(sessionId: string): Promise<Session | undefined>;
    update(session: Session): Promise<Session>;
    remove(sessionId: string): Promise<void>;
    messages(sessionId: string): Promise<ChatMessage[]>;
    /** Delete one message from the history (aborts a running turn first). */
    removeMessage(sessionId: string, messageId: string): Promise<void>;
    /** Delete every message of the session; the session, its state, timers and memories stay. */
    clearMessages(sessionId: string): Promise<void>;
    /**
     * Reset the session's runtime state: sandbox `sdk.state.session.*` values, pending timers, event
     * subscriptions, the rolling history summary and the status line. Messages and the character's
     * long-term state and memories stay. Aborts a running turn first.
     */
    resetState(sessionId: string): Promise<void>;
    /** Mute or unmute one of a character's threads (`Session.thread`): no notifications for it. */
    setThreadMuted(sessionId: string, muted: boolean): Promise<Session>;
    /** Close a thread: it is archived (hidden, no wakes), and the character can bring it back. */
    closeThread(sessionId: string): Promise<Session>;
  };
  chat: {
    /**
     * Say something to the character. While it is still answering, the message is queued instead
     * and the next turn takes it — together with anything else queued behind it, so one reply
     * answers everything that arrived meanwhile. Resolves when that turn has finished.
     */
    send(sessionId: string, text: string): Promise<void>;
    /**
     * Throw away the character's last reply and generate another one from the same history.
     * What that reply already did (media, memories, timers) is not undone.
     */
    retry(sessionId: string): Promise<void>;
    abort(sessionId: string): Promise<void>;
    /** What the user has queued for this session and no turn has taken yet, oldest first. */
    queued(sessionId: string): Promise<QueuedMessage[]>;
    /** Take a queued message back before it is delivered; `false` when the turn already took it. */
    unqueue(sessionId: string, messageId: string): Promise<boolean>;
    /** A tap on a button under a chat message (`ChatMessage.buttons`): raises `message-button` with `kind: 'chat'`. */
    tapButton(sessionId: string, messageId: string, buttonId: string): Promise<void>;
    onEvent(listener: (event: ChatEvent) => void): Unsubscribe;
  };
  permissions: {
    respond(requestId: string, decision: PermissionDecision): Promise<void>;
    /** Fallback only: a request is delivered here when no prompt window could be opened. */
    onRequest(listener: (request: PermissionRequest) => void): Unsubscribe;
  };
  settings: {
    get(): Promise<AppSettings>;
    /** Settings paths forced by the system policy file; the UI shows these as managed (read-only). */
    managed(): Promise<ManagedSettingsPaths>;
    update(patch: Partial<AppSettings>): Promise<AppSettings>;
    testProvider(config: ProviderConfig): Promise<{ ok: boolean; message?: string }>;
    listModels(config: ProviderConfig): Promise<ModelInfo[]>;
    /** Run a command template with sample values so the user can verify it. */
    testCommand(name: keyof CommandTemplates, template: CommandTemplate): Promise<{ code: number; stdout: string; stderr: string }>;
    /** Platform defaults used when a template is left empty (for display in the UI). */
    defaultCommands(): Promise<CommandTemplates>;
    /**
     * Chats a Telegram bot has heard from (`getUpdates`), so the user can pick a
     * `MessagingChannel.chatId` instead of hunting for it by hand. Empty until somebody messages
     * the bot or adds it to a group.
     */
    telegramChats(token: string): Promise<TelegramChat[]>;
    /** `sdk.web.callbackUrl`: the callback server, its public base URL and every live callback. */
    webCallbacks(): Promise<WebCallbackStatus>;
    /** Revoke one callback URL; the character is asked again before its next one. */
    revokeWebCallback(characterRef: string, id: string): Promise<WebCallbackStatus>;
  };
  audit: {
    list(options?: { sessionId?: string; limit?: number }): Promise<AuditEntry[]>;
  };
  /** Sandbox tab: run a script by hand as one of the installed characters (`engine.sandbox`). */
  sandbox: {
    /** Resolves when the script finished (ok or not); only a missing pack/character or a bad request rejects. */
    run(request: SandboxRunRequest): Promise<SandboxRunResult>;
    /** Abort a running script by the `runId` given to `run`; true when a run with that id was still going. */
    cancel(runId: string): Promise<boolean>;
  };
  memories: {
    list(characterRef: string): Promise<MemoryEntry[]>;
    add(characterRef: string, text: string, options?: { tags?: string[]; importance?: MemoryImportance }): Promise<MemoryEntry>;
    update(entry: MemoryEntry): Promise<MemoryEntry>;
    remove(id: string): Promise<void>;
    /** Ranked search over tags, words and meaning. Browsing is not a recall: it leaves the stats alone. */
    search(characterRef: string, query: string, limit?: number): Promise<MemoryEntry[]>;
    /** Force a consolidation pass for a session now. */
    consolidate(sessionId: string): Promise<MemoryEntry[]>;
    /** Whether semantic ranking is live, and what it uses; embeds one short text to find out. */
    embeddingStatus(): Promise<EmbeddingStatus>;
    /** Start (or resume) the on-device embedding model download; returns the status right away. */
    embeddingInstall(): Promise<EmbeddingStatus>;
  };
  /** Prompt windows: one question per window (see `PromptWindowPayload`). */
  prompts: {
    /** The question this window was opened for, or null when it is not a prompt window. */
    pending(): Promise<PromptWindowPayload | null>;
  };
  ui: {
    /** Fallback only: a question is delivered here when no prompt window could be opened. */
    onPrompt(listener: (request: UiPromptRequest) => void): Unsubscribe;
    respondPrompt(promptId: string, answer: UiPromptAnswer): Promise<void>;
  };
  media: {
    /** Media windows subscribe to commands here. */
    onCommand(listener: (command: MediaCommand) => void): Unsubscribe;
    /** Media windows report playback events. */
    report(event: MediaWindowEvent): Promise<void>;
    /** Main UI: close every open media item. */
    closeAll(): Promise<void>;
  };
  display: {
    backend(): Promise<DisplayBackendInfo>;
    monitors(): Promise<MonitorInfo[]>;
  };
  /** System integration (Linux): root daemon for input lock/injection, policy file, udev, autostart. */
  system: {
    status(): Promise<SystemIntegrationStatus>;
    /**
     * Runs the bundled installer with elevated privileges (pkexec). Resolves with the installer's
     * output. `systemInstall: false` passes `--no-system-install` (keep launching the AppImage
     * instead of unpacking it to `/opt/rpchat`; only meaningful for an AppImage launch).
     */
    install(options?: { autostart?: boolean; systemInstall?: boolean }): Promise<{ ok: boolean; output: string }>;
    setAutostart(enabled: boolean): Promise<SystemIntegrationStatus>;
    /** Path of the bundled installer script, for users who prefer to run it themselves. */
    installerPath(): Promise<string | null>;
    /**
     * Create the policy file once through the daemon (no root needed; afterwards only root can
     * change it). `text` is the JSON document; throws `INVALID_ARGUMENT` with the problems, or
     * the mapped daemon error (`EXISTS` when a policy already exists). Resolves with the new status.
     */
    createPolicy(text: string): Promise<SystemIntegrationStatus>;
    /**
     * Seal this machine: pin `text` (or the policy already on disk) to a fresh TOTP secret, so
     * changing or removing the policy needs a code from an authenticator app. The secret, its
     * `otpauth://` enrolment URI and the remote-configuration signing key are in the answer and
     * **nowhere else** — show them once and never ask for them again.
     */
    sealPolicy(text?: string): Promise<{ secret: string; otpauth: string; status: SystemIntegrationStatus }>;
    /**
     * Paste a **Remote Link**: point this machine at a policy chain and seal it in the mode the
     * blob names. On an unlinked machine no code is needed; on one already linked with a code it
     * needs the current one; on one held by a chain it is refused — only a signed link moves that.
     * `secret`/`otpauth` come back only when the blob asked for `totp` and this sealed the machine.
     */
    setRemoteLink(blob: string, code?: string): Promise<{ mode: SealMode; url: string; secret?: string; otpauth?: string; status: SystemIntegrationStatus }>;
    /**
     * Replace a sealed policy. `code` is the current code from the enrolled app; a missing, wrong,
     * replayed or locked-out code throws `PERMISSION_DENIED` with `details.daemonCode: 'CODE'`.
     */
    replacePolicy(text: string, code: string): Promise<SystemIntegrationStatus>;
    /** Remove the seal with a code; `removePolicy` deletes the policy file with it. */
    unsealPolicy(code: string, removePolicy?: boolean): Promise<SystemIntegrationStatus>;
    /** Fetch the policy chain now instead of waiting for the interval. */
    remoteRefresh(): Promise<SystemIntegrationStatus>;
    /**
     * The authoring side (`chain-author.ts`): the administrator's own signing key and the chain
     * they are building. Nothing here touches this machine's policy — it produces the Remote Link
     * and the signed versions that other machines follow.
     */
    authorStatus(): Promise<ChainAuthorStatus>;
    /** Generate a signing key. `replace: true` overwrites one, orphaning machines on that chain. */
    authorCreateKey(replace?: boolean): Promise<ChainAuthorStatus>;
    /** Take over an existing Ed25519 private key (PKCS#8 PEM). */
    authorImportKey(pem: string): Promise<ChainAuthorStatus>;
    /** The private key as PEM, to back up. Only on explicit request. */
    authorExportKey(): Promise<string>;
    /** Forget the key and the chain in this app. */
    authorForget(): Promise<ChainAuthorStatus>;
    /** Where the chain is published, what to call the key, and which mode the Remote Link sets. */
    authorConfigure(settings: { url?: string; keyId?: string; intervalMinutes?: number; managedBy?: string; mode?: SealMode }): Promise<ChainAuthorStatus>;
    /** The base64 Remote Link blob to hand out, self-signed with the chain key. */
    authorRemoteLink(): Promise<{ blob: string; link: RemoteLink }>;
    /** Add a version: a link carrying `policy`, or one that rotates the key or unseals. */
    authorAppendLink(input: { policy?: PolicyFile; unseal?: boolean; rotateTo?: string }): Promise<{ status: ChainAuthorStatus; link: ChainLink }>;
    /** Remove the last link — an undo for a version signed by mistake and not yet published. */
    authorDropLastLink(): Promise<ChainAuthorStatus>;
    /** The chain file as it would be published. */
    authorChain(): Promise<PolicyChain>;
    /** Sign a pack the administrator is publishing, so pinned machines will install it. */
    authorSignPack(input: { id: string; version?: string; sha256: string }): Promise<string>;
    /** Pretty JSON of a policy seeded from the current settings, to start editing from. */
    policyTemplate(): Promise<string>;
    /** Session guard: have the daemon (re)generate and load the profiles from the policy now. Resolves with the new status. */
    guardApply(): Promise<SystemIntegrationStatus>;
    /** The last 50 `guard-attempt` events the daemon pushed (newest first). */
    guardAttempts(): Promise<GuardAttemptRecord[]>;
  };
  /**
   * `sdk.crypto` (Settings → System → Encryption): the key history and its rotation. Bulk
   * decryption is deliberately not here — it belongs to the `rpchat-decrypt-all` script, which
   * runs as the user with no app (and so no renderer) involved.
   */
  crypto: {
    status(): Promise<CryptoStatus>;
    /** Generate a new key and make it active; files encrypted under an earlier key stay decryptable under it. */
    rotateKey(): Promise<CryptoStatus>;
  };
  /** Browser extension bridge (Settings → Browser; docs/browser-extension.md). */
  browser: {
    status(): Promise<BrowserBridgeStatus>;
    /** Save `settings.browser.bridgePort` and rebind the loopback server; resolves with the new status. */
    setPort(port: number): Promise<BrowserBridgeStatus>;
    /** Allow an extension id to connect (also lets a refused one retry). */
    trust(id: string): Promise<BrowserBridgeStatus>;
    /** Forget an extension id; its live connection, if any, is closed. */
    untrust(id: string): Promise<BrowserBridgeStatus>;
    /** Have the connected extension update itself from the app's update URL now (it reloads onto the new version). */
    updateExtension(): Promise<BrowserExtensionUpdate>;
    /** Write the Chromium policy (force-install + port) through the installer with pkexec (Linux). */
    installPolicy(): Promise<{ ok: boolean; output: string }>;
    /** Remove the policy files written by `installPolicy` (pkexec). */
    removePolicy(): Promise<{ ok: boolean; output: string }>;
    /** Absolute path of the unpacked extension, for chrome://extensions → Load unpacked. */
    extensionDir(): Promise<string | null>;
    /** Active page blocks (`sdk.browser.block`) as the connected extension reports them; empty when not connected. */
    blocks(): Promise<BrowserBlock[]>;
    /** Remove every page block. */
    clearBlocks(): Promise<{ removed: number }>;
    onStatus(listener: (status: BrowserBridgeStatus) => void): Unsubscribe;
  };
  /** In-place app updates and server-managed update orchestration (see `UpdateStatus`, `ServerUpdateStatus`). */
  updates: {
    status(): Promise<UpdateStatus>;
    /** Manual check; allowed unless policy has disabled updates. */
    check(): Promise<UpdateStatus>;
    /** Start downloading the available update (AppImage in a writable location only). */
    download(): Promise<UpdateStatus>;
    /** Quit and relaunch into the downloaded update (system install: the daemon applies it first, then the app relaunches). */
    install(): Promise<void>;
    onStatus(listener: (status: UpdateStatus) => void): Unsubscribe;
    /** Current server update orchestrator status (latest release, schedule window, connected clients). */
    serverStatus(): Promise<ServerUpdateStatus>;
    /** Ask the server to check GitHub Releases right now. */
    serverCheck(): Promise<ServerUpdateStatus>;
    /** Approve & apply pending updates across server and/or connected clients right now. */
    serverApply(options?: { server?: boolean; clients?: boolean }): Promise<ServerUpdateStatus>;
    onServerStatus(listener: (status: ServerUpdateStatus) => void): Unsubscribe;
  };
  /** SDK plugins: folders under the app's plugins dir adding capability modules. */
  plugins: {
    pluginsDir(): Promise<string>;
    list(): Promise<PluginInfo[]>;
    /** Native folder picker (when `dir` is omitted) → copies the plugin into the plugins dir and loads it. */
    install(dir?: string): Promise<PluginInfo | null>;
    remove(id: string): Promise<void>;
    setEnabled(id: string, enabled: boolean): Promise<PluginInfo>;
    /** Re-import the entry module and re-register its modules (for plugin development). */
    reload(id: string): Promise<PluginInfo>;
    openFolder(): Promise<void>;
  };
  /** Server connection & remote policy management for the desktop thin client. */
  server: {
    /** Current connection state to the rpchat server. */
    status(): Promise<ServerConnectionStatus>;
    /** Pair with a server using the QR/pairing JSON payload (from `rpchat-server --pair` or another paired client). */
    pair(pairingPayload: string): Promise<ServerConnectionStatus>;
    /** Connect (or reconnect) to the currently paired server, optionally overriding endpoint URLs. */
    connect(endpoints?: string[]): Promise<ServerConnectionStatus>;
    /** Disconnect cleanly from the server (keeps pairing keys). */
    disconnect(): Promise<ServerConnectionStatus>;
    /** Forget the paired server and clear local pairing keys. */
    unpair(): Promise<ServerConnectionStatus>;
    /** List all clients (desktops & phones) paired with the server. */
    clients(): Promise<ConnectedClientInfo[]>;
    /** Grant or revoke server administrator permissions for a paired client (requires server admin). */
    setClientAdmin(deviceId: string, isAdmin: boolean): Promise<boolean>;
    /** Read the server's active policy state. */
    getPolicy(): Promise<ServerPolicyStatus>;
    /** Replace the server's policy (JSON text); server validates, enforces, and pushes to all clients. */
    setPolicy(text: string): Promise<ServerPolicyStatus>;
    /** Clear the server's active policy and push the permissive state to all clients. */
    clearPolicy(): Promise<ServerPolicyStatus>;
    /** Status of the server's Tailnet Admin API integration (OAuth / API key / Headscale). */
    tailnetAdminStatus(): Promise<TailnetAdminStatus>;
    /** List devices/nodes in the server-owned tailnet (requires Tailnet Admin API credentials). */
    tailnetDevices(): Promise<TailnetDeviceInfo[]>;
    /** Approve a pending tailnet node by device ID or hostname via the server's Tailnet Admin API. */
    tailnetApprove(idOrName: string): Promise<TailnetDeviceInfo>;
    /** Delete/remove a tailnet node by device ID or hostname via the server's Tailnet Admin API. */
    tailnetDelete(idOrName: string): Promise<{ deleted: boolean; id?: string; hostname?: string }>;
    /** Live updates when the server connection state changes. */
    onStatus(listener: (status: ServerConnectionStatus) => void): Unsubscribe;
    /** Live updates when the server pushes new effective settings. */
    onSettingsChanged(listener: (settings: AppSettings) => void): Unsubscribe;
  };
  /** Pack editor: projects are pack folders; every write goes straight to disk. */
  editor: {
    workspaceDir(): Promise<string>;
    listProjects(): Promise<EditorProjectSummary[]>;
    create(input: CreateProjectInput): Promise<EditorProject>;
    /** Register an existing pack folder (picker when `dir` is omitted). */
    open(dir?: string): Promise<EditorProject | null>;
    /** Copy an installed pack into the workspace for editing. */
    importInstalled(packId: string): Promise<EditorProject>;
    forget(key: string): Promise<void>;
    read(key: string): Promise<EditorProject>;
    saveManifest(key: string, manifest: PackManifest): Promise<EditorProject>;
    /** Save the pack's one character (a pack has exactly one; there is no add or remove). */
    saveCharacter(key: string, input: SaveCharacterInput): Promise<EditorProject>;
    /** Write (or rename) one file of the character's `lib/` folder. */
    saveLibraryFile(key: string, input: SaveLibraryFileInput): Promise<EditorProject>;
    /** Delete `lib/<path>` (a path relative to the `lib/` folder). */
    removeLibraryFile(key: string, dir: string, path: string): Promise<EditorProject>;
    /** Starter source for a new library file (a documented exported function). */
    libraryFileTemplate(): Promise<string>;
    /** Native picker → copies the image into the character dir and sets `avatar`. */
    pickAvatar(key: string, dir: string): Promise<EditorProject>;
    /** Native picker → copies the image/video into the character dir and adds an `avatarSet` expression. */
    pickExpression(key: string, dir: string, expression: string): Promise<EditorProject>;
    /** Native multi-file picker → copies into `media/<kind>/` (or `media/<kind>/<subfolder>/`). */
    addMedia(key: string, options?: AddMediaOptions): Promise<EditorProject>;
    /** Copy given absolute files into `media/<kind>/` (drag and drop). */
    addMediaFiles(key: string, files: string[], options?: AddMediaOptions): Promise<EditorProject>;
    removeMedia(key: string, assetPath: string): Promise<EditorProject>;
    saveMediaManifest(key: string, manifest: MediaManifest): Promise<EditorProject>;
    /**
     * Ask a vision model (e.g. qwen3-vl on a local OpenAI-compatible server) for tags and a
     * description for each asset. Nothing is written: the editor applies the suggestions to its
     * media.json draft. One entry per requested path, in order; failures carry `error`.
     */
    suggestMediaTags(key: string, paths: string[], options?: TagMediaOptions): Promise<MediaTagSuggestion[]>;
    saveReadme(key: string, text: string): Promise<EditorProject>;
    validate(key: string): Promise<EditorValidation>;
    /**
     * Compile a script without saving it: what the editor calls while the author types, so a
     * syntax error shows up under the box instead of at the next session start. `kind`
     * `behaviour` (default) compiles a hook script; `module` parses a library file on its own (what
     * its imports bring in is checked when the saved library is bundled, see `library.problems`).
     */
    checkScript(source: string, kind?: ScriptKind): Promise<ScriptProblem[]>;
    /** Save dialog → writes the .rppack; returns the file path or null when cancelled. */
    exportPack(key: string): Promise<string | null>;
    /** Install (or replace) the pack in the app from the project folder. */
    installToApp(key: string): Promise<InstalledPackView>;
    revealInFolder(key: string): Promise<void>;
    behaviourTemplates(): Promise<BehaviourTemplate[]>;
    /** Installed voice models, plus how the engine and default model downloads are getting on. */
    voiceStudio(): Promise<VoiceStudioState>;
    /**
     * Start fetching the Qwen3-TTS weights, returning as soon as the download is under way rather
     * than when it completes — it is ~2.5 GB. Progress arrives through `voiceStudio()`.
     */
    installVoiceModel(): Promise<VoiceStudioState>;
    /**
     * Native picker → copies the chosen recording into the character directory and points
     * `voice.reference` at it, so the pack carries the voice it speaks with. The file must be a
     * 16-bit PCM wav, which is what the models read.
     */
    pickVoice(key: string, dir: string): Promise<EditorProject>;
    /**
     * Speak a line in the character's voice and return the `rp-asset://` URL of the result, so an
     * author can hear a `seed` or `temperature` change before saving it. Values in `opts` override
     * the saved ones for this preview only; nothing is written.
     */
    previewVoice(key: string, dir: string, opts?: VoicePreviewOptions): Promise<VoicePreview>;
  };
}

/** Per-preview overrides, so the editor can audition unsaved settings. */
export interface VoicePreviewOptions {
  text?: string;
  model?: string;
  seed?: number;
  temperature?: number;
  steps?: number;
  rate?: number;
}

/** Channel names. Request/response calls use `${ns}:${method}`; push events use these constants. */
export const IPC_EVENT_CHANNELS = {
  chatEvent: 'chat:event',
  permissionRequest: 'permissions:request',
  mediaCommand: 'media:command',
  uiPrompt: 'ui:prompt',
  showSession: 'app:showSession',
  policyChanged: 'app:policyChanged',
  packsChanged: 'packs:changed',
  cliInstall: 'packs:cliInstall',
  updateStatus: 'updates:status',
  serverUpdateStatus: 'updates:serverStatus',
  browserStatus: 'browser:status',
  todoChanged: 'todo:changed',
  calendarChanged: 'calendar:changed',
  serverStatus: 'server:status',
  settingsChanged: 'settings:changed',
} as const;

declare global {
  interface Window {
    rp: IpcApi;
  }
}
