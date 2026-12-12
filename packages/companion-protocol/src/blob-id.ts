/**
 * Blob ids on the wire. A message attachment's blob id may hold any character (`home:<ref>/<path>`
 * with an encoded `%2F`, a file name with a space), but `blob.request` / `blob.chunk` ids used to
 * allow only `[A-Za-z0-9_.:/-]{1,128}` — and a phone that cannot parse a frame drops the session.
 * Ids outside that set travel as `b64:<base64url of the UTF-8 id>`, which every app version reads.
 */
import { fromBase64Url, toBase64Url } from './base64url.js';

/** What every released phone app accepts as a `blob.request` / `blob.chunk` id. */
export const LEGACY_BLOB_ID = /^[A-Za-z0-9_.:/-]{1,128}$/;
const ALIAS = 'b64:';

/** The id to put on the wire for `id`: itself when every app can read it, else its `b64:` alias. */
export function blobWireId(id: string): string {
  return LEGACY_BLOB_ID.test(id) || id.startsWith(ALIAS) ? id : ALIAS + toBase64Url(new TextEncoder().encode(id));
}

/** The real id behind a wire id (a `b64:` alias decoded; anything else as is). */
export function blobIdFromWire(wire: string): string {
  if (!wire.startsWith(ALIAS)) return wire;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(fromBase64Url(wire.slice(ALIAS.length)));
  } catch {
    return wire;
  }
}
