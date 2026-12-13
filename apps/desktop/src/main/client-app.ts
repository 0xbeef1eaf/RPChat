/**
 * `createDesktopClient`: builds the thin desktop client + local capability agent.
 *
 * Unlike the old monolithic `createApp`, this process does NOT run `@rp/core` Engine,
 * `@rp/sandbox`, `@rp/llm`, or `CompanionGateway`. Instead:
 * - The server (`apps/server`) owns characters/packs, sessions, state, memories, settings & policy.
 * - `DesktopServerClient` connects to the server over Noise IK WebSocket, receives authoritative
 *   `config.sync` snapshots, and applies settings & policy locally.
 * - Local capability handlers (`display`, `media`, `ui`, `wallpaper`, `browser`, `input`,
 *   `avatar`, `widgets`, `desktop`, `files`, `screen`, `webcam`, `crypto`, `system`) execute
 *   server-dispatched `call` frames on this desktop and return `result` frames.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app, dialog, powerMonitor, screen, shell } from 'electron';
import { CryptoLog, CryptoManager, DaemonKeyStore, LocalKeyStore } from '@rp/core';
import type { Logger } from '@rp/core';
import { packDirectory } from '@rp/pack';
import { createStandardRegistry } from '@rp/sdk';
import type {
  ActionContext,
  AppSettings,
  CapabilityHandler,
  ClientConfigPush,
  ClientPackView,
  DevRules,
  Json,
  LoadedPack,
  PolicySnapshot,
  UiPromptAnswer,
  UiPromptRequest,
} from '@rp/shared';
import { IPC_EVENT_CHANNELS, RpError, SYSTEM_INSTALL_DIR, assetUrl, clampVisionMaxImagePx } from '@rp/shared';
import { BrowserBridge } from './browser/bridge.js';
import { watchNetworkChanges } from './network-watch.js';
import { EXTENSION_KEY_FILENAME, EXTENSION_ROUTE_PREFIX, ExtensionService } from './browser/extension.js';
import { startUrlFor } from './browser/policy.js';
import { AvatarHandler } from './capabilities/avatar.js';
import { AVATAR_STATE_FILENAME, AvatarFileStore } from './capabilities/avatar-store.js';
import { BrowserHandler } from './capabilities/browser.js';
import { isFetchOriginApproved, parseFetchOrigins, withFetchOrigin } from './capabilities/browser-fetch.js';
import { CommandRunner } from './capabilities/commands-runner.js';
import { CryptoHandler, CryptoService } from './capabilities/crypto.js';
import { DesktopHandler } from './capabilities/desktop.js';
import { DisplayHandler } from './capabilities/display.js';
import { FilesHandler, HomeAssetRoots } from './capabilities/files.js';
import { attachmentUrl } from './chat-attachments.js';
import { InputHandler } from './capabilities/input.js';
import { MediaControl } from './capabilities/media-control.js';
import { MediaHandler, MediaManager } from './capabilities/media.js';
import type { MediaRecord } from './capabilities/media.js';
import { REMOTE_MEDIA_DIRNAME, REMOTE_MEDIA_PACK_ID, RemoteMediaCache } from './capabilities/remote-media.js';
import { ScreenHandler } from './capabilities/screen.js';
import { SystemHandler } from './capabilities/system.js';
import { TrayMenuStore } from './capabilities/tray-menu.js';
import { UiHandler } from './capabilities/ui.js';
import { VIDEO_CACHE_DIRNAME, VIDEO_CACHE_PACK_ID, VideoCompat } from './capabilities/video-compat.js';
import { WallpaperHandler } from './capabilities/wallpaper.js';
import { WebcamHandler } from './capabilities/webcam.js';
import { RecorderHandler } from './capabilities/recorder.js';
import { askMicrophoneAccess, recorderWindowOpener } from './capabilities/recorder-window.js';
import { CallHandler } from './capabilities/call.js';
import { callWindowScreen } from './capabilities/call-window.js';
import { WidgetsHandler, ensureHomeAsset } from './capabilities/widgets.js';
import type { WidgetRecord } from './capabilities/widgets.js';
import { electronCapturer } from './capture.js';
import { hasExecutable } from './commands.js';
import type { DisplayBackend } from './display/backend.js';
import { selectBackend } from './display/backend.js';
import { findHelperBinary, findMediaHelperBinary } from './display/helper-process.js';
import { HyprFloater } from './display/hypr-float.js';
import { createHyprTransport } from './display/hyprland.js';
import type { HyprTransport } from './display/hyprland.js';
import { detectWindowSystem, isHyprland } from './display/layers.js';
import { ProjectRegistry, keyFromAssetHost } from './editor/registry.js';
import { EditorService } from './editor/service.js';
import { LoopbackServer } from './loopback.js';
import { PackViews, avatarFilesOf } from './pack-views.js';
import { PendingPrompts } from './prompts.js';
import { QuitGuard } from './quit-guard.js';
import { createSenses } from './senses/index.js';
import type { Senses } from './senses/index.js';
import { nowPlayingSource } from './senses/samplers.js';
import { classifyWindow } from './senses/window-owner.js';
import { DesktopServerClient } from './server-client.js';
import { DaemonClient } from './system/daemon-client.js';
import { UpdateService } from './updates/service.js';
import { realExecPath, systemInstallWiring } from './updates/system-install.js';
import type { WindowManager } from './windows.js';

export interface DesktopSnapshot {
  media: MediaRecord[];
  widgets: WidgetRecord[];
}

export interface DesktopClientServices {
  server: DesktopServerClient;
  media: MediaManager;
  senses: Senses;
  editor: EditorService;
  crypto: CryptoService;
  updates: UpdateService;
  quitGuard: QuitGuard;
  commands: CommandRunner;
  uiPrompts: PendingPrompts<UiPromptAnswer>;
  trayMenu: TrayMenuStore;
  loopback: LoopbackServer;
  browser: BrowserBridge;
  extension: ExtensionService;
  backend(): DisplayBackend;
  prepareWindow(title: string): Promise<void>;
  selectBackend(setting: AppSettings['displayBackend']): Promise<void>;
  setBridgePort(port: number): Promise<void>;
  sampleImage(): Promise<string>;
  restoreDesktop(saved: DesktopSnapshot): Promise<void>;
  desktopSnapshot(): DesktopSnapshot;
  packRootFor(packId: string): string | undefined;
  /** Lazily ensure a server pack asset is cached on disk before serving via `rp-asset://`. */
  ensurePackAsset(packId: string, relPath: string): Promise<string | undefined>;
  /** Where a file kept with a chat message plays from (`rp-asset://`), fetched from the server first. */
  attachmentUrl(blob: string): Promise<string | null>;
  /** Upload a local `.rppack` file or pack directory to the server and install it. */
  installLocalPackToServer(sourcePath: string): Promise<unknown>;
  /** Notify local desktop subsystems and renderer of a new server config push. */
  applyConfigPush(push: ClientConfigPush): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateDesktopClientOptions {
  userData: string;
  appRoot: string;
  appVersion: string;
  windows: WindowManager;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
  dev?: DevRules;
  beforeUpdateRestart?: () => Promise<void>;
}

function defaultActionContext(raw: Record<string, unknown> | undefined, packRoot: string): ActionContext {
  const c = raw ?? {};
  return {
    packId: typeof c.packId === 'string' ? c.packId : 'server',
    characterId: typeof c.characterId === 'string' ? c.characterId : 'character',
    sessionId: typeof c.sessionId === 'string' ? c.sessionId : '',
    packRoot,
    trigger: (c.trigger as ActionContext['trigger']) ?? { kind: 'sandbox', runId: 'remote' },
  };
}

export async function createDesktopClient(opts: CreateDesktopClientOptions): Promise<DesktopClientServices> {
  const env = opts.env ?? process.env;
  const { logger, windows } = opts;

  const dataDir = path.join(opts.userData, 'data');
  const tmpDir = path.join(opts.userData, 'tmp');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const server = new DesktopServerClient({
    userData: opts.userData,
    appVersion: opts.appVersion,
    logger,
  });

  // A VPN coming up or going down, a Wi-Fi switch or a wake from sleep can strand the connection
  // (and the app's tailnet path) without closing it: re-path and probe it straight away.
  const stopNetworkWatch = watchNetworkChanges((change) => server.onNetworkChange(change));
  const onResume = (): void => server.onNetworkChange('resumed from sleep');
  try {
    powerMonitor.on('resume', onResume);
  } catch (err) {
    logger.debug('[server-client] powerMonitor resume events unavailable', err);
  }

  const settingsOf = async (): Promise<AppSettings> => server.settings();

  const hypr: HyprTransport | undefined = process.platform === 'linux' && isHyprland(env) ? createHyprTransport(env, logger) : undefined;
  const windowSystem = detectWindowSystem(env);
  const videoCacheDir = path.join(opts.userData, VIDEO_CACHE_DIRNAME);
  const remoteMediaDir = path.join(opts.userData, REMOTE_MEDIA_DIRNAME);
  const extraRoots: Record<string, string> = {
    [VIDEO_CACHE_PACK_ID]: videoCacheDir,
    [REMOTE_MEDIA_PACK_ID]: remoteMediaDir,
  };
  const projectRegistry = new ProjectRegistry(path.join(dataDir, 'editor-projects.json'));
  // Character home directories live authoritatively on the server (`<serverDataDir>/characters/...`);
  // desktop only keeps a local read-through cache for `sdk.media`, `sdk.files.open`, and `sdk.webcam`.
  const homeCacheRoot = path.join(server.assetCacheDir, '_home');
  const homes = new HomeAssetRoots(homeCacheRoot);

  const packRootFor = (packId: string): string | undefined => {
    const editorKey = keyFromAssetHost(packId);
    if (editorKey) return projectRegistry.get(editorKey)?.dir;
    const localRoot = homes.rootFor(packId) ?? extraRoots[packId];
    if (localRoot) return localRoot;
    const cachedDir = path.join(server.assetCacheDir, packId);
    fs.mkdirSync(cachedDir, { recursive: true });
    return cachedDir;
  };

  /** A pack id the server installed (not an editor project, a character home or an app-made root). */
  const isServerPack = (packId: string): boolean => !keyFromAssetHost(packId) && !homes.rootFor(packId) && !extraRoots[packId];

  /**
   * Make sure the file behind `rp-asset://<packId>/<relPath>` is on disk before it is served: a
   * server pack's file, a character home's file, or a widget variant, each fetched from the server
   * the first time it is asked for (so a widget page can show what a character made a moment ago).
   */
  const ensurePackAsset = async (packId: string, relPath: string): Promise<string | undefined> => {
    const home = await ensureHomeAsset(homes, packId, relPath, {
      home: (ref, rel, root) => server.ensureCachedHomeAsset(ref, rel, root),
      blob: (blobId, target) => server.downloadBlobToFile(blobId, target),
    });
    if (home !== null) return home;
    if (!isServerPack(packId)) return undefined;
    return server.ensureCachedPackAsset(packId, relPath);
  };

  // The server's packs as the local handlers need them (characters, avatar sets, asset index),
  // cached on disk beside each pack's fetched assets.
  const packViews = new PackViews({
    cacheDir: server.assetCacheDir,
    fetch: async (packId) => (server.isConnected() ? server.rpc<ClientPackView>('packs:clientView', packId) : undefined),
    logger,
  });
  const packs = {
    getLoaded: (packId: string): LoadedPack => {
      const root = packRootFor(packId) ?? path.join(server.assetCacheDir, packId);
      const view = isServerPack(packId) ? packViews.get(packId) : undefined;
      if (view) return view;
      return {
        manifest: { formatVersion: 1, id: packId, name: packId, version: '0.0.0', characters: [] },
        root,
        characters: [],
        assets: [],
      } as unknown as LoadedPack;
    },
  };
  const characterNameOf = (packId: string, characterId: string): string =>
    packViews.get(packId)?.characters.find((c) => c.definition.id === characterId)?.definition.name ?? characterId;

  /** Fetch the pack's view and a character's avatar images, so the avatar overlay can show any expression. */
  const prepareAvatar = async (packId: string, characterId: string): Promise<void> => {
    if (!isServerPack(packId)) return;
    const pack = await packViews.ensure(packId);
    if (!pack) return;
    await Promise.all(avatarFilesOf(pack, characterId).map((rel) => ensurePackAsset(packId, rel).catch(() => undefined)));
  };

  // ---- loopback server (overlay media pages + browser extension bridge) ------
  const bridgePortEnv = Number(env.RP_BROWSER_BRIDGE_PORT);
  const initialSettings = server.settings();
  const loopback = new LoopbackServer({
    rendererDir: windows.rendererDir,
    ...(env.ELECTRON_RENDERER_URL ? { devServerUrl: env.ELECTRON_RENDERER_URL } : {}),
    assets: { packRootFor, logger },
    ensureAsset: ensurePackAsset,
    logger,
    port: Number.isInteger(bridgePortEnv) && bridgePortEnv > 0 ? bridgePortEnv : initialSettings.browser.bridgePort,
  });
  await loopback.start();
  const loopbackFor = async (): Promise<LoopbackServer> => loopback;
  const resourcesDirs = [...(app.isPackaged ? [process.resourcesPath] : []), path.join(opts.appRoot, 'resources'), path.join(app.getAppPath(), 'resources')];

  // ---- display backend -------------------------------------------------------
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
  let backend: DisplayBackend = await selectBackend(initialSettings.displayBackend, backendContext);
  let backendSetting = initialSettings.displayBackend;
  logger.info(`[display] backend: ${backend.name}`);

  const floater = hypr ? new HyprFloater({ transport: hypr, logger }) : undefined;
  const closePromptWindow = (id: string): void => windows.closePromptWindow(id);
  const uiPrompts = new PendingPrompts<UiPromptAnswer>({ fallback: null, onSettled: closePromptWindow });
  const commands = new CommandRunner({ settings: settingsOf, logger, env });

  // ---- local senses -> forwarded to server -----------------------------------
  const senses = createSenses({
    settings: settingsOf,
    commands,
    env,
    ...(hypr ? { hypr } : {}),
    logger,
    chatWindow: () => {
      const win = windows.getMainWindow?.();
      if (!win || win.isDestroyed()) return { visible: false, focused: false };
      return { visible: win.isVisible() && !win.isMinimized(), focused: win.isFocused() };
    },
  });
  const emit = (event: Parameters<typeof senses.provider.push>[0]): void => {
    senses.provider.push(event);
  };
  const offSenses = senses.provider.subscribe((event) => {
    server.sendHostEvent(event.name, event.data as Record<string, unknown>, Date.parse(event.at) || Date.now());
  });

  // Periodically push desktop presence snapshot to the server while connected
  const presenceTimer = setInterval(() => {
    if (!server.isConnected()) return;
    void senses.provider
      .snapshot()
      .then((snap) => server.sendDesktopPresence(snap as unknown as Record<string, unknown>))
      .catch(() => undefined);
  }, 15_000);
  presenceTimer.unref?.();

  // ---- local capability handlers ---------------------------------------------
  const video = new VideoCompat({ cacheDir: videoCacheDir, logger });
  const remote = new RemoteMediaCache({
    dir: remoteMediaDir,
    locate: async () => {
      throw new RpError('CAPABILITY_FAILED', 'Remote media sources are resolved on the server');
    },
    logger,
  });
  const media = new MediaManager({
    backend: () => backend,
    audioWindow: () => windows.audioWindow(),
    packs,
    homes,
    remote,
    settings: settingsOf,
    logger,
    emit,
    video,
  });
  const mediaHandler = new MediaHandler(
    media,
    new MediaControl({
      commands,
      nowPlaying: nowPlayingSource(commands),
      openExternal: (uri) => shell.openExternal(uri),
    }),
  );

  const trayMenu = new TrayMenuStore({
    file: path.join(dataDir, 'tray-menu.json'),
    alive: () => true,
    emit: (event) => server.sendHostEvent(event.name, event.data as Record<string, unknown>, Date.parse(event.at) || Date.now()),
    logger,
  });
  await trayMenu.load();

  const uiHandler = new UiHandler({
    prompts: uiPrompts,
    emit: (event) => server.sendHostEvent(event.name, event.data as Record<string, unknown>, Date.parse(event.at) || Date.now()),
    trayMenu,
    deliver: (request: UiPromptRequest) => windows.openPromptWindow({ kind: 'ui', prompt: request }) || windows.sendToMain(IPC_EVENT_CHANNELS.uiPrompt, request),
    characterName: (context) => characterNameOf(context.packId, context.characterId),
    logger,
  });

  const wallpaperHandler = new WallpaperHandler({
    commands,
    packs,
    backend: () => backend,
    restoreFile: async () => (await settingsOf()).wallpaperRestoreFile,
    remember: async (file) => {
      if ((await settingsOf()).wallpaperRestoreFile.trim().length === 0 && server.isConnected()) {
        await server.rpc('settings:update', { wallpaperRestoreFile: file }).catch(() => undefined);
      }
    },
    logger,
  });

  const extension = new ExtensionService({ resourcesDirs, keyFile: path.join(opts.userData, EXTENSION_KEY_FILENAME), port: () => loopback.listeningPort, logger });
  loopback.route(EXTENSION_ROUTE_PREFIX, (req, res, url) => extension.handle(req, res, url));
  const browser = new BrowserBridge({
    trusted: async () => (await settingsOf()).browser.trustedExtensionIds,
    remember: async (id) => {
      const current = (await settingsOf()).browser;
      if (!current.trustedExtensionIds.includes(id) && server.isConnected()) {
        await server.rpc('settings:update', { browser: { ...current, trustedExtensionIds: [...current.trustedExtensionIds, id] } }).catch(() => undefined);
      }
    },
    confirm: (id, browserName) => {
      const promptId = `browser-trust:${id}:${Date.now()}`;
      const request: UiPromptRequest = {
        promptId,
        sessionId: '',
        characterName: 'rpchat',
        kind: 'confirm',
        question: `Browser extension ${id} (${browserName}) wants to connect to rpchat — Allow?`,
      };
      return uiPrompts.ask(promptId, () => windows.openPromptWindow({ kind: 'ui', prompt: request }) || windows.sendToMain(IPC_EVENT_CHANNELS.uiPrompt, request)).then((a) => a === true);
    },
    ports: () => ({ port: loopback.listeningPort, requested: loopback.requestedPort }),
    extension: { id: () => extension.id(), version: () => extension.version(), dir: () => extension.dir(), updateUrl: () => extension.updateUrl() },
    homePage: async () => (await settingsOf()).browser.homePage,
    logger,
  });
  loopback.onUpgrade(browser.upgradeHandler());

  const pushHomePage = async (): Promise<void> => {
    if (!browser.connected) return;
    const url = (await settingsOf()).browser.homePage;
    await browser.request('home.set', { url: url || null }).catch((err: unknown) => logger.warn('[browser] home page push failed', err));
  };
  let lastPushedTo: string | undefined;
  browser.onStatus((s) => {
    const key = s.connected ? `${s.extensionId ?? ''}` : undefined;
    if (key && key !== lastPushedTo) {
      lastPushedTo = key;
      void pushHomePage();
    } else if (!key) lastPushedTo = undefined;
  });
  browser.onEvent((ev) => {
    if (ev.event !== 'tab-updated' || ev.data.status !== 'complete' || typeof ev.data.url !== 'string') return;
    emit({ name: 'browser-navigated', data: { tabId: ev.data.tabId, url: ev.data.url, title: ev.data.title ?? '' }, at: new Date().toISOString() });
  });

  const setHomePage = async (url: string): Promise<void> => {
    if (url !== '' && !/^https?:\/\//i.test(url)) throw new RpError('INVALID_ARGUMENT', 'The home page must be an http(s) URL (or empty to clear it)');
    const current = (await settingsOf()).browser;
    if (current.homePage !== url && server.isConnected()) {
      await server.rpc('settings:update', { browser: { ...current, homePage: url } }).catch(() => undefined);
    }
    await pushHomePage();
  };

  const browserHandler = new BrowserHandler({
    commands,
    bridge: browser,
    allowlist: async () => (await settingsOf()).web.allowlist,
    browserSettings: async () => (await settingsOf()).browser,
    setHomePage,
    characterName: (context) => characterNameOf(context.packId, context.characterId),
    packs,
    assetUrl: (packId, asset) => loopback.rewriteAssetUrl(assetUrl(packId, asset)),
    startUrl: () => startUrlFor(loopback.listeningPort),
    emit,
    fetchOrigins: {
      approved: async (packId, origin) => isFetchOriginApproved(parseFetchOrigins((await settingsOf()).browser.fetchOrigins), packId, origin),
      approve: async (packId, origin) => {
        const current = (await settingsOf()).browser;
        if (server.isConnected()) {
          await server
            .rpc('settings:update', { browser: { ...current, fetchOrigins: withFetchOrigin(parseFetchOrigins(current.fetchOrigins), packId, origin, new Date()) } })
            .catch(() => undefined);
        }
      },
    },
    confirm: (question, context) => uiHandler.confirmFor(question, context),
    packName: (context) => context.packId,
  });

  const daemon = new DaemonClient({ ...(env.RP_DAEMON_SOCKET ? { socketPath: env.RP_DAEMON_SOCKET } : {}), logger });
  const inputHandler = new InputHandler({ maxLockMs: async () => (await settingsOf()).maxInputLockMs, logger, ...(process.platform === 'linux' ? { daemon } : {}) });
  const cryptoBackend: 'daemon' | 'local' = process.platform === 'linux' && (await daemon.isAvailable()) ? 'daemon' : 'local';
  const cryptoKeyStore = cryptoBackend === 'daemon' ? new DaemonKeyStore({ socketPath: daemon.socketPath }) : new LocalKeyStore(path.join(opts.userData, 'crypto'));
  const cryptoManager = new CryptoManager({ keyStore: cryptoKeyStore, log: new CryptoLog(path.join(opts.userData, 'crypto')) });
  const crypto = new CryptoService(cryptoManager, cryptoBackend);
  const cryptoHandler = new CryptoHandler(cryptoManager);

  const displayHandler = new DisplayHandler(() => backend);
  const avatarStore = new AvatarFileStore(path.join(dataDir, AVATAR_STATE_FILENAME));
  const avatarHandler = new AvatarHandler({ backend: () => backend, packs, emit, logger, store: avatarStore });
  /**
   * Put back the avatars that were up when the app last closed. Their character and images come
   * from the server (or its cache here), so this waits for a connection: `restore()` forgets a
   * record it cannot show, and an avatar must not be lost to the app starting before the server answers.
   */
  const restoreAvatars = async (): Promise<void> => {
    const records = await avatarStore.load().catch(() => []);
    await Promise.all(records.map((r) => prepareAvatar(r.packId, r.characterId)));
    await avatarHandler.restore();
  };
  const widgetsHandler = new WidgetsHandler({ backend: () => backend, emit, packs, homes, logger, defaultLayer: async () => ((await settingsOf()).mediaAlwaysOnTop ? 'top' : 'bottom') });
  senses.provider.setWindowClassifier((window) =>
    classifyWindow(window, {
      pid: process.pid,
      windows: () => windows.ownWindows(),
      widgets: () => widgetsHandler.snapshot().map((w) => ({ id: w.id, packId: w.packId, characterId: w.characterId, ...(w.title !== undefined ? { title: w.title } : {}) })),
    }),
  );

  const screenHandler = new ScreenHandler({
    backend: () => backend,
    commands,
    capturer: electronCapturer(),
    preferTemplate: () => windowSystem === 'wayland',
    maxPx: async () => clampVisionMaxImagePx((await settingsOf()).vision?.maxImagePx),
    tmpDir,
    describeImage: async () => {
      throw new RpError('CAPABILITY_FAILED', 'Image description runs on the rpchat server');
    },
    logger,
  });
  const desktopHandler = new DesktopHandler({ commands, ...(hypr ? { hypr } : {}), launchAllowlist: async () => (await settingsOf()).desktop.launchAllowlist, logger });
  const filesHandler = new FilesHandler({ userData: homeCacheRoot, openPath: (p) => shell.openPath(p) });
  const webcamHandler = new WebcamHandler({ commands, userData: homeCacheRoot });
  const recorderHandler = new RecorderHandler({
    openWindow: recorderWindowOpener({ windows, logger }),
    micAccess: askMicrophoneAccess,
    homeDir: (charRef) => homes.dirFor(charRef),
    // The server's character home is where the recording is used; the local copy is only the cache.
    upload: async (charRef, relPath, bytes) => {
      await server.rpc('files:saveHome', charRef, relPath, Buffer.from(bytes).toString('base64'));
    },
  });
  // `sdk.voice.call`: a visible call window; the microphone opens only once the user answers.
  const callHandler = new CallHandler({ screen: callWindowScreen({ windows, logger }), micAccess: askMicrophoneAccess });
  const systemHandler = new SystemHandler({ home: os.homedir(), logger, ...(process.platform === 'linux' ? { daemon } : {}) });

  // Register every local desktop capability on `DesktopServerClient` so server character scripts can invoke them!
  const localHandlers: CapabilityHandler[] = [
    displayHandler,
    mediaHandler,
    uiHandler,
    wallpaperHandler,
    browserHandler,
    inputHandler,
    avatarHandler,
    widgetsHandler,
    screenHandler,
    desktopHandler,
    filesHandler,
    webcamHandler,
    recorderHandler,
    callHandler,
    cryptoHandler,
    systemHandler,
  ];
  for (const handler of localHandlers) {
    server.registerAbility(handler.moduleId, async (method, payload) => {
      const args = Array.isArray(payload.args) ? (payload.args as Json[]) : [];
      const rawCtx = payload.context && typeof payload.context === 'object' ? (payload.context as Record<string, unknown>) : undefined;
      const packId = typeof rawCtx?.packId === 'string' ? rawCtx.packId : 'server';
      const characterId = typeof rawCtx?.characterId === 'string' ? rawCtx.characterId : 'default';
      const charRef = `${packId}/${characterId}`;
      const root = packRootFor(packId) ?? path.join(server.assetCacheDir, packId);
      const context = defaultActionContext(rawCtx, root);
      if (isServerPack(packId)) await packViews.ensure(packId);
      if (handler.moduleId === 'avatar') await prepareAvatar(packId, characterId);

      // Ensure referenced server pack or character-home assets are cached locally before invoking desktop handlers
      if (handler.moduleId === 'files' && method === 'open' && typeof args[0] === 'string') {
        await server.ensureCachedHomeAsset(charRef, args[0], homes.dirFor(charRef)).catch(() => undefined);
      } else if (handler.moduleId === 'media' || handler.moduleId === 'wallpaper' || handler.moduleId === 'avatar' || (handler.moduleId === 'widgets' && method !== 'assetUrl')) {
        // (A widget's `assetUrl` file, or its variant, is fetched when the page asks for it.)
        const first = args[0];
        const firstPath = typeof first === 'string' ? first : first && typeof first === 'object' ? (first as { path?: unknown }).path : undefined;
        const firstSource = first && typeof first === 'object' ? (first as { source?: unknown }).source : undefined;
        if (typeof firstPath === 'string') {
          if (firstSource === 'home' || firstPath.startsWith('home:')) {
            const rel = firstPath.startsWith('home:') ? firstPath.slice('home:'.length) : firstPath;
            await server.ensureCachedHomeAsset(charRef, rel, homes.dirFor(charRef)).catch(() => undefined);
          } else {
            await ensurePackAsset(packId, firstPath).catch(() => undefined);
          }
        }
      }

      const result = await handler.invoke(method, args, context);

      // Sync webcam captures written into the local home cache back up to the server's character home
      if (handler.moduleId === 'webcam' && result && typeof result === 'object' && !Array.isArray(result)) {
        const rec = result as Record<string, unknown>;
        const captured =
          rec.source === 'home' && typeof rec.path === 'string'
            ? rec.path
            : rec.clip && typeof rec.clip === 'object' && (rec.clip as Record<string, unknown>).source === 'home' && typeof (rec.clip as Record<string, unknown>).path === 'string'
              ? ((rec.clip as Record<string, unknown>).path as string)
              : undefined;
        if (captured) {
          const localFile = path.join(homes.dirFor(charRef), captured);
          try {
            const bytes = await fs.promises.readFile(localFile);
            await server.rpc('files:saveHome', charRef, captured, bytes.toString('base64'));
          } catch (err) {
            logger.warn(`[webcam] failed to upload captured file "${captured}" to server home: ${(err as Error).message}`);
          }
        }
      }

      return result;
    });
  }

  // Upload local pack (directory or .rppack archive) to server and install it
  const installLocalPackToServer = async (sourcePath: string): Promise<unknown> => {
    const stat = await fs.promises.stat(sourcePath);
    let archivePath = sourcePath;
    let tempArchive: string | undefined;
    if (stat.isDirectory()) {
      tempArchive = path.join(tmpDir, `upload-${Date.now()}.rppack`);
      await packDirectory(sourcePath, tempArchive);
      archivePath = tempArchive;
    }
    try {
      const uploadId = await server.uploadFile(archivePath, 'pack', 'application/zip');
      return await server.rpc('packs:installUpload', uploadId);
    } finally {
      if (tempArchive) {
        try {
          fs.rmSync(tempArchive, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  };

  // Local pack editor (creates/edits pack projects locally; `installToApp` uploads to server!)
  const editor = new EditorService({
    userData: opts.userData,
    registry: projectRegistry,
    packs: {
      install: async (dir) => (await installLocalPackToServer(dir)) as never,
      tryGetLoaded: () => undefined,
      installedIds: async () => {
        if (!server.isConnected()) return [];
        const list = await server.rpc<Array<{ packId: string }>>('packs:list').catch(() => []);
        return list.map((p) => p.packId);
      },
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
  });

  // ---- quit guard & updates driven by server-pushed settings/policy ----------
  const quitGuard = new QuitGuard({ logger, onAllowedSignal: () => app.quit() });
  quitGuard.apply(server.config().policy);

  // A system install (/opt/rpchat/current) is updated by rpchatd here too: without this the thin
  // client took /opt/... for a .deb and only announced what the server pushed.
  const execPathReal = realExecPath(process.execPath);
  const { updater, systemInstall } = systemInstallWiring({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: execPathReal,
    dir: env.RP_SYSTEM_INSTALL_DIR ?? SYSTEM_INSTALL_DIR,
    daemon,
    relaunch: (execPath) => {
      app.relaunch({ execPath, args: process.argv.slice(1) });
      app.quit();
    },
  });
  updater.logger = {
    info: (m?: unknown) => logger.info(`[updater] ${String(m)}`),
    warn: (m?: unknown) => logger.warn(`[updater] ${String(m)}`),
    error: (m?: unknown) => logger.error(`[updater] ${String(m)}`),
    debug: (m: string) => logger.debug(`[updater] ${m}`),
  };
  const updates = new UpdateService({
    updater,
    ...(systemInstall ? { systemInstall } : {}),
    appVersion: opts.appVersion,
    isPackaged: app.isPackaged,
    ...(env.APPIMAGE ? { appImagePath: env.APPIMAGE } : {}),
    execPath: execPathReal,
    serverManaged: () => server.isPaired(),
    settings: { get: settingsOf },
    policy: {
      current: async () => {
        const cfg = server.config();
        return {
          policy: cfg.policy,
          restrictions: cfg.restrictions,
          app: cfg.app,
          managed: cfg.managed,
          ...(cfg.managedBy ? { managedBy: cfg.managedBy } : {}),
          source: cfg.policy ? ('server' as const) : ('none' as const),
          sealed: false,
        };
      },
      onChange: (fn: (state: unknown) => void) =>
        server.onConfigSync((cfg) =>
          fn({
            policy: cfg.policy,
            restrictions: cfg.restrictions,
            app: cfg.app,
            managed: cfg.managed,
            ...(cfg.managedBy ? { managedBy: cfg.managedBy } : {}),
            source: cfg.policy ? 'server' : 'none',
            sealed: false,
          }),
        ),
    } as never,
    logger,
    beforeRestart: async () => {
      await opts.beforeUpdateRestart?.().catch((err: unknown) => logger.warn('[updates] saving session failed', err));
      quitGuard.allowQuitOnce();
    },
  });

  const selectBackendFn = async (setting: AppSettings['displayBackend']): Promise<void> => {
    if (setting === backendSetting) return;
    backendSetting = setting;
    const prev = backend;
    backend = await selectBackend(setting, backendContext);
    await prev.dispose().catch(() => undefined);
    logger.info(`[display] switched backend to ${backend.name}`);
  };

  // Apply authoritative server settings + policy to local desktop subsystems
  const applyConfigPush = async (push: ClientConfigPush): Promise<void> => {
    quitGuard.apply(push.policy);
    if (push.settings.displayBackend !== backendSetting) {
      await selectBackendFn(push.settings.displayBackend).catch((err) => logger.warn('[display] backend switch from server config failed', err));
    }
    await senses.refresh().catch((err) => logger.warn('[senses] refresh after config.sync failed', err));
    updates.refreshSchedule();
    void pushHomePage();

    const snapshot: PolicySnapshot = {
      restrictions: push.restrictions,
      managed: push.managed,
      ...(push.managedBy ? { managedBy: push.managedBy } : {}),
    };
    windows.sendToMain(IPC_EVENT_CHANNELS.policyChanged, snapshot);
    windows.sendToMain(IPC_EVENT_CHANNELS.settingsChanged, push.settings);
  };

  const offConfig = server.onConfigSync((push) => {
    void applyConfigPush(push);
  });

  // Each connection: packs may have changed on the server, and remembered avatars can come back.
  let wasConnected = false;
  let desktopRestored = false;
  const offStatus = server.onStatus((status) => {
    const connected = status.state === 'connected';
    if (connected && !wasConnected) {
      packViews.markStale();
      if (desktopRestored) void restoreAvatars().catch((err) => logger.warn('[avatar] restoring after connecting failed', err));
    }
    wasConnected = connected;
  });

  const offUpdateDirectives = server.onServerEvent((channel, payload) => {
    if (channel === 'updates:apply') {
      const version = payload && typeof payload === 'object' ? (payload as { version?: string }).version : undefined;
      logger.info(`[updates] server triggered update apply${version ? ` for v${version}` : ''}`);
      void updates.applyFromServer().catch((err) => logger.warn('[updates] server-triggered apply failed', err));
    } else if (channel === 'updates:status') {
      windows.sendToMain(IPC_EVENT_CHANNELS.serverUpdateStatus, payload);
    }
  });

  // Auto-pair from RP_SERVER_PAIR env var (if set) or auto-connect if already paired
  if (env.RP_SERVER_PAIR) {
    void server.pair(env.RP_SERVER_PAIR).catch((err) => logger.warn('[server-client] auto-pair from RP_SERVER_PAIR failed', err));
  } else if (server.isPaired()) {
    void server.connect().catch((err) => logger.warn('[server-client] initial connect failed (will retry)', err));
  }

  let sampleImageCache: string | undefined;
  const sampleImage = async (): Promise<string> => {
    if (sampleImageCache && fs.existsSync(sampleImageCache)) return sampleImageCache;
    const target = path.join(tmpDir, 'sample.png');
    // 1x1 transparent PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    await fs.promises.writeFile(target, png);
    sampleImageCache = target;
    return target;
  };

  return {
    server,
    media,
    senses,
    editor,
    crypto,
    updates,
    quitGuard,
    commands,
    uiPrompts,
    trayMenu,
    loopback,
    browser,
    extension,
    backend: () => backend,
    prepareWindow: async (title: string) => {
      if (floater) await floater.floatWindow(title);
    },
    selectBackend: selectBackendFn,
    setBridgePort: async (port: number) => {
      const current = server.settings().browser;
      if (server.isConnected()) {
        await server.rpc('settings:update', { browser: { ...current, bridgePort: port } });
      }
      await loopback.rebind(port);
    },
    sampleImage,
    restoreDesktop: async (saved) => {
      desktopRestored = true;
      if (server.isConnected()) await restoreAvatars().catch(() => undefined);
      if (saved.media.length > 0) {
        await media
          .restore(saved.media, async (rec) => ({
            packId: rec.packId,
            characterId: rec.characterId,
            sessionId: '',
            packRoot: packRootFor(rec.packId) ?? path.join(server.assetCacheDir, rec.packId),
            trigger: { kind: 'sandbox', runId: 'restore' },
          }))
          .catch(() => undefined);
      }
      if (saved.widgets.length > 0) {
        await widgetsHandler.restore(saved.widgets, () => true).catch(() => undefined);
      }
    },
    desktopSnapshot: () => ({
      media: media.snapshot(),
      widgets: widgetsHandler.snapshot(),
    }),
    packRootFor,
    ensurePackAsset,
    attachmentUrl: (blob) =>
      attachmentUrl(blob, {
        homeDir: (ref) => homes.dirFor(ref),
        homeHost: (ref) => homes.host(ref),
        fetchHome: (ref, rel, root) => server.ensureCachedHomeAsset(ref, rel, root),
        ensurePack: ensurePackAsset,
      }),
    installLocalPackToServer,
    applyConfigPush,
    stop: async () => {
      clearInterval(presenceTimer);
      offSenses();
      offConfig();
      offStatus();
      offUpdateDirectives();
      stopNetworkWatch();
      try {
        powerMonitor.off('resume', onResume);
      } catch {
        /* ignore */
      }
      await server.stop();
      await media.closeAll().catch(() => undefined);
      await senses.dispose().catch(() => undefined);
      browser.close();
      await loopback.close().catch(() => undefined);
      await backend.dispose().catch(() => undefined);
      quitGuard.dispose();
    },
  };
}
