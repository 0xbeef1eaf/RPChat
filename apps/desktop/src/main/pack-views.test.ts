import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ClientPackView } from '@rp/shared';
import { PACK_VIEW_FILENAME, PackViews, avatarFilesOf } from './pack-views.js';

const quiet = { warn: () => undefined, debug: () => undefined };

function view(version: string): ClientPackView {
  return {
    packId: 'com.test.nyx',
    manifest: { formatVersion: 1, id: 'com.test.nyx', name: 'Nyx', version, characters: ['characters/nyx'] } as unknown as ClientPackView['manifest'],
    characters: [
      {
        dir: 'characters/nyx',
        definition: { id: 'nyx', name: 'Nyx', avatar: 'neutral.png', avatarSet: { expressions: { happy: 'expressions/happy.png', neutral: 'expressions/neutral.png' } } } as unknown as ClientPackView['characters'][0]['definition'],
        avatarPath: 'characters/nyx/neutral.png',
      },
    ],
    assets: [{ path: 'media/video/a.mp4', kind: 'video', tags: ['goon'] } as unknown as ClientPackView['assets'][0]],
  };
}

describe('PackViews', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const tmp = (): string => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-pack-views-'));
    dirs.push(d);
    return d;
  };

  it('knows nothing of a pack it was never shown', () => {
    const views = new PackViews({ cacheDir: tmp(), fetch: async () => view('1.0.0'), logger: quiet });
    expect(views.get('com.test.nyx')).toBeUndefined();
  });

  it('fetches a view once per connection, keeps it on disk and serves it to a later instance offline', async () => {
    const cacheDir = tmp();
    let fetches = 0;
    const views = new PackViews({ cacheDir, fetch: async () => (fetches++, view('1.0.0')), logger: quiet });
    const pack = await views.ensure('com.test.nyx');
    await views.ensure('com.test.nyx');
    expect(fetches).toBe(1);
    expect(pack?.root).toBe(path.join(cacheDir, 'com.test.nyx'));
    expect(pack?.characters[0]?.definition.name).toBe('Nyx');
    expect(pack?.assets.map((a) => a.path)).toEqual(['media/video/a.mp4']);

    views.markStale();
    await views.ensure('com.test.nyx');
    expect(fetches).toBe(2);

    const offline = new PackViews({ cacheDir, fetch: async () => undefined, logger: quiet });
    expect((await offline.ensure('com.test.nyx'))?.character.definition.id).toBe('nyx');
  });

  it('drops cached assets when the pack version changes, keeping them otherwise', async () => {
    const cacheDir = tmp();
    let current = view('1.0.0');
    const views = new PackViews({ cacheDir, fetch: async () => current, logger: quiet });
    await views.ensure('com.test.nyx');
    const asset = path.join(cacheDir, 'com.test.nyx', 'media', 'video', 'a.mp4');
    fs.mkdirSync(path.dirname(asset), { recursive: true });
    fs.writeFileSync(asset, 'old');

    views.markStale();
    await views.ensure('com.test.nyx');
    expect(fs.existsSync(asset)).toBe(true);

    current = view('1.1.0');
    views.markStale();
    await views.ensure('com.test.nyx');
    expect(fs.existsSync(asset)).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'com.test.nyx', PACK_VIEW_FILENAME))).toBe(true);
    expect(views.get('com.test.nyx')?.manifest.version).toBe('1.1.0');
  });

  it('keeps the last view when the server cannot be asked', async () => {
    const cacheDir = tmp();
    let up = true;
    const views = new PackViews({ cacheDir, fetch: async () => (up ? view('1.0.0') : Promise.reject(new Error('offline'))), logger: quiet });
    await views.ensure('com.test.nyx');
    up = false;
    views.markStale();
    expect((await views.ensure('com.test.nyx'))?.manifest.version).toBe('1.0.0');
  });

  it('lists a character’s expression images and card avatar as pack paths', async () => {
    const views = new PackViews({ cacheDir: tmp(), fetch: async () => view('1.0.0'), logger: quiet });
    const pack = (await views.ensure('com.test.nyx'))!;
    expect(avatarFilesOf(pack, 'nyx').sort()).toEqual(['characters/nyx/expressions/happy.png', 'characters/nyx/expressions/neutral.png', 'characters/nyx/neutral.png']);
    expect(avatarFilesOf(pack, 'someone-else')).toEqual([]);
  });
});
