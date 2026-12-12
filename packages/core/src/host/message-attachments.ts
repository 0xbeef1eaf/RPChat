/**
 * Files sent with a message (`sdk.messaging.notify(text, { attach })` / `send`): pictures, sounds
 * and short videos, from the pack or the character home. The dispatcher has already turned each
 * item into a pack path or `home:<path>` of the right kind, the way it does `sdk.media`'s assets
 * (dispatcher.ts); `resolveAttachments` finds the files, checks their size and fails with
 * INVALID_ARGUMENT before anything is sent. The phone shows them in the character's chat
 * (`chatAttachment`).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mimeFor } from '@rp/pack';
import type { ChatAttachment } from '@rp/shared';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';

/** At most this many files go with one message. */
export const MAX_ATTACHMENTS = 4;
/**
 * The largest file of each kind: 10 MB for a picture, 50 MB for a sound or video. The phone takes
 * anything up to its 64 MiB blob limit, so these stay well inside it.
 */
export const ATTACHMENT_MAX_BYTES: Readonly<Record<AttachmentKind, number>> = {
  image: 10 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 50 * 1024 * 1024,
};

export type AttachmentKind = 'image' | 'audio' | 'video';

/** One file to send, found and checked. */
export interface MessageAttachment {
  /** The item as the dispatcher normalised it: a pack path or `home:<path>`. */
  asset: string;
  source: 'pack' | 'home';
  /** Relative to the pack root or the home. */
  path: string;
  /** Absolute. */
  file: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  bytes: number;
}

/** The `attach` option of a messaging call's options, or undefined when there is none. */
export function attachOption(opts: unknown): unknown {
  return opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>)['attach'] : undefined;
}

/** The kind a mime type is sent as, or undefined when it cannot be attached. */
export function attachmentKind(mime: string): AttachmentKind | undefined {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return undefined;
}

/**
 * The files of an `attach` option, checked: at most four, each an existing image, audio or video
 * file within its size cap. `locate` gives the absolute file of a pack path or `home:<path>`
 * (throwing when it leaves its root). Throws INVALID_ARGUMENT naming the first problem.
 */
export async function resolveAttachments(raw: unknown, locate: (asset: string) => string): Promise<MessageAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'attach must be an array of assets (AssetRef or path)');
  if (raw.length > MAX_ATTACHMENTS) throw new RpError('INVALID_ARGUMENT', `attach takes at most ${MAX_ATTACHMENTS} files (got ${raw.length})`, { reason: 'too-many', max: MAX_ATTACHMENTS });
  const out: MessageAttachment[] = [];
  for (const item of raw) {
    const asset = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string' ? assetString(item as { path: string; source?: unknown }) : undefined;
    if (!asset) throw new RpError('INVALID_ARGUMENT', 'each attach item must be an AssetRef or a path');
    const home = asset.startsWith(HOME_ASSET_PREFIX);
    const rel = home ? asset.slice(HOME_ASSET_PREFIX.length) : asset;
    const mime = mimeFor(rel);
    const kind = attachmentKind(mime);
    if (!kind) throw new RpError('INVALID_ARGUMENT', `attach takes images, audio and video; "${rel}" is ${mime}`, { path: rel, reason: 'wrong-type' });
    let file: string;
    try {
      file = locate(asset);
    } catch (err) {
      throw new RpError('INVALID_ARGUMENT', `"${rel}" cannot be attached: ${(err as Error).message}`, { path: rel, reason: 'missing' });
    }
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat?.isFile()) throw new RpError('INVALID_ARGUMENT', `"${rel}" is not a file ${home ? 'in your home folder' : 'in the pack'}`, { path: rel, reason: 'missing' });
    const max = ATTACHMENT_MAX_BYTES[kind];
    if (stat.size > max) {
      throw new RpError('INVALID_ARGUMENT', `"${rel}" is ${mb(stat.size)}; a ${kind} may be at most ${mb(max)}`, { path: rel, reason: 'too-big', bytes: stat.size, max });
    }
    out.push({ asset, source: home ? 'home' : 'pack', path: rel, file, name: path.basename(rel), mime, kind, bytes: stat.size });
  }
  return out;
}

function assetString(ref: { path: string; source?: unknown }): string {
  return ref.source === 'home' && !ref.path.startsWith(HOME_ASSET_PREFIX) ? `${HOME_ASSET_PREFIX}${ref.path}` : ref.path;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The attachment as a chat message keeps it: fetched by its blob id (`pack:<packId>/<path>`, `home:<ref>/<path>`). */
export function chatAttachment(a: MessageAttachment, packId: string, characterRef: string): ChatAttachment {
  const blob = a.source === 'home' ? `home:${encodeURIComponent(characterRef)}/${a.path}` : `pack:${packId}/${a.path}`;
  return { kind: a.kind, blob, mime: a.mime, size: a.bytes, name: a.name };
}
