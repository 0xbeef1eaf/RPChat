/** `sdk.files`: a per-character home directory under userData, with the same path guard as pack assets. */
import { randomBytes } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterRef, Json, WidgetVariantSource } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import { normalizeRelativePath, resolveAssetPath } from '@rp/pack';

export const FILES_MAX_BYTES = 5 * 1024 * 1024;
export const FILES_MAX_COUNT = 200;
export const FILES_READ_DEFAULT = 64 * 1024;

export function characterHomeDir(userData: string, ref: string): string {
  return path.join(userData, 'characters', encodeURIComponent(ref), 'home');
}

/** Host prefix of the `rp-asset://` root a character home is served under (`home-<12 hex>`). */
export const HOME_ASSET_HOST_PREFIX = 'home-';
/** Host prefix of the `rp-asset://` root widget variants of one home or pack are served under (`wvar-<12 hex>`). */
export const VARIANT_ASSET_HOST_PREFIX = 'wvar-';
/** The file (beside the homes) that keeps which host is whose. */
export const ASSET_HOSTS_FILENAME = 'asset-hosts.json';

interface HostsFile {
  homes: Record<string, string>;
  variants: Record<string, WidgetVariantSource>;
}

function isVariantSource(v: unknown): v is WidgetVariantSource {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (o.source === 'home' && typeof o.ref === 'string') || (o.source === 'pack' && typeof o.packId === 'string');
}

/**
 * Character home directories served over `rp-asset://home-<key>/…`, so `sdk.media` can show a
 * webcam capture, the chat a picture kept with a message, and a widget page anything in the home
 * the way it shows a pack asset. Each home gets a random host the first time a call names a file in
 * it, and keeps it: the hosts are kept in `asset-hosts.json`, so a URL a widget page holds still
 * loads after a restart, and a page cannot reach another character's home by working out its host.
 *
 * `variantHost` does the same for the blurred / downsized copies of one home's (or one pack's)
 * pictures that widget pages load (`rp-asset://wvar-<key>/<b…-s…>/<path>.jpg`), fetched from the
 * server into `_variants/<host>` when first asked for.
 */
export class HomeAssetRoots {
  private loaded: HostsFile | undefined;

  constructor(
    private readonly userData: string,
    private readonly opts: { persist?: boolean } = {},
  ) {}

  dirFor(ref: CharacterRef): string {
    return characterHomeDir(this.userData, ref);
  }

  /** Register `ref`'s home and return the asset-protocol host that serves it. */
  host(ref: CharacterRef): string {
    const hosts = this.hosts();
    const known = Object.keys(hosts.homes).find((h) => hosts.homes[h] === ref);
    if (known) return known;
    return this.add(HOME_ASSET_HOST_PREFIX, (host) => (hosts.homes[host] = ref));
  }

  /** The host serving widget variants of a home's or a pack's files. */
  variantHost(src: WidgetVariantSource): string {
    const hosts = this.hosts();
    const same = (v: WidgetVariantSource): boolean => (v.source === 'home' ? src.source === 'home' && v.ref === src.ref : src.source === 'pack' && v.packId === src.packId);
    const known = Object.keys(hosts.variants).find((h) => same(hosts.variants[h]!));
    if (known) return known;
    return this.add(VARIANT_ASSET_HOST_PREFIX, (host) => (hosts.variants[host] = src));
  }

  /** Root directory behind an `rp-asset://` host, or undefined when it is not a registered home or variant root. */
  rootFor(host: string): string | undefined {
    const hosts = this.hosts();
    const ref = hosts.homes[host];
    if (ref !== undefined) return this.dirFor(ref);
    return hosts.variants[host] ? path.join(this.userData, '_variants', host) : undefined;
  }

  /** The character whose home a host serves. */
  refFor(host: string): CharacterRef | undefined {
    return this.hosts().homes[host];
  }

  /** Whose files a variant host serves. */
  variantSourceFor(host: string): WidgetVariantSource | undefined {
    return this.hosts().variants[host];
  }

  private file(): string {
    return path.join(this.userData, ASSET_HOSTS_FILENAME);
  }

  private hosts(): HostsFile {
    if (this.loaded) return this.loaded;
    const out: HostsFile = { homes: {}, variants: {} };
    if (this.opts.persist !== false) {
      try {
        const raw = JSON.parse(fsSync.readFileSync(this.file(), 'utf8')) as { homes?: unknown; variants?: unknown };
        const homeRe = new RegExp(`^${HOME_ASSET_HOST_PREFIX}[a-f0-9]{12}$`);
        const varRe = new RegExp(`^${VARIANT_ASSET_HOST_PREFIX}[a-f0-9]{12}$`);
        if (raw.homes && typeof raw.homes === 'object') for (const [h, r] of Object.entries(raw.homes)) if (homeRe.test(h) && typeof r === 'string') out.homes[h] = r;
        if (raw.variants && typeof raw.variants === 'object') for (const [h, v] of Object.entries(raw.variants)) if (varRe.test(h) && isVariantSource(v)) out.variants[h] = v;
      } catch {
        /* none yet, or unreadable: start afresh */
      }
    }
    this.loaded = out;
    return out;
  }

  private add(prefix: string, set: (host: string) => void): string {
    const hosts = this.hosts();
    let host: string;
    do host = `${prefix}${randomBytes(6).toString('hex')}`;
    while (hosts.homes[host] !== undefined || hosts.variants[host] !== undefined);
    set(host);
    if (this.opts.persist !== false) {
      try {
        fsSync.mkdirSync(this.userData, { recursive: true });
        const tmp = `${this.file()}.${process.pid}.tmp`;
        fsSync.writeFileSync(tmp, JSON.stringify(hosts), { mode: 0o600 });
        fsSync.renameSync(tmp, this.file());
      } catch {
        /* the host still works until the app quits */
      }
    }
    return host;
  }
}

/** Validate a character-relative path and resolve it inside `home`. Throws PATH_ESCAPE / INVALID_ARGUMENT. */
export function resolveHomePath(home: string, input: unknown): { relative: string; absolute: string } {
  if (typeof input !== 'string' || input.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'path must be a non-empty string');
  const n = normalizeRelativePath(input.trim());
  if (!n.ok) throw new RpError('PATH_ESCAPE', `Unsafe path "${input}": ${n.reason}`, { path: input });
  return { relative: n.path, absolute: resolveAssetPath(home, n.path) };
}

export interface FilesHandlerDeps {
  userData: string;
  openPath?: (absolute: string) => Promise<string>;
}

export class FilesHandler implements CapabilityHandler {
  readonly moduleId = 'files';

  constructor(private readonly deps: FilesHandlerDeps) {}

  homeFor(context: ActionContext): string {
    return characterHomeDir(this.deps.userData, characterRef(context.packId, context.characterId));
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const home = this.homeFor(context);
    switch (method) {
      case 'homePath':
        return home;
      case 'write':
        await this.write(home, args[0], args[1], false);
        return;
      case 'append':
        await this.write(home, args[0], args[1], true);
        return;
      case 'read':
        return this.read(home, args[0], args[1]);
      case 'list':
        return (await this.list(home, args[0])) as unknown as Json;
      case 'delete': {
        const { absolute } = resolveHomePath(home, args[0]);
        try {
          await fs.rm(absolute, { force: false });
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw new RpError('CAPABILITY_FAILED', `Cannot delete: ${(err as Error).message}`);
        }
      }
      case 'open': {
        const { absolute } = resolveHomePath(home, args[0]);
        await fs.access(absolute).catch(() => {
          throw new RpError('NOT_FOUND', `${String(args[0])} does not exist`);
        });
        const error = await (this.deps.openPath ?? (async () => 'no application opener is available in this build'))(absolute);
        if (error) throw new RpError('CAPABILITY_FAILED', `Cannot open ${String(args[0])} with the user's default application: ${error}`, { path: absolute });
        return;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.files.${method}`);
    }
  }

  private async write(home: string, pathArg: unknown, textArg: unknown, append: boolean): Promise<void> {
    if (typeof textArg !== 'string') throw new RpError('INVALID_ARGUMENT', 'text must be a string');
    const { absolute } = resolveHomePath(home, pathArg);
    const incoming = Buffer.byteLength(textArg, 'utf8');
    let existing = 0;
    let isNew = true;
    try {
      const st = await fs.stat(absolute);
      if (!st.isFile()) throw new RpError('INVALID_ARGUMENT', 'path is a directory');
      existing = st.size;
      isNew = false;
    } catch (err) {
      if (err instanceof RpError) throw err;
    }
    const total = append ? existing + incoming : incoming;
    if (total > FILES_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `File would exceed ${FILES_MAX_BYTES} bytes`);
    if (isNew && (await this.count(home)) >= FILES_MAX_COUNT) throw new RpError('INVALID_ARGUMENT', `At most ${FILES_MAX_COUNT} files per character`);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    if (append) await fs.appendFile(absolute, textArg, 'utf8');
    else await fs.writeFile(absolute, textArg, 'utf8');
  }

  private async read(home: string, pathArg: unknown, maxArg: unknown): Promise<string> {
    const { absolute } = resolveHomePath(home, pathArg);
    const max = typeof maxArg === 'number' && maxArg > 0 ? Math.min(FILES_MAX_BYTES, Math.round(maxArg)) : FILES_READ_DEFAULT;
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(absolute, 'r');
    } catch {
      throw new RpError('NOT_FOUND', `${String(pathArg)} does not exist`);
    }
    try {
      const st = await handle.stat();
      const buf = Buffer.alloc(Math.min(max, st.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async list(home: string, prefixArg: unknown): Promise<Array<{ path: string; bytes: number; modifiedAt: string }>> {
    let prefix = '';
    if (typeof prefixArg === 'string' && prefixArg.trim().length > 0) {
      const n = normalizeRelativePath(prefixArg.trim());
      if (!n.ok) throw new RpError('PATH_ESCAPE', `Unsafe prefix "${prefixArg}": ${n.reason}`);
      prefix = n.path;
    }
    const out: Array<{ path: string; bytes: number; modifiedAt: string }> = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(path.join(dir, e.name), relPath);
        else if (e.isFile()) {
          if (prefix && !relPath.startsWith(prefix)) continue;
          const st = await fs.stat(path.join(dir, e.name));
          out.push({ path: relPath, bytes: st.size, modifiedAt: st.mtime.toISOString() });
        }
      }
    };
    await walk(home, '');
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  private async count(home: string): Promise<number> {
    return (await this.list(home, undefined)).length;
  }
}
