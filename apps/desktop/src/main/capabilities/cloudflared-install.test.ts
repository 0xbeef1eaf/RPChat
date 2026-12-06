import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOUDFLARED_VERSION, CloudflaredInstaller, cloudflaredAssetFor, parseCloudflaredVersion } from './cloudflared-install.js';

const silent = { info: () => undefined, warn: () => undefined };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-cfd-'));
  dirs.push(d);
  return d;
}

const BODY = Buffer.from('#!/bin/sh\necho "cloudflared version 2026.11.1 (built test)"\n');
const fakeFetch = (body: Buffer): typeof fetch => (async () => new Response(new Uint8Array(body), { status: 200 })) as unknown as typeof fetch;
const asset = (body: Buffer, sha256 = createHash('sha256').update(body).digest('hex')) => ({ file: 'cloudflared-linux-amd64', bytes: body.byteLength, sha256, url: 'https://example.invalid/cloudflared' });

describe('cloudflared install', () => {
  it('pins linux amd64/arm64 assets on the pinned release with sha256 hashes', () => {
    const amd = cloudflaredAssetFor('linux', 'x64')!;
    expect(amd.url).toBe(`https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`);
    expect(amd.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cloudflaredAssetFor('linux', 'arm64')?.file).toBe('cloudflared-linux-arm64');
    expect(cloudflaredAssetFor('darwin', 'arm64')).toBeUndefined();
  });

  it('parses the version line', () => {
    expect(parseCloudflaredVersion('cloudflared version 2026.11.1 (built 2026-11-17-1500 UTC)')).toBe('2026.11.1');
    expect(parseCloudflaredVersion('nope')).toBeNull();
  });

  it('keeps a download whose sha256 matches, mode 0755, and prefers it over PATH', async () => {
    const dir = tmp();
    const inst = new CloudflaredInstaller({
      dir,
      logger: silent,
      platform: 'linux',
      arch: 'x64',
      asset: asset(BODY),
      fetchImpl: fakeFetch(BODY),
      versionOf: async () => 'cloudflared version 2026.11.1 (built test)',
      hasExecutable: (name) => name === 'cloudflared' || fs.existsSync(name),
    });
    expect(inst.command()).toBe('cloudflared');
    expect((await inst.info()).source).toBe('path');
    const file = await inst.ensure();
    expect(file).toBe(path.join(dir, 'cloudflared'));
    expect(fs.statSync(file).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(file)).toEqual(BODY);
    expect(inst.command()).toBe(file);
    expect(await inst.info()).toMatchObject({ source: 'managed', path: file, version: '2026.11.1', pinned: CLOUDFLARED_VERSION, install: { state: 'ready' } });
  });

  it('refuses a download whose sha256 does not match and leaves nothing behind', async () => {
    const dir = tmp();
    const inst = new CloudflaredInstaller({ dir, logger: silent, platform: 'linux', arch: 'x64', asset: asset(BODY, 'a'.repeat(64)), fetchImpl: fakeFetch(BODY), hasExecutable: () => false });
    await expect(inst.ensure()).rejects.toThrow(/sha256/);
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(await inst.info()).toMatchObject({ source: 'none', path: null, install: { state: 'failed' } });
  });

  it('says unsupported where no binary is published', async () => {
    const inst = new CloudflaredInstaller({ dir: tmp(), logger: silent, platform: 'darwin', arch: 'arm64', hasExecutable: () => false });
    expect((await inst.info()).install.state).toBe('unsupported');
    await expect(inst.ensure()).rejects.toThrow(/package manager/);
  });
});
