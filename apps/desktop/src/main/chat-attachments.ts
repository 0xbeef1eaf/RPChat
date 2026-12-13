/**
 * Files kept with a chat message (`ChatMessage.attachments`: pictures, sounds, clips from
 * `sdk.chat.say` / `sdk.messaging` attach) as the chat view shows them. Each lives on the server and
 * is named by its blob id (`home:<ref, URI-encoded>/<path>` or `pack:<packId>/<path>`); the desktop
 * fetches it into its local cache and serves it over `rp-asset://`, with Range support, so a
 * `<video>` plays it inline.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeRelativePath } from '@rp/pack';
import { assetUrl } from '@rp/shared';

const PACK_ID = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;

export interface AttachmentUrlDeps {
  /** The local cache directory of a character's home. */
  homeDir(ref: string): string;
  /** Register that home with the asset protocol; answers the `rp-asset://` host serving it. */
  homeHost(ref: string): string;
  /** Fetch a home file from the server into `root`; its local path, or undefined. */
  fetchHome(ref: string, rel: string, root: string): Promise<string | undefined>;
  /** Make sure a server pack's file is cached for the asset protocol. */
  ensurePack(packId: string, rel: string): Promise<string | undefined>;
}

/** Split a blob id into where its file lives; undefined for anything that is not a message file. */
export function parseAttachmentBlob(blob: string): { source: 'home'; ref: string; rel: string } | { source: 'pack'; packId: string; rel: string } | undefined {
  const home = blob.startsWith('home:');
  if (!home && !blob.startsWith('pack:')) return undefined;
  const rest = blob.slice(5);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const rel = normalizeRelativePath(rest.slice(slash + 1));
  if (!rel.ok) return undefined;
  if (home) {
    let ref: string;
    try {
      ref = decodeURIComponent(rest.slice(0, slash));
    } catch {
      return undefined;
    }
    return /^[^/]+\/[^/]+$/.test(ref) ? { source: 'home', ref, rel: rel.path } : undefined;
  }
  const packId = rest.slice(0, slash);
  return PACK_ID.test(packId) ? { source: 'pack', packId, rel: rel.path } : undefined;
}

/** The `rp-asset://` URL a message file plays from, fetched first when it is not cached; null when it cannot be had. */
export async function attachmentUrl(blob: string, deps: AttachmentUrlDeps): Promise<string | null> {
  const where = parseAttachmentBlob(blob);
  if (!where) return null;
  if (where.source === 'pack') {
    await deps.ensurePack(where.packId, where.rel).catch(() => undefined);
    return assetUrl(where.packId, where.rel);
  }
  const root = deps.homeDir(where.ref);
  const local = path.join(root, ...where.rel.split('/'));
  if (!fs.existsSync(local)) {
    const got = await deps.fetchHome(where.ref, where.rel, root).catch(() => undefined);
    if (!got) return null;
  }
  return assetUrl(deps.homeHost(where.ref), where.rel);
}
