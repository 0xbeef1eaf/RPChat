import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { MonitorInfo, OverlayUpdate } from '@rp/shared';
import type { BackendContext, DisplayBackend, MediaSnapshotStats, OverlayClosedDetail, OverlayEvent, OverlayHandle, OverlaySpec } from './backend.js';
import { resolveOverlayOptions, selectBackend } from './backend.js';
import { OverlayEvents } from './electron.js';
import { GpuiMediaBackend, gpuiShowPayload, isMediaKind, parseSnapshotStats } from './gpui-media-backend.js';
import type { HelperChildLike, MediaHelperMode } from './helper-process.js';
import { HelperProcess } from './helper-process.js';
import { FakeOverlayWindow, fakeScreen } from './test-fakes.js';
import { rewriteAssetUrl } from '../loopback.js';

const SAMPLE_STATS: MediaSnapshotStats = {
  width: 320,
  height: 240,
  frameCount: 12,
  opaque: 0.98,
  distinct: 64,
  mean: [18, 142, 138],
  tealMatch: 0.87,
};

/** In-process fake of `rp-media-gpui` speaking the JSON-lines helper protocol. */
class FakeMediaHelperChild extends EventEmitter implements HelperChildLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly received: Array<Record<string, unknown>> = [];
  pid = 5432;
  killed = false;

  constructor(
    private readonly opts: {
      helloFails?: boolean;
      showFails?: boolean;
      snapshot?: Record<string, unknown> | 'error';
      monitors?: MonitorInfo[];
      layers?: string[];
    } = {},
  ) {
    super();
    let buf = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        this.handle(JSON.parse(line) as Record<string, unknown>);
        idx = buf.indexOf('\n');
      }
    });
  }

  emitEvent(ev: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(ev)}\n`);
  }

  private handle(req: Record<string, unknown>): void {
    this.received.push(req);
    const seq = req.seq;
    switch (req.op) {
      case 'hello':
        if (this.opts.helloFails) {
          this.stderr.write('gpui: no vulkan adapter or layer-shell\n');
          this.emitEvent({ ev: 'error', seq, message: 'probe failed' });
        } else {
          this.emitEvent({
            ev: 'ready',
            seq,
            version: 1,
            features: {
              layers: this.opts.layers ?? ['background', 'bottom', 'top', 'overlay'],
              opacity: true,
              clickThrough: true,
              exactPosition: true,
              video: true,
            },
          });
        }
        return;
      case 'monitors':
        this.emitEvent({
          ev: 'monitors',
          seq,
          monitors: this.opts.monitors ?? [
            { id: '0', name: 'Monitor 1', index: 0, primary: true, x: 0, y: 40, width: 1920, height: 1040, scale: 2, hasCursor: true },
          ],
        });
        return;
      case 'show':
        if (this.opts.showFails) this.emitEvent({ ev: 'error', seq, message: 'decode failed' });
        else this.emitEvent({ ev: 'shown', seq, id: req.id });
        return;
      case 'update':
        this.emitEvent({ ev: 'updated', seq, id: req.id });
        return;
      case 'snapshot':
        if (this.opts.snapshot === 'error') this.emitEvent({ ev: 'error', seq, message: 'no surface' });
        else this.emitEvent({ ev: 'snapshot', seq, id: req.id, ...(this.opts.snapshot ?? SAMPLE_STATS) });
        return;
      case 'close':
        this.emitEvent({ ev: 'closed', seq, id: req.id });
        return;
      case 'closeAll':
        this.emitEvent({ ev: 'ok', seq });
        return;
      case 'quit':
        this.emitEvent({ ev: 'bye', seq });
        setImmediate(() => this.emit('exit', 0, null));
        return;
      default:
        this.emitEvent({ ev: 'error', seq, message: `unknown op ${String(req.op)}` });
    }
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }
}

function makeMediaHelper(opts: ConstructorParameters<typeof FakeMediaHelperChild>[0] = {}, restartBackoffMs: number[] = [0]) {
  const children: FakeMediaHelperChild[] = [];
  const helper = new HelperProcess({
    binary: '/fake/rp-media-gpui',
    spawnImpl: () => {
      const child = new FakeMediaHelperChild(opts);
      children.push(child);
      return child;
    },
    helloTimeoutMs: 500,
    requestTimeoutMs: 500,
    restartBackoffMs,
  });
  return { helper, children };
}

class FakeFallbackHandle implements OverlayHandle {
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
  async send(): Promise<void> {}
  on(event: OverlayEvent, listener: (detail?: unknown) => void): () => void {
    return this.events.on(event, listener);
  }
}

function makeFallback(opts: { name?: string; withPageAssetUrl?: boolean; withSnapshot?: MediaSnapshotStats } = {}) {
  const created: OverlaySpec[] = [];
  const handles: FakeFallbackHandle[] = [];
  let closedAll = 0;
  let disposed = 0;
  const fallbackMonitor: MonitorInfo = { id: 'fb0', name: 'Fallback-1', index: 0, primary: true, x: 0, y: 0, width: 1600, height: 900, scale: 1, hasCursor: true };
  const backend: DisplayBackend = {
    name: opts.name ?? 'hyprland',
    info: () => ({
      name: opts.name ?? 'hyprland',
      platform: 'linux',
      windowSystem: 'wayland',
      supports: { layers: ['top', 'overlay'], opacity: false, clickThrough: true, monitorSelection: false, exactPosition: false },
    }),
    monitors: async () => [fallbackMonitor],
    createOverlay: async (spec) => {
      created.push(spec);
      const h = new FakeFallbackHandle(spec.id);
      handles.push(h);
      return h;
    },
    closeAll: async () => {
      closedAll += 1;
      for (const h of handles) await h.close();
    },
    dispose: async () => {
      disposed += 1;
    },
    ...(opts.withPageAssetUrl ? { pageAssetUrl: (u: string) => rewriteAssetUrl(u, 'http://127.0.0.1:4321/t/tok') } : {}),
    ...(opts.withSnapshot ? { snapshotOverlay: async () => opts.withSnapshot } : {}),
  };
  return { backend, created, handles, getClosedAll: () => closedAll, getDisposed: () => disposed };
}

const MONITOR: MonitorInfo = { id: '0', name: 'DP-1', index: 0, primary: true, x: 0, y: 40, width: 1920, height: 1040, scale: 2, hasCursor: true };

describe('gpui-media-backend pure helpers', () => {
  it('classifies media vs HTML overlay kinds', () => {
    expect(isMediaKind('image')).toBe(true);
    expect(isMediaKind('video')).toBe(true);
    expect(isMediaKind('fullscreen')).toBe(true);
    expect(isMediaKind('widget')).toBe(false);
    expect(isMediaKind('avatar')).toBe(false);
    expect(isMediaKind('draw')).toBe(false);
  });

  it('builds show payloads for image, video and fullscreen specs without leaking undefined keys', () => {
    const imgOpts = {
      ...resolveOverlayOptions({ position: 'bottom-right', width: 320, opacity: 0.85, clickThrough: false }, [MONITOR], { layer: 'top' }),
      maxHeight: 400,
      randomSeed: { x: 0.25, y: 0.75 },
    };
    const imgPayload = gpuiShowPayload({
      id: 'img-1',
      kind: 'image',
      file: '/pack/media/teal.png',
      assetUrl: 'rp-asset://com.x.p/media/teal.png',
      packId: 'com.x.p',
      asset: 'media/teal.png',
      options: imgOpts,
      page: { caption: 'hello', durationMs: 5000, closeOnClick: true },
    });
    expect(imgPayload).toEqual({
      id: 'img-1',
      kind: 'image',
      file: '/pack/media/teal.png',
      layer: 'top',
      anchor: 'bottom-right',
      marginPx: 24,
      monitor: { index: 0, name: 'DP-1', x: 0, y: 40, width: 1920, height: 1040 },
      width: 320,
      maxHeight: 400,
      randomX: 0.25,
      randomY: 0.75,
      opacity: 0.85,
      clickThrough: false,
      caption: 'hello',
      durationMs: 5000,
      closeOnClick: true,
    });

    const bareImg = gpuiShowPayload({
      id: 'img-2',
      kind: 'image',
      file: '/pack/media/plain.png',
      assetUrl: 'rp-asset://com.x.p/media/plain.png',
      packId: 'com.x.p',
      asset: 'media/plain.png',
      options: resolveOverlayOptions({ position: 'center', width: 200 }, [MONITOR], { layer: 'bottom' }),
      page: {},
    });
    expect('caption' in bareImg).toBe(false);
    expect('durationMs' in bareImg).toBe(false);
    expect('closeOnClick' in bareImg).toBe(false);

    const vidOpts = resolveOverlayOptions({ position: 'top-left', width: 640, height: 360, x: 50, y: 60 }, [MONITOR], { layer: 'top' });
    const vidPayload = gpuiShowPayload({
      id: 'vid-1',
      kind: 'video',
      file: '/pack/media/clip.mkv',
      assetUrl: 'rp-asset://com.x.p/media/clip.mkv',
      packId: 'com.x.p',
      asset: 'media/clip.mkv',
      options: vidOpts,
      page: { volume: 0.7, muted: false, loop: true, closeOnEnd: false },
    });
    expect(vidPayload).toMatchObject({
      id: 'vid-1',
      kind: 'video',
      file: '/pack/media/clip.mkv',
      width: 640,
      height: 360,
      x: 50,
      y: 60,
      volume: 0.7,
      muted: false,
      loop: true,
      closeOnEnd: false,
    });

    const fsPayload = gpuiShowPayload({
      id: 'fs-1',
      kind: 'fullscreen',
      file: '/pack/media/wash.mp4',
      assetUrl: 'rp-asset://com.x.p/media/wash.mp4',
      packId: 'com.x.p',
      asset: 'media/wash.mp4',
      options: { monitor: MONITOR, layer: 'overlay', opacity: 0.25, clickThrough: true, anchor: 'top-left', marginPx: 0, x: 0, y: 0, width: 1920, height: 1040 },
      page: {},
      fullscreen: { media: 'video', opacity: 0.4, volume: 0.5, muted: false, loop: true },
    });
    expect(fsPayload).toMatchObject({
      id: 'fs-1',
      kind: 'fullscreen',
      file: '/pack/media/wash.mp4',
      fullscreenMedia: 'video',
      opacity: 0.4,
      volume: 0.5,
      muted: false,
      loop: true,
    });

    const fsDefault = gpuiShowPayload({
      id: 'fs-2',
      kind: 'fullscreen',
      file: '/pack/media/wash.png',
      assetUrl: 'rp-asset://com.x.p/media/wash.png',
      packId: 'com.x.p',
      asset: 'media/wash.png',
      options: { monitor: MONITOR, layer: 'overlay', opacity: 0.3, clickThrough: true, anchor: 'top-left', marginPx: 0, x: 0, y: 0, width: 1920, height: 1040 },
      page: {},
    });
    expect(fsDefault).toMatchObject({ fullscreenMedia: 'image', opacity: 0.3 });
    expect('volume' in fsDefault).toBe(false);
  });

  it('parses flat and nested snapshot replies safely', () => {
    expect(parseSnapshotStats({ ev: 'snapshot', seq: 2, ...SAMPLE_STATS })).toEqual(SAMPLE_STATS);
    expect(parseSnapshotStats({ ev: 'snapshot', seq: 3, stats: SAMPLE_STATS })).toEqual(SAMPLE_STATS);
    expect(parseSnapshotStats({ ev: 'snapshot', width: 100, height: 100 })).toBeUndefined();
    expect(parseSnapshotStats(null)).toBeUndefined();
  });
});

describe('GpuiMediaBackend', () => {
  it('routes image, video and fullscreen to rp-media-gpui while delegating widget, avatar and draw to fallback', async () => {
    const { helper, children } = makeMediaHelper();
    const ready = await helper.start();
    const fb = makeFallback({ name: 'hyprland', withPageAssetUrl: true });
    const backend = new GpuiMediaBackend({
      helper,
      ready,
      fallback: fb.backend,
      hypr: {
        request: async (c) =>
          c === 'j/monitors' ? JSON.stringify([{ id: 0, name: 'DP-1', width: 3840, height: 2160, x: 0, y: 0, scale: 2, reserved: [0, 40, 0, 0] }]) : 'ok',
      },
    });

    expect(backend.nativeMediaDecode).toBe(true);
    expect(backend.name).toBe('hyprland');
    expect(backend.info()).toEqual({
      name: 'hyprland',
      platform: 'linux',
      windowSystem: 'wayland',
      supports: {
        layers: ['background', 'bottom', 'top', 'overlay'],
        opacity: true,
        clickThrough: true,
        monitorSelection: true,
        exactPosition: true,
      },
    });
    expect(backend.pageAssetUrl('rp-asset://com.x.p/media/a.png')).toBe('http://127.0.0.1:4321/t/tok/asset/com.x.p/media/a.png');

    const monitors = await backend.monitors();
    expect(monitors[0]?.name).toBe('DP-1');
    expect(monitors[0]?.width).toBe(1920);
    expect(monitors[0]?.height).toBe(1040);

    const baseOpts = resolveOverlayOptions({ position: 'top-right', width: 320 }, monitors, { layer: 'top' });

    // Media kinds -> rp-media-gpui
    await backend.createOverlay({
      id: 'm-img',
      kind: 'image',
      file: '/p/a.png',
      assetUrl: 'rp-asset://com.x.p/a.png',
      packId: 'com.x.p',
      asset: 'a.png',
      options: baseOpts,
      page: { caption: 'pic', closeOnClick: true },
    });
    await backend.createOverlay({
      id: 'm-vid',
      kind: 'video',
      file: '/p/v.mp4',
      assetUrl: 'rp-asset://com.x.p/v.mp4',
      packId: 'com.x.p',
      asset: 'v.mp4',
      options: baseOpts,
      page: { loop: true, muted: true },
    });
    await backend.createOverlay({
      id: 'm-fs',
      kind: 'fullscreen',
      file: '/p/wash.png',
      assetUrl: 'rp-asset://com.x.p/wash.png',
      packId: 'com.x.p',
      asset: 'wash.png',
      options: { ...baseOpts, layer: 'overlay', clickThrough: true },
      page: {},
      fullscreen: { media: 'image', opacity: 0.25 },
    });

    const shows = children[0]!.received.filter((r) => r.op === 'show');
    expect(shows.map((s) => [s.id, s.kind, s.file])).toEqual([
      ['m-img', 'image', '/p/a.png'],
      ['m-vid', 'video', '/p/v.mp4'],
      ['m-fs', 'fullscreen', '/p/wash.png'],
    ]);
    expect(fb.created).toHaveLength(0);

    // Non-media kinds -> fallback backend without touching rp-media-gpui
    const reqCountBefore = children[0]!.received.length;
    for (const kind of ['widget', 'avatar', 'draw'] as const) {
      await backend.createOverlay({
        id: `fb-${kind}`,
        kind,
        file: '/p/x.png',
        assetUrl: 'rp-asset://com.x.p/x.png',
        packId: 'com.x.p',
        asset: 'x.png',
        options: baseOpts,
        page: {},
      });
    }
    expect(children[0]!.received).toHaveLength(reqCountBefore);
    expect(fb.created.map((s) => [s.id, s.kind])).toEqual([
      ['fb-widget', 'widget'],
      ['fb-avatar', 'avatar'],
      ['fb-draw', 'draw'],
    ]);

    await backend.dispose();
    expect(fb.getClosedAll()).toBeGreaterThanOrEqual(1);
    expect(fb.getDisposed()).toBe(1);
  });

  it('delivers clicked, ended, content-size, error, closed reasons (timeout/click) and crash exit events', async () => {
    const { helper, children } = makeMediaHelper();
    const ready = await helper.start();
    const fb = makeFallback({ name: 'electron' });
    const backend = new GpuiMediaBackend({ helper, ready, fallback: fb.backend });
    expect(backend.pageAssetUrl('rp-asset://com.x.p/a.png')).toBe('rp-asset://com.x.p/a.png');

    const opts = resolveOverlayOptions({ position: 'center', width: 300 }, [MONITOR], { layer: 'top' });
    const h1 = await backend.createOverlay({
      id: 'ov-click',
      kind: 'image',
      file: '/p/1.png',
      assetUrl: 'rp-asset://com.x.p/1.png',
      packId: 'com.x.p',
      asset: '1.png',
      options: opts,
      page: { closeOnClick: true },
    });

    const seen: Array<[string, unknown]> = [];
    h1.on('content-size', (d) => seen.push(['content-size', d]));
    h1.on('clicked', () => seen.push(['clicked', null]));
    h1.on('ended', () => seen.push(['ended', null]));
    h1.on('error', (d) => seen.push(['error', d]));
    h1.on('closed', (d) => seen.push(['closed', (d as OverlayClosedDetail).reason]));

    children[0]!.emitEvent({ ev: 'message', id: 'ov-click', payload: { type: 'content-size', id: 'ov-click', width: 300, height: 200 } });
    children[0]!.emitEvent({ ev: 'message', id: 'ov-click', payload: { type: 'clicked', id: 'ov-click' } });
    children[0]!.emitEvent({ ev: 'message', id: 'ov-click', payload: { type: 'ended', id: 'ov-click' } });
    children[0]!.emitEvent({ ev: 'message', id: 'ov-click', payload: { type: 'error', id: 'ov-click', message: 'glitch' } });
    children[0]!.emitEvent({ ev: 'error', id: 'ov-click', message: 'decode warning' });
    children[0]!.emitEvent({ ev: 'message', id: 'ov-click', payload: { type: 'closed', id: 'ov-click', reason: 'click' } });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    expect(seen).toEqual([
      ['content-size', { width: 300, height: 200 }],
      ['clicked', null],
      ['ended', null],
      ['error', 'glitch'],
      ['error', 'decode warning'],
      ['closed', 'click'],
    ]);
    // Idempotent close after helper-initiated close
    await h1.close();
    expect(seen).toHaveLength(6);

    // Timeout close reason via direct closed event
    const h2 = await backend.createOverlay({
      id: 'ov-timeout',
      kind: 'image',
      file: '/p/2.png',
      assetUrl: 'rp-asset://com.x.p/2.png',
      packId: 'com.x.p',
      asset: '2.png',
      options: opts,
      page: { durationMs: 100 },
    });
    const reasons2: string[] = [];
    h2.on('closed', (d) => reasons2.push((d as OverlayClosedDetail).reason));
    children[0]!.emitEvent({ ev: 'closed', id: 'ov-timeout', reason: 'timeout' });
    await new Promise((r) => setImmediate(r));
    expect(reasons2).toEqual(['timeout']);

    // Helper crash ('exit') closes live GPUI overlays and restarts on next createOverlay
    const h3 = await backend.createOverlay({
      id: 'ov-crash',
      kind: 'video',
      file: '/p/3.mp4',
      assetUrl: 'rp-asset://com.x.p/3.mp4',
      packId: 'com.x.p',
      asset: '3.mp4',
      options: opts,
      page: {},
    });
    const reasons3: string[] = [];
    h3.on('closed', (d) => reasons3.push((d as OverlayClosedDetail).reason));
    children[0]!.emit('exit', 1, null);
    expect(reasons3).toEqual(['api']);

    const h4 = await backend.createOverlay({
      id: 'ov-restarted',
      kind: 'image',
      file: '/p/4.png',
      assetUrl: 'rp-asset://com.x.p/4.png',
      packId: 'com.x.p',
      asset: '4.png',
      options: opts,
      page: {},
    });
    expect(children).toHaveLength(2);
    await h4.close();
    await backend.dispose();
  });

  it('supports update(), send(), snapshotOverlay(), fallback monitors on unrecoverable crash, and closeAll()', async () => {
    const widgetStats: MediaSnapshotStats = { width: 100, height: 80, frameCount: 1, opaque: 1, distinct: 2, mean: [255, 255, 255], tealMatch: 0 };
    const { helper, children } = makeMediaHelper({}, [60_000]);
    const ready = await helper.start();
    const fb = makeFallback({ name: 'hyprland', withSnapshot: widgetStats });
    const backend = new GpuiMediaBackend({ helper, ready, fallback: fb.backend });

    const monitors = await backend.monitors();
    const opts = resolveOverlayOptions({ position: 'top-left', width: 400, opacity: 1 }, monitors, { layer: 'bottom' });
    const handle = await backend.createOverlay({
      id: 'ov-upd',
      kind: 'video',
      file: '/p/v.mp4',
      assetUrl: 'rp-asset://com.x.p/v.mp4',
      packId: 'com.x.p',
      asset: 'v.mp4',
      options: opts,
      page: {},
    });

    await handle.update({ opacity: 0.4, layer: 'overlay', width: 520 });
    expect(children[0]!.received.at(-1)).toMatchObject({
      op: 'update',
      id: 'ov-upd',
      patch: { opacity: 0.4, layer: 'overlay', width: 520 },
    });

    await handle.send({ type: 'update', id: 'ov-upd', options: { clickThrough: true } });
    expect(children[0]!.received.at(-1)).toMatchObject({
      op: 'update',
      id: 'ov-upd',
      patch: { clickThrough: true },
    });
    // Non-media JS commands are safely ignored.
    const countBeforeNoop = children[0]!.received.length;
    await handle.send({ type: 'widget-update', id: 'ov-upd', html: '<b>x</b>' });
    expect(children[0]!.received).toHaveLength(countBeforeNoop);

    // snapshotOverlay queries helper for GPUI overlays and delegates unknown IDs to fallback.
    expect(await backend.snapshotOverlay('ov-upd')).toEqual(SAMPLE_STATS);
    expect(await backend.snapshotOverlay('widget-1')).toEqual(widgetStats);

    // closeAll closes both GPUI overlays and fallback overlays.
    const closed: string[] = [];
    handle.on('closed', (d) => closed.push((d as OverlayClosedDetail).reason));
    await backend.closeAll();
    expect(closed).toEqual(['api']);
    expect(children[0]!.received.some((r) => r.op === 'closeAll')).toBe(true);
    expect(fb.getClosedAll()).toBe(1);

    // When helper crashes and is inside restart backoff, monitors() falls back cleanly.
    children[0]!.emit('exit', 1, null);
    const fallbackMonitors = await backend.monitors();
    expect(fallbackMonitors[0]?.name).toBe('Fallback-1');

    await backend.dispose();
  });

  it('returns undefined from snapshotOverlay when the helper rejects snapshot', async () => {
    const { helper } = makeMediaHelper({ snapshot: 'error' });
    const ready = await helper.start();
    const fb = makeFallback();
    const backend = new GpuiMediaBackend({ helper, ready, fallback: fb.backend });
    const opts = resolveOverlayOptions({}, [MONITOR], { layer: 'top' });
    await backend.createOverlay({
      id: 'ov-bad-snap',
      kind: 'image',
      file: '/p/1.png',
      assetUrl: 'rp-asset://com.x.p/1.png',
      packId: 'com.x.p',
      asset: '1.png',
      options: opts,
      page: {},
    });
    expect(await backend.snapshotOverlay('ov-bad-snap')).toBeUndefined();
    expect(await backend.snapshotOverlay('unknown-id')).toBeUndefined();
    await backend.dispose();
  });

  it('prefers Hyprland logical fractional-scaled monitor geometry over unscaled wl_output sizes', async () => {
    const { helper, children } = makeMediaHelper({
      monitors: [
        { id: '0', name: 'monitor 0', index: 0, primary: true, x: 0, y: 0, width: 3840, height: 2160, scale: 1, hasCursor: true },
        { id: '1', name: 'monitor 1', index: 1, primary: false, x: 3840, y: 0, width: 3840, height: 2160, scale: 1, hasCursor: false },
      ],
    });
    const ready = await helper.start();
    const fb = makeFallback({ name: 'hyprland' });
    const backend = new GpuiMediaBackend({
      helper,
      ready,
      fallback: fb.backend,
      hypr: {
        request: async (c) => {
          if (c === 'j/monitors') {
            return JSON.stringify([
              { id: 0, name: 'DP-1', width: 3840, height: 2160, x: 0, y: 0, scale: 1.5, reserved: [0, 40, 0, 0] },
              { id: 1, name: 'DP-2', width: 3840, height: 2160, x: 2560, y: 0, scale: 1.5, reserved: [0, 0, 0, 0] },
            ]);
          }
          if (c === 'j/cursorpos') return JSON.stringify({ x: 3000, y: 200 });
          return 'ok';
        },
      },
    });

    const monitors = await backend.monitors();
    expect(monitors).toEqual([
      { id: '0', name: 'DP-1', index: 0, primary: true, x: 0, y: 40, width: 2560, height: 1400, scale: 1.5, hasCursor: false },
      { id: '1', name: 'DP-2', index: 1, primary: false, x: 2560, y: 0, width: 2560, height: 1440, scale: 1.5, hasCursor: true },
    ]);

    const opts = resolveOverlayOptions({ monitor: 'cursor', position: 'bottom-right', width: 320 }, monitors, { layer: 'top' });
    await backend.createOverlay({
      id: 'ov-hidpi',
      kind: 'image',
      file: '/p/teal.png',
      assetUrl: 'rp-asset://com.x.p/teal.png',
      packId: 'com.x.p',
      asset: 'teal.png',
      options: opts,
      page: {},
    });
    expect(children[0]!.received.at(-1)).toMatchObject({
      op: 'show',
      id: 'ov-hidpi',
      monitor: { index: 1, name: 'DP-2', x: 2560, y: 0, width: 2560, height: 1440 },
    });
    await backend.dispose();
  });
});

describe('selectBackend with rp-media-gpui', () => {
  function baseContext(overrides: Partial<BackendContext> = {}) {
    const infos: string[] = [];
    const warns: string[] = [];
    const ctx: BackendContext = {
      env: { DISPLAY: ':0' },
      platform: 'linux',
      logger: {
        info: (m) => infos.push(String(m)),
        warn: (m) => warns.push(String(m)),
        debug: () => undefined,
      },
      screen: fakeScreen(),
      createWindow: (t) => new FakeOverlayWindow(t),
      findHelper: () => undefined,
      loopback: async () => ({
        baseUrl: 'http://127.0.0.1:1234/t/tok',
        rewriteAssetUrl: (u) => u,
        mediaPageUrl: () => 'http://127.0.0.1:1234/t/tok/media.html',
      }),
      ...overrides,
    };
    return { ctx, infos, warns };
  }

  it('wraps ElectronBackend on X11, Wayland, nested Wayland and macOS with the right mode', async () => {
    const modes: MediaHelperMode[] = [];
    const factory = (_bin: string, mode: MediaHelperMode) => {
      modes.push(mode);
      return makeMediaHelper().helper;
    };

    // Linux X11 -> mode='x11'
    const x11 = baseContext({ env: { DISPLAY: ':0' }, findMediaHelper: () => '/bin/rp-media-gpui', mediaHelperFactory: factory });
    const bX11 = await selectBackend('auto', x11.ctx);
    expect(bX11).toBeInstanceOf(GpuiMediaBackend);
    expect(bX11.name).toBe('electron');
    expect(bX11.nativeMediaDecode).toBe(true);
    expect(x11.infos).toContain('[display] GPUI media helper ready (/bin/rp-media-gpui, mode=x11) — image and video overlays run natively');
    await bX11.dispose();

    // Nested compositor on X11 (RP_OVERLAY_WAYLAND_DISPLAY set) -> mode='wayland'
    const nested = baseContext({
      env: { DISPLAY: ':99', RP_OVERLAY_WAYLAND_DISPLAY: 'wayland-1' },
      findMediaHelper: () => '/bin/rp-media-gpui',
      mediaHelperFactory: factory,
    });
    const bNested = await selectBackend('auto', nested.ctx);
    expect(bNested).toBeInstanceOf(GpuiMediaBackend);
    await bNested.dispose();

    // macOS -> mode='auto'
    const mac = baseContext({ platform: 'darwin', env: {}, findMediaHelper: () => '/bin/rp-media-gpui', mediaHelperFactory: factory });
    const bMac = await selectBackend('auto', mac.ctx);
    expect(bMac).toBeInstanceOf(GpuiMediaBackend);
    await bMac.dispose();

    expect(modes).toEqual(['x11', 'wayland', 'auto']);
  });

  it('wraps HelperBackend on Hyprland while keeping the layer-shell helper ready log', async () => {
    const wlr = makeMediaHelper();
    const gpui = makeMediaHelper();
    const { ctx, infos } = baseContext({
      env: { HYPRLAND_INSTANCE_SIGNATURE: 'sig', WAYLAND_DISPLAY: 'wayland-1' },
      findHelper: () => '/bin/rp-overlay-wlr',
      helperFactory: () => wlr.helper,
      findMediaHelper: () => '/bin/rp-media-gpui',
      mediaHelperFactory: () => gpui.helper,
      hyprTransport: { request: async () => '[]' },
    });
    const backend = await selectBackend('auto', ctx);
    expect(backend).toBeInstanceOf(GpuiMediaBackend);
    expect(backend.name).toBe('hyprland');
    expect(infos.some((m) => m.includes('layer-shell helper ready'))).toBe(true);
    expect(infos).toContain('[display] GPUI media helper ready (/bin/rp-media-gpui, mode=wayland) — image and video overlays run natively');
    await backend.dispose();
  });

  it('falls back cleanly when rp-media-gpui fails hello, is absent, disabled, or setting is electron', async () => {
    const failing = makeMediaHelper({ helloFails: true });
    const failedRun = baseContext({
      findMediaHelper: () => '/bin/rp-media-gpui',
      mediaHelperFactory: () => failing.helper,
    });
    const fb1 = await selectBackend('auto', failedRun.ctx);
    expect(fb1).not.toBeInstanceOf(GpuiMediaBackend);
    expect(fb1.name).toBe('electron');
    expect(fb1.nativeMediaDecode).toBeUndefined();
    expect(failedRun.warns[0]).toMatch(/\[display\] GPUI media helper unavailable .* falling back to electron/);
    expect(failing.children[0]?.killed).toBe(true);

    // Explicit 'electron' setting skips GPUI media helper
    let called = false;
    const explicitElectron = baseContext({
      findMediaHelper: () => {
        called = true;
        return '/bin/rp-media-gpui';
      },
    });
    const fb2 = await selectBackend('electron', explicitElectron.ctx);
    expect(fb2).not.toBeInstanceOf(GpuiMediaBackend);
    expect(called).toBe(false);

    // RP_DISABLE_GPUI_MEDIA=1 skips GPUI media helper
    const disabled = baseContext({
      env: { DISPLAY: ':0', RP_DISABLE_GPUI_MEDIA: '1' },
      findMediaHelper: () => {
        called = true;
        return '/bin/rp-media-gpui';
      },
    });
    const fb3 = await selectBackend('auto', disabled.ctx);
    expect(fb3).not.toBeInstanceOf(GpuiMediaBackend);
    expect(called).toBe(false);

    // Absent findMediaHelper keeps existing callers working unchanged
    const absent = baseContext();
    const fb4 = await selectBackend('auto', absent.ctx);
    expect(fb4).not.toBeInstanceOf(GpuiMediaBackend);
  });
});
