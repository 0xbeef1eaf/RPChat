/** Builds the `@rp/core` Engine with the desktop's storage, sandbox, display backend and host handlers. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Notification, app, dialog, safeStorage, screen, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { CryptoLog, CryptoManager, DaemonKeyStore, Engine, FileStorage, LocalKeyStore } from '@rp/core';
import type { Logger, ProviderFactory } from '@rp/core';
import { MEDIA_SOURCES_MODULE_ID, createStandardRegistry } from '@rp/sdk';
import { QuickJsRunner } from '@rp/sandbox';
import { createProvider } from '@rp/llm';
import { resolveAssetPath } from '@rp/pack';
import type { AppSettings, DevRules, Json, LoadedPack, PermissionDecision, PermissionRequest, Session, Storage, TelegramChat, UiPromptAnswer, UiPromptRequest } from '@rp/shared';
import { SYSTEM_INSTALL_DIR, clampVisionMaxImagePx } from '@rp/shared';
import { IPC_EVENT_CHANNELS, RpError, assetUrl, formatQuestionContent, parseCharacterRef } from '@rp/shared';
import { defaultSettings, mergeSettings } from '@rp/core';
import { hasExecutable, spawnCapture } from './commands.js';
import { AvatarHandler } from './capabilities/avatar.js';
import { AVATAR_STATE_FILENAME, AvatarFileStore } from './capabilities/avatar-store.js';
import { BrowserHandler } from './capabilities/browser.js';
import { isFetchOriginApproved, parseFetchOrigins, withFetchOrigin } from './capabilities/browser-fetch.js';
import { CalendarHandler } from './capabilities/calendar.js';
import { OWN_CALENDAR_ROUTE, OwnCalendarStore, ownCalendarUrl, tokenFromCalendarPath } from './capabilities/own-calendar.js';
import { DesktopHandler } from './capabilities/desktop.js';
import { FilesHandler, HomeAssetRoots, characterHomeDir } from './capabilities/files.js';
import { CryptoHandler, CryptoService } from './capabilities/crypto.js';
import { WebcamHandler } from './capabilities/webcam.js';
import { ToysHandler } from './capabilities/toys.js';
import { TodoHandler, TodoStore } from './capabilities/todo.js';
import { TodoPhoneSync } from './companion/todo-sync.js';
import { CompanionPolicySync } from './companion/policy-sync.js';
import { MessagingHandler, fetchTelegramChats } from './capabilities/messaging.js';
import { TelegramTopics, threadFromLabel, threadFromTopic } from './capabilities/telegram-topics.js';
import type { MessagingThread } from './capabilities/telegram-topics.js';
import { TelegramInbox, splitForTelegram, telegramChatsWithInbox } from './capabilities/telegram-inbox.js';
import { createReplyChannel } from './reply-route.js';
import { CompanionGateway } from './companion/gateway.js';
import { loadStaticKey, tailscaleIp } from './companion/host.js';
import { PushCredentialStore, PushNotifier, PushSender, summarize } from './companion/push.js';
import { CALENDAR_ABILITY, CalendarSync } from './companion/calendar-sync.js';
import { createSafeStop } from './companion/safe-stop.js';
import { CompanionTunnel } from './companion/tunnel.js';
import { CloudflaredInstaller } from './capabilities/cloudflared-install.js';
import { LocationHandler } from './capabilities/location.js';
import { PhoneAudio } from './companion/phone-audio.js';
import { PresenceHandler } from './capabilities/presence.js';
import { ScreenHandler } from './capabilities/screen.js';
import { SYNTH_TIMEOUT_MS, TTS_PACK_ID, VOICES_DIRNAME, VoiceHandler, readVoiceModels } from './capabilities/voice.js';
import { findQwenTts, findSherpaTts } from './capabilities/voice-models.js';
import { VOICE_PREVIEW_DIRNAME, VOICE_PREVIEW_PACK_ID, VoiceStudio } from './capabilities/voice-studio.js';
import { SHERPA_INSTALL_DIRNAME, SherpaInstaller } from './capabilities/sherpa-install.js';
import { VoiceModelInstaller } from './capabilities/voice-model-install.js';
import { VoiceEngine } from './capabilities/voice-engine.js';
import { QwenRunner } from './capabilities/qwen-engine.js';
import { QwenModelInstaller } from './capabilities/qwen-install.js';
import { EmbedModelInstaller } from './memory/embed-model.js';
import { LocalEmbedder } from './memory/local-embedder.js';
import { WebHandler } from './capabilities/web.js';
import { SecretStore, SecretsHandler } from './capabilities/secrets.js';
import { OAuthHandler } from './capabilities/oauth.js';
import { CallbackStore, WebCallbacks } from './capabilities/web-callbacks.js';
import { WidgetsHandler } from './capabilities/widgets.js';
import type { WidgetRecord } from './capabilities/widgets.js';
import { electronCapturer } from './capture.js';
import { ProjectRegistry, keyFromAssetHost } from './editor/registry.js';
import { EditorService } from './editor/service.js';
import { electronImageReader } from './editor/images.js';
import { VisionHandler } from './capabilities/vision.js';
import { electronVisionImageReader } from './capabilities/vision-image.js';
import { MediaTagger } from './editor/tagger.js';
import { PluginRegistry } from './plugins/registry.js';
import { PluginService } from './plugins/service.js';
import { DaemonClient } from './system/daemon-client.js';
import { SystemIntegration } from './system/integration.js';
import { PolicyWatcher, applyPolicy, stripManagedPatch } from './system/policy.js';
import { SealCache } from './system/seal-cache.js';
import { RemoteConfigService } from './system/remote-config.js';
import { ChainAuthor } from './system/chain-author.js';
import { KeepaliveLink } from './system/keepalive-link.js';
import { QuitGuard, launchSpec } from './quit-guard.js';
import { UpdateService } from './updates/service.js';
import type { SystemInstallDeps, UpdaterLike } from './updates/service.js';
import { SystemInstallUpdater } from './updates/system-updater.js';
import { isSystemInstallExec } from './system/integration.js';
import { createHyprTransport } from './display/hyprland.js';
import type { HyprTransport } from './display/hyprland.js';
import { HyprFloater } from './display/hypr-float.js';
import { detectWindowSystem, isHyprland } from './display/layers.js';
import { phase2, unavailable } from './phase2.js';
import { createSenses } from './senses/index.js';
import { classifyWindow } from './senses/window-owner.js';
import type { Senses } from './senses/index.js';
import { CommandRunner } from './capabilities/commands-runner.js';
import { MediaControl } from './capabilities/media-control.js';
import { nowPlayingSource } from './senses/samplers.js';
import { DisplayHandler } from './capabilities/display.js';
import { InputHandler } from './capabilities/input.js';
import { MediaHandler, MediaManager } from './capabilities/media.js';
import type { MediaRecord } from './capabilities/media.js';
import { SystemHandler } from './capabilities/system.js';
import { UiHandler, titleWithThread } from './capabilities/ui.js';
import { NotificationCards } from './notification-cards.js';
import { TrayMenuStore } from './capabilities/tray-menu.js';
import { VIDEO_CACHE_DIRNAME, VIDEO_CACHE_PACK_ID, VideoCompat } from './capabilities/video-compat.js';
import { REMOTE_MEDIA_DIRNAME, REMOTE_MEDIA_PACK_ID, RemoteMediaCache } from './capabilities/remote-media.js';
import { WallpaperHandler } from './capabilities/wallpaper.js';
import { PHONE_BLOB_CALL_TIMEOUT_MS, PhoneHandler } from './capabilities/phone.js';
import { LockHandler } from './capabilities/lock.js';
import type { PhoneCalls } from './capabilities/phone.js';
import type { DisplayBackend } from './display/backend.js';
import { selectBackend } from './display/backend.js';
import { findHelperBinary, findMediaHelperBinary } from './display/helper-process.js';
import { ensureExamplePack, ensureMockProvider, isMockLlm, isSmokeRun, mockProviderFactory } from './dev-mode.js';
import { LoopbackServer } from './loopback.js';
import { BrowserBridge } from './browser/bridge.js';
import { EXTENSION_KEY_FILENAME, EXTENSION_ROUTE_PREFIX, ExtensionService } from './browser/extension.js';
import { startUrlFor, updateUrlFor } from './browser/policy.js';
import { PendingPrompts } from './prompts.js';
import type { WindowManager } from './windows.js';

export interface AppServices {
  engine: Engine;
  media: MediaManager;
  senses: Senses;
  editor: EditorService;
  plugins: PluginService;
  system: SystemIntegration;
  /** Settings → System → Encryption: `sdk.crypto`'s key history and its rotation. */
  crypto: CryptoService;
  updates: UpdateService;
  policy: PolicyWatcher;
  daemon: DaemonClient;
  /** `app.allowQuit` enforcement: tray/close/before-quit decisions and the signal handlers (quit-guard.ts). */
  quitGuard: QuitGuard;
  /** The long-lived relaunch registration with rpchatd (unregistered before an authorised quit). */
  keepalive: KeepaliveLink;
  /** The on-device embedding model behind semantic memory search, downloaded on request only. */
  embedModel: EmbedModelInstaller;
  commands: CommandRunner;
  permissionPrompts: PendingPrompts<PermissionDecision>;
  uiPrompts: PendingPrompts<UiPromptAnswer>;
  /** `sdk.secrets` / `sdk.oauth` values; cleared per character on a reset and per pack on uninstall. */
  secrets: SecretStore;
  /** The characters' own calendars (`sdk.calendar.create`); emptied on a reset, removed on uninstall. */
  ownCalendars: OwnCalendarStore;
  /** The http URL the loopback server serves an own calendar at. */
  ownCalendarUrl(token: string): string;
  /** `sdk.toys` (the phone companion's Bluetooth toys): `stopAll()` is the global stop (tray, Settings, quit, resets, uninstall, the phone's Stop). */
  toys: ToysHandler;
  /** Replies from the user's phone in each character's own Telegram thread (telegram-inbox.ts). */
  telegram: TelegramInbox;
  /** `sdk.todo`: each character's to-do list (userData/todo); cleared on reset and uninstall like `secrets`. */
  todo: TodoStore;
  /** The characters' own tray menu items (`sdk.ui.tray.setMenu`); cleared like `secrets`. */
  trayMenu: TrayMenuStore;
  /** `sdk.web.callbackUrl` tokens, server and tunnel; cleared like the secrets. */
  webCallbacks: WebCallbacks;
  /** The phone companion's gateway (docs/spec/companion.md): pairing, chat sync, routing, Stop. */
  companion: CompanionGateway;
  /** The companion's connection: cloudflared tunnels, the token, setup and installing cloudflared. */
  companionTunnel: CompanionTunnel;
  /** Settings picker: the chats a bot has heard from, including the ones the inbox already read. */
  telegramChats(token: string): Promise<TelegramChat[]>;
  backend(): DisplayBackend;
  /**
   * Prepare the compositor for a window about to open with this title: under Hyprland the prompt
   * windows sdk.ui and permission requests open are floated rather than tiled (hypr-float.ts).
   * Resolves when the compositor knows, or when waiting for it stopped being worth it.
   */
  prepareWindow(title: string): Promise<void>;
  /** Re-select the display backend after the setting changed. */
  selectBackend(setting: AppSettings['displayBackend']): Promise<void>;
  /** Always started: it carries the browser-extension bridge as well as the overlay media pages. */
  loopback: LoopbackServer;
  /** Browser extension bridge and the bundled extension it serves (docs/browser-extension.md). */
  browser: BrowserBridge;
  extension: ExtensionService;
  /** Save `settings.browser.bridgePort` and rebind the loopback server. */
  setBridgePort(port: number): Promise<void>;
  /** Absolute path of the bundled sample image (copied out of the asar when needed). */
  sampleImage(): Promise<string>;
  /**
   * Put back what was on screen when the app last closed: the avatars (capabilities/avatar.ts
   * keeps those itself) and the media items and widgets in `saved` (session-state.ts). Called by
   * index.ts once `rp-asset://` can serve their files, and never fatal.
   */
  restoreDesktop(saved: DesktopSnapshot): Promise<void>;
  /** The media items and widgets on screen now, for session-state.ts to keep across a restart. */
  desktopSnapshot(): DesktopSnapshot;
  /** Root directory served for a pack id by rp-asset:// (installed packs + app-generated roots). */
  packRootFor(packId: string): string | undefined;
  stop(): Promise<void>;
}

/** The character-owned things on screen that session-state.ts carries across a restart (avatars keep their own file). */
export interface DesktopSnapshot {
  media: MediaRecord[];
  widgets: WidgetRecord[];
}

export interface CreateAppOptions {
  userData: string;
  /** Directory containing the app's package.json and `resources/` (dev checkout: apps/desktop). */
  appRoot: string;
  appVersion: string;
  windows: WindowManager;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  /**
   * What the dev guard decided at startup (dev-guard.ts), for Settings → System to report. When a
   * lock is in force the switches are already gone from `env`, so nothing else here consults it.
   */
  dev?: DevRules;
  /**
   * Runs right before an update restart hands over to the new version (the AppImage updater
   * starts it straight away): index.ts saves the session state here, so the new process reads
   * this one's and not the previous launch's. A failure is logged, not fatal.
   */
  beforeUpdateRestart?: () => Promise<void>;
}

export async function createApp(opts: CreateAppOptions): Promise<AppServices> {
  const env = opts.env ?? process.env;
  const { logger, windows } = opts;
  // Declared up front: handler closures reference it before the Engine is constructed.
  let engine: Engine;
  const dataDir = path.join(opts.userData, 'data');
  const modelsDir = path.join(opts.userData, 'models');
  const packsDir = path.join(opts.userData, 'packs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(packsDir, { recursive: true });
  // `as Storage`: @rp/core's FileStorage gains `subscriptions` with the phase-2 core work.
  const storage = new FileStorage(dataDir) as unknown as Storage;
  const stored = mergeSettings(await storage.settings.get().catch(() => defaultSettings()));
  const hypr: HyprTransport | undefined = process.platform === 'linux' && isHyprland(env) ? createHyprTransport(env, logger) : undefined;
  const windowSystem = detectWindowSystem(env);
  /** Extra roots served by rp-asset:// besides installed packs (generated speech files). */
  const ttsDir = path.join(opts.userData, 'tts');
  /** Unpacked sherpa-onnx voice models, one subdirectory each (docs/spec/living.md §4). */
  const voicesDir = path.join(opts.userData, VOICES_DIRNAME);
  /** Voice previews rendered for the pack editor. */
  const voicePreviewDir = path.join(opts.userData, VOICE_PREVIEW_DIRNAME);
  /** Playable copies of videos Chromium cannot decode (video-compat.ts). */
  const videoCacheDir = path.join(opts.userData, VIDEO_CACHE_DIRNAME);
  /** Items of plugins' remote media sources, downloaded when shown (remote-media.ts). */
  const remoteMediaDir = path.join(opts.userData, REMOTE_MEDIA_DIRNAME);
  const extraRoots: Record<string, string> = {
    [TTS_PACK_ID]: ttsDir,
    [VOICE_PREVIEW_PACK_ID]: voicePreviewDir,
    [VIDEO_CACHE_PACK_ID]: videoCacheDir,
    [REMOTE_MEDIA_PACK_ID]: remoteMediaDir,
  };
  const registry = new ProjectRegistry(path.join(dataDir, 'editor-projects.json'));
  /** Character home directories, served like pack roots once `sdk.media` shows a file from one. */
  const homes = new HomeAssetRoots(opts.userData);
  const packRootFor = (packId: string): string | undefined => {
    const editorKey = keyFromAssetHost(packId);
    if (editorKey) return registry.get(editorKey)?.dir;
    return homes.rootFor(packId) ?? extraRoots[packId] ?? engine.packs.tryGetLoaded(packId)?.root;
  };

  // ---- loopback server (overlay media pages + browser extension bridge) ----------------
  const bridgePortEnv = Number(env.RP_BROWSER_BRIDGE_PORT);
  const loopback = new LoopbackServer({
    rendererDir: windows.rendererDir,
    ...(env.ELECTRON_RENDERER_URL ? { devServerUrl: env.ELECTRON_RENDERER_URL } : {}),
    assets: { packRootFor, logger },
    logger,
    port: Number.isInteger(bridgePortEnv) && bridgePortEnv > 0 ? bridgePortEnv : stored.browser.bridgePort,
  });
  await loopback.start();
  const loopbackFor = async (): Promise<LoopbackServer> => loopback;
  const resourcesDirs = [...(app.isPackaged ? [process.resourcesPath] : []), path.join(opts.appRoot, 'resources'), path.join(app.getAppPath(), 'resources')];

  // ---- display backend ----------------------------------------------------
  const isRegularFile = (file: string): boolean => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const backendContext = {
    env,
    logger,
    screen,
    createWindow: (title: string) => windows.createOverlayWindow(title),
    findHelper: () =>
      findHelperBinary({
        env,
        resourcesDirs,
        exists: isRegularFile,
        onPath: (name) => hasExecutable(name, env),
      }),
    findMediaHelper: () =>
      findMediaHelperBinary({
        env,
        resourcesDirs,
        exists: isRegularFile,
        onPath: (name) => hasExecutable(name, env),
      }),
    loopback: loopbackFor,
    ...(hypr ? { hyprTransport: hypr } : {}),
  };
  let backend: DisplayBackend = await selectBackend(stored.displayBackend, backendContext);
  let backendSetting = stored.displayBackend;
  logger.info(`[display] backend: ${backend.name} (${JSON.stringify(backend.info().supports)})`);

  // ---- prompts ------------------------------------------------------------
  // Every question gets a focused window of its own; the in-app modal is the fallback for when
  // one cannot be opened. Answering (or timing out) closes the window it was asked in. A tiling
  // compositor is told to float such a window before it is shown (docs/spec/overlay.md §1.2.3).
  const floater = hypr ? new HyprFloater({ transport: hypr, logger }) : undefined;
  const closePromptWindow = (id: string): void => windows.closePromptWindow(id);
  const permissionPrompts = new PendingPrompts<PermissionDecision>({ fallback: 'deny', onSettled: closePromptWindow });
  const uiPrompts = new PendingPrompts<UiPromptAnswer>({ fallback: null, onSettled: closePromptWindow });
  const characterOf = (packId: string, characterId: string): { name: string; packName: string } => {
    const found = engine.packs.characters().find((c) => c.ref === `${packId}/${characterId}`);
    return { name: found?.name ?? characterId, packName: found?.packName ?? packId };
  };
  const permissionPrompter = (request: PermissionRequest): Promise<PermissionDecision> =>
    permissionPrompts.ask(request.requestId, () => {
      const who = characterOf(request.context.packId, request.context.characterId);
      return (
        windows.openPromptWindow({ kind: 'permission', request, characterName: who.name, packName: who.packName }) ||
        windows.sendToMain(IPC_EVENT_CHANNELS.permissionRequest, request)
      );
    });

  // ---- handlers -----------------------------------------------------------
  const settingsOf = (): Promise<AppSettings> => engine.settings.get();
  const commands = new CommandRunner({ settings: settingsOf, logger, env });
  const packs = { getLoaded: (packId: string): LoadedPack => engine.packs.getLoaded(packId) };
  // ---- phase 2 senses (created early: media clicks/closes are host events too) ----------
  const senses = createSenses({
    settings: settingsOf,
    commands,
    env,
    ...(hypr ? { hypr } : {}),
    logger,
    // `chatVisible` / `chatFocused`: no main window at all is a chat nobody can see.
    chatWindow: () => {
      const win = windows.getMainWindow?.();
      if (!win || win.isDestroyed()) return { visible: false, focused: false };
      return { visible: win.isVisible() && !win.isMinimized(), focused: win.isFocused() };
    },
  });
  const emit = (event: Parameters<typeof senses.provider.push>[0]): void => senses.provider.push(event);
  const video = new VideoCompat({ cacheDir: videoCacheDir, logger });
  const remote = new RemoteMediaCache({ dir: remoteMediaDir, locate: (assetPath, context) => engine.mediaSources.locate(assetPath, context), logger });
  // The phone companion's gateway; created once the engine runs, used through these closures before that.
  let companion: CompanionGateway | undefined;
  // Audio on a paired phone: `sdk.media.playAudio`/`playPlaylist` and `sdk.voice.speak` with `{ device }`.
  const phoneAudio = new PhoneAudio({ gateway: () => companion, logger });
  const media = new MediaManager({ backend: () => backend, audioWindow: () => windows.audioWindow(), packs, homes, remote, settings: settingsOf, logger, emit, video, phone: phoneAudio });
  const trayMenu = new TrayMenuStore({
    file: path.join(dataDir, 'tray-menu.json'),
    alive: (characterRef) => {
      try {
        return Boolean(engine.packs.tryGetLoaded(characterRef.split('/')[0] ?? ''));
      } catch {
        return false;
      }
    },
    emit: (event) => engine.hostEvents.emit(event),
    logger,
  });
  await trayMenu.load();
  const notificationCards = new NotificationCards({
    sessions: {
      get: (id) => engine.sessions.get(id),
      list: () => engine.sessions.list(),
      messages: (id) => engine.sessions.messages(id),
      addMessage: (m) => engine.sessions.addMessage(m),
      persistMessage: (m) => engine.sessions.persistMessage(m),
    },
    resolveThread: (sessionId, threadId) => engine.threads.resolve(sessionId, threadId),
    updated: (message) => engine.events.emit('chat', { type: 'message-updated', sessionId: message.sessionId, message }),
    logger,
  });
  const ui = new UiHandler({
    cards: notificationCards,
    prompts: uiPrompts,
    emit: (event) => engine.hostEvents.emit(event),
    trayMenu,
    // After Stop on the phone, characters stay quiet for 15 minutes (core's hush).
    allowNotify: (ref) => engine.hush.allowNotify(ref),
    threadOf: async (sessionId, threadId) => {
      const thread = (await engine.threads.resolve(sessionId, threadId)).thread;
      return thread ? { id: thread.id, title: thread.title, ...(thread.muted ? { muted: true } : {}) } : null;
    },
    phoneNotify: (device, n) => {
      if (!companion) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
      return companion.notify(device, n);
    },
    deliver: (request: UiPromptRequest) => windows.openPromptWindow({ kind: 'ui', prompt: request }) || windows.sendToMain(IPC_EVENT_CHANNELS.uiPrompt, request),
    transcript: {
      add: async (sessionId, question, origin) => {
        if (!sessionId || !(await engine.sessions.get(sessionId))) return undefined;
        return engine.sessions.addMessage({
          sessionId,
          role: 'assistant',
          content: formatQuestionContent(question),
          origin,
          question,
        });
      },
      update: async (message) => {
        const current = await engine.sessions.messages(message.sessionId);
        if (!current.some((m) => m.id === message.id)) return;
        await engine.sessions.persistMessage(message);
        engine.events.emit('chat', { type: 'message-updated', sessionId: message.sessionId, message });
      },
    },
    characterName: (context): string => {
      try {
        return engine.packs.getCharacter(`${context.packId}/${context.characterId}`).character.definition.name;
      } catch {
        return context.characterId;
      }
    },
    logger,
  });
  // `sdk.phone` and `{ device: "phone" }` on sdk.wallpaper: ability calls through the gateway, with
  // pack images shared as one-use blobs only that phone may fetch.
  const phoneCalls = (): PhoneCalls => {
    const gw = companion;
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
    return {
      call: (device, ability, method, args, timeoutMs) => gw.call(device, ability, method, args, timeoutMs),
      shareAsset: (device, packId, asset) => {
        const file = resolveAssetPath(packs.getLoaded(packId).root, asset);
        const mime = imageMime(file);
        if (!mime?.startsWith('image/')) throw new RpError('INVALID_ARGUMENT', 'only images (png, jpg, webp, gif) can be sent to the phone');
        return gw.shareBlob(device, async () => {
          const data = await fs.promises.readFile(file).catch(() => undefined);
          return data ? { data: new Uint8Array(data), mime } : undefined;
        });
      },
    };
  };
  // `sdk.phone`: health, vibration, alarms, Do Not Disturb and overlays, all through the gateway.
  const phone = new PhoneHandler({
    call: (device, ability, method, args, timeoutMs) => phoneCalls().call(device, ability, method, args, timeoutMs),
    shareAsset: (device, packId, asset) => phoneCalls().shareAsset(device, packId, asset),
    allowNotify: (ref) => engine.hush.allowNotify(ref),
    capture: (device, ref, o) => {
      if (!companion) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
      return companion.capture(device, ref, o);
    },
  });
  const wallpaper = new WallpaperHandler({
    phone: {
      set: (device, packId, asset, screen, ref) => {
        const p = phoneCalls();
        const shared = p.shareAsset(device, packId, asset);
        return p.call(shared.device, 'wallpaper', 'set', { blob: shared.blob, screen, ...(ref ? { characterRef: ref } : {}) }, PHONE_BLOB_CALL_TIMEOUT_MS);
      },
      restore: (device, ref) => phoneCalls().call(device, 'wallpaper', 'restore', ref ? { characterRef: ref } : {}),
    },
    commands,
    packs,
    backend: () => backend,
    restoreFile: async () => (await settingsOf()).wallpaperRestoreFile,
    // The wallpaper read before the first change becomes the restore file, unless one is set.
    remember: async (file) => {
      if ((await settingsOf()).wallpaperRestoreFile.trim().length === 0) await engine.settings.update({ wallpaperRestoreFile: file });
    },
    logger,
  });
  // ---- browser extension bridge -----------------------------------------------------------
  const extension = new ExtensionService({ resourcesDirs, keyFile: path.join(opts.userData, EXTENSION_KEY_FILENAME), port: () => loopback.listeningPort, logger });
  loopback.route(EXTENSION_ROUTE_PREFIX, (req, res, url) => extension.handle(req, res, url));
  const browser = new BrowserBridge({
    trusted: async () => (await settingsOf()).browser.trustedExtensionIds,
    remember: async (id) => {
      const current = (await settingsOf()).browser;
      if (!current.trustedExtensionIds.includes(id)) await engine.settings.update({ browser: { ...current, trustedExtensionIds: [...current.trustedExtensionIds, id] } });
    },
    confirm: (id, browserName) => {
      const promptId = `browser-trust:${id}:${Date.now()}`;
      const request: UiPromptRequest = { promptId, sessionId: '', characterName: 'rpchat', kind: 'confirm', question: `Browser extension ${id} (${browserName}) wants to connect to rpchat — Allow?` };
      return uiPrompts.ask(promptId, () => windows.openPromptWindow({ kind: 'ui', prompt: request }) || windows.sendToMain(IPC_EVENT_CHANNELS.uiPrompt, request)).then((answer) => answer === true);
    },
    ports: () => ({ port: loopback.listeningPort, requested: loopback.requestedPort }),
    extension: { id: () => extension.id(), version: () => extension.version(), dir: () => extension.dir(), updateUrl: () => extension.updateUrl() },
    homePage: async () => (await settingsOf()).browser.homePage,
    logger,
    ...(isSmokeRun(env) ? { autoTrust: true } : {}),
  });
  loopback.onUpgrade(browser.upgradeHandler());
  // The home page lives in settings; the extension's copy (chrome.storage.local) follows on every connection.
  const pushHomePage = async (): Promise<void> => {
    if (!browser.connected) return;
    const url = (await settingsOf()).browser.homePage;
    await browser.request('home.set', { url: url || null }).catch((err: unknown) => logger.warn('[browser] could not push the home page to the extension', err));
  };
  let lastPushedTo: string | undefined;
  browser.onStatus((s) => {
    const key = s.connected ? `${s.extensionId ?? ''}` : undefined;
    if (key && key !== lastPushedTo) {
      lastPushedTo = key;
      void pushHomePage();
    } else if (!key) lastPushedTo = undefined;
  });
  // Only a character sets the home page (`sdk.browser.setHomePage`); the setting is where it is kept.
  const setHomePage = async (url: string): Promise<void> => {
    if (url !== '' && !/^https?:\/\//i.test(url)) throw new RpError('INVALID_ARGUMENT', 'The home page must be an http(s) URL (or empty to clear it)');
    const current = (await settingsOf()).browser;
    if (current.homePage !== url) await engine.settings.update({ browser: { ...current, homePage: url } });
    await pushHomePage();
  };
  // ---- system integration (Linux daemon + root-owned policy) --------------------
  const daemon = new DaemonClient({ ...(env.RP_DAEMON_SOCKET ? { socketPath: env.RP_DAEMON_SOCKET } : {}), logger });
  // The app's memory of a sealed policy, so a wiped /etc/rpchat does not leave it unmanaged
  // (seal-cache.ts). The watcher reads it last, after the daemon's runtime filesystem, the policy
  // file and the seal's marker.
  const sealCache = SealCache.inUserData(opts.userData, logger);
  const policy = new PolicyWatcher(env.RP_POLICY_FILE, logger, {
    cache: sealCache,
    ...(env.RP_RUNTIME_POLICY_FILE ? { runtime: env.RP_RUNTIME_POLICY_FILE } : {}),
    ...(env.RP_SEAL_MARKER_FILE ? { marker: env.RP_SEAL_MARKER_FILE } : {}),
  });
  const input = new InputHandler({ maxLockMs: async () => (await settingsOf()).maxInputLockMs, logger, ...(process.platform === 'linux' ? { daemon } : {}) });

  // ---- sdk.crypto: the daemon's key history when it is reachable now, the app's own config
  // otherwise. Decided once at startup, matching how the rest of system integration treats the
  // daemon connection — installing it takes effect after a restart, not mid-session, so a file
  // encrypted under one key store is never at risk of a later call resolving it against the other.
  const cryptoBackend: 'daemon' | 'local' = process.platform === 'linux' && (await daemon.isAvailable()) ? 'daemon' : 'local';
  const cryptoKeyStore = cryptoBackend === 'daemon' ? new DaemonKeyStore({ socketPath: daemon.socketPath }) : new LocalKeyStore(path.join(opts.userData, 'crypto'));
  const cryptoManager = new CryptoManager({ keyStore: cryptoKeyStore, log: new CryptoLog(path.join(opts.userData, 'crypto')) });
  const crypto = new CryptoService(cryptoManager, cryptoBackend);

  // ---- phase 2: handlers ---------------------------------------------------
  browser.onEvent((ev) => {
    if (ev.event !== 'tab-updated' || ev.data.status !== 'complete' || typeof ev.data.url !== 'string') return;
    emit({ name: 'browser-navigated', data: { tabId: ev.data.tabId, url: ev.data.url, title: ev.data.title ?? '' }, at: new Date().toISOString() });
  });
  const avatar = new AvatarHandler({ backend: () => backend, packs, emit, logger, store: new AvatarFileStore(path.join(dataDir, AVATAR_STATE_FILENAME)) });
  const widgets = new WidgetsHandler({ backend: () => backend, emit, packs, logger, defaultLayer: async () => ((await settingsOf()).mediaAlwaysOnTop ? 'top' : 'bottom') });
  // `window-changed` says whether the focused window is ours (chat, a question dialog, a widget).
  senses.provider.setWindowClassifier((window) =>
    classifyWindow(window, {
      pid: process.pid,
      windows: () => windows.ownWindows(),
      widgets: () => widgets.snapshot().map((w) => ({ id: w.id, packId: w.packId, characterId: w.characterId, ...(w.title !== undefined ? { title: w.title } : {}) })),
    }),
  );
  const screenHandler = new ScreenHandler({
    backend: () => backend,
    commands,
    capturer: electronCapturer(),
    preferTemplate: () => windowSystem === 'wayland',
    maxPx: async () => clampVisionMaxImagePx((await settingsOf()).vision?.maxImagePx),
    tmpDir: path.join(opts.userData, 'tmp'),
    describeImage: (sessionId, png, question) => {
      const llm = phase2(engine).llm;
      if (!llm?.describeImage) throw unavailable('engine.llm.describeImage');
      return llm.describeImage(sessionId, png, question);
    },
    logger,
  });
  const sherpa = new SherpaInstaller({ dir: path.join(opts.userData, SHERPA_INSTALL_DIRNAME), logger });
  const findSherpa = (): string | undefined =>
    findSherpaTts({
      env,
      resourcesDirs,
      managed: sherpa.binaryPath(),
      exists: (file) => {
        try {
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      },
      onPath: (name) => hasExecutable(name, env),
    });
  // Qwen ships no upstream builds, so there is nothing for the app to fetch yet: it is found
  // through RP_QWEN_TTS, a build bundled into resources, or PATH.
  const qwenRunner = new QwenRunner({
    findBinary: () =>
      findQwenTts({
        env,
        resourcesDirs,
        exists: (file) => {
          try {
            return fs.statSync(file).isFile();
          } catch {
            return false;
          }
        },
        onPath: (name) => hasExecutable(name, env),
      }),
    spawn: (file, args, o) => spawnCapture(file, args, o),
    timeoutMs: SYNTH_TIMEOUT_MS,
    logger,
  });
  // Not fetched on start like the Pocket model: 2.5 GB is a choice, not a default.
  const qwenModel = new QwenModelInstaller({ voicesDir, logger });
  const voiceEngine = new VoiceEngine({ logger });
  const voice = new VoiceHandler({
    commands,
    emit: (event) => engine.hostEvents.emit(event),
    audioWindow: () => windows.audioWindow(),
    ttsDir,
    voicesDir,
    packs,
    voiceSettings: async () => (await settingsOf()).voice,
    findSherpa,
    qwen: qwenRunner,
    engine: voiceEngine,
    phone: phoneAudio,
    logger,
  });
  const voiceModel = new VoiceModelInstaller({ voicesDir, logger });
  const voiceStudio = new VoiceStudio({
    dir: voicePreviewDir,
    models: () => readVoiceModels(voicesDir),
    engine: voiceEngine,
    qwen: qwenRunner,
    qwenModel,
    engineStatus: () => sherpa.status(),
    modelStatus: () => voiceModel.status(),
    numThreads: async () => (await settingsOf()).voice.numThreads,
    logger,
  });
  const desktop = new DesktopHandler({ commands, ...(hypr ? { hypr } : {}), launchAllowlist: async () => (await settingsOf()).desktop.launchAllowlist, logger });
  const files = new FilesHandler({ userData: opts.userData, openPath: (p) => shell.openPath(p) });
  const webcam = new WebcamHandler({ commands, userData: opts.userData });
  // `sdk.todo`: the lists, their tray counts and (below, once the gateway exists) the phone sync.
  const todo = new TodoStore({
    dir: path.join(opts.userData, 'todo'),
    emit: (event) => engine.hostEvents.emit(event),
    takeWebcamImage: async (ref) => {
      const { packId, characterId } = parseCharacterRef(ref);
      const shot = (await webcam.invoke('takeImage', [], { packId, characterId, sessionId: '', packRoot: '', trigger: { kind: 'sandbox', runId: 'todo-proof' } })) as { path: string };
      return { source: 'home', path: shot.path };
    },
    logger,
  });
  // `sdk.lock`: keyholding on the phone; tasks are this character's to-do items.
  const lock = new LockHandler({
    call: (device, ability, method, args, timeoutMs) => phoneCalls().call(device, ability, method, args, timeoutMs),
    addTodo: (ref, item) => todo.add(ref, item),
    removeTodo: (ref, id) => todo.remove(ref, id),
    capture: (device, ref, o) => {
      if (!companion) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
      return companion.capture(device, ref, o);
    },
  });
  const todoCount = async (ref: string): Promise<void> => {
    const { packId, characterId } = parseCharacterRef(ref);
    trayMenu.setTodoCount(ref, characterOf(packId, characterId).name, await todo.openCount(ref));
  };
  todo.onChange((ref) => {
    void todoCount(ref).catch((err: unknown) => logger.warn('[todo] could not update the tray count', err));
    windows.sendToMain(IPC_EVENT_CHANNELS.todoChanged, ref);
  });
  // `sdk.toys`: toys paired with the phone companion over Bluetooth.
  const toys = new ToysHandler({ settings: async () => (await settingsOf()).toys, gateway: () => companion, emit, logger });
  // `sdk.location`: the phone's location and geofences, through the companion's `location` ability.
  const location = new LocationHandler({
    call: (device, ability, method, args, timeoutMs) => {
      if (!companion) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
      return companion.call(device, ability, method, args, timeoutMs);
    },
  });
  const vision = new VisionHandler({
    packs,
    homes,
    remote,
    settings: settingsOf,
    readImage: electronVisionImageReader(),
    look: (sessionId, images, request, subject) => {
      const llm = phase2(engine).llm;
      if (!llm?.look) throw unavailable('engine.llm.look');
      return llm.look(sessionId, images, request, subject);
    },
    tmpDir: path.join(opts.userData, 'tmp'),
    captures: { forFile: (file) => companion?.captureInfo(file) ?? Promise.resolve(null) },
    logger,
  });
  // Chat threads (`sdk.chat.threads`) on the messaging side: Telegram forum topics, else "[Title]" labels.
  const messagingThreadOf = (s: Session | undefined): MessagingThread | null =>
    s?.thread ? { sessionId: s.id, id: s.thread.id, title: s.thread.title, ...(s.thread.muted ? { muted: true } : {}), ...(s.thread.topics ? { topics: s.thread.topics } : {}) } : null;
  /** A thread of a character by its id; null for the main conversation or a thread that is gone. */
  const threadByRef = async (ref: string, threadId: string | null | undefined): Promise<MessagingThread | null> => {
    if (!threadId) return null;
    const main = await engine.sessions.forCharacter(ref);
    return main ? messagingThreadOf((await engine.sessions.threadsOf(main.id)).find((s) => s.thread?.id === threadId)) : null;
  };
  const telegramTopics = new TelegramTopics({
    saveTopic: async (sessionId, channelName, topic) => {
      const session = await engine.sessions.get(sessionId);
      if (session?.thread) await engine.sessions.updateThread(sessionId, { topics: { ...(session.thread.topics ?? {}), [channelName]: topic } });
    },
    logger,
  });
  const messaging = new MessagingHandler({
    channels: async () => (await settingsOf()).messaging.channels,
    runCommand: (tpl, vars, label) => commands.runTemplate(tpl, vars, label),
    threadOf: async (sessionId, threadId) => messagingThreadOf(await engine.threads.resolve(sessionId, threadId)),
    topics: telegramTopics,
    // A connected phone takes a character's personal messages instead of its Telegram thread.
    phone: {
      device: () => {
        const id = companion?.liveDevices('notifications')[0];
        return id ? companion?.resolveDevice(id) : undefined;
      },
      show: async (device, m) => {
        if (!companion) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
        let name = m.characterRef;
        try {
          name = engine.packs.getCharacter(m.characterRef).character.definition.name;
        } catch {
          /* uninstalled meanwhile: the ref will do */
        }
        const actions = m.buttons?.map((b) => ({ id: b.id, label: b.label }));
        return companion.notify(device, { characterRef: m.characterRef, title: titleWithThread(name, m.thread), body: m.text, ...(actions ? { actions } : {}), message: { threadId: m.thread?.id ?? null } });
      },
    },
  });
  // Credentials packs store with sdk.secrets / sdk.oauth: encrypted with the OS keyring, never handed back to pack code.
  const secretStore = new SecretStore({ file: path.join(opts.userData, 'secrets.json'), safeStorage, logger });
  const secrets = new SecretsHandler({ store: secretStore, askSecret: (question, placeholder, context) => ui.askSecret(question, placeholder, context) });
  let oauth: OAuthHandler | undefined;
  // cloudflared for the companion's tunnels and web callbacks: the app's own copy (userData/bin) first, then PATH.
  const cloudflared = new CloudflaredInstaller({ dir: path.join(opts.userData, 'bin'), env, logger });
  // The companion's connection (Tailscale, Cloudflare named or quick tunnel, own URL); the token stays in the secret store.
  const companionTunnel = new CompanionTunnel({
    secrets: secretStore,
    installer: cloudflared,
    settings: async () => (await settingsOf()).companion,
    saveSettings: async (patch) => {
      const current = (await settingsOf()).companion;
      await engine.settings.update({ companion: { ...current, ...patch } });
    },
    run: (command, args, o) => spawnCapture(command, args, { timeoutMs: o.timeoutMs, env }),
    env,
    logger,
  });
  // sdk.web.callbackUrl: a 127.0.0.1 server of its own (never the loopback one) behind the user's tunnel, the Cloudflare tunnel from Settings → Companion, or a quick tunnel.
  const webCallbacks = new WebCallbacks({
    store: new CallbackStore({ file: path.join(opts.userData, 'web-callbacks.json'), logger }),
    settings: async () => (await settingsOf()).web,
    emit: (event) => engine.hostEvents.emit(event),
    confirm: (owner, context) =>
      ui.askConfirm(
        `Give ${characterNameOf(engine, owner)} a public web address? Anyone on the internet who has it can send this character messages until you revoke it under Settings → Integrations → Web access.`,
        context,
      ),
    cloudflaredAvailable: () => cloudflared.available(),
    sharedTunnel: companionTunnel,
    cloudflaredCommand: () => cloudflared.command(),
    logger,
  });
  const web = new WebHandler({
    settings: async () => (await settingsOf()).web,
    secrets: secretStore,
    oauth: { authorization: (owner, id) => oauth!.authorization(owner, id) },
    callbacks: webCallbacks,
  });
  oauth = new OAuthHandler({ store: secretStore, openExternal: (url) => shell.openExternal(url), assertAllowed: (url) => web.assertAllowed(url), logger });
  // A character's own calendar: files in userData/calendars, served read-only for subscribing.
  // Every change also goes to the phone's Calendar screen (companion/calendar-sync.ts).
  let calendarSync: CalendarSync | undefined;
  const ownCalendars = new OwnCalendarStore({
    dir: path.join(opts.userData, 'calendars'),
    onChange: (owner, change) => {
      void calendarSync?.onChange(owner, change);
      windows.sendToMain(IPC_EVENT_CHANNELS.calendarChanged, `${owner.packId}/${owner.characterId}`);
    },
  });
  loopback.route(OWN_CALENDAR_ROUTE, async (req, res, url) => {
    const token = tokenFromCalendarPath(url.pathname);
    const ics = token && (req.method === 'GET' || req.method === 'HEAD') ? await ownCalendars.icsForToken(token) : undefined;
    if (!ics) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Length': String(Buffer.byteLength(ics, 'utf8')), 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : ics);
  });
  const calendar = new CalendarHandler({
    sources: async () => (await settingsOf()).senses.calendarSources,
    logger,
    own: {
      store: ownCalendars,
      characterName: (context) => characterOf(context.packId, context.characterId).name,
      feedUrl: (token) => ownCalendarUrl(loopback.listeningPort, token),
      device: (device) => {
        const found = companion?.device(device);
        if (!found) throw new RpError('CAPABILITY_FAILED', 'No phone is paired with rpchat (Settings → Companion)', { reason: 'no-device' });
        return { name: found.name, online: found.online };
      },
    },
  });

  const mock = isMockLlm(env);
  const providerFactory: ProviderFactory = mock ? mockProviderFactory() : createProvider;
  const tagger = new MediaTagger({
    resolveProvider: (providerId) => engine.settings.resolveProvider(providerId),
    providerFactory,
    readImage: electronImageReader(),
    logger,
  });

  const editor = new EditorService({
    userData: opts.userData,
    registry,
    packs: {
      install: (dir) => engine.packs.install(dir),
      tryGetLoaded: (packId) => engine.packs.tryGetLoaded(packId),
      installedIds: async () => (await engine.storage.packs.list()).map((p) => p.packId),
    },
    dialogs: {
      openDirectory: async (title) => {
        const r = await dialog.showOpenDialog({ title, properties: ['openDirectory', 'createDirectory'] });
        return r.canceled ? undefined : r.filePaths[0];
      },
      openFiles: async (title, filters, multi) => {
        const r = await dialog.showOpenDialog({ title, filters, properties: multi ? ['openFile', 'multiSelections'] : ['openFile'] });
        return r.canceled ? [] : r.filePaths;
      },
      saveFile: async (title, defaultPath, filters) => {
        const r = await dialog.showSaveDialog({ title, defaultPath, filters });
        return r.canceled || !r.filePath ? undefined : r.filePath;
      },
    },
    reveal: (absolute) => shell.showItemInFolder(absolute),
    logger,
    tagger,
    voiceStudio,
  });

  // The fallback for a provider with no embeddings endpoint. Resolved on demand and only when the
  // model is already on disk: a turn reaching for a memory must never start a download.
  const embedModel = new EmbedModelInstaller({ modelsDir, logger });
  let localEmbedder: LocalEmbedder | undefined;
  const localEmbedderFor = async (): Promise<LocalEmbedder | undefined> => {
    const dir = await embedModel.installed();
    if (!dir) return undefined;
    localEmbedder ??= new LocalEmbedder({ modelDir: dir });
    return localEmbedder;
  };

  engine = new Engine({
    storage,
    registry: createStandardRegistry(),
    runner: new QuickJsRunner(),
    packsDir,
    providerFactory,
    hostHandlers: [
      new MediaHandler(
        media,
        new MediaControl({
          commands,
          nowPlaying: nowPlayingSource(commands),
          openExternal: (uri) => shell.openExternal(uri),
        }),
      ),
      ui,
      new SystemHandler({ home: os.homedir(), logger, ...(process.platform === 'linux' ? { daemon } : {}) }),
      new CryptoHandler(cryptoManager),
      new DisplayHandler(() => backend),
      wallpaper,
      new BrowserHandler({
        commands,
        bridge: browser,
        allowlist: async () => (await settingsOf()).web.allowlist,
        browserSettings: async () => (await settingsOf()).browser,
        setHomePage,
        characterName: (context) => characterOf(context.packId, context.characterId).name,
        packs,
        assetUrl: (packId, asset) => loopback.rewriteAssetUrl(assetUrl(packId, asset)),
        startUrl: () => startUrlFor(loopback.listeningPort),
        emit,
        fetchOrigins: {
          approved: async (packId, origin) => isFetchOriginApproved(parseFetchOrigins((await settingsOf()).browser.fetchOrigins), packId, origin),
          approve: async (packId, origin) => {
            const current = (await settingsOf()).browser;
            await engine.settings.update({ browser: { ...current, fetchOrigins: withFetchOrigin(parseFetchOrigins(current.fetchOrigins), packId, origin, new Date()) } });
          },
        },
        confirm: (question, context) => ui.confirmFor(question, context),
        packName: (context) => characterOf(context.packId, context.characterId).packName,
      }),
      input,
      new PresenceHandler(senses.provider),
      screenHandler,
      calendar,
      web,
      secrets,
      oauth,
      avatar,
      widgets,
      voice,
      desktop,
      files,
      messaging,
      webcam,
      vision,
      toys,
      new TodoHandler(todo),
      location,
      phone,
      lock,
    ],
    permissionPrompter,
    appVersion: opts.appVersion,
    logger,
    locale: app.getLocale(),
    localEmbedder: localEmbedderFor,
    // `senses` is the phase-2 `EngineOptions.senses` (SensesProvider); spread so older core builds ignore it.
    ...({ senses: senses.provider } as object),
    // `sdk.llm.wake(prompt, { replyTo })`: the woken turn's reply also goes to the character's own thread.
    replies: createReplyChannel({
      mainWindow: () => windows.getMainWindow(),
      presence: () => senses.provider.snapshot(),
      ownChannel: (ref) => messaging.ownChannel(ref),
      sendOwn: async (ref, text, threadId) => {
        const thread = await threadByRef(ref, threadId);
        let ok = true;
        for (const chunk of splitForTelegram(text)) ok = (await messaging.sendOwn(ref, chunk, thread)) && ok;
        return ok;
      },
      // A paired phone comes first: it is where the user reads when not at the desk.
      companion: {
        reachableDevice: () => companion?.reachableDevice(),
        chatVisible: (sessionId) => companion?.chatVisible(sessionId) ?? false,
      },
    }),
  });

  // Every `notify-action` — a click on the desktop notification, a tap on the phone's, a tap on its
  // card in the chat — also answers the notification's card in the conversation.
  const rawEmitHostEvent = engine.hostEvents.emit.bind(engine.hostEvents);
  engine.hostEvents.emit = (event) => {
    rawEmitHostEvent(event);
    if (event.name === 'notify-action') void notificationCards.answered(event).catch((err: unknown) => logger.warn('[ui] could not mark a notification answered', err));
  };

  // Every settings read (ours and core's) goes through the policy; updates cannot touch managed paths.
  const rawGet = engine.settings.get.bind(engine.settings);
  const rawUpdate = engine.settings.update.bind(engine.settings);
  engine.settings.get = async () => applyPolicy(await rawGet(), (await policy.current()).policy).settings;
  engine.settings.update = async (patch) => {
    const state = await policy.current();
    await rawUpdate(stripManagedPatch(patch ?? {}, state.managed));
    // Tighter caps: the phone toys follow at once, not on the next call.
    if (patch && 'toys' in patch) await toys.applySettings().catch((err: unknown) => logger.warn('[toys] applying settings failed', err));
    // On, off, another port or tunnel: the gateway follows at once.
    if (patch && ('companion' in patch || 'web' in patch)) await refreshCompanion();
    // Another chat or bot: whether it is a forum is asked again.
    if (patch && 'messaging' in patch) telegramTopics.reset();
    return engine.settings.get();
  };
  // Fetch the speech engine and a voice model in the background on start. The engine cannot say
  // anything without weights, so fetching one without the other leaves the feature just as
  // unreachable as fetching neither. Never awaited and never fatal: voices are optional, startup is
  // not. Sequential rather than parallel — together they are ~125 MB, and the model is useless until
  // the engine can run it anyway. It sits here, below the Engine, and not up with the rest of the
  // voice wiring: the first thing it does is read the settings, and it does that synchronously, so
  // from up there it would read `engine` while it is still undefined and report the TypeError as a
  // failed install.
  void (async () => {
    const auto = (await settingsOf()).voice.autoDownload;
    // The bundled addon speaks in process, so the command-line engine is only worth fetching when
    // the addon will not load here — otherwise it would be 25 MB nothing ever runs.
    if (voiceEngine.available()) sherpa.markPresent('bundled (sherpa-onnx-node)');
    else {
      const existingEngine = findSherpa();
      if (existingEngine) sherpa.markPresent(existingEngine);
      else if (!auto) sherpa.markDisabled();
      else await sherpa.ensure();
    }

    // Anything the user unpacked themselves counts, so long as it can clone a voice.
    const cloning = (await readVoiceModels(voicesDir)).find((m) => m.clones);
    if (cloning) voiceModel.markPresent(cloning.name);
    else if (!auto) voiceModel.markDisabled();
    else await voiceModel.ensure();
  })().catch((err: unknown) => logger.warn(`[voice] startup install failed: ${(err as Error).message}`));
  // System install (docs/system-integration.md): the executable runs from /opt/rpchat/current
  // (realpath, so a launch through the /usr/local/bin symlink counts) and the daemon applies updates.
  const execPathReal = ((): string => {
    try {
      return fs.realpathSync(process.execPath);
    } catch {
      return process.execPath;
    }
  })();
  const systemInstallDir = env.RP_SYSTEM_INSTALL_DIR ?? SYSTEM_INSTALL_DIR;
  const systemInstalled = process.platform === 'linux' && app.isPackaged && isSystemInstallExec(execPathReal, systemInstallDir);
  // Remote configuration and the packs a policy pins (remote-config.ts). Linux only: it needs
  // the daemon to verify what it fetches.
  const remoteConfig =
    process.platform === 'linux'
      ? new RemoteConfigService({
          daemon,
          policy,
          packs: {
            install: (source) => engine.packs.install(source),
            uninstall: (packId) => engine.packs.uninstall(packId),
            installed: async () => (await engine.storage.packs.list()).map((p) => ({ id: p.packId, version: p.version })),
          },
          logger,
          downloadDir: path.join(opts.userData, 'tmp', 'remote-packs'),
          onPolicyChanged: async () => {
            await engine.settings.get();
          },
        })
      : undefined;
  const system = new SystemIntegration({
    platform: process.platform,
    daemon,
    policy,
    sealCache,
    // The administrator's own signing key and chain, protected by the OS keyring where there is
    // one (chain-author.ts). Not Linux-only: writing a policy for a fleet is not something you
    // have to do on a managed machine.
    author: new ChainAuthor({ dir: path.join(opts.userData, 'policy-chain'), safeStorage, logger }),
    ...(remoteConfig ? { remote: remoteConfig } : {}),
    resourcesDirs,
    appBin: env.APPIMAGE ?? process.execPath,
    appImage: Boolean(env.APPIMAGE),
    execPath: execPathReal,
    systemInstallDir,
    ...(opts.dev ? { dev: opts.dev } : {}),
    logger,
  });
  // `app.allowQuit`: the guard mirrors the policy (index.ts applies it on every policy read) and the
  // keepalive link tells the daemon how to bring this launch back (AppImage or bare executable).
  const quitGuard = new QuitGuard({ logger, onAllowedSignal: () => app.quit() });
  const keepalive = new KeepaliveLink({
    ...(env.RP_DAEMON_SOCKET ? { socketPath: env.RP_DAEMON_SOCKET } : {}),
    registration: launchSpec({ execPath: process.execPath, argv: process.argv, appImage: env.APPIMAGE, cwd: process.cwd(), env }),
    logger,
  });
  // Session guard attempts arrive on the keepalive link: keep the last few for Settings → System
  // and hand each one to the characters as a `guard-attempt` host event.
  keepalive.onEvent((event) => {
    if (event.ev === 'policy-tamper') {
      const { ev: _ev, ...record } = event;
      system.noteTamper(record);
      logger.warn(`[policy] ${record.kind} at ${record.path}: ${record.healed ? 'restored from the seal' : 'could not be restored'}`);
      return;
    }
    if (event.ev === 'policy-changed') {
      // The daemon publishes a new effective policy; re-read it so managed settings follow at
      // once rather than on the next stat.
      logger.info(`[policy] the effective policy changed (${event.source}); re-reading it`);
      policy.invalidate();
      void engine.settings.get();
      return;
    }
    const record = system.guardLog.push(event);
    logger.info(`[guard] ${record.blocked ? 'blocked' : 'logged'} ${record.kind} ${record.operation} on ${record.target} by ${record.command} (pid ${record.pid})`);
    const { at, ...data } = record;
    emit({ name: 'guard-attempt', data, at });
  });
  // Start fetching once the engine is up; the service finds out for itself whether this machine
  // has a remote source, and keeps the pinned packs in step either way.
  remoteConfig?.start();
  // Notice a policy written, edited or removed outside the app (root editing the file, the
  // installer, another machine's chain) so the UI follows it without a restart. The daemon's
  // `policy-changed` push above covers its own writes sooner; this is the fallback for the rest.
  policy.start();
  // If this user already has a browser policy installed for this signing key and port, and it was
  // written by an older version (e.g. before ExtensionSettings.override_update_url was added),
  // refresh it quietly through rpchatd so Chromium keeps the extension up to date without needing
  // a manual re-install. Never creates a key, never installs where none exists, never runs pkexec.
  if (process.platform === 'linux' && !isSmokeRun() && extension.hasKey()) {
    void Promise.all([extension.id(), settingsOf()])
      .then(([extensionId, s]) =>
        system.refreshInstalledBrowserPolicy({
          extensionId,
          updateUrl: updateUrlFor(loopback.requestedPort),
          port: loopback.requestedPort,
          extraPolicyDirs: s.browser.extraPolicyDirs,
        }),
      )
      .catch((err: unknown) => logger.debug(`[system:browser-policy] startup refresh skipped: ${(err as Error).message}`));
  }
  /** An update restart is an authorised quit: let it through and make sure the daemon does not race the updater's relaunch. */
  const beforeRestart = async (): Promise<void> => {
    await opts.beforeUpdateRestart?.().catch((err: unknown) => logger.warn('[updates] saving the session before the restart failed', err));
    quitGuard.allowQuitOnce();
    await keepalive.unregister();
  };

  // ---- in-place updates (AppImage from the private GitHub releases) ---------------
  // A system install downloads through its own updater (no APPIMAGE env, no delta) and hands the
  // file to the daemon; the AppImage keeps electron-updater's swap-in-place (also on quit).
  const updater: UpdaterLike = systemInstalled ? new SystemInstallUpdater() : autoUpdater;
  updater.logger = {
    info: (m?: unknown) => logger.info(`[updater] ${String(m)}`),
    warn: (m?: unknown) => logger.warn(`[updater] ${String(m)}`),
    error: (m?: unknown) => logger.error(`[updater] ${String(m)}`),
    debug: (m: string) => logger.debug(`[updater] ${m}`),
  };
  if (!systemInstalled) updater.autoInstallOnAppQuit = true;
  const systemInstall: SystemInstallDeps | undefined = systemInstalled
    ? {
        dir: systemInstallDir,
        available: async () => {
          if (!(await daemon.isAvailable())) return { daemonConnected: false, daemonSupportsUpdates: false };
          const status = await daemon.status();
          if (!status.connected) return { daemonConnected: false, daemonSupportsUpdates: false };
          const info = status.install;
          const out: Awaited<ReturnType<SystemInstallDeps['available']>> = { daemonConnected: true, daemonSupportsUpdates: info?.systemInstall === true };
          if (info?.current !== undefined) out.current = info.current;
          if (info?.previous !== undefined) out.previous = info.previous;
          return out;
        },
        applyUpdate: (input) => daemon.applyUpdate(input),
        waitForDaemon: (timeoutMs) => daemon.waitForHello(timeoutMs),
        relaunch: () => {
          // Explicit execPath: the running binary's /proc/self/exe now points into previous/.
          app.relaunch({ execPath: path.join(systemInstallDir, 'rpchat'), args: process.argv.slice(1) });
          app.quit();
        },
      }
    : undefined;
  const updates = new UpdateService({
    updater,
    ...(systemInstall ? { systemInstall } : {}),
    appVersion: opts.appVersion,
    isPackaged: app.isPackaged,
    ...(env.APPIMAGE ? { appImagePath: env.APPIMAGE } : {}),
    execPath: execPathReal,
    settings: { get: () => engine.settings.get() },
    policy,
    logger,
    beforeRestart,
  });

  await engine.start();
  const telegram = new TelegramInbox({
    channels: async () => (await settingsOf()).messaging.channels,
    stateFile: path.join(dataDir, 'telegram-inbox.json'),
    logger,
    target: {
      sessionFor: async (characterRef) => (await engine.sessions.forCharacter(characterRef))?.id,
      characterName: (characterRef) => characterNameOf(engine, characterRef),
      send: (sessionId, text, via) => engine.chat.send(sessionId, text, { via }),
      onMessage: (sessionId, listener) =>
        engine.events.on('chat', (event) => {
          if (event.type === 'message-added' && event.sessionId === sessionId) listener(event.message);
        }),
      emit: (event) => engine.hostEvents.emit(event),
      homeDir: (characterRef) => characterHomeDir(opts.userData, characterRef),
      // A message in a thread's forum topic, or a reply to a "[Title]" message, goes into that thread.
      threadFor: async (characterRef, channel, hint) => {
        const main = await engine.sessions.forCharacter(characterRef);
        if (!main) return undefined;
        const threads = (await engine.sessions.threadsOf(main.id)).map(messagingThreadOf).filter((t): t is MessagingThread => t !== null);
        const found = hint.topicId !== undefined ? threadFromTopic(channel, hint.topicId, threads) : threadFromLabel(hint.replyToText, threads);
        if (!found) return undefined;
        const topic = found.topics?.[channel.name];
        return { sessionId: found.sessionId, threadId: found.id, title: found.title, ...(topic && topic.chatId === channel.chatId?.trim() ? { topicId: topic.topicId } : {}) };
      },
    },
  });
  await telegram.refresh().catch((err: unknown) => logger.warn('[telegram] starting the inbox failed', err));
  /**
   * Start, stop or rebind the gateway and callback server/tunnel to match the settings. Without a
   * companion tunnel URL of its own, the callback server's tunnel carries it; with a Cloudflare
   * tunnel in Settings → Companion, callbacks share that tunnel too.
   */
  async function refreshCompanion(): Promise<void> {
    await companion?.refresh();
    const all = await settingsOf();
    await webCallbacks.holdOpen(all.companion.enabled && !all.companion.publicUrl.trim() && Boolean(all.web.callbackBaseUrl.trim()));
    await webCallbacks.refresh();
  }
  // Content-free pushes to an offline phone, with the user's own APNs key / FCM service account (§4).
  const pushCredentials = new PushCredentialStore(secretStore);
  const pushNotifier = new PushNotifier({
    sender: new PushSender({ credentials: () => pushCredentials.load() }),
    hushed: () => engine.hush.state() !== null,
    onInvalidToken: (deviceId) => companion?.forgetPushToken(deviceId),
    logger,
  });
  // The phone companion (docs/spec/companion.md): its own server, only while switched on.
  companion = new CompanionGateway({
    dir: path.join(opts.userData, 'companion'),
    settings: async () => {
      const all = await settingsOf();
      return { companion: all.companion, callbackBaseUrl: all.web.callbackBaseUrl };
    },
    staticKey: () => loadStaticKey(secretStore),
    tailscaleIp: () => tailscaleIp(),
    tunnel: companionTunnel,
    onRequest: (req, res) => webCallbacks.handleRequest(req, res),
    desktopName: () => os.hostname() || 'rpchat',
    characters: () =>
      engine.packs.characters().map((c) => ({
        ref: c.ref,
        name: c.name.slice(0, 200) || c.characterId,
        ...(c.avatarUrl && AVATAR_BLOB_ID.test(`avatar:${c.ref}`) ? { avatar: `avatar:${c.ref}` } : {}),
      })),
    blob: async (id) => {
      if (!id.startsWith('avatar:')) return undefined;
      const ref = id.slice('avatar:'.length);
      const pack = engine.packs.tryGetLoaded(ref.split('/')[0] ?? '');
      const character = pack?.characters.find((c) => `${pack.manifest.id}/${c.definition.id}` === ref);
      if (!pack || !character?.avatarPath) return undefined;
      const file = path.resolve(pack.root, character.avatarPath);
      if (!file.startsWith(path.resolve(pack.root) + path.sep)) return undefined;
      const data = await fs.promises.readFile(file).catch(() => undefined);
      return data ? { data: new Uint8Array(data), ...(imageMime(file) ? { mime: imageMime(file)! } : {}) } : undefined;
    },
    sessions: {
      list: () => engine.sessions.list(),
      get: (id) => engine.sessions.get(id),
      messages: (id) => engine.sessions.messages(id),
    },
    onChat: (listener) => engine.events.on('chat', listener),
    send: (sessionId, text, via) => engine.chat.send(sessionId, text, { via }),
    emit: (event) => engine.hostEvents.emit(event),
    homeDir: (characterRef) => characterHomeDir(opts.userData, characterRef),
    // Voice messages: the user's "Transcribe file" command, as webcam.takeVideo({ transcribe }) uses.
    transcribe: async (file) => {
      if (!(await commands.isConfigured('sttFile'))) return { error: 'no "Transcribe file" command (Settings → Commands)' };
      return { transcript: (await commands.runChecked('sttFile', { file }, { timeoutMs: 120_000 })).stdout.trim() };
    },
    confirmPairing: (device) => {
      const promptId = `companion-pair-${Date.now()}`;
      const abilities = device.abilities.length ? device.abilities.join(', ') : 'none yet';
      const request: UiPromptRequest = {
        promptId,
        sessionId: '',
        characterName: 'rpchat',
        kind: 'confirm',
        question: `Pair ${device.name} (${device.platform})? It will see every character's chats and can write to them. Abilities it offers: ${abilities}.`,
      };
      return uiPrompts.ask(promptId, () => windows.openPromptWindow({ kind: 'ui', prompt: request }) || windows.sendToMain(IPC_EVENT_CHANNELS.uiPrompt, request)).then((answer) => answer === true);
    },
    push: pushNotifier,
    pushCredentials: {
      summary: async () => summarize(await pushCredentials.load()),
      update: (input) => pushCredentials.update(input),
    },
    safeStop: createSafeStop({
      stopToys: () => toys.stopAll(),
      closeMedia: () => media.closeAll(),
      hush: engine.hush,
      emit: (event) => engine.hostEvents.emit(event),
      logger,
    }),
    onDeviceReady: (deviceId) => {
      void policySync.deviceReady(deviceId);
      void todoSync.deviceReady(deviceId);
      const device = companion?.device(deviceId);
      if (device?.online && device.abilities.includes(CALENDAR_ABILITY)) void calendarSync?.syncDevice(device);
    },
    todoAction: async (a) => {
      try {
        await todo.act(a.characterRef, a.id, a.action, { by: 'phone', device: a.device });
      } catch (err) {
        // Not applied (gone, closed, no snoozes left): put the phone's copy right again.
        void todoSync.listChanged(a.characterRef);
        throw err;
      }
    },
    calendarAnswer: async (characterRef, eventId, answerId) => {
      const [packId = '', ...rest] = characterRef.split('/');
      const ev = await ownCalendars.event(packId, rest.join('/'), eventId);
      const answer = ev && !ev.hidden ? ev.answers?.find((a) => a.id === answerId) : undefined;
      return ev && answer ? { label: answer.label, title: ev.title } : undefined;
    },
    calendarEventEdit: async (edit) => {
      const { packId, characterId } = parseCharacterRef(edit.characterRef);
      const owner = { packId, characterId, characterName: characterOf(packId, characterId).name };
      const c = edit.change;
      if (c.remove) {
        if (!edit.id) return;
        const removed = await ownCalendars.deleteByUser(owner, edit.id);
        return removed ? { deleted: { id: removed.id, title: removed.title } } : undefined;
      }
      if (edit.id) {
        const patch: Record<string, Json> = {};
        if (c.title !== undefined) patch['title'] = c.title;
        if (c.from !== undefined) patch['start'] = c.from;
        if (c.until !== undefined) patch['end'] = c.until;
        if (c.allDay !== undefined) patch['allDay'] = c.allDay;
        if (c.description !== undefined) patch['description'] = c.description;
        else if (c.note !== undefined) patch['description'] = c.note;
        await ownCalendars.update(owner, edit.id, patch);
        return;
      }
      const title = c.title ?? 'Event';
      if (!c.from) throw new RpError('INVALID_ARGUMENT', 'calendar event edit needs from (start date/time)');
      const input: Record<string, Json> = {
        title,
        start: c.from,
        ...(c.until ? { end: c.until } : {}),
        ...(c.allDay !== undefined ? { allDay: c.allDay } : {}),
        ...(c.description !== undefined ? { description: c.description } : c.note !== undefined ? { description: c.note } : {}),
      };
      await ownCalendars.create(owner, input);
    },
    logger,
  });
  // Phone toys: "toy-connected"/"toy-disconnected" from the phones, and "phone toy lost" when one drops.
  toys.attach(companion);
  calendarSync = new CalendarSync({
    store: ownCalendars,
    devices: () => companion?.onlineWith(CALENDAR_ABILITY) ?? [],
    call: (deviceId, method, args, timeoutMs) => companion!.call(deviceId, CALENDAR_ABILITY, method, args, timeoutMs),
    characterName: (ref) => engine.packs.characters().find((c) => c.ref === ref)?.name,
    logger,
  });
  companionTunnel.setRefresh(() => refreshCompanion());
  const todoSync = new TodoPhoneSync({ lists: () => todo.all(), list: (ref) => todo.list(ref), gateway: companion, logger });
  // The policy's `companion` block on the phones: on every connection, and when the policy changes.
  const policySync = new CompanionPolicySync({
    current: async () => {
      const state = await policy.current();
      return { companion: state.policy?.companion ?? null, ...(state.managedBy ? { managedBy: state.managedBy } : {}) };
    },
    gateway: companion,
    logger,
  });
  policy.onChange(() => void policySync.policyChanged());
  todo.onChange((ref) => void todoSync.listChanged(ref));
  // The tray counts of the lists saved before this start (the packs are loaded by now).
  void todo
    .all()
    .then(async (lists) => {
      for (const l of lists) await todoCount(l.characterRef);
    })
    .catch((err: unknown) => logger.warn('[todo] could not read the to-do lists', err));
  senses.provider.setDeviceSource((sessionId) => companion?.presenceDevices(sessionId) ?? []);
  // A tunnel to the callback server reaches the gateway on its `/companion` path.
  webCallbacks.setUpgradeHandler((req, socket, head) => companion?.handleUpgrade(req, socket, head) ?? false);
  await refreshCompanion();
  // `mediaSources` is the app's own module even while no source registers it (see @rp/core's Engine).
  const builtinIds = new Set([...createStandardRegistry().list().map((m) => m.id), MEDIA_SOURCES_MODULE_ID]);
  const plugins = new PluginService({
    pluginsDir: path.join(opts.userData, 'plugins'),
    dataDir: path.join(opts.userData, 'plugin-data'),
    registry: new PluginRegistry(path.join(dataDir, 'plugins.json')),
    engine: engine as unknown as ConstructorParameters<typeof PluginService>[0]['engine'],
    builtinIds,
    appVersion: opts.appVersion,
    logger,
    notify: (title, body) => {
      if (Notification.isSupported()) new Notification({ title, body }).show();
      else logger.info(`[plugins] notification: ${title} — ${body}`);
    },
    openDirectory: async () => {
      const r = await dialog.showOpenDialog({ title: 'Choose a plugin folder (contains plugin.json)', properties: ['openDirectory'] });
      return r.canceled ? undefined : r.filePaths[0];
    },
    openPath: (dir) => shell.openPath(dir),
  });
  await plugins.loadAll();
  await senses.refresh().catch((err: unknown) => logger.warn('[senses] initial settings read failed', err));
  if (mock) await ensureMockProvider(engine, logger);
  if (mock || !app.isPackaged) await ensureExamplePack(engine, opts.appRoot, logger, env);

  const sampleImage = async (): Promise<string> => {
    const target = path.join(opts.userData, 'sample.png');
    if (fs.existsSync(target)) return target;
    for (const dir of resourcesDirs) {
      const candidate = path.join(dir, 'sample.png');
      if (fs.existsSync(candidate)) {
        await fs.promises.copyFile(candidate, target);
        return target;
      }
    }
    // Last resort: a 1×1 transparent PNG.
    await fs.promises.writeFile(target, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
    return target;
  };

  let stopped = false;
  return {
    engine,
    media,
    senses,
    editor,
    plugins,
    system,
    crypto,
    updates,
    policy,
    daemon,
    quitGuard,
    keepalive,
    embedModel,
    commands,
    permissionPrompts,
    uiPrompts,
    secrets: secretStore,
    ownCalendars,
    ownCalendarUrl: (token) => ownCalendarUrl(loopback.listeningPort, token),
    webCallbacks,
    companion,
    companionTunnel,
    toys,
    todo,
    telegram,
    trayMenu,
    telegramChats: (token) => telegramChatsWithInbox(token, telegram, fetchTelegramChats),
    loopback,
    browser,
    extension,
    async setBridgePort(port) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RpError('INVALID_ARGUMENT', 'port must be 1..65535');
      const current = (await settingsOf()).browser;
      if (current.bridgePort !== port) await engine.settings.update({ browser: { ...current, bridgePort: port } });
      if (loopback.listeningPort === port) return;
      browser.close();
      await loopback.rebind(port);
      logger.info(`[browser] bridge port set to ${port} (listening on ${loopback.listeningPort})`);
    },
    backend: () => backend,
    prepareWindow: (title) => floater?.floatWindow(title) ?? Promise.resolve(),
    async selectBackend(setting) {
      if (setting === backendSetting) return;
      const previous = backend;
      const next = await selectBackend(setting, backendContext);
      backend = next;
      backendSetting = setting;
      logger.info(`[display] backend switched to ${next.name}`);
      await previous.dispose().catch((err: unknown) => logger.warn('[display] dispose of previous backend failed', err));
    },
    sampleImage,
    async restoreDesktop(saved) {
      // Safe to call from the moment `createApp` resolves: the expressions and assets come from the
      // packs, and `engine.start()` has loaded them by then.
      await avatar.restore();
      const owns = (packId: string, characterId: string): LoadedPack | undefined => {
        const pack = engine.packs.tryGetLoaded(packId);
        return pack?.characters.some((c) => c.definition.id === characterId) ? pack : undefined;
      };
      const media_ = await media.restore(saved.media, async (record) => {
        const pack = owns(record.packId, record.characterId);
        if (!pack || !(await engine.sessions.get(record.sessionId).catch(() => undefined))) return undefined;
        return { packId: record.packId, characterId: record.characterId, sessionId: record.sessionId, packRoot: pack.root, trigger: record.trigger };
      });
      const widgets_ = await widgets.restore(saved.widgets, (packId, characterId) => owns(packId, characterId) !== undefined);
      if (saved.media.length + saved.widgets.length > 0) logger.info(`[main] restored ${media_}/${saved.media.length} media item(s) and ${widgets_}/${saved.widgets.length} widget(s) from the last session`);
    },
    desktopSnapshot: () => ({ media: media.snapshot(), widgets: widgets.snapshot() }),
    packRootFor,
    async stop() {
      if (stopped) return;
      stopped = true;
      // First: whatever else fails below, the toys must not keep running.
      await toys.dispose().catch((err: unknown) => logger.warn('[toys] stop failed', err));
      updates.stop();
      remoteConfig?.stop();
      policy.stop();
      permissionPrompts.rejectAll();
      uiPrompts.rejectAll();
      telegram.stop();
      ui.dispose();
      phoneAudio.dispose();
      await companion?.dispose().catch((err: unknown) => logger.warn('[companion] dispose failed', err));
      await webCallbacks.dispose().catch((err: unknown) => logger.warn('[web-callbacks] dispose failed', err));
      await senses.dispose().catch((err: unknown) => logger.warn('[senses] dispose failed', err));
      await plugins.dispose().catch((err: unknown) => logger.warn('[plugins] dispose failed', err));
      // An ordinary stop is an intended exit: unregister so the daemon does not relaunch us.
      await keepalive.unregister();
      quitGuard.dispose();
      daemon.close();
      browser.close();
      await engine.stop().catch((err: unknown) => logger.warn('[engine] stop failed', err));
      await floater?.dispose().catch((err: unknown) => logger.warn('[display] dropping the prompt float rules failed', err));
      await backend.dispose().catch((err: unknown) => logger.warn('[display] dispose failed', err));
      await loopback.close().catch(() => undefined);
    },
  };
}

/** `packId/characterId` → character display name (used for prompts). */
/** The blob id pattern of the companion protocol: avatars are `avatar:<ref>`. */
const AVATAR_BLOB_ID = /^[A-Za-z0-9_.:/-]{1,128}$/;

function imageMime(file: string): string | undefined {
  const ext = path.extname(file).toLowerCase();
  return ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.webm': 'video/webm', '.mp4': 'video/mp4' } as Record<string, string>)[ext];
}

export function characterNameOf(engine: Engine, ref: string): string {
  try {
    return engine.packs.getCharacter(ref).character.definition.name;
  } catch {
    return parseCharacterRef(ref).characterId;
  }
}
