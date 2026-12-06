/**
 * Electron main process entry: app lifecycle, Wayland switches, single
 * instance, the `rp-asset://` protocol, CSP headers, engine + IPC wiring.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, Menu, Notification, Tray, app, dialog, nativeImage, powerMonitor, protocol, screen, session } from 'electron';
import { ASSET_PROTOCOL, IPC_EVENT_CHANNELS, cliInstallNoticeText } from '@rp/shared';
import type { ChatMessage, CliInstallNotice, UiSnapshot, UpdateStatus } from '@rp/shared';
import { handleAssetRequest } from './asset-protocol.js';
import { ChatVisibility } from './chat-visibility.js';
import { detectWindowSystem, isHyprland } from './display/layers.js';
import { createApp } from './engine.js';
import type { AppServices } from './engine.js';
import { applyDevGuard, refusalMessage } from './dev-guard.js';
import { configureEsbuildBinary } from './esbuild-binary.js';
import { isBrowserSmokeRun, isSmokeRun, runBrowserSmoke, runSmokeTurn, smokeEnableModelTraffic, smokeLoadPlugin } from './dev-mode.js';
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
/** apps/desktop in a dev checkout, the asar root when packaged. */
const APP_ROOT = path.resolve(OUT_DIR, '..');
/**
 * `dev.allow: false` in the root-owned policy (dev-guard.ts): the development switches are deleted
 * from the environment here, and a launch asking for an inspector flag is refused (`app.exit`
 * ends the process there and then). This runs before anything at all has read the environment —
 * the logger's `RP_DEBUG`, `RP_USER_DATA` below, the window manager's `ELECTRON_RENDERER_URL`,
 * the engine's paths — so everything after this line sees an environment the policy has vetted.
 */
const devGuard = applyDevGuard({ logger: console });
if (devGuard.refuse) {
  console.error(refusalMessage(devGuard.refusedFlags));
  app.exit(1);
}
// Point esbuild at the unpacked binary before any lazy `esbuild` import runs.
configureEsbuildBinary({ isPackaged: app.isPackaged, resourcesPath: process.resourcesPath });
const logger = createLogger();
const env = process.env;
/** `rpchat --hidden` (autostart): start minimized to the tray, no window until Show. */
const START_HIDDEN = process.argv.includes('--hidden');
let tray: Tray | undefined;
/** Drops the tray menu's policy watcher; called before a tray is replaced (`tray-host.ts` rebuilds one built without a host). */
let untrackTrayPolicy: (() => void) | undefined;
/**
 * True from startup until the tray has been built, which on Linux waits for a StatusNotifier host
 * (`tray-host.ts`). A close during that wait must hide the window as it will once the tray is
 * there, not quit the app out from under a tray that is seconds away.
 */
let trayPending = true;
/** Set by the tray's Quit (and before-quit) so the close-to-tray handler lets the window close. */
let quitting = false;

/** A tray to hide to — or one still on its way, which for a window close is as good as one. */
function trayExpected(): boolean {
  return tray !== undefined || trayPending;
}

/** `app.getVersion()` is Electron's own version when launched as `electron out/main/index.js`; prefer our package.json. */
function resolveAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { name?: string; version?: string };
    if (pkg.name === '@rp/desktop' && typeof pkg.version === 'string') return pkg.version;
  } catch {
    /* fall through */
  }
  return app.getVersion();
}

// ---- before ready ---------------------------------------------------------

if (env.RP_USER_DATA) app.setPath('userData', path.resolve(env.RP_USER_DATA));

// From here the log also goes to `<userData>/logs/main.log`: launched from a desktop entry the app
// has no console, and a failure like an overlay that will not play its video is only ever explained
// in the log. Attached as soon as the path is settled, before anything interesting happens.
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

/**
 * One rpchat per session. The AppImage updater starts the new version (with
 * `APPIMAGE_SILENT_INSTALL=true` in its environment) before the old one has quit — and the old one
 * takes a moment, saving what was on screen and stopping its services — so a launch that comes
 * from an update waits for the lock instead of giving up and leaving no rpchat at all.
 */
async function acquireInstanceLock(): Promise<boolean> {
  // `--install-pack <path>`, read from this launch's own command line, for the running instance.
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
  let services: AppServices | undefined;
  let stopping = false;

  // ---- what was on screen last time (session-state.ts) -----------------------------------
  const sessionFile = new SessionStateFile(path.join(app.getPath('userData'), 'data', SESSION_STATE_FILENAME));
  const saved: SessionState = await sessionFile.load();
  /** Where the main window's UI is; the renderer keeps it current through `app.saveUiState`. */
  let uiSnapshot: UiSnapshot | null = saved.ui ?? null;
  /** The main window as it last was, kept when it closes so a quit without one still remembers it. */
  let lastWindow: WindowStateRecord | undefined = saved.window;
  /** Set once an update restart is under way: every later save says so, and the window's visibility carries over. */
  let updateRestart = false;
  const windowStateOf = (win: BrowserWindow): WindowStateRecord => ({ bounds: win.getNormalBounds(), maximized: win.isMaximized(), fullScreen: win.isFullScreen(), visible: win.isVisible() });
  /** Write what is on screen now. Only once the services exist: before that there is nothing to say, and an empty file would forget the last session. */
  const saveSession = async (): Promise<void> => {
    if (!services) return;
    const win = windows.getMainWindow();
    if (win) lastWindow = windowStateOf(win);
    const state: SessionState = { version: 1, savedAt: new Date().toISOString(), reason: updateRestart ? 'update' : 'quit', ...services.desktopSnapshot() };
    if (lastWindow) state.window = lastWindow;
    if (uiSnapshot) state.ui = uiSnapshot;
    await sessionFile.save(state).catch((err: unknown) => logger.warn('[main] could not save the session state', err));
  };

  /**
   * `chat-shown` / `chat-hidden` for the characters: one tracker for the app, so a window that is
   * closed and reopened reads as the chat going away and coming back, not as two unrelated windows.
   * Nothing is raised while the app is shutting down — the window closing with it is not the user
   * putting it away.
   */
  const chatVisibility = new ChatVisibility({
    emit: (event) => {
      // Bringing the window up is the user reaching for the app: the app idle timer starts over,
      // even though nothing was typed yet. It goes through `engine.hostEvents`, not the senses
      // provider, so the provider's own interaction marking never sees it.
      if (event.name === 'chat-shown') services?.senses.activity.mark('chat shown');
      services?.engine.hostEvents.emit(event);
    },
    active: () => !quitting && !stopping,
  });

  const windows = new WindowManager({
    outDir: OUT_DIR,
    ...(env.ELECTRON_RENDERER_URL ? { rendererUrl: env.ELECTRON_RENDERER_URL } : {}),
    devTools: devGuard.rules.devTools,
    logger,
    // Every main window gets the close handler, not just the one opened at startup: the window
    // is recreated whenever it is gone (a second `rpchat`, the tray, a notification click), and
    // one without it would close for real the next time — ending an app the policy keeps alive.
    onMainCreated: (win) => {
      // A new window's renderer has not subscribed yet: `rpchat --install-pack` notices wait for it.
      cliNotices.rendererGone();
      if (services) installCloseToTray(win, services);
      chatVisibility.watch(win);
      win.on('close', () => {
        if (!win.isDestroyed()) lastWindow = windowStateOf(win);
      });
    },
    // A main window opens where the last one was: at startup, and when one is recreated later.
    mainWindowPlacement: () => {
      if (!lastWindow) return undefined;
      const workAreas = screen.getAllDisplays().map((d) => d.workArea);
      return { bounds: restoredBounds(lastWindow.bounds, workAreas, MAIN_WINDOW_MIN), maximized: lastWindow.maximized, fullScreen: lastWindow.fullScreen };
    },
    onMainClosed: () => {
      // Questions asked in windows of their own outlive the chat window; only those that fell
      // back to its in-app modal go away with it.
      const inMainWindow = (id: string): boolean => !windows.hasPromptWindow(id);
      services?.permissionPrompts.rejectAll(inMainWindow);
      services?.uiPrompts.rejectAll(inMainWindow);
    },
    prepareWindow: (title) => services?.prepareWindow(title) ?? Promise.resolve(),
    onPromptDismissed: (id) => {
      // Closing the window is a dismissal: deny the permission, cancel the question.
      services?.permissionPrompts.respond(id, 'deny');
      services?.uiPrompts.respond(id, null);
    },
  });

  // `rpchat --install-pack <path>` (install-pack-flag.ts): what it says reaches the main window's
  // renderer through this queue, held until that renderer is listening.
  const cliNotices = new CliNoticeQueue((notice) => windows.sendToMain(IPC_EVENT_CHANNELS.cliInstall, notice));
  /** Set once the engine is up; requests from a second launch before then wait in `earlyInstalls`. */
  let installPack: InstallPackFlag | undefined;
  const earlyInstalls: Array<string | null> = [];

  // Running `rpchat` while it is already up (e.g. after an autostart with --hidden) shows it.
  app.on('second-instance', (_event, argv, workingDirectory, additionalData) => {
    // An update's new version asking for the lock while this one quits is not a request for a window.
    if (quitting || stopping) return;
    // `rpchat --install-pack <path>` is a request to install, not to show the window: a quiet
    // reinstall leaves it where it is, and one that needs a decision brings it up itself.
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
    // With a tray icon the app keeps running in the background; without one (tray unavailable)
    // closing quits — unless the policy forbids quitting, in which case the app stays up without a window.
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
    // Before the services stop: stopping them closes the media and widgets being remembered.
    await saveSession();
    await services?.stop();
  };
  app.on('before-quit', (event) => {
    if (stopping || !services) {
      quitting = true;
      return;
    }
    // `app.allowQuit: false`: every quit (Ctrl+Q from the default menu, `app.quit()` from anywhere)
    // is cancelled unless it was authorised internally (update restart) — see quit-guard.ts.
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
  try {
    services = await createApp({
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
    logger.error('[main] engine failed to start', err);
    app.exit(1);
    return;
  }
  const { engine } = services;

  const active = services;
  protocol.handle(ASSET_PROTOCOL, (request) => handleAssetRequest(request, { packRootFor: (packId) => active.packRootFor(packId), logger }));

  // The avatars, media and widgets the user left on screen go back up, now that `rp-asset://` can
  // serve their files. Not awaited: an overlay that is slow to open must not hold up the window, and
  // a failed one is logged and forgotten rather than fatal. The media and widgets are put back once:
  // the file forgets them as soon as they are up, so a crash later on does not bring back what was
  // long gone by then (the next quit writes whatever is on screen at that point).
  void active
    .restoreDesktop({ media: saved.media, widgets: saved.widgets })
    .catch((err: unknown) => logger.warn('[main] restoring the last session failed', err))
    .then(() => (saved.media.length + saved.widgets.length > 0 && !stopping ? sessionFile.save({ ...saved, media: [], widgets: [] }) : undefined))
    .catch((err: unknown) => logger.warn('[main] could not update the session state', err));
  // Logging out or shutting down can end the app without a quit: remember the session first.
  powerMonitor.on('shutdown', () => void saveSession());

  // `app.allowQuit` from the policy: applied now (before the tray exists so its menu is right from
  // the start), on every window show/close, and whenever the watcher sees the policy change — an
  // edited file included, since the watcher polls for one.
  const refreshQuitPolicy = (): Promise<void> =>
    active.policy
      .current()
      .then((state) => {
        active.quitGuard.apply(state.policy);
      })
      .catch(() => undefined);
  await refreshQuitPolicy();
  active.policy.onChange((state) => active.quitGuard.apply(state.policy));
  // Tell the daemon how to bring this launch back (Linux only: that is where rpchatd runs). The
  // daemon acts on it only while the policy says `app.allowQuit: false` for this user.
  if (process.platform === 'linux') active.keepalive.start();

  // Which conversation the user is actually looking at: the UI reports it, and an unprompted
  // message is announced unless it lands in that one.
  let visibleSession: string | null = null;
  registerIpc({
    services,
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
  // The tray is always there (not only for --hidden): it is how the app stays alive for timers,
  // self-wakes and the browser bridge while the window is closed, and how you quit.
  const quitFromTray = (): void => {
    if (!active.quitGuard.mayQuit) return;
    quitting = true;
    void shutdown().finally(() => app.quit());
  };
  // Not right now, though: Chromium picks the tray's backend inside `new Tray()` and never
  // reconsiders, and at login the panel that hosts tray icons is usually a second or two behind
  // us — build it when there is a host to register with (tray-host.ts). Nothing waits for this:
  // the window opens while the probe runs, and off Linux the tray is built in the same tick.
  void buildTrayWhenHostReady({ probe: statusNotifierHostProbe(), wayland: detectWindowSystem(env) === 'wayland' }, (hostReady) => {
    // A host that appears while the app is on its way out gets no icon for the trouble.
    if (quitting || stopping) return;
    const replacing = tray !== undefined;
    untrackTrayPolicy?.();
    tray?.destroy();
    tray = createTray(windows, active, quitFromTray);
    trayPending = false;
    if (replacing) logger.info('[main] tray rebuilt: a StatusNotifier host appeared after the wait');
    else if (!hostReady) logger.warn('[main] no StatusNotifier host answered; the tray icon may not appear until one is running');
    // The window was closed while we were waiting and no tray came of it: `window-all-closed` has
    // already been and gone, so honour it now rather than leave the app running invisibly.
    if (!tray && BrowserWindow.getAllWindows().length === 0 && process.platform !== 'darwin' && active.quitGuard.allowQuit) app.quit();
  });
  // After an update restart the window comes back the way it was, which may be hidden in the tray.
  const hidden = startHidden(saved, START_HIDDEN);
  const win = windows.createMainWindow({ hidden });
  win.once('ready-to-show', () => {
    logger.info(`[main] window ${hidden ? 'ready (hidden, tray)' : 'opened'} (userData: ${app.getPath('userData')})`);
    active.updates.start();
  });
  countdown = watchUpdateReady(active, windows);
  // `rpchat --install-pack`: on this launch's own command line, and on any second launch since.
  installPack = new InstallPackFlag({
    devRules: devGuard.rules,
    inspect: (sourcePath) => engine.packs.inspect(sourcePath),
    installed: () => engine.packs.list(),
    install: (sourcePath) => engine.packs.install(sourcePath),
    restrictions: () => active.policy.current(),
    refusalFor: (restrictions, managedBy) => refusalFor('packs:install', restrictions, managedBy),
    notify: (notice) => showCliInstallNotice(notice, windows, cliNotices),
    logger,
  });
  const ownRequest = parseInstallPackArg(process.argv, process.cwd());
  if (ownRequest !== undefined) void installPack.request(ownRequest);
  for (const asked of earlyInstalls.splice(0)) void installPack.request(asked);
  watchUnpromptedMessages(active, windows, () => visibleSession);
  logger.info(`[main] rpchat ${version} ready; ${engine.packs.characters().length} character(s) available`);
  if (isBrowserSmokeRun(env)) {
    setTimeout(() => void runBrowserSmoke({ engine: active.engine, loopback: active.loopback, browser: active.browser, senses: active.senses, userData: app.getPath('userData') }, logger, env), 500);
  } else if (isSmokeRun(env)) {
    await smokeLoadPlugin(active.plugins, APP_ROOT, logger, env);
    setTimeout(
      () =>
        void runSmokeTurn(
          active.engine,
          logger,
          () => active.media.list(),
          async () => {
            // Give the editor tour a project to open: the installed Luna pack copied into the workspace.
            const packs = await active.engine.packs.list();
            const luna = packs.find((p) => p.packId === 'com.example.luna');
            if (luna && !(await active.editor.listProjects()).some((p) => p.packId === luna.packId)) await active.editor.importInstalled(luna.packId);
          },
          () => active.backend(),
        ),
      1500,
    );
  }
}

/**
 * Show an `rpchat --install-pack` outcome: the main window's renderer toasts it (or opens the
 * Install dialog for `confirm`, which brings the window up), and while the window is not on screen
 * a desktop notification says it too — a quiet reinstall into an app sitting in the tray would
 * otherwise say nothing at all.
 */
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

/**
 * Announce a downloaded update once. With `settings.updates.forceRestart` a countdown window
 * announces the restart and the app restarts when it runs out (updates/restart-countdown.ts);
 * otherwise the user is asked: a native dialog when the window is visible (Restart now / Later),
 * a notification whose click brings the window back in tray mode.
 */
function watchUpdateReady(services: AppServices, windows: WindowManager): RestartCountdown {
  return new RestartCountdown({
    updates: services.updates,
    settings: () => services.engine.settings.get(),
    ask: (status) => askToRestart(services, windows, status),
    openWindow: (payload) => windows.openPromptWindow(payload),
    closeWindow: (promptId) => windows.closePromptWindow(promptId),
    logger,
  });
}

function askToRestart(services: AppServices, windows: WindowManager, status: UpdateStatus): void {
  const version = status.latestVersion ?? '';
  const win = windows.getMainWindow();
  if (win && win.isVisible()) {
    void dialog
      .showMessageBox(win, {
        type: 'info',
        title: 'Update ready',
        message: `Update to ${version} is ready`,
        detail:
          status.packaging === 'system'
            ? `rpchat ${version} has been downloaded. Restart now to have the system service install it (the previous version is kept), or later from Settings → Updates.`
            : `rpchat ${version} has been downloaded. Restart now to apply it, or later from Settings → Updates (it is also applied when you quit).`,
        buttons: ['Restart now', 'Later'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((r) => {
        if (r.response === 0) return services.updates.install();
        return undefined;
      })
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

/**
 * A character speaking on its own initiative (sdk.llm.wake, timers, behaviours) gets a desktop
 * notification unless the user is looking at that very conversation, so the message reaches them
 * like a text from a friend rather than sitting unseen in the tray — or, just as easily missed,
 * in a chat view behind Settings. `visibleSession` is what the UI last reported.
 */
function watchUnpromptedMessages(services: AppServices, windows: WindowManager, visibleSession: () => string | null): void {
  const pending = new Map<string, ChatMessage>(); // sessionId → latest unprompted turn reply, announced when the turn ends
  const shouldNotify = (sessionId: string): boolean => {
    const win = windows.getMainWindow();
    const watching = Boolean(win && win.isVisible() && win.isFocused()) && visibleSession() === sessionId;
    return !watching && Notification.isSupported();
  };
  const announce = (m: ChatMessage): void => {
    const text = m.content.trim();
    // Already sent to the character's thread (a wake with `replyTo`): the phone has it, no second ping.
    if (m.sentVia) return;
    if (text.length === 0 || !shouldNotify(m.sessionId)) return;
    void services.engine.sessions
      .get(m.sessionId)
      .then((session) => {
        // A thread the user muted makes no noise; any other thread is named in the title.
        if (session?.thread?.muted) return;
        const character = session ? services.engine.packs.characters().find((c) => c.ref === session.characterRef) : undefined;
        const name = character?.name ?? 'rpchat';
        const note = new Notification({ title: session?.thread ? `${name} · ${session.thread.title}` : name, body: text.length > 240 ? `${text.slice(0, 237)}…` : text });
        note.on('click', () => {
          const w = windows.getMainWindow() ?? windows.createMainWindow();
          w.show();
          w.focus();
          // Bring the user to the conversation the notification is about, not just to the app.
          windows.sendToMain(IPC_EVENT_CHANNELS.showSession, m.sessionId);
        });
        note.show();
      })
      .catch((err: unknown) => logger.debug('[main] unprompted-message notification skipped', err));
  };
  services.engine.events.on('chat', (event) => {
    switch (event.type) {
      case 'message-added':
        // sdk.chat.emote from a behaviour or timer script is complete when added.
        if (event.message.role === 'assistant' && event.message.origin === 'behaviour') announce(event.message);
        return;
      case 'message-updated':
        // A self-wake turn streams into its reply; remember it and announce once the turn is over.
        if (event.message.role === 'assistant' && event.message.origin === 'timer') pending.set(event.sessionId, event.message);
        return;
      case 'turn-finished': {
        const m = pending.get(event.sessionId);
        pending.delete(event.sessionId);
        if (m) announce(m);
        return;
      }
      default:
        return;
    }
  });
}

/** Cached `settings.closeToTray` (the close handler must decide synchronously); refreshed on every settings read. */
let closeToTray = true;

/**
 * Closing the main window hides it to the tray when `settings.closeToTray` is on and a tray
 * exists; the tray menu's Quit (or any app quit) really closes it. While the policy forbids
 * quitting the window always hides — with or without a tray, whatever `closeToTray` says —
 * because letting it close would end the app. Installed from `onMainCreated`, so every main
 * window has it, including one reopened after the first was destroyed.
 */
function installCloseToTray(win: BrowserWindow, services: AppServices): void {
  const refresh = (): void => {
    // Reading the settings goes through the policy watcher, so this also notices policy edits.
    void services.engine.settings
      .get()
      .then((settings) => {
        closeToTray = settings.closeToTray !== false;
        return services.policy.current();
      })
      .then((state) => {
        services.quitGuard.apply(state.policy);
      })
      .catch(() => undefined);
  };
  refresh();
  win.on('close', (event) => {
    if (quitting) return;
    if (!services.quitGuard.allowQuit) {
      event.preventDefault();
      win.hide();
      logger.info('[main] window hidden instead of closed: quitting is disabled by policy');
      refresh();
      return;
    }
    if (!trayExpected() || !closeToTray) return;
    event.preventDefault();
    win.hide();
    refresh();
  });
  win.on('show', refresh);
}

/**
 * Tray icon with Show/Hide / Check for updates / Quit (no Quit while the policy forbids quitting);
 * present on every launch. Called once a StatusNotifier host is there to register with, or once
 * waiting for one has been given up on (`tray-host.ts`) — never straight from `main`.
 */
function createTray(windows: WindowManager, services: AppServices, quit: () => void): Tray | undefined {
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
            if (Notification.isSupported()) new Notification({ title: 'rpchat', body: `rpchat ${status.latestVersion ?? ''} is available${status.canInstallInPlace ? ' and downloading' : ''}` }).show();
          } else if (status.state === 'up-to-date' && Notification.isSupported()) new Notification({ title: 'rpchat', body: `rpchat ${status.currentVersion} is up to date` }).show();
          else if (status.state === 'error') logger.warn(`[updates] ${status.error ?? 'check failed'}`);
        })
        .catch((err: unknown) => {
          logger.warn('[updates] tray check failed', err);
          show();
        });
    };
    const stopToys = (): void => void services.toys.stopAll();
    const actions: Record<'stop-toys' | 'show' | 'hide' | 'check-updates' | 'quit', () => void> = { 'stop-toys': stopToys, show, hide: () => windows.getMainWindow()?.hide(), 'check-updates': checkForUpdates, quit };
    // The app's items, with each character's own (`sdk.ui.tray.setMenu`) under its name before Quit.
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
    // The policy can change while running (root edits the file): rebuild so Quit appears/disappears.
    // The watchers go with the tray — this one may itself be a replacement (`tray-host.ts`).
    const untrackPolicy = services.quitGuard.onChange((policy) => {
      if (t.isDestroyed()) return;
      t.setContextMenu(buildMenu());
      logger.info(`[main] tray menu rebuilt: quitting ${policy.allowQuit ? 'allowed' : 'disabled by policy'}`);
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
    logger.info(`[main] tray icon created (${iconFile ? path.basename(iconFile) : 'no icon file'})`);
    return t;
  } catch (err) {
    logger.warn('[main] tray icon unavailable', err);
    return undefined;
  }
}

/** Strict CSP for our renderer windows; relaxed only for Vite's dev server (inline HMR client, websocket). */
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
