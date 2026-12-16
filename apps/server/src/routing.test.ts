import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { assetFile, closePhoneMedia, phoneFlood, phoneOverlay, phonePip, setRemoteFileResolver } from './routing.js';

const context = { packId: 'com.example.pack', characterId: 'luna' } as ActionContext;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function roots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-routing-'));
  dirs.push(base);
  const pack = path.join(base, 'pack');
  const home = path.join(base, 'home');
  fs.mkdirSync(pack);
  fs.mkdirSync(path.join(home, 'voice'), { recursive: true });
  return { pack, home, files: { packRoot: () => pack, homeDir: () => home } };
}

describe('assetFile', () => {
  it('finds a home file named the way the dispatcher passes a home AssetRef (home:<path>)', () => {
    const { home, files } = roots();
    expect(assetFile('home:voice/a.wav', context, files)).toEqual({ file: path.join(home, 'voice/a.wav'), mime: 'audio/wav' });
    expect(assetFile({ source: 'home', path: 'voice/a.wav' }, context, files).file).toBe(path.join(home, 'voice/a.wav'));
  });

  it('keeps a plain path in the pack and a home path inside the home', () => {
    const { pack, files } = roots();
    expect(assetFile('sounds/a.mp3', context, files).file).toBe(path.join(pack, 'sounds/a.mp3'));
    expect(() => assetFile('home:../x.wav', context, files)).toThrow(/leaves the character home/);
    expect(() => assetFile('remote:a/b/c', context, files)).toThrow(/remote media item/);
  });

  it('serves a remote item from its local file once a source named one', () => {
    const { files } = roots();
    setRemoteFileResolver((p) => (p === 'rpchat.stash/library/scene:1' ? '/media/videos/1.mp4' : undefined));
    try {
      expect(assetFile('remote:rpchat.stash/library/scene:1', context, files)).toEqual({ file: '/media/videos/1.mp4', mime: 'video/mp4' });
      expect(assetFile({ source: 'remote', path: 'rpchat.stash/library/scene:1' }, context, files).file).toBe('/media/videos/1.mp4');
      expect(() => assetFile('remote:rpchat.stash/library/scene:2', context, files)).toThrow(/remote media item/);
    } finally {
      setRemoteFileResolver(undefined);
    }
  });
});

describe('phone windows', () => {
  type Call = { device: string; ability: string; method: string; args: Record<string, unknown> };
  function fakeGateway(abilities: string[] = ['overlay', 'pip']) {
    const calls: Call[] = [];
    const remembered: Array<{ windowId: string; info: Record<string, unknown> }> = [];
    let n = 0;
    let shows = 0;
    const gw = {
      calls,
      remembered,
      call: async (device: string, ability: string, method: string, args: Record<string, unknown>) => {
        calls.push({ device, ability, method, args });
        if (ability === 'overlay' && method === 'show') return { id: args.id, durationMs: args.durationMs, opacity: args.opacity, clamped: false, ...(shows++ === 1 ? { evicted: ['old'] } : {}) };
        return { id: args.id, muted: args.muted };
      },
      shareBlob: () => ({ blob: `asset:${++n}` }),
      shareFile: () => ({ blob: `asset:${++n}` }),
      livePhones: (ability: string) => (abilities.includes(ability) ? [{ id: 'ph1', name: 'Pixel' }] : []),
      rememberPhoneMedia: (_d: string, windowId: string, info: Record<string, unknown>) => remembered.push({ windowId, info }),
    };
    return gw as unknown as import('./gateway.js').ClientGateway & { calls: Call[]; remembered: typeof remembered };
  }
  const files = () => {
    const r = roots();
    fs.writeFileSync(path.join(r.pack, 'a.png'), 'x');
    fs.writeFileSync(path.join(r.pack, 'b.mp4'), 'x');
    fs.writeFileSync(path.join(r.home, 'voice', 'c.mp4'), 'x');
    return r.files;
  };

  it('a placed picture is a window up to a minute; without placement it is the 5 s flash', async () => {
    const gw = fakeGateway();
    const f = files();
    const placed = (await phoneOverlay(gw, 'ph1', 'showImage', ['a.png', { position: 'top-left', width: 0.3, durationMs: 90_000, opacity: 1 }], context, f)) as Record<string, unknown>;
    expect(gw.calls[0]!.args).toMatchObject({ placement: { position: 'top-left', width: 0.3 }, durationMs: 60_000, opacity: 0.8 });
    expect(placed).toMatchObject({ kind: 'image', device: 'ph1', clamped: true, clampedFields: ['durationMs', 'opacity'] });
    expect(placed.id).toBe(`phone-overlay:ph1:${gw.calls[0]!.args.id}`);
    expect(gw.remembered[0]!.info).toMatchObject({ mediaId: placed.id, asset: 'a.png', packId: 'com.example.pack', kind: 'image' });
    await phoneOverlay(gw, 'ph1', 'showImage', ['a.png', { durationMs: 90_000 }], context, f);
    expect(gw.calls[1]!.args).toMatchObject({ durationMs: 5000 });
    expect(gw.calls[1]!.args.placement).toBeUndefined();
  });

  it('playVideo on a phone is a muted clip window; a tap-to-close window may be opaque', async () => {
    const gw = fakeGateway();
    const v = (await phoneOverlay(gw, 'ph1', 'playVideo', ['home:voice/c.mp4', { tapToClose: true, opacity: 1 }], context, files())) as Record<string, unknown>;
    expect(gw.calls[0]!.args).toMatchObject({ video: true, loop: false, tapToClose: true, opacity: 1, durationMs: 60_000 });
    expect(v).toMatchObject({ kind: 'video', asset: 'home:voice/c.mp4' });
    await expect(phoneOverlay(gw, 'ph1', 'playVideo', ['a.png', {}], context, files())).rejects.toThrow(/needs a video/);
    await expect(phoneOverlay(gw, 'ph1', 'showImage', ['a.png', { position: 'middle' }], context, files())).rejects.toThrow(/position must be one of/);
  });

  it('an app without windows is told to update; overlays off says so', async () => {
    await expect(phoneOverlay(fakeGateway(['overlay']), 'ph1', 'playVideo', ['b.mp4', {}], context, files())).rejects.toMatchObject({ details: { reason: 'update-app' } });
    await expect(phonePip(fakeGateway([]), 'ph1', ['b.mp4', {}], context, files())).rejects.toMatchObject({ details: { reason: 'ability-off' } });
    // The flash still works on an older app.
    await expect(phoneOverlay(fakeGateway(['overlay']), 'ph1', 'showImage', ['a.png', {}], context, files())).resolves.toMatchObject({ kind: 'image' });
  });

  it('flood shows each item by its type, random by default, and reports evicted windows', async () => {
    const gw = fakeGateway();
    const r = (await phoneFlood(gw, 'ph1', [{ items: ['a.png', { asset: 'b.mp4', x: 0.5, y: 0.2, width: 0.4 }], durationMs: 8000 }], context, files())) as { items: Array<Record<string, unknown>> };
    expect(r.items.map((i) => i.kind)).toEqual(['image', 'video']);
    expect(gw.calls[0]!.args).toMatchObject({ placement: { position: 'random' }, durationMs: 8000 });
    expect(gw.calls[1]!.args).toMatchObject({ video: true, placement: { x: 0.5, y: 0.2, width: 0.4 }, durationMs: 8000 });
    expect(r.items[1]!.evicted).toEqual(['phone-overlay:ph1:old']);
    await expect(phoneFlood(gw, 'ph1', [{ items: Array.from({ length: 11 }, () => 'a.png') }], context, files())).rejects.toThrow(/at most 10/);
  });

  it('pip: muted and looping by default, closed through media.close', async () => {
    const gw = fakeGateway();
    const p = (await phonePip(gw, 'ph1', ['b.mp4', { position: 'bottom-right', width: 0.45 }], context, files())) as Record<string, unknown>;
    expect(gw.calls[0]).toMatchObject({ ability: 'pip', method: 'show', args: { muted: true, loop: true, placement: { position: 'bottom-right', width: 0.45 } } });
    expect(p).toMatchObject({ kind: 'video', muted: true, device: 'ph1' });
    expect(await closePhoneMedia(gw, p)).toBe(true);
    expect(gw.calls[1]).toMatchObject({ ability: 'pip', method: 'hide', args: { id: gw.calls[0]!.args.id } });
  });
});
