/**
 * The system install's update wiring (docs/system-integration.md "System install"), shared by the
 * full desktop app (engine.ts) and the thin client that runs while paired to an `rpchat-server`
 * (client-app.ts). Both run from `/opt/rpchat/current` after a system install, and both must hand
 * the downloaded AppImage to `rpchatd` instead of treating `/opt/...` as a `.deb` it cannot touch.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { autoUpdater } from 'electron-updater';
import { isSystemInstallExec } from '../system/integration.js';
import type { DaemonClient } from '../system/daemon-client.js';
import type { SystemInstallDeps, UpdaterLike } from './service.js';
import { SystemInstallUpdater } from './system-updater.js';

/** `process.execPath` with symlinks resolved, so a launch through `/usr/local/bin/rpchat` counts. */
export function realExecPath(execPath: string): string {
  try {
    return fs.realpathSync(execPath);
  } catch {
    return execPath;
  }
}

export interface SystemInstallWiringInput {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  /** Already resolved with `realExecPath`. */
  execPath: string;
  /** `/opt/rpchat/current` (or `RP_SYSTEM_INSTALL_DIR`). */
  dir: string;
  daemon: Pick<DaemonClient, 'isAvailable' | 'status' | 'applyUpdate' | 'waitForHello'>;
  /** `app.relaunch({ execPath, args })` followed by `app.quit()`. */
  relaunch: (execPath: string) => void;
}

export interface SystemInstallWiring {
  systemInstalled: boolean;
  updater: UpdaterLike;
  systemInstall?: SystemInstallDeps;
}

/** The updater and the daemon hooks for this launch: the system-install pair from `/opt/rpchat/current`, else electron-updater's own. */
export function systemInstallWiring(input: SystemInstallWiringInput): SystemInstallWiring {
  const systemInstalled = input.platform === 'linux' && input.isPackaged && isSystemInstallExec(input.execPath, input.dir);
  if (!systemInstalled) {
    autoUpdater.autoInstallOnAppQuit = true;
    return { systemInstalled, updater: autoUpdater };
  }
  const { daemon, dir } = input;
  const systemInstall: SystemInstallDeps = {
    dir,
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
    applyUpdate: (update) => daemon.applyUpdate(update),
    waitForDaemon: (timeoutMs) => daemon.waitForHello(timeoutMs),
    // Explicit execPath: the running binary's /proc/self/exe now points into previous/.
    relaunch: () => input.relaunch(path.join(dir, 'rpchat')),
  };
  return { systemInstalled, updater: new SystemInstallUpdater(), systemInstall };
}
