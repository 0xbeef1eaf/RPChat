/**
 * Server-managed update orchestrator & server self-updater for `@rp/server`.
 *
 * Responsibilities:
 * 1. Polls GitHub Releases (`0xbeef1eaf/RPChat`) on `settings.updates.checkIntervalHours`
 *    (or on demand via `rpchat-server update check` / RPC `updates:serverCheck`).
 * 2. Decides *when* updates are applied according to `settings.updates.applyMode`:
 *    - `immediate`: apply as soon as a newer release is found (when `automatic: true`).
 *    - `window`: hold as `pending` until server local time enters `[windowStart, windowEnd)`.
 *    - `manual`: hold as `pending` until explicitly approved via CLI or Desktop Settings → Updates.
 * 3. Coordinates client updates by broadcasting `updates:apply` (with APK download/SHA-256
 *    metadata for Android and restart countdown policy for desktop) and pushing the approved
 *    directive to clients that reconnect later while still on an older version.
 * 4. Self-updates the server install directory atomically (download tarball -> verify SHA-256 ->
 *    extract -> swap `dist/`, `node_modules/`, `package.json`, `bin/` with rollback on failure)
 *    and triggers a clean exit (code 75) so `systemd` restarts into the new version.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Logger } from '@rp/core';
import type {
  AppSettings,
  PolicyFile,
  ReleaseAssetInfo,
  ServerUpdateState,
  ServerUpdateStatus,
  UpdateApplyDirective,
  UpdateApplyMode,
} from '@rp/shared';
import { clampRestartCountdown, releasePageUrl, RpError, UPDATE_REPO } from '@rp/shared';
import { readJsonFile, writeJsonFile } from './store.js';

const execFileAsync = promisify(execFile);

/** Exit code used after a successful in-place server update so systemd (`Restart=on-failure|always`) restarts us. */
export const UPDATE_RESTART_EXIT_CODE = 75;

const INITIAL_CHECK_DELAY_MS = 20_000;
const WINDOW_POLL_INTERVAL_MS = 60_000;
const MIN_CHECK_INTERVAL_MS = 15 * 60_000;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

export interface GitHubRelease {
  tag_name: string;
  name?: string;
  body?: string;
  published_at?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export interface ParsedRelease {
  version: string;
  tag: string;
  releaseUrl: string;
  releaseNotes?: string;
  releaseDate?: string;
  serverAsset?: ReleaseAssetInfo;
  apkAsset?: ReleaseAssetInfo;
}

interface PersistedUpdateState {
  approvedVersion?: string;
  lastAppliedAt?: string;
  lastRelease?: ParsedRelease;
}

export interface ClientVersionInfo {
  deviceId: string;
  name: string;
  clientKind: string;
  platform: string;
  appVersion?: string;
  online: boolean;
}

export interface ServerUpdateManagerOptions {
  dataDir: string;
  currentVersion: string;
  installDir?: string;
  repo?: { owner: string; repo: string };
  arch?: string;
  platform?: string;
  settings: () => Promise<AppSettings>;
  policy: () => PolicyFile | null;
  clients: () => ClientVersionInfo[];
  broadcastEvent: (event: string, data: unknown) => void;
  sendEventToClient?: (clientId: string, event: string, data: unknown) => void;
  /** Called after the server install directory has been swapped; should stop cleanly and exit so systemd restarts. */
  onRestart?: (newVersion: string) => Promise<void> | void;
  /** Why the server must not restart now (a pack install is open), or undefined. Self-updates wait. */
  holdRestart?: () => string | undefined;
  logger?: Logger;
  now?: () => Date;
  fetchImpl?: typeof fetch;
  /** Override for tests: delay before first automatic check. */
  initialDelayMs?: number;
  /** Override for tests: explicitly force whether self-update is permitted. */
  canSelfUpdate?: boolean;
}

/** Compare semver-ish strings (`v0.1.24`, `0.1.25+3`). Returns -1, 0, or 1. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => {
    const clean = v.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '';
    return clean.split('.').map((p) => {
      const n = Number.parseInt(p, 10);
      return Number.isFinite(n) ? n : 0;
    });
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

/** Parse `"HH:MM"` into minutes since midnight (`0..1439`), or null if invalid. */
export function parseHhMm(value: string | undefined): number | null {
  if (!value) return null;
  const m = HHMM_RE.exec(value.trim());
  if (!m) return null;
  return Number.parseInt(m[1]!, 10) * 60 + Number.parseInt(m[2]!, 10);
}

/**
 * Whether `now` (in local server time) falls within `[windowStart, windowEnd)`.
 * Supports overnight wraparound (e.g. `23:00`..`04:00`). Equal start/end means always open.
 */
export function isWithinMaintenanceWindow(now: Date, windowStart: string, windowEnd: string): boolean {
  const start = parseHhMm(windowStart) ?? 3 * 60;
  const end = parseHhMm(windowEnd) ?? 5 * 60;
  if (start === end) return true;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

/** Extract the 64-hex SHA-256 digest from a `.sha256` checksum file (`<hex>  <filename>` or `<hex>`). */
export function parseSha256Text(text: string): string | undefined {
  const m = /\b([a-f0-9]{64})\b/i.exec(text.trim());
  return m ? m[1]!.toLowerCase() : undefined;
}

/** Parse a GitHub release JSON object into our normalised `ParsedRelease`. */
export function parseGitHubRelease(raw: GitHubRelease, platform: string = process.platform, arch: string = process.arch): ParsedRelease | null {
  const tag = String(raw.tag_name ?? '').trim();
  if (!tag) return null;
  const version = tag.replace(/^v/i, '');
  const assets = Array.isArray(raw.assets) ? raw.assets : [];

  const findSha = (assetName: string): string | undefined =>
    assets.find((a) => a.name === `${assetName}.sha256`)?.browser_download_url;

  const archTag = arch === 'arm64' ? 'arm64' : 'x64';
  const serverExact = assets.find((a) =>
    new RegExp(`^rpchat-server-.*-${platform}-${archTag}\\.tar\\.gz$`, 'i').test(a.name),
  );
  const serverFallback =
    serverExact ?? assets.find((a) => /^rpchat-server-.*\.tar\.gz$/i.test(a.name) && !a.name.endsWith('.sha256'));

  const apkExact = assets.find((a) => /^companion-.*\.apk$/i.test(a.name) && !a.name.endsWith('.sha256'));
  const apkFallback = apkExact ?? assets.find((a) => /\.apk$/i.test(a.name) && !a.name.endsWith('.sha256'));

  const notes = typeof raw.body === 'string' && raw.body.trim().length > 0 ? raw.body.trim().slice(0, 4000) : undefined;

  return {
    version,
    tag,
    releaseUrl: raw.html_url || releasePageUrl(version),
    ...(notes ? { releaseNotes: notes } : {}),
    ...(raw.published_at ? { releaseDate: raw.published_at } : {}),
    ...(serverFallback
      ? {
          serverAsset: {
            name: serverFallback.name,
            url: serverFallback.browser_download_url,
            ...(findSha(serverFallback.name) ? { sha256Url: findSha(serverFallback.name) } : {}),
            ...(typeof serverFallback.size === 'number' ? { size: serverFallback.size } : {}),
          },
        }
      : {}),
    ...(apkFallback
      ? {
          apkAsset: {
            name: apkFallback.name,
            url: apkFallback.browser_download_url,
            ...(findSha(apkFallback.name) ? { sha256Url: findSha(apkFallback.name) } : {}),
            ...(typeof apkFallback.size === 'number' ? { size: apkFallback.size } : {}),
          },
        }
      : {}),
  };
}

/** Detect the packaged server install directory and whether it can safely self-update. */
export function detectServerInstall(explicitDir?: string): { installDir: string; canSelfUpdate: boolean; reason?: string } {
  const dir = explicitDir
    ? path.resolve(explicitDir)
    : process.env.RP_SERVER_INSTALL_DIR
      ? path.resolve(process.env.RP_SERVER_INSTALL_DIR)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  // Never self-overwrite a git working tree (dev checkout).
  const isGitCheckout =
    fs.existsSync(path.join(dir, '.git')) ||
    fs.existsSync(path.join(dir, '..', '..', '.git')) ||
    fs.existsSync(path.join(dir, '..', '.git'));
  if (isGitCheckout) {
    return { installDir: dir, canSelfUpdate: false, reason: 'Running from a git development checkout; server self-update is disabled.' };
  }
  if (!fs.existsSync(path.join(dir, 'dist', 'cli.js'))) {
    return { installDir: dir, canSelfUpdate: false, reason: `Server install directory (${dir}) does not contain dist/cli.js.` };
  }
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    return { installDir: dir, canSelfUpdate: false, reason: `Server install directory (${dir}) is not writable.` };
  }
  return { installDir: dir, canSelfUpdate: true };
}

/** Read the installed server version from `<installDir>/package.json`, falling back to `fallback`. */
export function readServerPackageVersion(installDir?: string, fallback = '0.1.0'): string {
  const dir = installDir
    ? path.resolve(installDir)
    : process.env.RP_SERVER_INSTALL_DIR
      ? path.resolve(process.env.RP_SERVER_INSTALL_DIR)
      : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pkg = readJsonFile<{ version?: string }>(path.join(dir, 'package.json'));
  return typeof pkg?.version === 'string' && pkg.version.trim().length > 0 ? pkg.version.trim() : fallback;
}

export class ServerUpdateManager {
  private readonly updatesDir: string;
  private readonly stateFile: string;
  private readonly installDir: string;
  private readonly canSelfUpdateFlag: boolean;
  private readonly selfUpdateReason: string | undefined;
  private readonly repo: { owner: string; repo: string };
  private readonly arch: string;
  private readonly platform: string;
  private readonly now: () => Date;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger;

  private state: ServerUpdateState = 'idle';
  private latest: ParsedRelease | undefined;
  private approvedVersion: string | undefined;
  private lastAppliedAt: string | undefined;
  private checkedAt: string | undefined;
  private error: string | undefined;

  private checkTimer: ReturnType<typeof setTimeout> | undefined;
  private windowTimer: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private stopped = false;
  private inflightCheck: Promise<ServerUpdateStatus> | undefined;
  private inflightApply: Promise<ServerUpdateStatus> | undefined;

  constructor(private readonly opts: ServerUpdateManagerOptions) {
    this.updatesDir = path.join(opts.dataDir, 'updates');
    this.stateFile = path.join(this.updatesDir, 'state.json');
    const detected = detectServerInstall(opts.installDir);
    this.installDir = detected.installDir;
    this.canSelfUpdateFlag = opts.canSelfUpdate ?? detected.canSelfUpdate;
    this.selfUpdateReason = opts.canSelfUpdate === true ? undefined : detected.reason;
    this.repo = opts.repo ?? UPDATE_REPO;
    this.arch = opts.arch ?? process.arch;
    this.platform = opts.platform ?? process.platform;
    this.now = opts.now ?? (() => new Date());
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.logger = opts.logger ?? console;

    const persisted = readJsonFile<PersistedUpdateState>(this.stateFile);
    if (persisted) {
      this.approvedVersion = persisted.approvedVersion;
      this.lastAppliedAt = persisted.lastAppliedAt;
      this.latest = persisted.lastRelease;
    }
  }

  /** Start background release polling and maintenance-window scheduling. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.armCheckTimer(this.opts.initialDelayMs ?? INITIAL_CHECK_DELAY_MS);
    this.windowTimer = setInterval(() => {
      void this.tickMaintenanceWindow().catch((err) => this.logger.warn('[updates] window tick failed:', err));
    }, WINDOW_POLL_INTERVAL_MS);
    this.windowTimer.unref?.();
  }

  /** Re-evaluate schedule timers after settings or policy change. */
  refreshSchedule(): void {
    if (!this.started || this.stopped) return;
    this.armCheckTimer(2_000);
    void this.tickMaintenanceWindow().catch(() => undefined);
    void this.emitStatus();
  }

  stop(): void {
    this.stopped = true;
    if (this.checkTimer) {
      clearTimeout(this.checkTimer);
      this.checkTimer = undefined;
    }
    if (this.windowTimer) {
      clearInterval(this.windowTimer);
      this.windowTimer = undefined;
    }
  }

  private armCheckTimer(delayMs: number): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      void this.scheduledCheck();
    }, Math.max(100, delayMs));
    this.checkTimer.unref?.();
  }

  private async effectiveConfig(): Promise<{
    disabledByPolicy: boolean;
    automatic: boolean;
    checkIntervalMs: number;
    applyMode: UpdateApplyMode;
    windowStart: string;
    windowEnd: string;
    updateServer: boolean;
    updateClients: boolean;
    forceRestart: boolean;
    restartCountdownSeconds: number;
  }> {
    const s = await this.opts.settings();
    const pol = this.opts.policy()?.settings?.updates;
    const disabledByPolicy = pol?.enabled === false;
    const u = s.updates;
    const hours = typeof u.checkIntervalHours === 'number' && u.checkIntervalHours >= 1 ? u.checkIntervalHours : 6;
    const applyMode: UpdateApplyMode =
      u.applyMode === 'window' || u.applyMode === 'manual' || u.applyMode === 'immediate' ? u.applyMode : 'immediate';
    return {
      disabledByPolicy,
      automatic: !disabledByPolicy && u.automatic !== false,
      checkIntervalMs: Math.max(MIN_CHECK_INTERVAL_MS, Math.round(hours * 3_600_000)),
      applyMode,
      windowStart: parseHhMm(u.windowStart) !== null ? u.windowStart! : '03:00',
      windowEnd: parseHhMm(u.windowEnd) !== null ? u.windowEnd! : '05:00',
      updateServer: u.updateServer !== false,
      updateClients: u.updateClients !== false,
      forceRestart: u.forceRestart === true,
      restartCountdownSeconds: clampRestartCountdown(u.restartCountdownSeconds),
    };
  }

  private async scheduledCheck(): Promise<void> {
    if (this.stopped) return;
    const cfg = await this.effectiveConfig();
    if (!cfg.automatic) {
      this.armCheckTimer(cfg.checkIntervalMs);
      return;
    }
    try {
      await this.check({ autoTrigger: true });
    } catch (err) {
      this.logger.warn('[updates] scheduled release check failed:', (err as Error).message);
    } finally {
      if (!this.stopped) this.armCheckTimer(cfg.checkIntervalMs);
    }
  }

  private async tickMaintenanceWindow(): Promise<void> {
    if (this.stopped || this.state !== 'pending' || !this.latest) return;
    const cfg = await this.effectiveConfig();
    if (cfg.disabledByPolicy || !cfg.automatic || cfg.applyMode !== 'window') return;
    if (isWithinMaintenanceWindow(this.now(), cfg.windowStart, cfg.windowEnd)) {
      this.logger.info(`[updates] maintenance window (${cfg.windowStart}–${cfg.windowEnd}) open; applying ${this.latest.version}`);
      await this.apply({ auto: true });
    }
  }

  private persist(): void {
    writeJsonFile(this.stateFile, {
      ...(this.approvedVersion ? { approvedVersion: this.approvedVersion } : {}),
      ...(this.lastAppliedAt ? { lastAppliedAt: this.lastAppliedAt } : {}),
      ...(this.latest ? { lastRelease: this.latest } : {}),
    } satisfies PersistedUpdateState);
  }

  /** Build the current `ServerUpdateStatus` snapshot. */
  async status(): Promise<ServerUpdateStatus> {
    const cfg = await this.effectiveConfig();
    const state: ServerUpdateState = cfg.disabledByPolicy ? 'disabled' : this.state;
    return {
      state,
      currentVersion: this.opts.currentVersion,
      ...(this.latest ? { latestVersion: this.latest.version, releaseUrl: this.latest.releaseUrl } : {}),
      ...(this.latest?.releaseNotes ? { releaseNotes: this.latest.releaseNotes } : {}),
      ...(this.latest?.releaseDate ? { releaseDate: this.latest.releaseDate } : {}),
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      applyMode: cfg.applyMode,
      windowStart: cfg.windowStart,
      windowEnd: cfg.windowEnd,
      updateServer: cfg.updateServer,
      updateClients: cfg.updateClients,
      canSelfUpdate: this.canSelfUpdateFlag,
      ...(this.approvedVersion ? { approvedVersion: this.approvedVersion } : {}),
      ...(this.lastAppliedAt ? { lastAppliedAt: this.lastAppliedAt } : {}),
      ...(this.latest?.serverAsset ? { serverAsset: this.latest.serverAsset } : {}),
      ...(this.latest?.apkAsset ? { apkAsset: this.latest.apkAsset } : {}),
      clients: this.opts.clients(),
      ...(this.error ? { error: this.error } : {}),
      ...(cfg.disabledByPolicy
        ? { reason: 'Updates are disabled by server policy.' }
        : this.selfUpdateReason
          ? { reason: this.selfUpdateReason }
          : {}),
    };
  }

  private async emitStatus(): Promise<ServerUpdateStatus> {
    const snap = await this.status();
    this.opts.broadcastEvent('updates:status', snap);
    return snap;
  }

  private hasNewerVersion(release: ParsedRelease): boolean {
    if (compareVersions(release.version, this.opts.currentVersion) > 0) return true;
    // Also consider pending if any connected client is running an older version than the release.
    for (const c of this.opts.clients()) {
      if (c.appVersion && compareVersions(release.version, c.appVersion) > 0) return true;
    }
    return false;
  }

  /** Check GitHub Releases for a newer version. */
  async check(options: { autoTrigger?: boolean } = {}): Promise<ServerUpdateStatus> {
    const cfg = await this.effectiveConfig();
    if (cfg.disabledByPolicy) throw new RpError('PERMISSION_DENIED', 'Updates are disabled by server policy');
    if (this.inflightCheck) return this.inflightCheck;

    this.inflightCheck = (async () => {
      this.state = 'checking';
      this.error = undefined;
      await this.emitStatus();

      try {
        const url = `https://api.github.com/repos/${this.repo.owner}/${this.repo.repo}/releases/latest`;
        const resp = await this.fetchImpl(url, {
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `rpchat-server/${this.opts.currentVersion}`,
          },
        });
        if (!resp.ok) {
          throw new Error(`GitHub Releases API returned HTTP ${resp.status}`);
        }
        const raw = (await resp.json()) as GitHubRelease;
        const parsed = parseGitHubRelease(raw, this.platform, this.arch);
        if (!parsed) throw new Error('Latest GitHub release is missing tag_name');

        this.latest = parsed;
        this.checkedAt = this.now().toISOString();
        this.persist();

        const needsUpdate = this.hasNewerVersion(parsed);
        if (!needsUpdate) {
          this.state = 'up-to-date';
          return await this.emitStatus();
        }

        this.state = 'pending';
        await this.emitStatus();

        const shouldAutoApply =
          options.autoTrigger === true &&
          cfg.automatic &&
          (cfg.applyMode === 'immediate' ||
            (cfg.applyMode === 'window' && isWithinMaintenanceWindow(this.now(), cfg.windowStart, cfg.windowEnd)));

        if (shouldAutoApply) {
          return await this.apply({ auto: true });
        }
        return await this.status();
      } catch (err) {
        this.checkedAt = this.now().toISOString();
        this.state = 'error';
        this.error = (err as Error).message || 'Update check failed';
        return await this.emitStatus();
      }
    })().finally(() => {
      this.inflightCheck = undefined;
    });

    return this.inflightCheck;
  }

  /** Build the `updates:apply` directive broadcast to desktop and phone clients. */
  private buildApplyDirective(release: ParsedRelease, cfg: { forceRestart: boolean; restartCountdownSeconds: number }): UpdateApplyDirective {
    return {
      version: release.version,
      releaseUrl: release.releaseUrl,
      ...(release.releaseNotes ? { releaseNotes: release.releaseNotes } : {}),
      ...(release.releaseDate ? { releaseDate: release.releaseDate } : {}),
      forceRestart: cfg.forceRestart,
      restartCountdownSeconds: cfg.restartCountdownSeconds,
      ...(release.apkAsset ? { apkUrl: release.apkAsset.url } : {}),
      ...(release.apkAsset?.sha256Url ? { apkSha256Url: release.apkAsset.sha256Url } : {}),
      ...(release.apkAsset?.size !== undefined ? { apkSize: release.apkAsset.size } : {}),
      issuedAt: this.now().toISOString(),
    };
  }

  /** Called when a client finishes connecting: send pending approved update if it is behind. */
  async notifyClientIfOutdated(clientId: string, clientAppVersion?: string): Promise<void> {
    if (!this.approvedVersion || !this.latest || !this.opts.sendEventToClient) return;
    if (this.latest.version !== this.approvedVersion) return;
    const cfg = await this.effectiveConfig();
    if (cfg.disabledByPolicy || !cfg.updateClients) return;
    if (clientAppVersion && compareVersions(this.approvedVersion, clientAppVersion) <= 0) return;

    const directive = this.buildApplyDirective(this.latest, cfg);
    this.opts.sendEventToClient(clientId, 'updates:apply', directive);
  }

  /**
   * Approve and apply updates across connected clients and/or the server itself.
   * Clients are notified first so they receive the directive before the server restarts.
   */
  async apply(options: { server?: boolean; clients?: boolean; auto?: boolean } = {}): Promise<ServerUpdateStatus> {
    const cfg = await this.effectiveConfig();
    if (cfg.disabledByPolicy) throw new RpError('PERMISSION_DENIED', 'Updates are disabled by server policy');
    if (this.inflightApply) return this.inflightApply;

    this.inflightApply = (async () => {
      if (!this.latest) {
        await this.check({ autoTrigger: false });
      }
      const release = this.latest;
      if (!release) {
        throw new RpError('NOT_FOUND', 'No release information available; check for updates first.');
      }

      const wantClients = options.clients ?? cfg.updateClients;
      const wantServer = options.server ?? cfg.updateServer;

      this.state = 'applying';
      this.error = undefined;
      this.approvedVersion = release.version;
      this.lastAppliedAt = this.now().toISOString();
      this.persist();
      await this.emitStatus();

      // 1. Trigger connected desktop & phone clients first (before server restarts).
      if (wantClients) {
        const directive = this.buildApplyDirective(release, cfg);
        this.logger.info(`[updates] dispatching updates:apply for v${release.version} to connected clients`);
        this.opts.broadcastEvent('updates:apply', directive);
      }

      // 2. Self-update the server if it is behind and self-update is enabled & supported.
      const serverBehind = compareVersions(release.version, this.opts.currentVersion) > 0;
      if (wantServer && serverBehind) {
        const hold = this.opts.holdRestart?.();
        if (hold) {
          this.logger.info(`[updates] server self-update to v${release.version} waits: ${hold}`);
          this.state = 'pending';
          return await this.emitStatus();
        }
        if (!this.canSelfUpdateFlag) {
          this.logger.info(`[updates] skipping server self-update (${this.selfUpdateReason ?? 'unsupported'})`);
          this.state = 'pending';
          return await this.emitStatus();
        }
        if (!release.serverAsset) {
          this.state = 'error';
          this.error = `Release v${release.version} has no server tarball asset (rpchat-server-*-${this.platform}-${this.arch}.tar.gz)`;
          return await this.emitStatus();
        }
        try {
          await this.performSelfUpdate(release, release.serverAsset);
          this.state = 'restarting';
          const finalSnap = await this.emitStatus();
          // Give clients a brief moment to receive the final status + updates:apply frames before exit.
          if (this.opts.onRestart) {
            await this.opts.onRestart(release.version);
          }
          return finalSnap;
        } catch (err) {
          this.state = 'error';
          this.error = `Server self-update failed: ${(err as Error).message}`;
          this.logger.error(`[updates] ${this.error}`);
          return await this.emitStatus();
        }
      }

      this.state = serverBehind ? 'pending' : 'up-to-date';
      return await this.emitStatus();
    })().finally(() => {
      this.inflightApply = undefined;
    });

    return this.inflightApply;
  }

  /** Download tarball, verify SHA-256, extract, and atomically swap into `this.installDir`. */
  async performSelfUpdate(release: ParsedRelease, asset: ReleaseAssetInfo): Promise<void> {
    // Stage inside `this.installDir` so final `fs.renameSync` swaps stay on the same filesystem (no EXDEV).
    const stagingDir = path.join(this.installDir, `.update-staging-${release.version}-${Date.now()}`);
    const archivePath = path.join(stagingDir, asset.name);
    const extractDir = path.join(stagingDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });

    try {
      this.logger.info(`[updates] downloading ${asset.name} from ${asset.url}`);
      const resp = await this.fetchImpl(asset.url, {
        headers: { 'User-Agent': `rpchat-server/${this.opts.currentVersion}` },
      });
      if (!resp.ok) throw new Error(`Failed to download ${asset.name}: HTTP ${resp.status}`);
      const bytes = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(archivePath, bytes, { mode: 0o600 });

      // Verify SHA-256 whenever a checksum asset is attached (required for release tarballs).
      if (asset.sha256Url) {
        const shaResp = await this.fetchImpl(asset.sha256Url, {
          headers: { 'User-Agent': `rpchat-server/${this.opts.currentVersion}` },
        });
        if (!shaResp.ok) throw new Error(`Failed to download checksum ${asset.sha256Url}: HTTP ${shaResp.status}`);
        const expected = parseSha256Text(await shaResp.text());
        if (!expected) throw new Error('Checksum file did not contain a valid SHA-256 digest');
        const actual = createHash('sha256').update(bytes).digest('hex');
        if (actual !== expected) {
          throw new Error(`SHA-256 mismatch for ${asset.name} (expected ${expected}, got ${actual})`);
        }
        this.logger.info(`[updates] verified SHA-256 for ${asset.name}`);
      }

      await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);

      // Locate payload root (either directly in extractDir or inside a single top-level directory).
      let payloadRoot = extractDir;
      if (!fs.existsSync(path.join(payloadRoot, 'dist', 'cli.js'))) {
        const entries = fs.readdirSync(extractDir, { withFileTypes: true }).filter((e) => e.isDirectory());
        if (entries.length === 1 && fs.existsSync(path.join(extractDir, entries[0]!.name, 'dist', 'cli.js'))) {
          payloadRoot = path.join(extractDir, entries[0]!.name);
        } else {
          throw new Error('Extracted server tarball does not contain dist/cli.js');
        }
      }

      const swapEntries = ['dist', 'node_modules', 'package.json', 'bin'].filter((name) =>
        fs.existsSync(path.join(payloadRoot, name)),
      );
      if (!swapEntries.includes('dist')) {
        throw new Error('Extracted server tarball is missing dist/');
      }

      const backupSuffix = `.prev-${Date.now()}`;
      const swapped: Array<{ name: string; hadPrev: boolean }> = [];
      try {
        for (const name of swapEntries) {
          const dest = path.join(this.installDir, name);
          const backup = `${dest}${backupSuffix}`;
          const src = path.join(payloadRoot, name);
          const hadPrev = fs.existsSync(dest);
          if (hadPrev) fs.renameSync(dest, backup);
          fs.renameSync(src, dest);
          swapped.push({ name, hadPrev });
        }
      } catch (swapErr) {
        // Roll back every swapped entry so the install stays consistent.
        for (const item of swapped.reverse()) {
          const dest = path.join(this.installDir, item.name);
          const backup = `${dest}${backupSuffix}`;
          try {
            fs.rmSync(dest, { recursive: true, force: true });
            if (item.hadPrev && fs.existsSync(backup)) fs.renameSync(backup, dest);
          } catch {
            /* best effort rollback */
          }
        }
        throw swapErr;
      }

      // Clean up backups after every entry swapped cleanly.
      for (const item of swapped) {
        if (item.hadPrev) {
          try {
            fs.rmSync(`${path.join(this.installDir, item.name)}${backupSuffix}`, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
        }
      }
      this.logger.info(`[updates] swapped server install at ${this.installDir} to v${release.version}`);
    } finally {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
}
