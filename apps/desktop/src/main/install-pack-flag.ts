/**
 * `rpchat --install-pack <dir|.rppack>`: reinstall a pack into the running app from the command
 * line, for pack developers who would otherwise click Packs → Install after every change.
 *
 * - A second `rpchat --install-pack …` hands the path to the running instance through Electron's
 *   `second-instance` argv (resolved against *that* process's working directory) and exits, as
 *   any second launch does. With no instance running, the app starts and then installs.
 * - The install is `engine.packs.install` — the same call Packs → Install makes, so it replaces
 *   the installed version and runs `onInstall`. Nothing here copies or loads a pack itself.
 * - A pack this app has never had, or one whose characters changed, gets the same Install dialog
 *   (`InspectModal`) the Packs view shows, and the renderer's Install button is what installs it.
 *   A pack that is already installed with the same characters is reinstalled quietly with a toast
 *   — packs declare no permissions (they are app-wide, Settings → Permissions), so there is
 *   nothing else for the user to re-approve.
 * - It is a development switch: on a machine whose policy says `dev.allow: false` (dev-guard.ts)
 *   the request is refused, logged, and the running instance says so in a toast.
 *
 * Pure decisions plus a handler over injected dependencies, so all of it is unit-tested without
 * Electron.
 */
import * as path from 'node:path';
import type { AppRestrictions, CliInstallNotice, DevRules, InstalledPackView, PackInspection } from '@rp/shared';
import { RpError } from '@rp/shared';

export const INSTALL_PACK_FLAG = '--install-pack';

/**
 * Pure: the pack path asked for in `argv` (`--install-pack <path>` or `--install-pack=<path>`),
 * resolved against `cwd` — the working directory of the process that was given it, which for a
 * `second-instance` is the second process's, not ours. The last occurrence wins. `undefined` when
 * the flag is absent; `null` when it is there without a path.
 */
export function parseInstallPackArg(argv: readonly string[], cwd: string): string | null | undefined {
  let found: string | null | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === INSTALL_PACK_FLAG) {
      const next = argv[i + 1];
      if (next !== undefined && next !== '' && !next.startsWith('--')) {
        found = path.resolve(cwd, next);
        i++;
      } else found = null;
    } else if (arg.startsWith(`${INSTALL_PACK_FLAG}=`)) {
      const value = arg.slice(INSTALL_PACK_FLAG.length + 1);
      found = value === '' ? null : path.resolve(cwd, value);
    }
  }
  return found;
}

/** What a second launch hands the running instance with its lock request (`requestSingleInstanceLock(additionalData)`). */
export interface InstallPackLockData {
  installPack: string | null;
}

/** Pure: the lock-request payload for this launch — only when its command line asks to install a pack. */
export function installPackLockData(argv: readonly string[], cwd: string): InstallPackLockData | undefined {
  const installPack = parseInstallPackArg(argv, cwd);
  return installPack === undefined ? undefined : { installPack };
}

/**
 * Pure: what a `second-instance` asks to install. The second process's own reading of its command
 * line (`additionalData`, see `installPackLockData`) comes first: Chromium rebuilds the argv it
 * forwards with every switch ahead of the plain arguments, so `electron . --install-pack ./luna`
 * can arrive as `--install-pack . ./luna`. The forwarded argv, resolved against the second
 * process's working directory, is the fallback for a sender that passed no data.
 */
export function installPackFromSecondInstance(argv: readonly string[], workingDirectory: string, additionalData: unknown): string | null | undefined {
  if (additionalData && typeof additionalData === 'object' && 'installPack' in additionalData) {
    const value = (additionalData as { installPack: unknown }).installPack;
    if (value === null) return null;
    if (typeof value === 'string' && value !== '') return path.resolve(workingDirectory, value);
  }
  return parseInstallPackArg(argv, workingDirectory);
}

/** The sentence logged and toasted when the policy locks development switches off. */
export const INSTALL_PACK_REFUSED = `${INSTALL_PACK_FLAG} is refused: the system policy locks development switches off`;

/** Pure: whether this app may act on `--install-pack` at all — a development switch, so `dev.allow`. */
export function installPackRefusal(rules: Pick<DevRules, 'allow'>): string | null {
  return rules.allow ? null : INSTALL_PACK_REFUSED;
}

export type InstallDecision =
  /** Already installed with the same characters: reinstall without asking. */
  | { kind: 'quiet' }
  /** Show the Install dialog first, saying why. */
  | { kind: 'prompt'; reason: 'new' | 'characters-changed' };

/**
 * Pure: reinstall quietly, or ask first. The Install dialog is what a user approves on Packs →
 * Install — which pack, and which characters it brings. Permissions are not part of a pack (they
 * are app-wide), so the only change worth a second look is a pack the app does not have yet, or a
 * pack that now brings different characters under the same id.
 */
export function installDecision(inspection: Pick<PackInspection, 'manifest' | 'characters'>, installed: Pick<InstalledPackView, 'packId' | 'characterIds'> | undefined): InstallDecision {
  if (!installed || installed.packId !== inspection.manifest.id) return { kind: 'prompt', reason: 'new' };
  const before = new Set<string>(installed.characterIds);
  const after = new Set(inspection.characters.map((c) => c.id));
  if (before.size !== after.size || [...after].some((id) => !before.has(id))) return { kind: 'prompt', reason: 'characters-changed' };
  return { kind: 'quiet' };
}

export interface InstallPackFlagDeps {
  /** The boot decision from dev-guard.ts (the lock is applied once, at startup). */
  devRules: Pick<DevRules, 'allow'>;
  /** `engine.packs.inspect`. */
  inspect(sourcePath: string): Promise<PackInspection>;
  /** `engine.packs.list`. */
  installed(): Promise<InstalledPackView[]>;
  /** `engine.packs.install` — the Packs → Install code path. */
  install(sourcePath: string): Promise<InstalledPackView>;
  /** The policy's `app` restrictions now, so a frozen pack store refuses this as it refuses the UI. */
  restrictions(): Promise<{ restrictions: AppRestrictions; managedBy?: string }>;
  /** Same check the IPC guard makes for `packs:install` (system/restrictions.ts `refusalFor`). */
  refusalFor(restrictions: AppRestrictions, managedBy?: string): string | null;
  /** Tell the user, in the main window (queued until its renderer is listening). */
  notify(notice: CliInstallNotice): void;
  logger: { info(msg: string): void; warn(msg: string, err?: unknown): void; error(msg: string, err?: unknown): void };
}

/**
 * Act on one `--install-pack` request. Never throws: every outcome reaches the user as a notice
 * and the log. Requests are run one at a time, in order, so two quick saves in a row cannot race
 * each other into the packs directory.
 */
export class InstallPackFlag {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: InstallPackFlagDeps) {}

  /** Queue one request: a resolved path, or null for a flag given without one. */
  request(sourcePath: string | null): Promise<void> {
    const run = this.chain.then(() => this.run(sourcePath));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async run(sourcePath: string | null): Promise<void> {
    const { deps } = this;
    const refused = installPackRefusal(deps.devRules);
    if (refused) {
      deps.logger.warn(`[install-pack] ${refused}${sourcePath ? ` (asked for ${sourcePath})` : ''}`);
      deps.notify({ kind: 'refused', message: refused });
      return;
    }
    if (!sourcePath) {
      const message = `${INSTALL_PACK_FLAG} needs a pack folder or .rppack file`;
      deps.logger.warn(`[install-pack] ${message}`);
      deps.notify({ kind: 'error', message });
      return;
    }
    try {
      const inspection = await deps.inspect(sourcePath);
      const installed = (await deps.installed()).find((p) => p.packId === inspection.manifest.id);
      const decision = installDecision(inspection, installed);
      if (decision.kind === 'prompt') {
        // The renderer's Install button calls `packs.install` through the guarded IPC, exactly as Packs → Install.
        deps.logger.info(`[install-pack] ${inspection.manifest.id} ${inspection.manifest.version} from ${sourcePath}: asking first (${decision.reason})`);
        deps.notify({ kind: 'confirm', sourcePath, inspection });
        return;
      }
      const { restrictions, managedBy } = await deps.restrictions();
      const refusal = deps.refusalFor(restrictions, managedBy);
      if (refusal) throw new RpError('PERMISSION_DENIED', refusal);
      const view = await deps.install(sourcePath);
      deps.logger.info(`[install-pack] reinstalled ${view.packId} ${view.manifest.version} from ${sourcePath}`);
      deps.notify({ kind: 'installed', name: view.manifest.name, version: view.manifest.version });
    } catch (err) {
      const message = RpError.from(err).message;
      deps.logger.error(`[install-pack] installing ${sourcePath} failed: ${message}`, err);
      deps.notify({ kind: 'error', message });
    }
  }
}

/**
 * Holds notices until the main window's renderer has said it is listening (`packs.takeCliNotices`),
 * so a request made at startup — before the UI has loaded — or while the window is being recreated
 * is shown rather than sent into nothing.
 */
export class CliNoticeQueue {
  private pending: CliInstallNotice[] = [];
  private listening = false;

  constructor(private readonly send: (notice: CliInstallNotice) => boolean) {}

  push(notice: CliInstallNotice): void {
    if (this.listening && this.send(notice)) return;
    this.pending.push(notice);
  }

  /** The renderer is listening from now on; hands over what arrived before it was. */
  take(): CliInstallNotice[] {
    this.listening = true;
    const out = this.pending;
    this.pending = [];
    return out;
  }

  /** A new main window: its renderer is not listening until it calls `take` again. */
  rendererGone(): void {
    this.listening = false;
  }
}
