/**
 * Fetching one pinned upstream file, shared by the cloudflared installer and the Hugging Face model
 * installer. Neither must leave a half download behind for the next start to trust.
 *
 * Upstream publishes no checksums for these files, so the size it reports is recorded alongside the
 * URL and verified after the download — the only integrity signal available.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RpError } from '@rp/shared';

/** Cap for one download. A few hundred MB on a slow line still fits comfortably. */
export const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

/** One release asset: where it lives and how big upstream says it is. */
export interface ArchiveSpec {
  file: string;
  bytes: number;
  url: string;
}

export interface DownloadOptions {
  fetchImpl?: typeof fetch;
  /** Called as bytes arrive, so a caller can surface progress. */
  onProgress?(received: number, total: number): void;
  timeoutMs?: number;
}

/** Fetch `spec` to `target`, checking it is the size upstream published. */
export async function downloadArchive(spec: ArchiveSpec, target: string, opts: DownloadOptions = {}): Promise<void> {
  const doFetch = opts.fetchImpl ?? fetch;
  opts.onProgress?.(0, spec.bytes);
  const res = await doFetch(spec.url, { redirect: 'follow', signal: AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) throw new RpError('CAPABILITY_FAILED', `HTTP ${res.status} fetching ${spec.file}`);

  const chunks: Buffer[] = [];
  let received = 0;
  if (res.body) {
    // Read incrementally so progress can be shown on a slow connection.
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const buf = Buffer.from(chunk);
      received += buf.byteLength;
      if (received > spec.bytes * 2) throw new RpError('CAPABILITY_FAILED', `${spec.file} is far larger than the ${spec.bytes} bytes upstream published`);
      chunks.push(buf);
      opts.onProgress?.(received, spec.bytes);
    }
  } else {
    chunks.push(Buffer.from(await res.arrayBuffer()));
  }
  const body = Buffer.concat(chunks);
  if (body.byteLength !== spec.bytes) {
    throw new RpError('CAPABILITY_FAILED', `${spec.file} is ${body.byteLength} bytes, expected ${spec.bytes}`);
  }
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body);
}
