/**
 * Electron main process entry: thin client + local capability agent.
 *
 * Connects to `@rp/server` over TLS (`wss://`) WebSocket with bearer token auth, applies
 * server-pushed settings and policy locally, serves `rp-asset://` with on-demand server blob
 * caching, and runs local desktop capabilities on behalf of server-hosted characters.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, Notification, Tray, app, dialog, nativeImage, powerMonitor, protocol, screen, session } from 'electron';
import { ASSET_PROTOCOL, IPC_EVENT_CHANNELS, castMemberOf, cliInstallNoticeText } from '@rp/shared';
import type { ChatEvent, ChatMessage, CliInstallNotice, Session, UiSnapshot, UpdateStatus } from '@rp/shared';
import { handleAssetRequest, parseAssetUrl } from './asset-protocol.js';
import { ChatVisibility } from './chat-visibility.js';
import { createDesktopClient } from './client-app.js';
import type { DesktopClientServices } from './client-app.js';
import { registerClientIpc } from './client-ipc.js';
import { isBrowserSmokeRun, isSmokeRun, runBrowserSmoke, runSmokeTurn, smokeEnableModelTraffic, smokeLoadPlugin } from './dev-mode.js';
import { detectWindowSystem, isHyprland } from './display/layers.js';
import { createApp } from './engine.js';
import type { AppServices } from './engine.js';
import { applyDevGuard, refusalMessage } from './dev-guard.js';
import { configureEsbuildBinary } from './esbuild-binary.js';
import { CliNoticeQueue, InstallPackFlag, installPackFromSecondInstance, installPackLockData, parseInstallPackArg } from './install-pack-flag.js';
import { registerIpc } from './ipc.js';
import { refusalFor } from './system/restrictions.js';
import { createLogger } from './logger.js';
import { trayMenuTemplate } from './quit-guard.js';
import { mergeTrayMenu } from './capabilities/tray-menu.js';
import { SESSION_STATE_FILENAME, SessionStateFile, restoredBounds, startHidden } from './session-state.js';
import type { SessionState, WindowStateRecord } from './session-state.js';
import { RestartCountdown } from './updates/restart-countdown.js';
import { MAIN_WINDOW_MIN, WindowManager } from './windows.js';
import { buildTrayWhenHostReady, statusNotifierHostProbe } from './tray-host.js';

const OUT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_ROOT = path.resolve(OUT_DIR, '..');

const devGuard = applyDevGuard({ logger: console });
if (devGuard.refuse) {
  console.error(refusalMessage(devGuard.refusedFlags));
  app.exit(1);
}
configureEsbuildBinary({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
const logger = createLogger();
const env = process.env;
const START_HIDDEN = process.argv.includes('--hidden');
let tray: Tray | undefined;
let untrackTrayPolicy: (() => void) | undefined;
let trayPending = true;
let quitting = false;

function trayExpected(): boolean {
  return tray !== undefined || trayPending;
}

function resolveAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { name?: string; version?: string };
    if (pkg.name === '@rp/desktop' && typeof pkg.version === 'string') return pkg.version;
  } catch {
    /* fall through */
  }
  return app.getVersion();
}

// ---- before ready -----------------------------------------------------------

if (env.RP_USER_DATA) app.setPath('userData', path.resolve(env.RP_USER_DATA));
logger.toFile(app.getPath('userData'));

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations');
  if (isHyprland(env) || env.WAYLAND_DISPLAY) app.commandLine.appendSwitch('ozone-platform', 'wayland');
}

protocol.registerSchemesAsPrivileged([
  { scheme: ASSET_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: false } },
]);

void acquireInstanceLock().then((hasLock) => {
  if (hasLock) void main();
  else app.quit();
});

async function acquireInstanceLock(): Promise<boolean> {
  const lockData = installPackLockData(process.argv, process.cwd());
  if (app.requestSingleInstanceLock(lockData)) return true;
  if (env.APPIMAGE_SILENT_INSTALL !== 'true') return false;
  logger.info('[main] started by an update while the previous version is still quitting; waiting for it');
  for (let waited = 0; waited < 30_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (app.requestSingleInstanceLock(lockData)) return true;
  }
  logger.warn('[main] the previous version did not quit within 30 s; giving up');
  return false;
}

// ---- lifecycle --------------------------------------------------------------

async function main(): Promise<void> {
  let services: DesktopClientServices | undefined;
  let stopping = false;

  const sessionFile = new SessionStateFile(path.join(app.getPath('userData'), 'data', SESSION_STATE_FILENAME));
  const saved: SessionState = await sessionFile.load();
  let uiSnapshot: UiSnapshot | null = saved.ui ?? null;
  let lastWindow: WindowStateRecord | undefined = saved.window;
  let updateRestart = false;
  const windowStateOf = (win: BrowserWindow): WindowStateRecord => ({
    bounds: win.getNormalBounds(),
    maximized: win.isMaximized(),
    fullScreen: win.isFullScreen(),
    visible: win.isVisible(),
  });
  const saveSession = async (): Promise<void> => {
    if (!services) return;
    const win = windows.getMainWindow();
    if (win) lastWindow = windowStateOf(win);
    const state: SessionState = { version: 1, savedAt: new Date().toISOString(), reason: updateRestart ? 'update' : 'quit', ...services.desktopSnapshot() };
    if (lastWindow) state.window = lastWindow;
    if (uiSnapshot) state.ui = uiSnapshot;
    await sessionFile.save(state).catch((err: unknown) => logger.warn('[main] could not save the session state', err));
  };

  const chatVisibility = new ChatVisibility({
    emit: (event) => {
      if (event.name === 'chat-shown') services?.senses.activity.mark('chat shown');
      services?.server.sendHostEvent(event.name, event.data as Record<string, unknown>, Date.parse(event.at) || Date.now());
    },
    active: () => !quitting && !stopping,
  });

  const windows = new WindowManager({
    outDir: OUT_DIR,
    ...(env.ELECTRON_RENDERER_URL ? { rendererUrl: env.ELECTRON_RENDERER_URL } : {}),
    devTools: devGuard.rules.devTools,
    logger,
    onMainCreated: (win) => {
      cliNotices.rendererGone();
      if (services) installCloseToTray(win, services);
      chatVisibility.watch(win);
      win.on('close', () => {
        if (!win.isDestroyed()) lastWindow = windowStateOf(win);
      });
    },
    mainWindowPlacement: () => {
      if (!lastWindow) return undefined;
      const workAreas = screen.getAllDisplays().map((d) => d.workArea);
      return { bounds: restoredBounds(lastWindow.bounds, workAreas, MAIN_WINDOW_MIN), maximized: lastWindow.maximized, fullScreen: lastWindow.fullScreen };
    },
    onMainClosed: () => {
      const inMainWindow = (id: string): boolean => !windows.hasPromptWindow(id);
      services?.uiPrompts.rejectAll(inMainWindow);
    },
    prepareWindow: (title) => services?.prepareWindow(title) ?? Promise.resolve(),
    onPromptDismissed: (id) => {
      services?.uiPrompts.respond(id, null);
      if (services?.server.isConnected()) {
        void services.server.rpc('permissions:respond', id, 'deny').catch(() => undefined);
      }
    },
  });

  const cliNotices = new CliNoticeQueue((notice) => windows.sendToMain(IPC_EVENT_CHANNELS.cliInstall, notice));
  let installPack: InstallPackFlag | undefined;
  const earlyInstalls: Array<string | null> = [];

  app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
    if (quitting || stopping) return;
    const asked = installPackFromSecondInstance(argv, workingDirectory, additionalData);
    if (asked !== undefined) {
      if (installPack) void installPack.request(asked);
      else earlyInstalls.push(asked);
      return;
    }
    const win = windows.getMainWindow() ?? windows.createMainWindow();
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && !trayExpected() && (services?.quitGuard.allowQuit ?? true)) app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && services) windows.createMainWindow();
  });

  let countdown: RestartCountdown | undefined;
  const shutdown = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    countdown?.stop();
    services?.updates.stop();
    await saveSession();
    await services?.stop();
  };
  app.on('before-quit', (event) => {
    if (stopping || !services) {
      quitting = true;
      return;
    }
    if (services.quitGuard.beforeQuit() === 'block') {
      event.preventDefault();
      quitting = false;
      return;
    }
    quitting = true;
    event.preventDefault();
    void shutdown().finally(() => app.quit());
  });

  await app.whenReady();
  installCsp(Boolean(env.ELECTRON_RENDERER_URL));

  const version = resolveAppVersion();

  // CI / developer smoke runs (`RP_SMOKE=1` / `RP_SMOKE_BROWSER=1`) boot an embedded local engine
  // so headful, browser-extension, and layer-shell smoke scripts run self-contained without a separate server.
  if (isSmokeRun(env) || isBrowserSmokeRun(env)) {
    let smokeApp: AppServices;
    try {
      smokeApp = await createApp({
        userData: app.getPath('userData'),
        appRoot: APP_ROOT,
        appVersion: version,
        windows,
        logger,
        env,
        dev: devGuard.rules,
        beforeUpdateRestart: async () => {
          updateRestart = true;
          await saveSession();
        },
      });
    } catch (err) {
      logger.error('[main] smoke engine failed to start', err);
      app.exit(1);
      return;
    }
    const { engine } = smokeApp;
    protocol.handle(ASSET_PROTOCOL, (request) => handleAssetRequest(request, { packRootFor: (packId) => smokeApp.packRootFor(packId), logger }));
    let visibleSession: string | null = null;
    registerIpc({
      services: smokeApp,
      windows,
      logger,
      version,
      setVisibleSession: (id) => (visibleSession = id),
      uiState: {
        get: () => uiSnapshot,
        set: (snapshot) => {
          uiSnapshot = snapshot;
        },
      },
      takeCliNotices: () => cliNotices.take(),
    });
    if (isSmokeRun(env)) await smokeEnableModelTraffic(engine);
    const win = windows.createMainWindow({ hidden: false });
    win.once('ready-to-show', () => {
      logger.info(`[main] smoke window opened (userData: ${app.getPath('userData')})`);
    });
    logger.info(`[main] rpchat ${version} smoke mode ready; ${engine.packs.characters().length} character(s) available (visible: ${String(visibleSession)})`);
    if (isBrowserSmokeRun(env)) {
      setTimeout(() => void runBrowserSmoke({ engine: smokeApp.engine, loopback: smokeApp.loopback, browser: smokeApp.browser, senses: smokeApp.senses, userData: app.getPath('userData') }, logger, env), 500);
    } else if (isSmokeRun(env)) {
      await smokeLoadPlugin(smokeApp.plugins, APP_ROOT, logger, env);
      setTimeout(
        () =>
          void runSmokeTurn(
            smokeApp.engine,
            logger,
            () => smokeApp.media.list(),
            async () => {
              const packs = await smokeApp.engine.packs.list();
              const luna = packs.find((p) => p.packId === 'com.example.luna');
              if (luna && !(await smokeApp.editor.listProjects()).some((p) => p.packId === luna.packId)) await smokeApp.editor.importInstalled(luna.packId);
            },
            () => smokeApp.backend(),
          ),
        1500,
      );
    }
    return;
  }

  try {
    services = await createDesktopClient({
      userData: app.getPath('userData'),
      appRoot: APP_ROOT,
      appVersion: version,
      windows,
      logger,
      env,
      dev: devGuard.rules,
      beforeUpdateRestart: async () => {
        updateRestart = true;
        await saveSession();
      },
    });
  } catch (err) {
    logger.error('[main] desktop client failed to start', err);
    app.exit(1);
    return;
  }

  const active = services;
  protocol.handle(ASSET_PROTOCOL, async (request) => {
    const parsed = parseAssetUrl(request.url);
    if (parsed) {
      await active.ensurePackAsset(parsed.packId, parsed.relativePath).catch(() => undefined);
    }
    return handleAssetRequest(request, { packRootFor: (packId) => active.packRootFor(packId), logger });
  });

  void active
    .restoreDesktop({ media: saved.media, widgets: saved.widgets })
    .catch((err: unknown) => logger.warn('[main] restoring the last session failed', err))
    .then(() => (saved.media.length + saved.widgets.length > 0 && !stopping ? sessionFile.save({ ...saved, media: [], widgets: [] }) : undefined))
    .catch((err: unknown) => logger.warn('[main] could not update the session state', err));
  powerMonitor.on('shutdown', () => void saveSession());

  let visibleSession: string | null = null;
  registerClientIpc({
    services: active,
    windows,
    logger,
    version,
    setVisibleSession: (id) => (visibleSession = id),
    uiState: {
      get: () => uiSnapshot,
      set: (snapshot) => {
        uiSnapshot = snapshot;
      },
    },
    takeCliNotices: () => cliNotices.take(),
  });

  const quitFromTray = (): void => {
    if (!active.quitGuard.mayQuit) return;
    quitting = true;
    void shutdown().finally(() => app.quit());
  };

  void buildTrayWhenHostReady({ probe: statusNotifierHostProbe(), wayland: detectWindowSystem(env) === 'wayland' }, (hostReady) => {
    if (quitting || stopping) return;
    const replacing = tray !== undefined;
    untrackTrayPolicy?.();
    tray?.destroy();
    tray = createTray(windows, active, quitFromTray);
    trayPending = false;
    if (replacing) logger.info('[main] tray rebuilt: a StatusNotifier host appeared after the wait');
    else if (!hostReady) logger.warn('[main] no StatusNotifier host answered; the tray icon may not appear until one is running');
    if (!tray && BrowserWindow.getAllWindows().length === 0 && process.platform !== 'darwin' && active.quitGuard.allowQuit) app.quit();
  });

  const hidden = startHidden(saved, START_HIDDEN);
  const win = windows.createMainWindow({ hidden });
  win.once('ready-to-show', () => {
    logger.info(`[main] thin client window ${hidden ? 'ready (hidden, tray)' : 'opened'} (userData: ${app.getPath('userData')})`);
    active.updates.start();
  });
  countdown = watchUpdateReady(active, windows);

  installPack = new InstallPackFlag({
    inspect: (sourcePath) => active.server.rpc('packs:inspect', sourcePath),
    installed: () => active.server.rpc('packs:list'),
    install: (sourcePath) => active.installLocalPackToServer(sourcePath) as never,
    restrictions: async () => {
      const cfg = active.server.config();
      return { restrictions: cfg.restrictions, ...(cfg.managedBy ? { managedBy: cfg.managedBy } : {}) };
    },
    refusalFor: (restrictions, managedBy) => refusalFor('packs:install', restrictions, managedBy),
    notify: (notice) => showCliInstallNotice(notice, windows, cliNotices),
    logger,
  });
  const ownRequest = parseInstallPackArg(process.argv, process.cwd());
  if (ownRequest !== undefined) void installPack.request(ownRequest);
  for (const asked of earlyInstalls.splice(0)) void installPack.request(asked);

  watchUnpromptedMessages(active, windows, () => visibleSession);
  logger.info(`[main] rpchat desktop client ${version} ready (server state: ${active.server.status().state})`);
}

function showCliInstallNotice(notice: CliInstallNotice, windows: WindowManager, queue: CliNoticeQueue): void {
  if (notice.kind === 'confirm') {
    const win = windows.getMainWindow() ?? windows.createMainWindow();
    queue.push(notice);
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
    return;
  }
  queue.push(notice);
  const win = windows.getMainWindow();
  const text = cliInstallNoticeText(notice);
  if (text && !(win && win.isVisible()) && Notification.isSupported()) new Notification({ title: 'rpchat', body: text }).show();
}

function watchUpdateReady(services: DesktopClientServices, windows: WindowManager): RestartCountdown {
  return new RestartCountdown({
    updates: services.updates,
    settings: async () => services.server.settings(),
    ask: (status) => askToRestart(services, windows, status),
    openWindow: (payload) => windows.openPromptWindow(payload),
    closeWindow: (promptId) => windows.closePromptWindow(promptId),
    logger,
  });
}

function askToRestart(services: DesktopClientServices, windows: WindowManager, status: UpdateStatus): void {
  const version = status.latestVersion ?? '';
  const win = windows.getMainWindow();
  if (win && win.isVisible()) {
    void dialog
      .showMessageBox(win, {
        type: 'info',
        title: 'Update ready',
        message: `Update to ${version} is ready`,
        detail: `rpchat ${version} has been downloaded. Restart now to apply it, or later from Settings → Updates.`,
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((r) => (r.response === 0 ? services.updates.install() : undefined))
      .catch((err: unknown) => logger.warn('[updates] restart failed', err));
    return;
  }
  if (!Notification.isSupported()) return;
  const note = new Notification({ title: 'rpchat', body: `rpchat ${version} is ready to install` });
  note.on('click', () => {
    const w = windows.getMainWindow() ?? windows.createMainWindow();
    w.show();
    w.focus();
  });
  note.show();
}

function watchUnpromptedMessages(services: DesktopClientServices, windows: WindowManager, visibleSession: () => string | null): void {
  const pending = new Map<string, ChatMessage>();
  const shouldNotify = (sessionId: string): boolean => {
    const win = windows.getMainWindow();
    const watching = Boolean(win && win.isVisible() && win.isFocused()) && visibleSession() === sessionId;
    return !watching && Notification.isSupported();
  };
  /** "Mika (the girls ♡)" for a cast member's message in a group chat; else "rpchat". */
  const titleOf = async (m: ChatMessage): Promise<string> => {
    if (!m.as) return 'rpchat';
    const session = (await services.server.rpc('sessions:get', m.sessionId).catch(() => undefined)) as Session | undefined;
    const name = castMemberOf(session?.thread, m.as)?.name ?? m.as;
    return session?.thread ? `${name} (${session.thread.title})` : name;
  };
  const announce = async (m: ChatMessage): Promise<void> => {
    const text = m.content.trim();
    if (m.sentVia || text.length === 0 || !shouldNotify(m.sessionId)) return;
    const note = new Notification({ title: await titleOf(m), body: text.length > 240 ? `${text.slice(0, 237)}…` : text });
    note.on('click', () => {
      const w = windows.getMainWindow() ?? windows.createMainWindow();
      w.show();
      w.focus();
      windows.sendToMain(IPC_EVENT_CHANNELS.showSession, m.sessionId);
    });
    note.show();
  };
  services.server.onServerEvent((channel, payload) => {
    if (channel !== IPC_EVENT_CHANNELS.chatEvent || !payload || typeof payload !== 'object') return;
    const event = payload as ChatEvent;
    switch (event.type) {
      case 'message-added':
        if (event.message.role === 'assistant' && event.message.origin === 'behaviour') void announce(event.message);
        return;
      case 'message-updated':
        if (event.message.role === 'assistant' && event.message.origin === 'timer') pending.set(event.sessionId, event.message);
        return;
      case 'turn-finished': {
        const m = pending.get(event.sessionId);
        pending.delete(event.sessionId);
        if (m) void announce(m);
        return;
      }
      default:
        return;
    }
  });
}

function installCloseToTray(win: BrowserWindow, services: DesktopClientServices): void {
  win.on('close', (event) => {
    if (quitting) return;
    if (!services.quitGuard.allowQuit) {
      event.preventDefault();
      win.hide();
      logger.info('[main] window hidden instead of closed: quitting is disabled by server policy');
      return;
    }
    const closeToTray = services.server.settings().closeToTray !== false;
    if (!trayExpected() || !closeToTray) return;
    event.preventDefault();
    win.hide();
  });
}

function createTray(windows: WindowManager, services: DesktopClientServices, quit: () => void): Tray | undefined {
  try {
    const iconFile = [path.join(APP_ROOT, 'resources', 'tray.png'), path.join(process.resourcesPath ?? '', 'tray.png')].find((f) => fs.existsSync(f));
    const icon = iconFile ? nativeImage.createFromPath(iconFile) : nativeImage.createEmpty();
    const t = new Tray(icon.isEmpty() ? icon : icon.resize({ width: 22, height: 22 }));
    t.setToolTip('rpchat');
    const show = (): void => {
      const w = windows.getMainWindow() ?? windows.createMainWindow();
      w.show();
      w.focus();
    };
    const toggle = (): void => {
      const w = windows.getMainWindow();
      if (w && w.isVisible() && w.isFocused()) w.hide();
      else show();
    };
    const checkForUpdates = (): void => {
      void services.updates
        .check()
        .then((status) => {
          if (status.state === 'available' || status.state === 'downloading') {
            if (Notification.isSupported()) new Notification({ title: 'rpchat', body: `rpchat ${status.latestVersion ?? ''} is available` }).show();
          } else if (status.state === 'up-to-date' && Notification.isSupported()) new Notification({ title: 'rpchat', body: `rpchat ${status.currentVersion} is up to date` }).show();
        })
        .catch(() => show());
    };
    const stopToys = (): void => {
      if (services.server.isConnected()) void services.server.rpc('toys:stopAll').catch(() => undefined);
    };
    const actions: Record<'stop-toys' | 'show' | 'hide' | 'check-updates' | 'quit', () => void> = {
      'stop-toys': stopToys,
      show,
      hide: () => windows.getMainWindow()?.hide(),
      'check-updates': checkForUpdates,
      quit,
    };
    const buildMenu = (): Menu =>
      Menu.buildFromTemplate(
        mergeTrayMenu(trayMenuTemplate(services.quitGuard.allowQuit), services.trayMenu.sections()).map((entry): Electron.MenuItemConstructorOptions => {
          switch (entry.kind) {
            case 'separator':
              return { type: 'separator' };
            case 'header':
              return { label: entry.label, enabled: false };
            case 'character':
              return { label: entry.label, enabled: entry.enabled, click: () => services.trayMenu.activate(entry.characterRef, entry.id) };
            default:
              return { label: entry.label, click: actions[entry.id] };
          }
        }),
      );
    t.setContextMenu(buildMenu());
    const untrackPolicy = services.quitGuard.onChange((policy) => {
      if (t.isDestroyed()) return;
      t.setContextMenu(buildMenu());
      logger.info(`[main] tray menu rebuilt: quitting ${policy.allowQuit ? 'allowed' : 'disabled by server policy'}`);
    });
    const untrackItems = services.trayMenu.onChange(() => {
      if (!t.isDestroyed()) t.setContextMenu(buildMenu());
    });
    services.trayMenu.trayShown = true;
    untrackTrayPolicy = () => {
      untrackPolicy();
      untrackItems();
      services.trayMenu.trayShown = false;
    };
    t.on('click', toggle);
    return t;
  } catch (err) {
    logger.warn('[main] tray icon unavailable', err);
    return undefined;
  }
}

function installCsp(dev: boolean): void {
  const policy = [
    `default-src 'self' ${ASSET_PROTOCOL}:`,
    `script-src 'self'${dev ? " 'unsafe-inline'" : ''}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src ${ASSET_PROTOCOL}: 'self' data: blob:`,
    `media-src ${ASSET_PROTOCOL}: 'self' blob:`,
    `font-src 'self' data:`,
    `connect-src 'self'${dev ? ' ws: http://localhost:* http://127.0.0.1:*' : ''}`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'none'`,
  ].join('; ');
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
      for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-security-policy') delete headers[key];
      headers['Content-Security-Policy'] = [policy];
    }
    callback({ responseHeaders: headers });
  });
}
