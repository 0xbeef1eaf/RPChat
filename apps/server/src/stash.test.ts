import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { MediaSourceProvider } from '@rp/shared';
import { STASH_SOURCE_ID, StashClient, StashSourceManager, oshash, serverPath, stashPathCriterion, stashPathMap, stashSort, type StashFetch } from './stash.js';
import { remoteFileToHome } from './media-home.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-stash-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const TAGS = [
  { id: '1', name: 'Blowjob', aliases: ['bj'] },
  { id: '2', name: 'Bambi Sleep', aliases: [] },
  { id: '3', name: 'Sissy Hypno', aliases: [] },
  { id: '4', name: 'POV', aliases: [] },
];

function scene(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `Scene ${id}`,
    details: 'some details',
    studio: { name: 'Studio' },
    performers: [{ name: 'Ann' }],
    tags: [{ name: 'POV' }],
    files: [{ path: `/media/videos/${id}.mp4`, size: 1000, width: 1920, height: 1080, duration: 61.5 }],
    ...over,
  };
}

/** A fake Stash: records each query and answers from `answer`. */
function fakeStash(answer: (query: string, variables: Record<string, unknown>) => unknown): { fetch: StashFetch; calls: Array<{ query: string; variables: Record<string, unknown>; headers: Record<string, string> }> } {
  const calls: Array<{ query: string; variables: Record<string, unknown>; headers: Record<string, string> }> = [];
  const fetch: StashFetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
    calls.push({ ...body, headers: init.headers });
    if (body.query.includes('findTags')) return { ok: true, status: 200, json: async () => ({ data: { findTags: { tags: TAGS } } }) };
    return { ok: true, status: 200, json: async () => ({ data: answer(body.query, body.variables) }) };
  };
  return { fetch, calls };
}

describe('stashSort', () => {
  it('is random without text, stable with a seed, relevance with text', () => {
    expect(stashSort({}, 'video', () => 0.5)).toEqual({ sort: 'random_49999999' });
    expect(stashSort({ sort: 'random', seed: 7 }, 'video')).toEqual({ sort: 'random_7' });
    expect(stashSort({ text: 'beach' }, 'video')).toEqual({});
    expect(stashSort({ sort: 'most-played' }, 'image')).toEqual({ sort: 'o_counter', direction: 'DESC' });
  });
});

describe('StashClient', () => {
  it('searches scenes with the key, the tags and the notTags (by name or alias) left out', async () => {
    const { fetch, calls } = fakeStash(() => ({ findScenes: { scenes: [scene('10')] } }));
    const client = new StashClient({ url: 'http://stash:9999/', apiKey: 'k3y' }, fetch);
    const items = await client.search({ tags: ['bj'], notTags: ['bambi sleep', 'sissy hypno', 'unknown'], limit: 5, page: 2, sort: 'random', seed: 3 });
    const q = calls.find((c) => c.query.includes('findScenes'))!;
    expect(q.headers.ApiKey).toBe('k3y');
    expect(q.variables.f).toEqual({ per_page: 5, page: 2, sort: 'random_3' });
    expect(q.variables.s).toEqual({ tags: { value: ['1'], modifier: 'INCLUDES_ALL', depth: 0, excludes: ['2', '3'] } });
    expect(items).toEqual([
      {
        id: 'scene:10',
        kind: 'video',
        file: '/media/videos/10.mp4',
        mime: 'video/mp4',
        description: '"Scene 10" (Studio, with Ann)',
        tags: ['pov', 'explicit'],
        title: 'Scene 10',
        details: 'some details',
        studio: 'Studio',
        performers: ['Ann'],
        bytes: 1000,
        width: 1920,
        height: 1080,
        durationMs: 61500,
      },
    ]);
  });

  it('returns items as Stash has them, and leaves out notTags without include tags too', async () => {
    const { fetch, calls } = fakeStash(() => ({ findScenes: { scenes: [scene('1'), scene('2', { tags: [{ name: 'Sissy Hypno' }], title: 'Bambi' })] } }));
    const client = new StashClient({ url: 'http://s', apiKey: 'k' }, fetch);
    expect((await client.search({})).map((i) => i.id)).toEqual(['scene:1', 'scene:2']);
    expect((await client.search({ notTags: ['sissy hypno'] })).map((i) => i.id)).toEqual(['scene:1']);
    expect(calls.filter((c) => c.query.includes('findScenes')).at(-1)!.variables.s).toEqual({ tags: { value: ['3'], modifier: 'EXCLUDES', depth: 0 } });
  });

  it('finds nothing for safe tags or unknown tags', async () => {
    const { fetch, calls } = fakeStash(() => ({ findScenes: { scenes: [scene('1')] } }));
    const client = new StashClient({ url: 'http://s', apiKey: 'k' }, fetch);
    expect(await client.search({ tags: ['selfie'] })).toEqual([]);
    expect(await client.search({ tags: ['no such tag'] })).toEqual([]);
    expect(calls.some((c) => c.query.includes('findScenes'))).toBe(false);
  });

  it('searches images, with animated files as video', async () => {
    const { fetch, calls } = fakeStash(() => ({
      findImages: {
        images: [
          { id: '5', title: null, visual_files: [{ __typename: 'ImageFile', path: '/media/videos/a.jpg', width: 10, height: 20 }] },
          { id: '6', title: 'loop', visual_files: [{ __typename: 'VideoFile', path: '/media/videos/b.webm', duration: 2 }] },
        ],
      },
    }));
    const client = new StashClient({ url: 'http://s', apiKey: 'k' }, fetch);
    const items = await client.search({ kind: 'image', text: 'x' });
    expect(calls.find((c) => c.query.includes('findImages'))!.variables.f).toEqual({ per_page: 20, page: 1, q: 'x' });
    expect(items.map((i) => [i.id, i.kind, i.description])).toEqual([
      ['image:5', 'image', 'a.jpg'],
      ['image:6', 'video', '"loop"'],
    ]);
  });

  it('looks a video up by its oshash', async () => {
    const dir = tmp();
    const file = path.join(dir, 'clip.mp4');
    fs.writeFileSync(file, Buffer.alloc(200 * 1024, 7));
    const hash = await oshash(file);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    const { fetch, calls } = fakeStash((query, v) => (query.includes('findSceneByHash') ? { findSceneByHash: (v.h as { oshash: string }).oshash === hash ? scene('42') : null } : {}));
    const client = new StashClient({ url: 'http://s', apiKey: 'k' }, fetch);
    expect((await client.lookup(file))?.id).toBe('scene:42');
    expect(calls[0]!.variables.h).toEqual({ oshash: hash });
    expect(await client.lookup(path.join(dir, 'notes.txt'))).toBeNull();
  });

  it('reports HTTP and GraphQL errors with the reason', async () => {
    const client = new StashClient({ url: 'http://s', apiKey: 'bad' }, async () => ({ ok: false, status: 401, json: async () => ({}) }));
    await expect(client.status()).rejects.toThrow(/401.*API key/);
  });
});

describe('StashSourceManager', () => {
  it('registers the source only while it is on with a key, and again when the settings change', async () => {
    const registered: string[] = [];
    const sources = {
      register: (info: { id: string }, _p: MediaSourceProvider) => void registered.push(`+${info.id}`),
      unregister: (id: string) => (registered.push(`-${id}`), true),
    };
    let settings = { stash: { enabled: true, url: 'http://s' } };
    const store = new Map<string, string>();
    const secrets = {
      get: async (o: string, n: string) => store.get(`${o}/${n}`),
      set: async (o: string, n: string, v: string) => void store.set(`${o}/${n}`, v),
      remove: async (o: string, n: string) => store.delete(`${o}/${n}`),
    };
    const m = new StashSourceManager({ sources, settings: async () => settings, secrets, logger: { info: () => undefined, warn: () => undefined } });
    await m.refresh();
    expect(registered).toEqual([]);
    await m.setApiKey(' key ');
    expect(store.get('host:stash/apiKey')).toBe('key');
    expect(registered).toEqual([`+${STASH_SOURCE_ID}`]);
    await m.refresh();
    expect(registered).toHaveLength(1);
    settings = { stash: { ...settings.stash, url: 'http://s2' } };
    await m.refresh();
    expect(registered).toEqual([`+${STASH_SOURCE_ID}`, `-${STASH_SOURCE_ID}`, `+${STASH_SOURCE_ID}`]);
    settings = { stash: { ...settings.stash, enabled: false } };
    await m.refresh();
    expect(registered.at(-1)).toBe(`-${STASH_SOURCE_ID}`);
    const status = await m.status();
    expect(status).toEqual({ enabled: false, url: 'http://s2', hasKey: true, registered: false });
    expect(JSON.stringify(status)).not.toContain('key"');
  });
});

describe('remoteFileToHome', () => {
  it('links a file into the home once, under a stable name', async () => {
    const dir = tmp();
    const src = path.join(dir, 'lib', 'scene.mp4');
    fs.mkdirSync(path.dirname(src));
    fs.writeFileSync(src, 'video bytes');
    const home = path.join(dir, 'home');
    const rel = await remoteFileToHome('rpchat.stash/library/scene:1', src, home);
    expect(rel).toMatch(/^media-sources\/[0-9a-f]{24}\.mp4$/);
    expect(fs.readFileSync(path.join(home, rel), 'utf8')).toBe('video bytes');
    expect(await remoteFileToHome('rpchat.stash/library/scene:1', src, home)).toBe(rel);
    await expect(remoteFileToHome('x/y/z', path.join(dir, 'gone.mp4'), home)).rejects.toThrow(/not there/);
  });
});

describe('Stash paths', () => {
  const map = stashPathMap('/srv/stash-packs/', '/srv/rpchat/packs');

  it('maps Stash pack paths to the server and matches any version folder', () => {
    expect(serverPath('/srv/stash-packs/com.x.nyx/2.0.0/media/a.gif', map)).toBe('/srv/rpchat/packs/com.x.nyx/2.0.0/media/a.gif');
    expect(serverPath('/media/videos/a.mp4', map)).toBe('/media/videos/a.mp4');
    const c = stashPathCriterion('/srv/rpchat/packs/com.x.nyx/2.0.0/media/images/a (1).jpg', map);
    expect(c.modifier).toBe('MATCHES_REGEX');
    const re = new RegExp(c.value);
    expect(re.test('/srv/stash-packs/com.x.nyx/2.1.0/media/images/a (1).jpg')).toBe(true);
    expect(re.test('/srv/stash-packs/com.x.nyx/2.1.0/media/images/a 1.jpg')).toBe(false);
    expect(stashPathCriterion('/media/videos/b.jpg', map)).toEqual({ value: '/media/videos/b.jpg', modifier: 'EQUALS' });
  });

  it('without a Stash folder keeps the paths but still matches any version folder', () => {
    const same = stashPathMap(undefined, '/srv/rpchat/packs');
    expect(serverPath('/srv/rpchat/packs/p/1.0.0/a.gif', same)).toBe('/srv/rpchat/packs/p/1.0.0/a.gif');
    expect(new RegExp(stashPathCriterion('/srv/rpchat/packs/p/1.0.0/a.gif', same).value).test('/srv/rpchat/packs/p/2.0.0/a.gif')).toBe(true);
  });

  it('looks an image up by MD5, then by its path', async () => {
    const dir = tmp();
    const file = path.join(dir, 'a.jpg');
    fs.writeFileSync(file, 'jpeg bytes');
    const image = { id: '7', visual_files: [{ __typename: 'ImageFile', path: '/srv/stash-packs/p/1.0.0/media/a.jpg' }] };
    const { fetch, calls } = fakeStash((_q, v) => ({ findImages: { images: (v.i as Record<string, unknown>).path ? [image] : [] } }));
    const client = new StashClient({ url: 'http://s', apiKey: 'k' }, fetch, undefined, map);
    const item = await client.lookup(file);
    expect(calls.map((c) => Object.keys(c.variables.i as object))).toEqual([['checksum'], ['path']]);
    expect((calls[0]!.variables.i as { checksum: { value: string } }).checksum.value).toMatch(/^[0-9a-f]{32}$/);
    expect(item).toMatchObject({ id: 'image:7', kind: 'image', file: '/srv/rpchat/packs/p/1.0.0/media/a.jpg' });
  });
});
