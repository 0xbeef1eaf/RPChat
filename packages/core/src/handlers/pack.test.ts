import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActionContext, AssetEntry, LoadedPack } from '@rp/shared';
import { PackHandler } from './pack.js';

const entry = (path: string, extra: Partial<AssetEntry> = {}): AssetEntry => ({ path, kind: 'image', bytes: 10, mime: 'image/png', tags: ['portrait'], ...extra });

const pack = {
  root: '/tmp/p',
  manifest: { id: 'com.example.p', name: 'P', version: '1.0.0' },
  characters: [],
  assets: [
    entry('characters/a/avatar.png', { role: 'avatar', width: 256, height: 256 }),
    entry('characters/a/expressions/smile.png', { role: 'avatar', tags: ['portrait', 'expression'], width: 256, height: 256 }),
    entry('media/images/portrait.png', { width: 800, height: 600, durationMs: 999 }),
    entry('media/images/beach.png', { tags: ['beach'], width: 1920, height: 1080 }),
    entry('media/video/clip.webm', { kind: 'video', mime: 'video/webm', tags: ['clip'], width: 1280, height: 720, durationMs: 4200 }),
    entry('media/audio/chime.wav', { kind: 'audio', mime: 'audio/wav', tags: ['chime'], width: 10, height: 10, durationMs: 600 }),
  ],
  tagDescriptions: {},
} as unknown as LoadedPack;

const ctx: ActionContext = { packId: 'com.example.p', characterId: 'a', sessionId: 's1', packRoot: '/tmp/p', trigger: { kind: 'behaviour', hook: 'onSessionStart' } };

describe('PackHandler', () => {
  const handler = new PackHandler({ getLoaded: () => pack });

  it('leaves the avatar and expression frames out of listings, searches and tag summaries', async () => {
    const listed = (await handler.invoke('listAssets', [], ctx)) as Array<{ path: string; width?: number; height?: number; durationMs?: number }>;
    expect(listed.map((a) => a.path)).toEqual(['media/images/portrait.png', 'media/images/beach.png', 'media/video/clip.webm', 'media/audio/chime.wav']);
    const found = (await handler.invoke('findAssets', [{ anyTags: ['portrait'] }], ctx)) as { path: string }[];
    expect(found.map((a) => a.path)).toEqual(['media/images/portrait.png']);
    const tags = (await handler.invoke('tags', [], ctx)) as { tag: string; count: number }[];
    expect(tags).toEqual([
      { tag: 'beach', count: 1 },
      { tag: 'chime', count: 1 },
      { tag: 'clip', count: 1 },
      { tag: 'portrait', count: 1 },
    ]);
  });

  it('reports dimensions for images, dimensions and length for videos, and length for audio', async () => {
    const pic = (await handler.invoke('asset', ['media/images/portrait.png'], ctx)) as Record<string, unknown>;
    expect(pic).toMatchObject({ width: 800, height: 600 });
    expect(pic).not.toHaveProperty('durationMs');

    const vid = (await handler.invoke('asset', ['media/video/clip.webm'], ctx)) as Record<string, unknown>;
    expect(vid).toMatchObject({ width: 1280, height: 720, durationMs: 4200 });

    const audio = (await handler.invoke('asset', ['media/audio/chime.wav'], ctx)) as Record<string, unknown>;
    expect(audio).toMatchObject({ durationMs: 600 });
    expect(audio).not.toHaveProperty('width');
    expect(audio).not.toHaveProperty('height');
  });

  it('reads header metadata on demand for an unindexed pack file', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-pack-handler-'));
    try {
      const png = Buffer.alloc(33);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
      png.writeUInt32BE(13, 8);
      png.write('IHDR', 12, 'latin1');
      png.writeUInt32BE(320, 16);
      png.writeUInt32BE(180, 20);
      await fs.writeFile(path.join(dir, 'extra.png'), png);
      const localPack = { ...pack, root: dir, assets: [] } as unknown as LoadedPack;
      const localHandler = new PackHandler({ getLoaded: () => localPack });
      const ref = (await localHandler.invoke('asset', ['extra.png'], ctx)) as Record<string, unknown>;
      expect(ref).toMatchObject({ path: 'extra.png', kind: 'image', width: 320, height: 180 });
      expect(ref).not.toHaveProperty('durationMs');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('still resolves an expression frame by exact path', async () => {
    const ref = (await handler.invoke('asset', ['characters/a/expressions/smile.png'], ctx)) as { path: string };
    expect(ref.path).toBe('characters/a/expressions/smile.png');
  });
});
