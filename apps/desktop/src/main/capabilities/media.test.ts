import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionContext, AppSettings, HostEvent, LoadedPack, MediaCommand, MediaConcurrencySettings, MediaWindowEvent, MonitorInfo, OverlayUpdate } from '@rp/shared';
import type { DisplayBackend, OverlayEvent, OverlayHandle, OverlaySpec, OverlayWindowLike } from '../display/backend.js';
import { MediaManager, mediaLimits } from './media.js';
import { HomeAssetRoots, characterHomeDir } from './files.js';
import { RemoteMediaCache } from './remote-media.js';
import type { RemoteMediaFiles } from './remote-media.js';

/** Minimal listener registry (importing the Electron backend's one here would enter its import cycle first). */
class OverlayEvents {
  private readonly listeners = new Map<string, Set<(detail?: unknown) => void>>();
  on(event: OverlayEvent, listener: (detail?: unknown) => void): () => void {
    const set = this.listeners.get(event) ?? new Set();
    this.listeners.set(event, set);
    set.add(listener);
    return () => set.delete(listener);
  }
  emit(event: OverlayEvent, detail?: unknown): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(detail);
  }
}

const MONITOR: MonitorInfo = { id: 'm0', name: 'Main', index: 0, primary: true, x: 0, y: 0, width: 1920, height: 1080, scale: 1, hasCursor: true };
const SECOND: MonitorInfo = { id: 'm1', name: 'Side', index: 1, primary: false, x: 1920, y: 0, width: 1280, height: 1024, scale: 1, hasCursor: false };

class FakeHandle implements OverlayHandle {
  readonly events = new OverlayEvents();
  readonly updates: OverlayUpdate[] = [];
  closed = false;
  constructor(readonly id: string) {}
  async update(patch: OverlayUpdate): Promise<void> {
    this.updates.push(patch);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.events.emit('closed', { reason: 'api' });
  }
  async send(_command: MediaCommand): Promise<void> {}
  on(event: OverlayEvent, listener: (detail?: unknown) => void): () => void {
    return this.events.on(event, listener);
  }
}

let root: string;
let userData: string;
/** The character home of `ctx` below, with one file of each kind in it. */
let home: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-media-test-'));
  fs.mkdirSync(path.join(root, 'media'), { recursive: true });
  fs.writeFileSync(path.join(root, 'media', 'a.png'), 'x');
  fs.writeFileSync(path.join(root, 'media', 'v.webm'), 'x');
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-media-userdata-'));
  home = characterHomeDir(userData, 'com.x.p/c');
  fs.mkdirSync(path.join(home, 'webcam'), { recursive: true });
  fs.writeFileSync(path.join(home, 'webcam', 'shot.png'), 'x');
  fs.writeFileSync(path.join(home, 'webcam', 'clip.webm'), 'x');
  fs.writeFileSync(path.join(home, 'hum.mp3'), 'x');
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
});

/** The hidden audio window, enough of it for the manager: `play-audio`/`close` in, reports out. */
class FakeAudioWindow {
  readonly sent: MediaCommand[] = [];
  private report: ((event: MediaWindowEvent) => void) | undefined;
  async whenReady(): Promise<void> {}
  send(command: MediaCommand): void {
    this.sent.push(command);
  }
  onReport(listener: (event: MediaWindowEvent) => void): void {
    this.report = listener;
  }
  onClosed(): void {}
  isDestroyed(): boolean {
    return false;
  }
  end(id: string): void {
    this.report?.({ type: 'ended', id });
  }
}

function make(
  monitors: MonitorInfo[] = [MONITOR],
  media?: Partial<MediaConcurrencySettings>,
  video?: { playable(file: string): Promise<{ file: string; url: string } | undefined> },
  remote?: RemoteMediaFiles,
  nativeMediaDecode?: boolean,
) {
  const specs: OverlaySpec[] = [];
  const handles: FakeHandle[] = [];
  const backend: DisplayBackend = {
    name: 'fake',
    ...(nativeMediaDecode !== undefined ? { nativeMediaDecode } : {}),
    info: () => ({ name: 'fake', platform: 'linux', windowSystem: 'x11', supports: { layers: ['top', 'bottom'], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true } }),
    monitors: async () => monitors,
    createOverlay: async (spec) => {
      specs.push(spec);
      const h = new FakeHandle(spec.id);
      handles.push(h);
      return h;
    },
    closeAll: async () => undefined,
    dispose: async () => undefined,
  };
  const events: HostEvent[] = [];
  const pack = { root, manifest: { id: 'com.x.p', mediaRoot: 'media' }, assets: [] } as unknown as LoadedPack;
  const audio = new FakeAudioWindow();
  const homes = new HomeAssetRoots(userData);
  const manager = new MediaManager({
    backend: () => backend,
    audioWindow: () => audio as unknown as OverlayWindowLike,
    packs: { getLoaded: () => pack },
    homes,
    settings: async () => ({ mediaAlwaysOnTop: true, ...(media ? { media } : {}) }) as AppSettings,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    emit: (e) => events.push(e),
    ...(video ? { video } : {}),
    ...(remote ? { remote } : {}),
  });
  return { media: manager, specs, handles, events, audio, homes, pack };
}

/** Let the admission chain and the fire-and-forget queue pump settle. */
const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'c', sessionId: 's', packRoot: '', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const summary = (e: HostEvent) => [e.name, (e.data as { mediaId: string }).mediaId, (e.data as { reason?: string }).reason];

describe('MediaManager host events', () => {
  it('reports media-clicked and media-closed (with the page reason) for a shown image, keeping closeOnClick for the page', async () => {
    const { media, specs, handles, events } = make();
    const h = await media.show('image', ctx, 'media/a.png', { closeOnClick: false, width: 100 });
    expect(specs[0]?.page).toEqual({ closeOnClick: false });
    handles[0]!.events.emit('clicked');
    handles[0]!.events.emit('clicked');
    expect(events.map(summary)).toEqual([
      ['media-clicked', h.id, undefined],
      ['media-clicked', h.id, undefined],
    ]);
    expect(events[0]?.data).toEqual({ mediaId: h.id, asset: 'media/a.png', packId: 'com.x.p', kind: 'image', characterRef: 'com.x.p/c' });
    handles[0]!.events.emit('closed', { reason: 'click' });
    expect(events.map(summary).at(-1)).toEqual(['media-closed', h.id, 'click']);
    expect(media.list()).toEqual([]);
    // a duplicate close report is harmless and reports nothing twice
    handles[0]!.events.emit('closed', { reason: 'click' });
    await media.close(h.id);
    expect(events).toHaveLength(3);
  });

  it('reports api for its own closes, timeout for the image timer, ended for a finished video and error for failures', async () => {
    const { media, handles, events } = make();
    const api = await media.show('image', ctx, 'media/a.png', {});
    await media.close(api.id);
    expect(handles[0]!.closed).toBe(true);
    const timed = await media.show('image', ctx, 'media/a.png', { durationMs: 5 });
    await new Promise((r) => setTimeout(r, 300)); // the manager's own timer fires 250 ms after durationMs
    const video = await media.show('video', ctx, 'media/v.webm', {});
    handles[2]!.events.emit('ended');
    await new Promise((r) => setTimeout(r, 0));
    const broken = await media.show('image', ctx, 'media/a.png', {});
    handles[3]!.events.emit('error', 'boom');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.map(summary)).toEqual([
      ['media-closed', api.id, 'api'],
      ['media-closed', timed.id, 'timeout'],
      ['media-closed', video.id, 'ended'],
      ['media-closed', broken.id, 'error'],
    ]);
    expect(media.list()).toEqual([]);
  });

  it('stops a timed video or sound when its durationMs runs out, mid-playback', async () => {
    const { media, handles, audio, events } = make();
    const video = await media.show('video', ctx, 'media/v.webm', { durationMs: 20, loop: true });
    const song = await media.playAudio(ctx, 'media/song.mp3', { durationMs: 20, loop: true });
    const untimed = await media.playAudio(ctx, 'media/song.mp3', { durationMs: -5 });
    // The pages are not told: the manager's own timer is the one that stops them.
    expect(audio.sent.map((c) => (c.type === 'play-audio' ? c.options : undefined))).toEqual([{ loop: true }, {}]);
    await new Promise((r) => setTimeout(r, 60));
    expect(handles[0]!.closed).toBe(true);
    expect(audio.sent.filter((c) => c.type === 'close').map((c) => (c as { id: string }).id)).toEqual([song.id]);
    expect(events.map(summary)).toEqual([
      ['media-closed', video.id, 'timeout'],
      ['media-closed', song.id, 'timeout'],
    ]);
    expect(media.list().map((h) => h.id)).toEqual([untimed.id]);
  });

  it('closeAll reports api for every item of the character', async () => {
    const { media, events } = make();
    const a = await media.show('image', ctx, 'media/a.png', {});
    const b = await media.show('image', ctx, 'media/a.png', {});
    await media.closeAll('com.x.p/c');
    expect(events.map(summary)).toEqual([
      ['media-closed', a.id, 'api'],
      ['media-closed', b.id, 'api'],
    ]);
  });
});

describe('MediaManager.overlay', () => {
  it('covers every screen with one item: click-through, overlay layer, one handle for all of them', async () => {
    const { media, specs, handles, events } = make([MONITOR, SECOND]);
    const h = await media.overlay(ctx, 'media/a.png', { opacity: 0.4 });
    expect(specs.map((s) => [s.kind, s.options.monitor.id, s.options.width, s.options.height])).toEqual([
      ['fullscreen', 'm0', 1920, 1080],
      ['fullscreen', 'm1', 1280, 1024],
    ]);
    expect(specs.every((s) => s.options.clickThrough && s.options.layer === 'overlay' && s.options.opacity === 0.4)).toBe(true);
    expect(specs.map((s) => s.fullscreen)).toEqual([
      { media: 'image', opacity: 0.4 },
      { media: 'image', opacity: 0.4 },
    ]);
    // One item, whatever the screen count; closing it takes every screen down and reports once.
    expect(media.list()).toEqual([h]);
    await media.close(h.id);
    expect(handles.map((x) => x.closed)).toEqual([true, true]);
    expect(events.map(summary)).toEqual([['media-closed', h.id, 'api']]);
  });

  it('defaults a video to volume 0.5 and plays the sound on one screen only', async () => {
    const { media, specs } = make([SECOND, MONITOR]); // the cursor is on MONITOR
    await media.overlay(ctx, 'media/v.webm', {});
    expect(specs.map((s) => s.options.monitor.id)).toEqual(['m0', 'm1']);
    expect(specs.map((s) => s.fullscreen)).toEqual([
      { media: 'video', opacity: 0.25, volume: 0.5, loop: false, muted: false },
      { media: 'video', opacity: 0.25, volume: 0, loop: false, muted: true },
    ]);
  });

  it('takes one screen when asked, and loops a timed video for its duration', async () => {
    const { media, specs, events } = make([MONITOR, SECOND]);
    const h = await media.overlay(ctx, 'media/v.webm', { monitor: 'Side', durationMs: 20, volume: 2, opacity: 0.9 });
    expect(specs.map((s) => s.options.monitor.id)).toEqual(['m1']);
    expect(specs[0]?.fullscreen).toEqual({ media: 'video', opacity: 0.9, volume: 1, loop: true, muted: false });
    await new Promise((r) => setTimeout(r, 60));
    expect(events.map(summary)).toEqual([['media-closed', h.id, 'timeout']]);
  });

  it('closes every screen when one of them goes away, and ends with the video', async () => {
    const { media, handles, events } = make([MONITOR, SECOND]);
    const gone = await media.overlay(ctx, 'media/a.png', {});
    handles[1]!.events.emit('closed', { reason: 'api' });
    await new Promise((r) => setTimeout(r, 0));
    expect(handles[0]!.closed).toBe(true);
    const video = await media.overlay(ctx, 'media/v.webm', {});
    handles[2]!.events.emit('ended');
    await new Promise((r) => setTimeout(r, 0));
    expect(events.map(summary)).toEqual([
      ['media-closed', gone.id, 'api'],
      ['media-closed', video.id, 'ended'],
    ]);
    expect(media.list()).toEqual([]);
  });

  it('only fades on update: the overlay keeps its screens, its size and its click-through', async () => {
    const { media, handles } = make([MONITOR, SECOND]);
    const h = await media.overlay(ctx, 'media/a.png', {});
    await media.update(h.id, { opacity: 0.1, width: 100, monitor: 'primary', clickThrough: false });
    expect(handles.map((x) => x.updates)).toEqual([[{ opacity: 0.1 }], [{ opacity: 0.1 }]]);
  });

  it('refuses an asset that is neither image nor video', async () => {
    const { media } = make();
    await expect(media.overlay(ctx, 'media/song.mp3', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('mediaLimits', () => {
  it('defaults to no cap, and keeps only non-negative whole numbers', () => {
    expect(mediaLimits(undefined)).toEqual({ maxConcurrent: { image: 0, video: 0, audio: 0 }, maxQueued: { image: 8, video: 8, audio: 8 } });
    expect(mediaLimits({ maxConcurrent: { image: 2.4, video: -2, audio: Number.NaN } as never, maxQueued: { video: 0 } as never })).toEqual({
      maxConcurrent: { image: 2, video: 0, audio: 0 },
      maxQueued: { image: 8, video: 0, audio: 8 },
    });
    // -1 is "unlimited" and is kept as is.
    expect(mediaLimits({ maxConcurrent: { image: -1 } as never, maxQueued: { video: -1 } as never })).toEqual({
      maxConcurrent: { image: -1, video: 0, audio: 0 },
      maxQueued: { image: 8, video: -1, audio: 8 },
    });
  });
});

describe('MediaManager media limits', () => {
  it('starts what fits, queues the rest per kind, and hands the slot on as each one closes', async () => {
    const { media, handles, events } = make([MONITOR], { maxConcurrent: { image: 0, video: 1, audio: 0 } });
    // Three videos with room for one: all three calls return at once, only the first is playing.
    const [a, b, c] = await Promise.all([media.show('video', ctx, 'media/v.webm', {}), media.show('video', ctx, 'media/v.webm', {}), media.show('video', ctx, 'media/v.webm', {})]);
    expect([a?.state, b?.state, c?.state]).toEqual(['open', 'queued', 'queued']);
    expect(handles).toHaveLength(1);
    expect(media.list().map((h) => h.state)).toEqual(['open', 'queued', 'queued']);
    // An image is a different kind and is not held up by the videos.
    const pic = await media.show('image', ctx, 'media/a.png', {});
    expect(pic.state).toBe('open');

    handles[0]!.events.emit('ended'); // closeOnEnd → the first video goes, the second takes its place
    await settle();
    expect(handles).toHaveLength(3); // video a, the image, video b
    expect(events.map(summary)).toEqual([
      ['media-closed', a!.id, 'ended'],
      ['media-started', b!.id, undefined],
    ]);
    handles[2]!.events.emit('ended');
    await settle();
    expect(events.map(summary).slice(2)).toEqual([
      ['media-closed', b!.id, 'ended'],
      ['media-started', c!.id, undefined],
    ]);
    expect(media.list().map((h) => h.state)).toEqual(['open', 'open']); // the image and video c
  });

  it('refuses only when the queue is full too, and names both numbers', async () => {
    const { media } = make([MONITOR], { maxConcurrent: { image: 1, video: 0, audio: 0 }, maxQueued: { image: 1, video: 8, audio: 8 } });
    await media.show('image', ctx, 'media/a.png', {});
    await media.show('image', ctx, 'media/a.png', {}); // the one queue slot
    await expect(media.show('image', ctx, 'media/a.png', {})).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { kind: 'image', maxConcurrent: 1, maxQueued: 1 } });
  });

  it('takes -1 as no cap on either side', async () => {
    const open = make([MONITOR], { maxConcurrent: { image: -1, video: 0, audio: 0 }, maxQueued: { image: 0, video: 8, audio: 8 } });
    for (let i = 0; i < 5; i++) expect(await open.media.show('image', ctx, 'media/a.png', {})).toMatchObject({ state: 'open' });
    const queued = make([MONITOR], { maxConcurrent: { image: 1, video: 0, audio: 0 }, maxQueued: { image: -1, video: 8, audio: 8 } });
    await queued.media.show('image', ctx, 'media/a.png', {});
    for (let i = 0; i < 20; i++) expect(await queued.media.show('image', ctx, 'media/a.png', {})).toMatchObject({ state: 'queued' });
  });

  it('closes a queued item out of the queue without ever showing it, and update changes how it opens', async () => {
    const { media, specs, events } = make([MONITOR], { maxConcurrent: { image: 1, video: 0, audio: 0 } });
    const open = await media.show('image', ctx, 'media/a.png', {});
    const waiting = await media.show('image', ctx, 'media/a.png', { opacity: 1 });
    const dropped = await media.show('image', ctx, 'media/a.png', {});
    await media.update(waiting.id, { opacity: 0.2 });
    await media.close(dropped.id);
    expect(events.map(summary)).toEqual([['media-closed', dropped.id, 'api']]);
    expect(specs).toHaveLength(1); // nothing was ever put on screen for either queued item

    await media.close(open.id);
    await settle();
    expect(specs).toHaveLength(2);
    expect(specs[1]?.options.opacity).toBe(0.2); // the patch it was given while it waited
    expect(events.map(summary).slice(1)).toEqual([
      ['media-closed', open.id, 'api'],
      ['media-started', waiting.id, undefined],
    ]);
  });

  it('closeAll empties the queue as well as the screen', async () => {
    const { media, events } = make([MONITOR], { maxConcurrent: { image: 1, video: 0, audio: 0 } });
    const open = await media.show('image', ctx, 'media/a.png', {});
    const waiting = await media.show('image', ctx, 'media/a.png', {});
    await media.closeAll('com.x.p/c');
    await settle();
    expect(events.map(summary)).toEqual([
      ['media-closed', waiting.id, 'api'],
      ['media-closed', open.id, 'api'],
    ]);
    expect(media.list()).toEqual([]);
  });

  it('counts a full-screen overlay as its own kind, and queues audio behind audio', async () => {
    const { media, specs, audio, events } = make([MONITOR, SECOND], { maxConcurrent: { image: 1, video: 0, audio: 1 } });
    const wash = await media.overlay(ctx, 'media/a.png', {}); // one item, two screens, one image slot
    expect(wash.state).toBe('open');
    expect(specs).toHaveLength(2);
    expect((await media.show('image', ctx, 'media/a.png', {})).state).toBe('queued');

    const song = await media.playAudio(ctx, 'media/song.mp3', { volume: 0.5 });
    const next = await media.playAudio(ctx, 'media/song.mp3', {});
    expect([song.state, next.state]).toEqual(['open', 'queued']);
    expect(audio.sent).toHaveLength(1);
    audio.end(song.id);
    await settle();
    expect(audio.sent.map((c) => c.type)).toEqual(['play-audio', 'play-audio']);
    expect(events.map(summary)).toEqual([
      ['media-closed', song.id, 'ended'],
      ['media-started', next.id, undefined],
    ]);
  });
});

describe('MediaManager remote assets', () => {
  const REMOTE_URL = /^rp-asset:\/\/app\.rpchat\.remote\/[a-f0-9]{32}\./;

  /** A remote media cache over a fake source whose items are tiny files served by a fake fetch. */
  function remoteCache() {
    const fetched: string[] = [];
    const cache = new RemoteMediaCache({
      dir: path.join(userData, 'remote-media'),
      locate: async (assetPath) => ({ location: { url: `https://photos.example/${assetPath.split('/').pop()}` } }),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      fetch: (async (url: string) => {
        fetched.push(url);
        const type = url.endsWith('clip') ? 'video/webm' : url.endsWith('song') ? 'audio/mpeg' : 'image/png';
        return new Response('bytes', { headers: { 'content-type': type } });
      }) as typeof fetch,
    });
    return { cache, fetched };
  }

  it('downloads a remote item on the first show and serves it from the cache after that', async () => {
    const { cache, fetched } = remoteCache();
    const { media, specs } = make([MONITOR], undefined, undefined, cache);
    const shown = await media.show('image', ctx, 'remote:com.test.photos/albums/pic', {});
    expect(shown.asset).toBe('remote:com.test.photos/albums/pic');
    expect(specs[0]!.assetUrl).toMatch(REMOTE_URL);
    expect(specs[0]!.file.endsWith('.png')).toBe(true);
    expect(fs.readFileSync(specs[0]!.file, 'utf8')).toBe('bytes');
    await media.show('image', ctx, 'remote:com.test.photos/albums/pic', {});
    expect(specs[1]!.file).toBe(specs[0]!.file);
    expect(fetched).toEqual(['https://photos.example/pic']);
  });

  it('tells an overlay\'s kind from the download, and plays remote audio', async () => {
    const { cache } = remoteCache();
    const { media, specs, audio } = make([MONITOR], undefined, undefined, cache);
    await media.overlay(ctx, 'remote:com.test.photos/albums/clip', {});
    expect(specs[0]).toMatchObject({ kind: 'fullscreen' });
    expect(specs[0]!.assetUrl).toMatch(/\.webm$/);
    await expect(media.overlay(ctx, 'remote:com.test.photos/albums/song', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await media.playAudio(ctx, 'remote:com.test.photos/albums/song', {});
    expect((audio.sent.at(-1) as { url: string }).url).toMatch(/\.mp3$/);
  });

  it('refuses remote items when the app has no cache for them', async () => {
    const { media, specs } = make();
    await expect(media.show('image', ctx, 'remote:com.test.photos/albums/pic', {})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(specs).toEqual([]);
  });
});

describe('MediaManager home assets', () => {
  const HOME_URL = /^rp-asset:\/\/home-[a-f0-9]{12}\//;

  it('shows a file from the character home, serving it from the home directory under its own asset host', async () => {
    const { media, specs, homes } = make();
    const shown = await media.show('image', ctx, 'home:webcam/shot.png', { durationMs: 5000 });
    expect(shown.state).toBe('open');
    // The page loads it over rp-asset://, and that host resolves to this character's home.
    const url = specs[0]!.assetUrl;
    expect(url).toMatch(HOME_URL);
    expect(url.endsWith('/webcam/shot.png')).toBe(true);
    expect(homes.rootFor(new URL(url).hostname)).toBe(home);
    expect(specs[0]!.file).toBe(path.join(home, 'webcam', 'shot.png'));
    // The handle keeps the argument as given, so events and list() say where the file came from.
    expect(shown.asset).toBe('home:webcam/shot.png');
    expect(media.list().map((h) => h.asset)).toEqual(['home:webcam/shot.png']);
  });

  it('washes a home video over the screens and plays home audio through the audio window', async () => {
    const { media, specs, audio } = make();
    await media.overlay(ctx, 'home:webcam/clip.webm', { opacity: 0.3 });
    expect(specs[0]!.kind).toBe('fullscreen');
    expect(specs[0]!.assetUrl).toMatch(HOME_URL);

    await media.playAudio(ctx, 'home:hum.mp3', { volume: 0.4 });
    expect(audio.sent[0]).toMatchObject({ type: 'play-audio', options: { volume: 0.4 } });
    expect((audio.sent[0] as { url: string }).url).toMatch(HOME_URL);
  });

  it('refuses a home file that is not there and one that tries to leave the home', async () => {
    const { media, specs } = make();
    await expect(media.show('image', ctx, 'home:webcam/missing.png', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(media.playAudio(ctx, 'home:../../escape.mp3', {})).rejects.toMatchObject({ code: 'PATH_ESCAPE' });
    // Neither took a slot or opened anything.
    expect(specs).toEqual([]);
    expect(media.list()).toEqual([]);
  });

  it('keeps pack assets on the pack host', async () => {
    const { media, specs } = make();
    await media.show('image', ctx, 'media/a.png', {});
    expect(specs[0]!.assetUrl).toBe('rp-asset://com.x.p/media/a.png');
    expect(specs[0]!.file).toBe(path.join(root, 'media', 'a.png'));
  });
});

describe('MediaManager video conversion', () => {
  /** Stands in for `VideoCompat`: only `phone.mov` needs converting here. */
  const compat = (asked: string[], fail = false) => ({
    playable: async (file: string) => {
      asked.push(file);
      if (fail) throw new Error('ffmpeg exploded');
      return file.endsWith('phone.mov') ? { file: '/cache/abc.mp4', url: 'rp-asset://app.rpchat.video/abc.mp4' } : undefined;
    },
  });

  it('opens the converted stand-in, while the asset the character named stays the asset', async () => {
    const asked: string[] = [];
    const { media, specs } = make([MONITOR], undefined, compat(asked));
    const handle = await media.show('video', ctx, 'media/phone.mov', {});
    expect(asked).toEqual([path.join(root, 'media', 'phone.mov')]);
    expect(specs[0]!.file).toBe('/cache/abc.mp4');
    expect(specs[0]!.assetUrl).toBe('rp-asset://app.rpchat.video/abc.mp4');
    expect(specs[0]!.asset).toBe('media/phone.mov');
    expect(handle.asset).toBe('media/phone.mov');
    expect(media.list()[0]?.asset).toBe('media/phone.mov');
  });

  it('converts for a full-screen overlay too, and leaves a playable video alone', async () => {
    const asked: string[] = [];
    const { media, specs } = make([MONITOR], undefined, compat(asked));
    await media.overlay(ctx, 'media/phone.mov', {});
    expect(specs[0]!.assetUrl).toBe('rp-asset://app.rpchat.video/abc.mp4');
    await media.show('video', ctx, 'media/v.webm', {});
    expect(specs[1]!.assetUrl).toBe('rp-asset://com.x.p/media/v.webm');
    expect(specs[1]!.file).toBe(path.join(root, 'media', 'v.webm'));
  });

  it('never asks about an image or a sound', async () => {
    const asked: string[] = [];
    const { media } = make([MONITOR], undefined, compat(asked));
    await media.show('image', ctx, 'media/a.png', {});
    await media.playAudio(ctx, 'home:hum.mp3', {});
    expect(asked).toEqual([]);
  });

  it('plays the original when the converter itself fails', async () => {
    const asked: string[] = [];
    const { media, specs } = make([MONITOR], undefined, compat(asked, true));
    await media.show('video', ctx, 'media/phone.mov', {});
    expect(specs[0]!.assetUrl).toBe('rp-asset://com.x.p/media/phone.mov');
  });

  it('skips VideoCompat.playable when backend.nativeMediaDecode is true and still runs it when false', async () => {
    fs.writeFileSync(path.join(root, 'media', 'phone.mov'), 'x');
    const nativeAsked: string[] = [];
    const native = make([MONITOR], undefined, compat(nativeAsked), undefined, true);
    await native.media.show('video', ctx, 'media/phone.mov', {});
    await native.media.overlay(ctx, 'media/phone.mov', {});
    expect(nativeAsked).toEqual([]);
    expect(native.specs[0]!.file).toBe(path.join(root, 'media', 'phone.mov'));
    expect(native.specs[0]!.assetUrl).toBe('rp-asset://com.x.p/media/phone.mov');
    expect(native.specs[1]!.file).toBe(path.join(root, 'media', 'phone.mov'));

    const nonNativeAsked: string[] = [];
    const nonNative = make([MONITOR], undefined, compat(nonNativeAsked), undefined, false);
    await nonNative.media.show('video', ctx, 'media/phone.mov', {});
    expect(nonNativeAsked).toEqual([path.join(root, 'media', 'phone.mov')]);
    expect(nonNative.specs[0]!.file).toBe('/cache/abc.mp4');
  });
});

describe('MediaManager across a restart', () => {
  it('snapshots open and queued items with their latest options, keeps only looping sound, and the time a timed image has left', async () => {
    const { media } = make([MONITOR], { maxConcurrent: { image: 0, video: 1, audio: 0 } });
    const image = await media.show('image', ctx, 'media/a.png', { durationMs: 10_000, x: 5, y: 6 });
    const video = await media.show('video', ctx, 'media/v.webm', { loop: true });
    const waiting = await media.show('video', ctx, 'media/v.webm', { muted: true });
    await media.playAudio(ctx, 'media/v.webm', {});
    const music = await media.playAudio(ctx, 'media/v.webm', { loop: true });
    await media.update(video.id, { opacity: 0.5 });
    const startedAt = Date.parse(media.items_().find((i) => i.id === image.id)!.startedAt);
    const records = media.snapshot(startedAt + 4_000);
    expect(records.map((r) => [r.id, r.mode, r.kind])).toEqual([
      [image.id, 'show', 'image'],
      [video.id, 'show', 'video'],
      [music.id, 'audio', 'audio'],
      [waiting.id, 'show', 'video'],
    ]);
    expect(records[0]).toMatchObject({ asset: 'media/a.png', packId: 'com.x.p', characterId: 'c', sessionId: 's', trigger: ctx.trigger, options: { durationMs: 6_000, x: 5, y: 6 } });
    expect(records[1]?.options).toEqual({ loop: true, opacity: 0.5 });
    expect(records[3]?.options).toEqual({ muted: true });
    // An image with under a second left is not worth bringing back.
    expect(media.snapshot(startedAt + 9_500).map((r) => r.id)).not.toContain(image.id);
  });

  it('opens the records again under their old ids, skipping any whose character is gone or whose asset no longer resolves', async () => {
    const before = make();
    const shown = await before.media.show('image', ctx, 'media/a.png', { caption: 'hi' });
    const overlay = await before.media.overlay(ctx, 'media/v.webm', { opacity: 0.4 });
    const records = [...before.media.snapshot(), { ...before.media.snapshot()[0]!, id: 'gone', characterId: 'nobody' }, { ...before.media.snapshot()[0]!, id: 'missing', asset: 'media/nope.png' }];
    const after = make();
    const restored = await after.media.restore(records, async (r) => (r.characterId === 'c' ? { ...ctx, sessionId: r.sessionId, trigger: r.trigger } : undefined));
    expect(restored).toBe(2);
    expect(after.media.list().map((h) => h.id)).toEqual([shown.id, overlay.id]);
    expect(after.specs[0]?.page).toEqual({ caption: 'hi' });
    expect(after.specs[1]).toMatchObject({ kind: 'fullscreen', options: { opacity: 0.4 } });
  });
});

/** A silent mono 8 kHz PCM WAV this many seconds long. */
function silentWav(seconds: number): Buffer {
  const data = Buffer.alloc(seconds * 8000 * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

describe('MediaManager playlists and analyze', () => {
  beforeAll(() => {
    fs.writeFileSync(path.join(root, 'media', 'one.wav'), silentWav(2));
    fs.writeFileSync(path.join(root, 'media', 'two.wav'), silentWav(1));
  });

  it('plays tracks in order as audio items, raising media-track, and ends with media-playlist-ended', async () => {
    const { media, audio, events } = make();
    const list = await media.playPlaylist(ctx, ['media/one.wav', 'media/two.wav'], { volume: 0.3 });
    expect(list).toMatchObject({ count: 2 });
    expect(audio.sent).toHaveLength(1);
    expect(audio.sent[0]).toMatchObject({ type: 'play-audio', options: { volume: 0.3 } });
    audio.end(list.mediaId!);
    await settle();
    expect(audio.sent).toHaveLength(2);
    const second = (audio.sent[1] as { id: string }).id;
    audio.end(second);
    await settle();
    const names = events.map((e) => e.name);
    expect(names).toEqual(['media-track', 'media-closed', 'media-track', 'media-closed', 'media-playlist-ended']);
    expect(events[0]?.data).toMatchObject({ index: 0, asset: 'media/one.wav', mediaId: list.mediaId, count: 2, packId: 'com.x.p', characterRef: 'com.x.p/c' });
    expect(events.at(-1)?.data).toMatchObject({ playlistId: list.id, reason: 'ended', characterRef: 'com.x.p/c' });
  });

  it('crossfades with fade options on the page, and a new playlist or closeAll stops the old one', async () => {
    const { media, audio, events } = make();
    const first = await media.playPlaylist(ctx, ['media/one.wav', 'media/two.wav'], { crossfadeMs: 500, loop: true });
    expect(audio.sent[0]).toMatchObject({ options: { fadeOutMs: 500 } });
    const second = await media.playPlaylist(ctx, ['media/two.wav'], {});
    expect(events.find((e) => e.name === 'media-playlist-ended')?.data).toMatchObject({ playlistId: first.id, reason: 'stopped' });
    expect(media.list().map((h) => h.id)).toEqual([second.mediaId]);
    expect(await media.stopPlaylist('com.x.p/c', 'not-this-one')).toBe(false);
    await media.closeAll('com.x.p/c');
    expect(events.filter((e) => e.name === 'media-playlist-ended').map((e) => (e.data as { playlistId: string }).playlistId)).toEqual([first.id, second.id]);
    expect(media.list()).toEqual([]);
  });

  it('analyze reads the length from the file and the bpm from the pack index', async () => {
    const { media, pack } = make();
    pack.assets.push({ path: 'media/one.wav', kind: 'audio', bytes: 1, mime: 'audio/wav', tags: [], bpm: 128 });
    await expect(media.analyze(ctx, 'media/one.wav')).resolves.toEqual({ asset: 'media/one.wav', kind: 'audio', durationMs: 2000, bpm: 128 });
    await expect(media.analyze(ctx, 'media/two.wav')).resolves.toMatchObject({ durationMs: 1000, bpm: null });
  });

  it('analyze reports dimensions and length for video assets', async () => {
    const { media } = make();
    const realWebm = path.resolve(process.cwd(), '../../examples/packs/luna/media/video/testcard.webm');
    fs.copyFileSync(realWebm, path.join(root, 'media', 'real.webm'));
    await expect(media.analyze(ctx, 'media/real.webm')).resolves.toEqual({
      asset: 'media/real.webm',
      kind: 'video',
      durationMs: 2000,
      bpm: null,
      width: 320,
      height: 240,
    });
  });
});
