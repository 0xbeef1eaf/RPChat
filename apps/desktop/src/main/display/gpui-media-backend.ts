/**
 * Composite display backend that routes `image`, `video`, and `fullscreen`
 * overlays to the native Rust + GPUI helper (`rp-media-gpui`), while delegating
 * HTML `widget`, `avatar`, and `draw` surfaces to a fallback `DisplayBackend`.
 */
import type {
  DisplayBackendInfo,
  MediaCloseReason,
  MediaCommand,
  MediaWindowEvent,
  MonitorInfo,
  OverlayKind,
  OverlayUpdate,
  PlayVideoOptions,
  ShowImageOptions,
} from '@rp/shared';
import type {
  BackendLogger,
  DisplayBackend,
  MediaSnapshotStats,
  OverlayClosedDetail,
  OverlayEvent,
  OverlayEventListener,
  OverlayHandle,
  OverlaySpec,
  ResolvedOverlayOptions,
} from './backend.js';
import { applyOverlayUpdate } from './backend.js';
import { OverlayEvents } from './electron.js';
import { helperPlacement, mergeMonitorNames } from './helper-backend.js';
import type { HelperEvent, HelperProcess, HelperReady } from './helper-process.js';
import type { HyprCursorJson, HyprMonitorJson, HyprTransport } from './hyprland.js';
import { parseMonitors } from './hyprland.js';
import { LAYER_ORDER, isOverlayLayer } from './layers.js';

export interface GpuiMediaBackendOptions {
  helper: HelperProcess;
  ready: HelperReady;
  fallback: DisplayBackend;
  /** Hyprland IPC, used to resolve logical scaled monitor bounds and connector names. */
  hypr?: HyprTransport;
  logger?: BackendLogger;
}

const CLOSE_REASONS: ReadonlySet<string> = new Set(['api', 'click', 'timeout', 'ended', 'error']);

function isCloseReason(v: unknown): v is MediaCloseReason {
  return typeof v === 'string' && CLOSE_REASONS.has(v);
}

/** True when `kind` is rendered natively by `rp-media-gpui` rather than an HTML page. */
export function isMediaKind(kind: OverlayKind): boolean {
  return kind === 'image' || kind === 'video' || kind === 'fullscreen';
}

/** Placement payload for `rp-media-gpui`, including logical monitor `width` and `height`. */
export function gpuiPlacement(o: ResolvedOverlayOptions): Record<string, unknown> {
  return {
    ...helperPlacement(o),
    monitor: {
      index: o.monitor.index,
      name: o.monitor.name,
      x: o.monitor.x,
      y: o.monitor.y,
      width: o.monitor.width,
      height: o.monitor.height,
    },
  };
}

/** Pure: builds the `show` request payload sent to `rp-media-gpui` for a media overlay. */
export function gpuiShowPayload(spec: OverlaySpec): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: spec.id,
    kind: spec.kind,
    file: spec.file,
    ...gpuiPlacement(spec.options),
  };
  if (spec.kind === 'image') {
    const page = spec.page as ShowImageOptions;
    if (page.caption !== undefined) out.caption = page.caption;
    if (page.durationMs !== undefined) out.durationMs = page.durationMs;
    if (page.closeOnClick !== undefined) out.closeOnClick = page.closeOnClick;
  } else if (spec.kind === 'video') {
    const page = spec.page as PlayVideoOptions;
    if (page.volume !== undefined) out.volume = page.volume;
    if (page.muted !== undefined) out.muted = page.muted;
    if (page.loop !== undefined) out.loop = page.loop;
    if (page.closeOnEnd !== undefined) out.closeOnEnd = page.closeOnEnd;
  } else if (spec.kind === 'fullscreen') {
    const fs = spec.fullscreen;
    out.fullscreenMedia = fs?.media ?? 'image';
    out.opacity = fs?.opacity ?? spec.options.opacity;
    if (fs?.volume !== undefined) out.volume = fs.volume;
    if (fs?.muted !== undefined) out.muted = fs.muted;
    if (fs?.loop !== undefined) out.loop = fs.loop;
  }
  return out;
}

/** Pure: validates a `snapshot` reply from `rp-media-gpui` into `MediaSnapshotStats`. */
export function parseSnapshotStats(raw: unknown): MediaSnapshotStats | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const top = raw as Record<string, unknown>;
  const src =
    typeof top.width === 'number'
      ? top
      : top.stats && typeof top.stats === 'object'
        ? (top.stats as Record<string, unknown>)
        : top.snapshot && typeof top.snapshot === 'object'
          ? (top.snapshot as Record<string, unknown>)
          : top;
  const { width, height, frameCount, opaque, distinct, mean, tealMatch } = src;
  if (
    typeof width !== 'number' ||
    !Number.isFinite(width) ||
    typeof height !== 'number' ||
    !Number.isFinite(height) ||
    typeof frameCount !== 'number' ||
    !Number.isFinite(frameCount) ||
    typeof opaque !== 'number' ||
    !Number.isFinite(opaque) ||
    typeof distinct !== 'number' ||
    !Number.isFinite(distinct) ||
    typeof tealMatch !== 'number' ||
    !Number.isFinite(tealMatch) ||
    !Array.isArray(mean) ||
    mean.length < 3 ||
    typeof mean[0] !== 'number' ||
    !Number.isFinite(mean[0]) ||
    typeof mean[1] !== 'number' ||
    !Number.isFinite(mean[1]) ||
    typeof mean[2] !== 'number' ||
    !Number.isFinite(mean[2])
  ) {
    return undefined;
  }
  return {
    width,
    height,
    frameCount,
    opaque,
    distinct,
    mean: [mean[0], mean[1], mean[2]],
    tealMatch,
  };
}

class GpuiMediaOverlay implements OverlayHandle {
  readonly id: string;
  readonly events = new OverlayEvents();
  options: ResolvedOverlayOptions;
  closed = false;
  private pendingReason: MediaCloseReason | undefined;
  private closing: Promise<void> | undefined;

  constructor(
    readonly spec: OverlaySpec,
    private readonly backend: GpuiMediaBackend,
  ) {
    this.id = spec.id;
    this.options = spec.options;
  }

  async update(patch: OverlayUpdate): Promise<void> {
    if (this.closed) return;
    const monitors = await this.backend.monitors();
    this.options = applyOverlayUpdate(this.options, patch, monitors);
    await this.backend.helper.request('update', { id: this.id, patch: gpuiPlacement(this.options) });
  }

  close(reason: MediaCloseReason = 'api'): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.pendingReason ??= reason;
    this.closing ??= (async () => {
      try {
        await this.backend.helper.request('close', { id: this.id });
      } catch (err) {
        this.backend.log.debug?.(`[display:gpui] close ${this.id} failed`, err);
      }
      this.finish(this.pendingReason);
    })();
    return this.closing;
  }

  on(event: OverlayEvent, listener: OverlayEventListener): () => void {
    return this.events.on(event, listener);
  }

  async send(command: MediaCommand): Promise<void> {
    if (this.closed) return;
    if (command.type === 'close') {
      await this.close('api');
      return;
    }
    if (command.type === 'update') {
      await this.update(command.options);
    }
  }

  finish(reason?: MediaCloseReason): void {
    if (this.closed) return;
    this.closed = true;
    const finalReason = (reason !== undefined && reason !== 'api' ? reason : this.pendingReason) ?? reason ?? 'api';
    this.backend.forget(this);
    const detail: OverlayClosedDetail = { reason: finalReason };
    this.events.emit('closed', detail);
    this.events.clear();
  }

  handlePayload(payload: MediaWindowEvent): void {
    switch (payload.type) {
      case 'content-size':
        this.events.emit('content-size', { width: payload.width, height: payload.height });
        return;
      case 'ended':
        this.events.emit('ended');
        return;
      case 'error':
        this.events.emit('error', payload.message);
        return;
      case 'closed':
        void this.close(payload.reason ?? 'api');
        return;
      case 'clicked':
        this.events.emit('clicked');
        return;
      default:
        return;
    }
  }
}

export class GpuiMediaBackend implements DisplayBackend {
  readonly nativeMediaDecode = true;
  readonly helper: HelperProcess;
  readonly fallback: DisplayBackend;
  readonly log: BackendLogger;
  private readonly ready: HelperReady;
  private readonly hypr: HyprTransport | undefined;
  private readonly overlays = new Map<string, GpuiMediaOverlay>();
  private readonly offs: Array<() => void> = [];

  constructor(opts: GpuiMediaBackendOptions) {
    this.helper = opts.helper;
    this.ready = opts.ready;
    this.fallback = opts.fallback;
    this.hypr = opts.hypr;
    this.log = opts.logger ?? { info: () => undefined, warn: () => undefined, debug: () => undefined };

    const onMessage = (ev: HelperEvent): void => {
      const overlay = typeof ev.id === 'string' ? this.overlays.get(ev.id) : undefined;
      const payload = ev.payload as MediaWindowEvent | undefined;
      if (!overlay || !payload || typeof payload !== 'object' || typeof payload.type !== 'string') return;
      overlay.handlePayload(payload);
    };
    const onClosed = (ev: HelperEvent): void => {
      if (typeof ev.id === 'string') {
        const reason = isCloseReason(ev.reason) ? ev.reason : 'api';
        this.overlays.get(ev.id)?.finish(reason);
      }
    };
    const onError = (ev: HelperEvent): void => {
      const overlay = typeof ev.id === 'string' ? this.overlays.get(ev.id) : undefined;
      if (overlay) overlay.events.emit('error', ev.message);
      else this.log.warn?.(`[display:gpui] helper error: ${String(ev.message)}`);
    };
    const onExit = (): void => {
      for (const overlay of [...this.overlays.values()]) overlay.finish();
    };

    this.helper.on('message', onMessage);
    this.helper.on('closed', onClosed);
    this.helper.on('error', onError);
    this.helper.on('exit', onExit);
    this.offs.push(
      () => this.helper.off('message', onMessage),
      () => this.helper.off('closed', onClosed),
      () => this.helper.off('error', onError),
      () => this.helper.off('exit', onExit),
    );
  }

  get name(): string {
    return this.fallback.name;
  }

  pageAssetUrl(assetUrl: string): string {
    return this.fallback.pageAssetUrl ? this.fallback.pageAssetUrl(assetUrl) : assetUrl;
  }

  info(): DisplayBackendInfo {
    const base = this.fallback.info();
    const f = this.ready.features;
    const featureLayers = (Array.isArray(f?.layers) ? f.layers : []).filter(isOverlayLayer);
    const mergedLayers = LAYER_ORDER.filter((l) => base.supports.layers.includes(l) || featureLayers.includes(l));
    const monitorSelection = (f as { monitorSelection?: boolean } | undefined)?.monitorSelection;
    return {
      ...base,
      supports: {
        layers: mergedLayers.length > 0 ? mergedLayers : base.supports.layers,
        opacity: base.supports.opacity || (f ? f.opacity !== false : true),
        clickThrough: base.supports.clickThrough || (f ? f.clickThrough !== false : true),
        monitorSelection: base.supports.monitorSelection || monitorSelection !== false,
        exactPosition: base.supports.exactPosition || (f ? f.exactPosition !== false : true),
      },
    };
  }

  async monitors(): Promise<MonitorInfo[]> {
    let fromHelper: MonitorInfo[];
    try {
      await this.helper.start();
      fromHelper = await this.helper.monitors();
    } catch (err) {
      this.log.debug?.('[display:gpui] helper monitors unavailable; using fallback monitors', err);
      return this.fallback.monitors();
    }
    if (fromHelper.length === 0) {
      return this.fallback.monitors();
    }
    if (!this.hypr) return fromHelper;
    try {
      const raw = JSON.parse(await this.hypr.request('j/monitors')) as HyprMonitorJson[];
      let cursor: HyprCursorJson | undefined;
      try {
        const rawCursor = JSON.parse(await this.hypr.request('j/cursorpos')) as HyprCursorJson;
        if (rawCursor && typeof rawCursor.x === 'number' && typeof rawCursor.y === 'number') {
          cursor = rawCursor;
        }
      } catch {
        /* cursorpos is optional */
      }
      const hyprMonitors = parseMonitors(Array.isArray(raw) ? raw : [], cursor);
      if (hyprMonitors.length === fromHelper.length) {
        return hyprMonitors;
      }
      return mergeMonitorNames(fromHelper, hyprMonitors);
    } catch (err) {
      this.log.debug?.('[display:gpui] j/monitors unavailable for name merge', err);
      return fromHelper;
    }
  }

  async createOverlay(spec: OverlaySpec): Promise<OverlayHandle> {
    if (!isMediaKind(spec.kind)) {
      return this.fallback.createOverlay(spec);
    }
    await this.helper.start();
    const overlay = new GpuiMediaOverlay(spec, this);
    this.overlays.set(spec.id, overlay);
    try {
      await this.helper.request('show', gpuiShowPayload(spec));
    } catch (err) {
      this.overlays.delete(spec.id);
      throw err;
    }
    return overlay;
  }

  async snapshotOverlay(id: string): Promise<MediaSnapshotStats | undefined> {
    if (!this.overlays.has(id)) {
      return this.fallback.snapshotOverlay?.(id);
    }
    try {
      const ev = await this.helper.request('snapshot', { id }, 3000);
      return parseSnapshotStats(ev);
    } catch (err) {
      this.log.debug?.(`[display:gpui] snapshot ${id} failed`, err);
      return undefined;
    }
  }

  forget(overlay: GpuiMediaOverlay): void {
    if (this.overlays.get(overlay.id) === overlay) this.overlays.delete(overlay.id);
  }

  async closeAll(): Promise<void> {
    if (this.overlays.size > 0) {
      try {
        await this.helper.request('closeAll');
      } catch (err) {
        this.log.debug?.('[display:gpui] closeAll failed', err);
      }
      for (const overlay of [...this.overlays.values()]) overlay.finish();
    }
    await this.fallback.closeAll();
  }

  async dispose(): Promise<void> {
    await this.closeAll();
    for (const off of this.offs.splice(0)) off();
    await Promise.all([
      this.helper.dispose().catch((err) => this.log.debug?.('[display:gpui] helper dispose failed', err)),
      this.fallback.dispose().catch((err) => this.log.debug?.('[display:gpui] fallback dispose failed', err)),
    ]);
  }
}
