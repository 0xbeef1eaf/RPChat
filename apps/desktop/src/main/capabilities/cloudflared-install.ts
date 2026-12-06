/**
 * Getting `cloudflared` for the companion's Cloudflare tunnels and the web callbacks' quick tunnel.
 *
 * Settings → Companion → "Install cloudflared" downloads one pinned upstream release into
 * `<userData>/bin/cloudflared` (mode 0755). Unlike the speech engine, cloudflare publishes sha256
 * checksums with each release, so the hash is pinned here and checked before the file is kept.
 * The app's own copy is preferred over one on PATH, so both features run the same binary.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CloudflaredInfo } from '@rp/shared';
import { RpError } from '@rp/shared';
import { downloadArchive } from './archive-install.js';
import { hasExecutable, spawnCapture } from '../commands.js';

/** Pinned release (published 2026-11-17). Bumping it means re-pinning every hash below. */
export const CLOUDFLARED_VERSION = '2026.11.1';

const RELEASE_BASE = 'https://github.com/cloudflare/cloudflared/releases/download';

/** Release assets that are a bare binary, with the size and sha256 the release publishes. */
const ASSETS: Record<string, { file: string; bytes: number; sha256: string }> = {
  'linux-x64': { file: 'cloudflared-linux-amd64', bytes: 40_346_301, sha256: '97bb3b02d23a5980fc9c15a1a270e692da1923f103f920d5b16d4931d5ab55e7' },
  'linux-arm64': { file: 'cloudflared-linux-arm64', bytes: 37_818_397, sha256: 'b155cec3e48e489cfb8e5c602769fb8c771083018d8881d68b4d18a791567c5a' },
  'win32-x64': { file: 'cloudflared-windows-amd64.exe', bytes: 55_483_112, sha256: '341deda3db5ec498a0482254d6c38c0b7cf01a30c37bb5dd95d2216d08955e35' },
};

export interface CloudflaredAsset {
  file: string;
  bytes: number;
  sha256: string;
  url: string;
}

/** The pinned asset for a platform/architecture, or undefined (macOS ships a .tgz: use Homebrew). */
export function cloudflaredAssetFor(platform: NodeJS.Platform, arch: string): CloudflaredAsset | undefined {
  const a = ASSETS[`${platform}-${arch}`];
  return a ? { ...a, url: `${RELEASE_BASE}/${CLOUDFLARED_VERSION}/${a.file}` } : undefined;
}

export function cloudflaredBinaryName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

/** Pure: the version in `cloudflared --version` output ("cloudflared version 2026.11.1 (built …)"). */
export function parseCloudflaredVersion(text: string): string | null {
  return /cloudflared version (\S+)/i.exec(text)?.[1] ?? null;
}

export interface CloudflaredInstallerDeps {
  /** `<userData>/bin`. */
  dir: string;
  logger: Pick<Console, 'warn' | 'info'>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  /** `cloudflared --version` output for a binary (tests fake it). */
  versionOf?: (file: string) => Promise<string>;
  /** Tests: the asset to fetch instead of the pinned one. */
  asset?: CloudflaredAsset;
  /** Whether `name` is an executable on PATH (or an absolute executable). */
  hasExecutable?: (name: string, env: NodeJS.ProcessEnv) => boolean;
}

export class CloudflaredInstaller {
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private install: CloudflaredInfo['install'];
  private job: Promise<string> | undefined;
  private versions = new Map<string, string | null>();

  constructor(private readonly deps: CloudflaredInstallerDeps) {
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.install = { state: (deps.asset ?? cloudflaredAssetFor(this.platform, this.arch)) ? 'idle' : 'unsupported' };
  }

  /** Where the app's own copy lives. */
  managedPath(): string {
    return path.join(this.deps.dir, cloudflaredBinaryName(this.platform));
  }

  private isExec(name: string): boolean {
    return (this.deps.hasExecutable ?? hasExecutable)(name, this.deps.env ?? process.env);
  }

  /** The binary to run: the app's own copy first, then `cloudflared` on PATH; undefined without either. */
  command(): string | undefined {
    const managed = this.managedPath();
    if (this.isExec(managed)) return managed;
    return this.isExec('cloudflared') ? 'cloudflared' : undefined;
  }

  available(): boolean {
    return this.command() !== undefined;
  }

  async info(): Promise<CloudflaredInfo> {
    const cmd = this.command();
    const source: CloudflaredInfo['source'] = !cmd ? 'none' : cmd === this.managedPath() ? 'managed' : 'path';
    return { source, path: cmd ?? null, version: cmd ? await this.version(cmd) : null, pinned: CLOUDFLARED_VERSION, install: { ...this.install } };
  }

  private async version(cmd: string): Promise<string | null> {
    if (this.versions.has(cmd)) return this.versions.get(cmd)!;
    const run = this.deps.versionOf ?? ((file: string) => spawnCapture(file, ['--version'], { timeoutMs: 5000 }).then((r) => r.stdout + r.stderr));
    const v = await run(cmd).then(parseCloudflaredVersion, () => null);
    this.versions.set(cmd, v);
    return v;
  }

  /** Download, check and keep the pinned release. Single-flight; throws with the reason. */
  ensure(): Promise<string> {
    this.job ??= this.run().finally(() => {
      this.job = undefined;
    });
    return this.job;
  }

  private async run(): Promise<string> {
    const asset = this.deps.asset ?? cloudflaredAssetFor(this.platform, this.arch);
    if (!asset) {
      this.install = { state: 'unsupported' };
      throw new RpError('CAPABILITY_FAILED', `No cloudflared download for ${this.platform}-${this.arch}: install it with your package manager`);
    }
    const target = this.managedPath();
    const staging = `${target}.download`;
    try {
      this.deps.logger.info(`[cloudflared] fetching ${asset.file} ${CLOUDFLARED_VERSION}`);
      await downloadArchive(asset, staging, {
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        onProgress: (received, total) => {
          this.install = { state: 'downloading', received, total };
        },
      });
      const hash = createHash('sha256').update(await fs.promises.readFile(staging)).digest('hex');
      if (hash !== asset.sha256) throw new RpError('CAPABILITY_FAILED', `${asset.file} has sha256 ${hash}, expected ${asset.sha256}: not kept`);
      if (this.platform !== 'win32') await fs.promises.chmod(staging, 0o755);
      await fs.promises.rename(staging, target);
      this.versions.delete(target);
      this.install = { state: 'ready' };
      this.deps.logger.info(`[cloudflared] ${CLOUDFLARED_VERSION} ready at ${target}`);
      return target;
    } catch (err) {
      await fs.promises.rm(staging, { force: true }).catch(() => undefined);
      const message = (err as Error).message;
      this.install = { state: 'failed', error: message };
      this.deps.logger.warn(`[cloudflared] could not install ${CLOUDFLARED_VERSION}: ${message}`);
      throw err instanceof RpError ? err : new RpError('CAPABILITY_FAILED', `Installing cloudflared failed: ${message}`);
    }
  }
}
