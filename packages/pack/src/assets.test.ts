import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyMediaTags, assetKindFor, extensionOf, folderTagsFor, indexAssets, isVoiceProfile, mimeFor, summariseTags } from './index.js';
import { LUNA_DIR, MINIMAL_DIR, makeTempDir, minimalPackFiles, writeTree } from './test/helpers.js';

describe('assetKindFor / mimeFor', () => {
  it('classifies by extension, case-insensitively', () => {
    expect(assetKindFor('a/b.PNG')).toBe('image');
    expect(assetKindFor('x.svg')).toBe('image');
    expect(assetKindFor('clip.MKV')).toBe('video');
    expect(assetKindFor('audio/chime.wav')).toBe('audio');
    expect(assetKindFor('notes.md')).toBe('text');
    expect(assetKindFor('data.json')).toBe('text');
    expect(assetKindFor('model.bin')).toBe('other');
    expect(assetKindFor('README')).toBe('other');
    expect(assetKindFor('.hidden')).toBe('other');
    expect(assetKindFor('dir.png/file')).toBe('other');
  });

  it('provides mime types for every known extension', () => {
    expect(mimeFor('a.png')).toBe('image/png');
    expect(mimeFor('a.jpg')).toBe('image/jpeg');
    expect(mimeFor('a.svg')).toBe('image/svg+xml');
    expect(mimeFor('a.mp4')).toBe('video/mp4');
    expect(mimeFor('a.wav')).toBe('audio/wav');
    expect(mimeFor('a.mp3')).toBe('audio/mpeg');
    expect(mimeFor('a.md')).toBe('text/markdown');
    expect(mimeFor('a.json')).toBe('application/json');
    expect(mimeFor('a.xyz')).toBe('application/octet-stream');
    expect(extensionOf('a\\b.Jpeg')).toBe('jpeg');
  });

  it('names a .qvoice profile without giving it a media kind', () => {
    expect(assetKindFor('luna.qvoice')).toBe('other');
    expect(mimeFor('luna.qvoice')).toBe('application/x-qvoice');
  });
});

describe('isVoiceProfile', () => {
  it('is true for a .qvoice, case-insensitively, and for nothing else', () => {
    expect(isVoiceProfile('characters/luna/luna.qvoice')).toBe(true);
    expect(isVoiceProfile('luna.QVoice')).toBe(true);
    // A wav reference is a real recording the author may also use as a sound.
    expect(isVoiceProfile('characters/luna/luna.wav')).toBe(false);
    expect(isVoiceProfile('qvoice')).toBe(false);
    expect(isVoiceProfile('dir.qvoice/file.png')).toBe(false);
  });
});

describe('indexAssets', () => {
  it('indexes the luna pack media plus the avatar', async () => {
    const assets = await indexAssets(LUNA_DIR);
    const paths = assets.map((a) => a.path);
    expect(paths).toEqual([
      'characters/luna/avatar.png',
      'media/audio/chime.wav',
      'media/images/luna-smile.png',
      'media/images/luna-wave.png',
      'media/images/teal-card.png',
      'media/video/testcard.webm',
    ]);
    for (const a of assets) expect(a.bytes).toBeGreaterThan(0);
    expect(assets.find((a) => a.path === 'media/audio/chime.wav')).toMatchObject({ kind: 'audio', mime: 'audio/wav', durationMs: 600 });
    expect(assets.find((a) => a.path === 'media/audio/chime.wav')).not.toHaveProperty('width');
    expect(assets.find((a) => a.path === 'media/audio/chime.wav')).not.toHaveProperty('height');
    expect(assets.find((a) => a.path === 'media/images/luna-smile.png')).toMatchObject({ kind: 'image', mime: 'image/png', width: 32, height: 32 });
    expect(assets.find((a) => a.path === 'media/images/luna-smile.png')).not.toHaveProperty('durationMs');
    expect(assets.find((a) => a.path === 'media/video/testcard.webm')).toMatchObject({ kind: 'video', mime: 'video/webm', width: 320, height: 240, durationMs: 2000 });
    expect(assets.find((a) => a.path === 'characters/luna/avatar.png')).toMatchObject({ kind: 'image', mime: 'image/png', role: 'avatar' });
    // Media files carry no role; only the avatar and expression frames are marked.
    expect(assets.filter((a) => a.role !== undefined).map((a) => a.path)).toEqual(['characters/luna/avatar.png']);
  });

  it('returns an empty index when there is no media directory and no avatar', async () => {
    expect(await indexAssets(MINIMAL_DIR)).toEqual([]);
  });

  describe('voice references', () => {
    let tmp: string;
    beforeAll(async () => {
      tmp = await makeTempDir();
      await writeTree(tmp, {
        ...minimalPackFiles(),
        'characters/a/character.json': JSON.stringify({
          id: 'a',
          name: 'A',
          persona: 'persona.md',
          avatar: 'avatar.png',
          voice: { model: 'legacy-model', reference: 'a.qvoice' },
        }),
        'characters/a/persona.md': 'You are A.',
        'characters/a/avatar.png': 'p',
        'characters/a/a.qvoice': 'QVCE....',
        'media/images/card.png': 'c',
        'media/audio/spare.qvoice': 'QVCE....',
      });
    });
    afterAll(async () => {
      await fs.rm(tmp, { recursive: true, force: true });
    });

    it("indexes the character's .qvoice profile as role 'voice'", async () => {
      const assets = await indexAssets(tmp);
      expect(assets.find((a) => a.path === 'characters/a/a.qvoice')).toMatchObject({
        kind: 'other',
        mime: 'application/x-qvoice',
        role: 'voice',
      });
      expect(assets.find((a) => a.path === 'characters/a/avatar.png')).toMatchObject({ role: 'avatar' });
    });

    it("marks a profile the author keeps under the media root 'voice' too", async () => {
      const assets = await indexAssets(tmp);
      expect(assets.find((a) => a.path === 'media/audio/spare.qvoice')).toMatchObject({ role: 'voice' });
      expect(assets.find((a) => a.path === 'media/images/card.png')!.role).toBeUndefined();
    });

    it('leaves a .wav reference out: it is a recording, not a profile', async () => {
      const dir = await makeTempDir();
      try {
        await writeTree(dir, {
          ...minimalPackFiles(),
          'characters/a/character.json': JSON.stringify({ id: 'a', name: 'A', persona: 'persona.md', voice: { reference: 'a.wav' } }),
          'characters/a/a.wav': 'RIFF',
          'media/images/card.png': 'c',
        });
        expect((await indexAssets(dir)).map((a) => a.path)).toEqual(['media/images/card.png']);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe('with a temp pack', () => {
    let tmp: string;
    beforeAll(async () => {
      tmp = await makeTempDir();
      await writeTree(tmp, {
        ...minimalPackFiles(),
        'assets/a.png': 'x',
        'assets/deep/er/clip.webm': 'xx',
        'assets/notes.txt': 'xxx',
        'assets/.DS_Store': 'junk',
        'assets/node_modules/pkg/index.js': 'junk',
        'assets/blob.bin': 'bbbb',
      });
      await writeTree(path.join(tmp, '..', path.basename(tmp) + '-outside'), { 'leak.png': 'leak' });
      await fs.symlink(path.join(tmp, '..', path.basename(tmp) + '-outside', 'leak.png'), path.join(tmp, 'assets', 'leak.png'));
    });
    afterAll(async () => {
      await fs.rm(tmp, { recursive: true, force: true });
      await fs.rm(path.join(tmp, '..', path.basename(tmp) + '-outside'), { recursive: true, force: true });
    });

    it('honours a custom mediaRoot, recurses, skips dotfiles/node_modules/symlinks, and derives folder tags', async () => {
      const assets = await indexAssets(tmp, 'assets');
      expect(assets).toEqual([
        { path: 'assets/a.png', kind: 'image', bytes: 1, mime: 'image/png', tags: [] },
        { path: 'assets/blob.bin', kind: 'other', bytes: 4, mime: 'application/octet-stream', tags: [] },
        { path: 'assets/deep/er/clip.webm', kind: 'video', bytes: 2, mime: 'video/webm', tags: ['deep', 'er'] },
        { path: 'assets/notes.txt', kind: 'text', bytes: 3, mime: 'text/plain', tags: [] },
      ]);
    });

    it('merges folder tags with an explicit manifest, last description wins', async () => {
      const assets = await indexAssets(tmp, 'assets', {
        entries: [
          { match: 'assets/**', tags: ['all'], description: 'first' },
          { match: 'assets/deep', tags: ['deep', 'nested'], description: 'second' },
          { match: 'assets/*.png', tags: ['pic'] },
          { match: 'nothing/here', tags: ['never'] },
        ],
      });
      expect(assets.map((a) => [a.path, a.tags, a.description])).toEqual([
        ['assets/a.png', ['all', 'pic'], 'first'],
        ['assets/blob.bin', ['all'], 'first'],
        ['assets/deep/er/clip.webm', ['all', 'deep', 'er', 'nested'], 'second'],
        ['assets/notes.txt', ['all'], 'first'],
      ]);
    });

    it('disables folder tags with folderTags: false', async () => {
      const assets = await indexAssets(tmp, 'assets', { entries: [], folderTags: false });
      expect(assets.find((a) => a.path === 'assets/deep/er/clip.webm')!.tags).toEqual([]);
    });

    it('auto-discovers media.json at the pack root when no manifest is passed', async () => {
      await fs.writeFile(
        path.join(tmp, 'media.json'),
        JSON.stringify({ entries: [{ match: 'assets/a.png', tags: ['Auto'], description: 'found it' }] }),
      );
      try {
        const assets = await indexAssets(tmp, 'assets');
        expect(assets.find((a) => a.path === 'assets/a.png')).toMatchObject({ tags: ['auto'], description: 'found it' });
      } finally {
        await fs.rm(path.join(tmp, 'media.json'));
      }
    });

    it('rejects an escaping mediaRoot', async () => {
      await expect(indexAssets(tmp, '../x')).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
    });
  });
});

describe('folderTagsFor / applyMediaTags / summariseTags', () => {
  it('derives folder tags, skipping kind folders and the media root', () => {
    expect(folderTagsFor('media/images/outfits/summer/x.png')).toEqual(['outfits', 'summer']);
    expect(folderTagsFor('media/images/x.png')).toEqual([]);
    expect(folderTagsFor('media/video/Trips/x.mp4')).toEqual(['trips']);
    expect(folderTagsFor('characters/luna/avatar.png')).toEqual(['luna']);
    expect(folderTagsFor('assets/pics/sounds/beach/a.wav', 'assets/pics')).toEqual(['beach']);
    expect(folderTagsFor('media/bad name!/x.png')).toEqual([]);
    expect(folderTagsFor('../x/y.png')).toEqual([]);
  });

  it('carries a bpm from media.json, the last matching entry winning', () => {
    const base = { kind: 'audio' as const, bytes: 1, mime: 'audio/mpeg', tags: [] };
    const [a, b, c] = applyMediaTags(
      [
        { ...base, path: 'media/audio/drills/a.mp3' },
        { ...base, path: 'media/audio/drills/b.mp3' },
        { ...base, path: 'media/audio/c.mp3' },
      ],
      { entries: [{ match: 'media/audio/drills', bpm: 120 }, { match: 'media/audio/drills/b.mp3', bpm: 96 }] },
    );
    expect([a!.bpm, b!.bpm, c!.bpm]).toEqual([120, 96, undefined]);
    expect(c).not.toHaveProperty('bpm');
  });

  it('summarises tags by count desc then name, with vocabulary descriptions', () => {
    const base = { kind: 'image' as const, bytes: 1, mime: 'image/png' };
    const assets = applyMediaTags(
      [
        { ...base, path: 'media/a.png', tags: [] },
        { ...base, path: 'media/b.png', tags: [] },
        { ...base, path: 'media/c.png', tags: [] },
      ],
      {
        entries: [
          { match: 'media/**', tags: ['all'] },
          { match: 'media/a.png', tags: ['zed', 'alpha'] },
          { match: 'media/b.png', tags: ['zed'] },
        ],
      },
    );
    expect(summariseTags(assets, { zed: 'the letter', unused: 'never' })).toEqual([
      { tag: 'all', count: 3 },
      { tag: 'zed', count: 2, description: 'the letter' },
      { tag: 'alpha', count: 1 },
    ]);
    expect(summariseTags([])).toEqual([]);
  });
});
