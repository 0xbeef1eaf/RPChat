/**
 * Files behind blob ids (a pack's media, a character's home) over plain HTTPS, with byte ranges:
 * `GET|HEAD /blob/<wire id>` on the gateway's port, with the device's bearer token (the one its
 * socket uses). The phone's widget page server proxies a `<video>`'s Range requests here, so a
 * video plays and seeks at the network's speed instead of in base64 socket frames.
 *
 * - One range (`bytes=a-b`, `a-`, `-n`) answers 206 with Content-Range; several, or a stale
 *   `If-Range`, answer the whole file (200); a range past the end answers 416.
 * - ETag (size and modification time) and Last-Modified; `If-None-Match` answers 304.
 * - Generated media in a home (`images/`, `videos/`: never rewritten, every name is new) may be
 *   cached for a year; anything else is revalidated.
 * - The file is streamed from disk in the range asked for, never read whole.
 */
import * as fs from 'node:fs';
import type * as http from 'node:http';

/** The path prefix of the route. */
export const BLOB_HTTP_PREFIX = '/blob/';

/** The wire id in a `/blob/<id>` path, or undefined when the path is not one. */
export function blobIdFromHttpPath(urlPath: string): string | undefined {
  if (!urlPath.startsWith(BLOB_HTTP_PREFIX)) return undefined;
  const raw = urlPath.slice(BLOB_HTTP_PREFIX.length);
  if (!raw) return undefined;
  try {
    const id = decodeURIComponent(raw);
    return id.length > 0 && id.length <= 4096 && !id.includes('\u0000') ? id : undefined;
  } catch {
    return undefined;
  }
}

/** One `Range: bytes=…` header against a file of `size` bytes: the inclusive range, 'unsatisfiable', or undefined to send it all. */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  if (!header) return undefined;
  const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  // Several ranges, or a unit we do not know: the whole file is a valid answer.
  if (!m) return undefined;
  const [, a, b] = m;
  if (a === '' && b === '') return undefined;
  if (a === '') {
    const n = Number(b);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  if (start >= size) return 'unsatisfiable';
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  if (end < start) return undefined;
  return { start, end };
}

/** Whether a blob is generated media that is never rewritten (a home's images/ or videos/). */
export function isImmutableBlob(blobId: string): boolean {
  return /^home:[^/]+\/(images|videos)\/[^/]+$/.test(blobId);
}

/** Answers one request for `file` (already found and allowed). */
export async function serveBlobFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  file: { file: string; mime?: string },
  opts: { immutable: boolean },
): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file.file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const size = stat.size;
  const etag = `"${size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const headers: Record<string, string> = {
    'Content-Type': file.mime ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': lastModified,
    'Cache-Control': opts.immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  const inm = req.headers['if-none-match'];
  if (typeof inm === 'string' && inm.split(',').some((t) => t.trim() === etag || t.trim() === '*')) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  // A Range counts only when If-Range (if any) still names this version of the file.
  const ifRange = req.headers['if-range'];
  const rangeHeader = typeof ifRange === 'string' && ifRange.trim() !== etag && ifRange.trim() !== lastModified ? undefined : req.headers.range;
  const range = parseByteRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': '0' });
    res.end();
    return;
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const length = size === 0 ? 0 : end - start + 1;
  res.writeHead(range ? 206 : 200, {
    ...headers,
    'Content-Length': String(length),
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });
  if (req.method === 'HEAD' || length === 0) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file.file, { start, end, highWaterMark: 256 * 1024 });
  // The player went away (a seek, the page closed): stop reading.
  res.on('close', () => stream.destroy());
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}
