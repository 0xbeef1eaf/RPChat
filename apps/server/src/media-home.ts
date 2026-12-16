/**
 * A remote media item with a local file (a Stash scene) as a file of a character's home, for the
 * places that only know pack and home files: widget pages (`sdk.widgets.assetUrl`, which the phone
 * resolves itself) and the desktop's `sdk.media`, which fetches home files from the server.
 *
 * The file is reflinked into `<home>/media-sources/<digest>.<ext>`: on a filesystem that shares
 * extents (bcachefs, btrfs, XFS) that costs no space and no time. Elsewhere a file up to
 * COPY_MAX_BYTES is copied; a bigger one is refused. Only the newest KEEP files are kept.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RpError } from '@rp/shared';

export const MEDIA_HOME_DIR = 'media-sources';
const COPY_MAX_BYTES = 256 * 1024 * 1024;
const KEEP = 200;

/** The home-relative path of `file` (the remote item at `assetPath`), linked in if it is not there yet. */
export async function remoteFileToHome(assetPath: string, file: string, homeDir: string): Promise<string> {
  const ext = path.extname(file).toLowerCase();
  const rel = `${MEDIA_HOME_DIR}/${createHash('sha256').update(assetPath).digest('hex').slice(0, 24)}${ext}`;
  const target = path.join(homeDir, rel);
  const src = await fs.promises.stat(file).catch(() => undefined);
  if (!src?.isFile()) throw new RpError('NOT_FOUND', 'the media file is not there any more');
  const have = await fs.promises.stat(target).catch(() => undefined);
  if (have?.size === src.size) {
    const now = new Date();
    await fs.promises.utimes(target, now, now).catch(() => undefined);
    return rel;
  }
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await fs.promises.copyFile(file, tmp, fs.constants.COPYFILE_FICLONE_FORCE);
  } catch {
    if (src.size > COPY_MAX_BYTES) throw new RpError('CAPABILITY_FAILED', 'this file is too big to copy, and its filesystem cannot share it (reflink)');
    await fs.promises.copyFile(file, tmp);
  }
  await fs.promises.rename(tmp, target);
  await prune(path.dirname(target));
  return rel;
}

async function prune(dir: string): Promise<void> {
  const names = await fs.promises.readdir(dir).catch(() => [] as string[]);
  if (names.length <= KEEP) return;
  const stats = await Promise.all(names.filter((n) => !n.endsWith('.tmp')).map(async (n) => ({ n, t: (await fs.promises.stat(path.join(dir, n)).catch(() => undefined))?.mtimeMs ?? 0 })));
  stats.sort((a, b) => b.t - a.t);
  for (const { n } of stats.slice(KEEP)) await fs.promises.rm(path.join(dir, n), { force: true }).catch(() => undefined);
}
