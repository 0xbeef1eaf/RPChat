/** Wires the presence provider, samplers and directory watcher (Electron side). */
import { powerMonitor } from 'electron';
import type { AppSettings, HostEvent } from '@rp/shared';
import type { Logger } from '@rp/core';
import type { CommandRunner } from '../capabilities/commands-runner.js';
import type { HyprTransport } from '../display/hyprland.js';
import { AppActivity } from './app-activity.js';
import { CallSampler } from './calls.js';
import { PresenceProvider } from './presence.js';
import { CompositeSampler, activeWindowSource, nowPlayingSource, parseHyprActiveWindow, parseHyprActiveWindowEvent, readLinuxBatteryPercent } from './samplers.js';
import { WaylandIdleMonitor, waylandSocketPath } from './wayland-idle.js';
import { VtMonitor } from './vt.js';
import { DirWatcher } from './watch.js';

export interface SensesDeps {
  settings(): Promise<AppSettings>;
  commands: CommandRunner;
  hypr?: HyprTransport;
  logger: Logger;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** The chat window right now: shown and not minimised, focused. Null when there is none to ask about yet. */
  chatWindow?(): { visible: boolean; focused: boolean } | null;
}

export interface Senses {
  provider: PresenceProvider;
  watcher: DirWatcher;
  /**
   * The app's idle timer. Whatever else notices the user working in rpchat — an IPC call the
   * renderer makes on input, a chat message being sent, a prompt being answered — marks it here.
   */
  activity: AppActivity;
  /** Re-read `settings.senses`: watched directories and the poll interval. */
  refresh(): Promise<void>;
  dispose(): Promise<void>;
}

export function createSenses(deps: SensesDeps): Senses {
  const platform = deps.platform ?? process.platform;
  const activity = new AppActivity({ onMark: (reason) => deps.logger.debug(`[senses] app activity: ${reason}`) });
  let locked: boolean | null = null;
  /**
   * `powerMonitor.getSystemIdleTime()` reads X11's screensaver extension: in a
   * Wayland session it never sees input and answers 0 forever, so idle events
   * never fired. Ask the compositor instead where the protocol exists.
   */
  let waylandIdle: WaylandIdleMonitor | undefined;
  if (platform === 'linux' && waylandSocketPath(deps.env ?? process.env) !== undefined) {
    waylandIdle = new WaylandIdleMonitor({ ...(deps.env ? { env: deps.env } : {}), logger: deps.logger });
    waylandIdle.start();
  }
  const calls = new CallSampler({ commands: deps.commands, platform, logger: deps.logger });
  const sampler = new CompositeSampler(
    {
      idleMs: () => waylandIdle?.idleMs() ?? powerMonitor.getSystemIdleTime() * 1000,
      appIdleMs: () => activity.idleMs(),
      screenLocked: () => locked,
      onBattery: () => (platform === 'linux' || platform === 'win32' || platform === 'darwin' ? powerMonitor.isOnBatteryPower() : null),
      batteryPercent: () => (platform === 'linux' ? readLinuxBatteryPercent() : null),
      activeWindow: activeWindowSource({ commands: deps.commands, ...(deps.hypr ? { hypr: deps.hypr } : {}) }),
      nowPlaying: nowPlayingSource(deps.commands),
      calls: () => calls.sample(),
      ...(deps.chatWindow ? { chatWindow: () => deps.chatWindow!() } : {}),
    },
    deps.logger,
  );
  const provider = new PresenceProvider({
    sampler,
    settings: async () => {
      const s = await deps.settings();
      return { pollMs: s.senses.pollMs, idleThresholdMs: s.senses.idleThresholdMs, appIdleThresholdMs: s.senses.appIdleThresholdMs };
    },
    logger: deps.logger,
    // Overlay clicks and widget messages reach the characters through `push`; they are also the
    // user reaching for the app, which is the one thing the renderer's own ping cannot see.
    onPush: (event) => void activity.markFromEvent(event.name),
  });
  const emit = (event: HostEvent): void => provider.push(event);
  const onLock = (): void => {
    locked = true;
    emit({ name: 'screen-locked', data: {}, at: new Date().toISOString() });
  };
  const onUnlock = (): void => {
    locked = false;
    emit({ name: 'screen-unlocked', data: {}, at: new Date().toISOString() });
  };
  try {
    powerMonitor.on('lock-screen', onLock);
    powerMonitor.on('unlock-screen', onUnlock);
  } catch (err) {
    deps.logger.debug('[senses] powerMonitor lock events unavailable', err);
  }
  let offHypr: (() => void) | undefined;
  if (deps.hypr?.subscribe) {
    try {
      // The event says only class and title; `j/activewindow` adds the pid, initial title and
      // workspace that `window-changed` reports ownership from. A newer event wins over a slow answer.
      const hypr = deps.hypr;
      let seq = 0;
      offHypr = hypr.subscribe!((event, data) => {
        if (event !== 'activewindow') return;
        const mine = ++seq;
        const fallback = parseHyprActiveWindowEvent(data);
        void hypr
          .request('j/activewindow')
          .then((json) => parseHyprActiveWindow(json))
          .catch(() => null)
          .then((full) => {
            if (mine !== seq) return;
            // Only trust the full answer when it is about the window the event named.
            const same = full && fallback && full.title === fallback.title && full.class === fallback.class;
            provider.pushActiveWindow(same ? full : fallback);
          });
      });
    } catch (err) {
      deps.logger.debug('[senses] Hyprland event socket unavailable', err);
    }
  }
  const watcher = new DirWatcher({ emit, logger: deps.logger });
  /**
   * The user switching to a text console (ctrl+alt+F3) is invisible to everything above: the
   * compositor keeps running and the idle timer carries on. Watching the kernel's own
   * `tty0/active` is what turns it into a `vt-changed` event.
   */
  let vt: VtMonitor | undefined;
  if (platform === 'linux') {
    vt = new VtMonitor({ emit, logger: deps.logger, ...(deps.env ? { env: deps.env } : {}) });
    vt.start();
  }
  const refresh = async (): Promise<void> => {
    const s = await deps.settings();
    watcher.setDirs(s.senses.watchDirs);
    // The running poll loop still holds the previous `pollMs`; restart it.
    await provider.refreshSettings();
  };
  return {
    provider,
    watcher,
    activity,
    refresh,
    async dispose() {
      offHypr?.();
      try {
        powerMonitor.off('lock-screen', onLock);
        powerMonitor.off('unlock-screen', onUnlock);
      } catch {
        /* ignore */
      }
      waylandIdle?.stop();
      vt?.stop();
      watcher.dispose();
      await provider.dispose();
    },
  };
}
