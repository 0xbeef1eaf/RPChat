import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext, LoadedPack, MonitorInfo } from '@rp/shared';
import type { DisplayBackend, OverlayHandle, OverlaySpec } from '../display/backend.js';
import { ASSET_HOSTS_FILENAME, HomeAssetRoots } from './files.js';
import { WidgetsHandler, ensureHomeAsset } from './widgets.js';

const MONITOR: MonitorInfo = { id: 'm0', name: 'Main', index: 0, primary: true, x: 0, y: 0, width: 1920, height: 1080, scale: 1, hasCursor: true };

function fakeBackend(pageAssetUrl?: (url: string) => string): DisplayBackend & { specs: OverlaySpec[] } {
  const specs: OverlaySpec[] = [];
  const handle: OverlayHandle = { id: 'h', update: async () => undefined, close: async () => undefined, send: async () => undefined, on: () => () => undefined };
  return {
    name: 'fake',
    specs,
    info: () => ({ name: 'fake', platform: 'linux', windowSystem: 'x11', supports: { layers: ['top'], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true } }),
    monitors: async () => [MONITOR],
    createOverlay: async (spec) => {
      specs.push(spec);
      return handle;
    },
    closeAll: async () => undefined,
    dispose: async () => undefined,
    ...(pageAssetUrl ? { pageAssetUrl } : {}),
  };
}

const PACK = {
  root: '/nonexistent/packs/com.x.p',
  manifest: { id: 'com.x.p', mediaRoot: 'media' },
  assets: [{ path: 'media/images/a.png', kind: 'image', mime: 'image/png', bytes: 10, tags: [] }],
} as unknown as LoadedPack;

const ctx = (characterId: string): ActionContext => ({ packId: 'com.x.p', characterId, sessionId: 's', packRoot: PACK.root, trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } });

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function make(pageAssetUrl?: (url: string) => string) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-widget-home-'));
  dirs.push(userData);
  const homes = new HomeAssetRoots(userData);
  const backend = fakeBackend(pageAssetUrl);
  const handler = new WidgetsHandler({ backend: () => backend, emit: () => undefined, defaultLayer: async () => 'top', packs: { getLoaded: () => PACK }, homes });
  return { backend, handler, homes, userData };
}

describe('widget pictures from the character home', () => {
  it("resolves {{asset:home:…}} to the calling character's own home host, in show and update", async () => {
    const { backend, handler, homes } = make();
    await handler.invoke('show', [{ id: 'feed', html: '<img src="{{asset:home:images/abc.png}}"><video src="{{ asset: home:videos/v.mp4 }}">' }], ctx('nyx'));
    const host = homes.host('com.x.p/nyx');
    expect(backend.specs[0]!.widget!.html).toBe(`<img src="rp-asset://${host}/images/abc.png"><video src="rp-asset://${host}/videos/v.mp4">`);
    expect(homes.refFor(host)).toBe('com.x.p/nyx');
    // Another character of the same pack gets its own host for the same path.
    expect(await handler.invoke('assetUrl', ['home:images/abc.png', null], ctx('other'))).toBe(`rp-asset://${homes.host('com.x.p/other')}/images/abc.png`);
    expect(homes.host('com.x.p/other')).not.toBe(host);
    // The record keeps the placeholder, so a restart resolves it again.
    expect(handler.snapshot()[0]!.html).toContain('{{asset:home:images/abc.png}}');
  });

  it('refuses paths that leave the home, and files that are not pictures or videos', async () => {
    const { backend, handler } = make();
    for (const bad of ['home:../other/home/a.png', 'home:images/../../x.png', 'home:/etc/passwd', 'home:a\\..\\b.png']) {
      await expect(handler.invoke('show', [{ id: 'x', html: `<img src="{{asset:${bad}}}">` }], ctx('nyx'))).rejects.toMatchObject({ code: expect.stringMatching(/PATH_ESCAPE|INVALID_ARGUMENT/) });
      await expect(handler.invoke('assetUrl', [bad, null], ctx('nyx'))).rejects.toMatchObject({ code: expect.stringMatching(/PATH_ESCAPE|INVALID_ARGUMENT/) });
    }
    await expect(handler.invoke('assetUrl', ['home:notes/diary.txt', null], ctx('nyx'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(backend.specs).toHaveLength(0);
  });

  it('refuses the old blur / maxSize options with a pointer to CSS blur', async () => {
    const { backend, handler } = make();
    for (const html of ['<img src="{{asset:home:images/a.png?blur=24&maxSize=256}}">', '<img src="{{asset:media/images/a.png?maxSize=64}}">']) {
      await expect(handler.invoke('show', [{ id: 'feed', html }], ctx('nyx'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/filter: blur/) });
    }
    for (const opts of [{ blur: 8 }, { maxSize: 256 }]) {
      await expect(handler.invoke('assetUrl', ['home:images/a.png', opts], ctx('nyx'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/filter: blur/) });
    }
    expect(backend.specs).toHaveLength(0);
  });

  it('passes URLs through the backend page URL (native helper views)', async () => {
    const { handler, homes } = make((u) => u.replace('rp-asset://', 'http://127.0.0.1:9/t/x/asset/'));
    expect(await handler.invoke('assetUrl', ['media/images/a.png', null], ctx('nyx'))).toBe('http://127.0.0.1:9/t/x/asset/com.x.p/media/images/a.png');
    expect(await handler.invoke('assetUrl', ['home:images/a.png', null], ctx('nyx'))).toBe(`http://127.0.0.1:9/t/x/asset/${homes.host('com.x.p/nyx')}/images/a.png`);
  });

  it('keeps hosts across a restart, so a URL a page holds still resolves', () => {
    const { homes, userData } = make();
    const h = homes.host('com.x.p/nyx');
    const again = new HomeAssetRoots(userData);
    expect(again.refFor(h)).toBe('com.x.p/nyx');
    expect(again.host('com.x.p/nyx')).toBe(h);
    expect(again.rootFor(h)).toBe(again.dirFor('com.x.p/nyx'));
    // Random, not derived from the character: a page cannot work out another character's host.
    expect(new HomeAssetRoots(fs.mkdtempSync(path.join(os.tmpdir(), 'rp-widget-home-')), { persist: false }).host('com.x.p/nyx')).not.toBe(h);
  });

  it('loads an asset-hosts.json an older build wrote with variant hosts, ignoring them', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-widget-home-'));
    dirs.push(userData);
    fs.writeFileSync(
      path.join(userData, ASSET_HOSTS_FILENAME),
      JSON.stringify({ homes: { 'home-0123456789ab': 'com.x.p/nyx' }, variants: { 'wvar-0123456789ab': { source: 'pack', packId: 'com.x.p' } } }),
    );
    const homes = new HomeAssetRoots(userData);
    expect(homes.host('com.x.p/nyx')).toBe('home-0123456789ab');
    expect(homes.rootFor('home-0123456789ab')).toBe(homes.dirFor('com.x.p/nyx'));
    expect(homes.rootFor('wvar-0123456789ab')).toBeUndefined();
    expect(homes.refFor('wvar-0123456789ab')).toBeUndefined();
  });
});

describe('ensureHomeAsset', () => {
  it('fetches a home file on first ask only, and leaves other hosts alone', async () => {
    const { homes } = make();
    const host = homes.host('com.x.p/nyx');
    const asked: string[] = [];
    const fetchHome = async (ref: string, rel: string, root: string) => {
      asked.push(`home ${ref} ${rel}`);
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'x');
      return file;
    };
    expect(await ensureHomeAsset(homes, 'com.x.p', 'media/a.png', fetchHome)).toBeNull();
    expect(await ensureHomeAsset(homes, 'home-000000000000', 'videos/v.mp4', fetchHome)).toBeNull();
    const got = await ensureHomeAsset(homes, host, 'videos/v.mp4', fetchHome);
    expect(got).toBe(path.join(homes.dirFor('com.x.p/nyx'), 'videos', 'v.mp4'));
    await ensureHomeAsset(homes, host, 'videos/v.mp4', fetchHome); // a Range request later: cached
    expect(asked).toEqual(['home com.x.p/nyx videos/v.mp4']);
  });
});
