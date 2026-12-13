/**
 * `sdk.widgets`: character-authored HTML in sandboxed iframes, one overlay per widget. The HTML
 * may embed pictures and videos as `{{asset:<pack path>}}` or `{{asset:home:<path>}}` placeholders
 * (a file of the character's own home: what `sdk.images`/`sdk.videos` make), optionally with
 * `?blur=<px>&maxSize=<px>` for a blurred / downsized copy the server makes. The host validates each
 * against the pack, or the character's own home, and swaps in the URL the media page can load
 * (`rp-asset://…` for Electron windows, the loopback URL for native helper views) — the sandboxed
 * iframe has no other way to reach a file. `assetUrl` hands out the same URLs for a page's script.
 *
 * Home files and variants are fetched from the server when the page first asks for them (the
 * asset protocol's ensure hook), so a widget can show a picture generated a moment ago.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, HostEvent, Json, LoadedPack, OverlayOptions, WidgetAssetOptions, WidgetSpec, WidgetTransition, WidgetVariantSource } from '@rp/shared';
import {
  RpError,
  WIDGET_ASSET_PLACEHOLDER_RE,
  WIDGET_TRANSITIONS,
  assetUrl,
  characterRef,
  checkWidgetAssetOptions,
  parseCharacterRef,
  parseWidgetVariantKey,
  splitWidgetAssetPlaceholder,
  widgetAssetSource,
  widgetVariant,
  widgetVariantBlobId,
  widgetVariantKey,
} from '@rp/shared';
import { resolvePackAsset } from '@rp/core';
import { mimeFor, normalizeRelativePath } from '@rp/pack';
import type { Logger } from '@rp/core';
import type { DisplayBackend, OverlayHandle, OverlaySpec } from '../display/backend.js';
import { resolveOverlayOptions } from '../display/backend.js';

export const WIDGET_HTML_MAX = 256 * 1024;
export const WIDGET_DEFAULT_WIDTH = 320;
export const WIDGET_DEFAULT_HEIGHT = 240;
export const WIDGETS_PER_CHARACTER = 8;
/** `widgets.ask`: how long the form waits for its answer by default, and at most (host calls end at 10 min). */
export const WIDGET_ASK_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
export const WIDGET_ASK_MAX_TIMEOUT_MS = 9 * 60 * 1000;
export const WIDGET_ASK_MIN_TIMEOUT_MS = 1000;

interface Live {
  owner: string;
  spec: WidgetSpec;
  handle: OverlayHandle;
  off: () => void;
  /** What a restart needs to show it again: the HTML as the character wrote it (placeholders unresolved) and its placement. */
  record: WidgetRecord;
}

/**
 * A widget as session-state.ts keeps it across a restart. The HTML is the character's own, with
 * its `{{asset:…}}` placeholders still in it: the URLs they resolve to depend on the display
 * backend and the loopback port, which can both be different next time.
 */
export interface WidgetRecord {
  id: string;
  packId: string;
  characterId: string;
  html: string;
  title?: string;
  width: number;
  height: number;
  /**
   * The overlay options the widget was shown with (`monitor`, `position`, `x`, `y`, `layer`…), plus
   * `window: false` and `fullscreen: true` for a bare overlay widget.
   */
  overlay: Record<string, unknown>;
}

/** Pure: the widget records in a stored file, skipping any entry that could not be shown again. */
export function parseWidgetRecords(raw: unknown): WidgetRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: WidgetRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    if (![e.id, e.packId, e.characterId, e.html].every((v) => typeof v === 'string' && v.length > 0)) continue;
    if ((e.html as string).length > WIDGET_HTML_MAX) continue;
    out.push({
      id: e.id as string,
      packId: e.packId as string,
      characterId: e.characterId as string,
      html: e.html as string,
      ...(typeof e.title === 'string' ? { title: e.title } : {}),
      width: clampDim(e.width, WIDGET_DEFAULT_WIDTH),
      height: clampDim(e.height, WIDGET_DEFAULT_HEIGHT),
      overlay: e.overlay && typeof e.overlay === 'object' && !Array.isArray(e.overlay) ? { ...(e.overlay as Record<string, unknown>) } : {},
    });
  }
  return out;
}

export interface WidgetsHandlerDeps {
  backend(): DisplayBackend;
  emit(event: HostEvent): void;
  defaultLayer(): Promise<'top' | 'bottom'>;
  /** Installed packs, for `{{asset:…}}` placeholders. Without it placeholders are an error. */
  packs?: { getLoaded(packId: string): LoadedPack };
  /**
   * The asset-protocol hosts of character homes and of widget variants (`HomeAssetRoots`). Without
   * it `{{asset:home:…}}` and variants are an error.
   */
  homes?: { host(ref: string): string; variantHost(src: WidgetVariantSource): string };
  logger?: Pick<Logger, 'warn'>;
}

/** `{{asset:media/images/x.png}}`, `{{asset:home:images/a.png?blur=24}}` (whitespace around the inside tolerated). */
export const ASSET_PLACEHOLDER_RE = WIDGET_ASSET_PLACEHOLDER_RE;

/** The served path of a variant: `<b…-s…>/<source path>.jpg` (always a JPEG). */
export function variantAssetPath(rel: string, options: WidgetAssetOptions): string {
  return `${widgetVariantKey(widgetVariant(options)!)}/${rel}.jpg`;
}

/** The source path and variant key of a served variant path; undefined when it is not one. */
export function parseVariantAssetPath(rel: string): { key: string; rel: string } | undefined {
  const slash = rel.indexOf('/');
  if (slash <= 0 || !rel.endsWith('.jpg')) return undefined;
  const source = rel.slice(slash + 1, -'.jpg'.length);
  return source ? { key: rel.slice(0, slash), rel: source } : undefined;
}

/**
 * Replace every `{{asset:<path>}}` in widget HTML with `resolve(path)`. Pure: `resolve` validates
 * the path and returns the URL (or throws). Paths are resolved once each; the HTML is otherwise
 * untouched. Braces that do not form a placeholder stay as they are.
 */
export function substituteAssetPlaceholders(html: string, resolve: (path: string) => string): string {
  const cache = new Map<string, string>();
  return html.replace(ASSET_PLACEHOLDER_RE, (_m, rawPath: string) => {
    const path = rawPath.trim();
    let url = cache.get(path);
    if (url === undefined) {
      url = resolve(path);
      cache.set(path, url);
    }
    return url;
  });
}

/**
 * `navigate(id, { html, transition?, title? })`'s second argument, checked: a new page (required),
 * how it comes in (default "fade") and an optional new title.
 */
export function parseNavigateArgs(raw: unknown): { html: string; transition: WidgetTransition; title?: string } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
  if (!o) throw new RpError('INVALID_ARGUMENT', 'navigate takes (id, { html, transition?: "fade" | "slide" | "none", title? })');
  if (typeof o.html !== 'string' || o.html.length === 0) throw new RpError('INVALID_ARGUMENT', 'html must be a non-empty string');
  if (o.html.length > WIDGET_HTML_MAX) throw new RpError('INVALID_ARGUMENT', `html exceeds ${WIDGET_HTML_MAX} characters`);
  const t = o.transition === undefined || o.transition === null ? 'fade' : o.transition;
  if (typeof t !== 'string' || !(WIDGET_TRANSITIONS as readonly string[]).includes(t)) throw new RpError('INVALID_ARGUMENT', 'transition must be "fade", "slide" or "none"');
  if (o.title !== undefined && o.title !== null && typeof o.title !== 'string') throw new RpError('INVALID_ARGUMENT', 'title must be a string');
  return { html: o.html, transition: t as WidgetTransition, ...(typeof o.title === 'string' ? { title: o.title.slice(0, 120) } : {}) };
}

/**
 * Put the file behind `rp-asset://<host>/<rel>` on disk when `host` is a character home or a
 * widget variant root, fetching it from the server the first time (`fetch.home` for a home file,
 * `fetch.blob` for a variant the server makes). Resolves the local path, undefined when it cannot
 * be had, and null when `host` is neither (a pack: someone else's to fetch). A file already cached
 * is not fetched again, so the Range requests of a playing video stay local.
 */
export async function ensureHomeAsset(
  homes: { refFor(host: string): string | undefined; variantSourceFor(host: string): WidgetVariantSource | undefined; rootFor(host: string): string | undefined },
  host: string,
  rel: string,
  fetch: { home(ref: string, rel: string, root: string): Promise<string | undefined>; blob(blobId: string, target: string): Promise<string | undefined> },
): Promise<string | undefined | null> {
  const ref = homes.refFor(host);
  const variantOf = ref === undefined ? homes.variantSourceFor(host) : undefined;
  if (ref === undefined && !variantOf) return null;
  const root = homes.rootFor(host);
  if (!root) return undefined;
  const local = path.join(root, ...rel.split('/'));
  if (fs.existsSync(local)) return local;
  if (ref !== undefined) return fetch.home(ref, rel, root).catch(() => undefined);
  const parsed = parseVariantAssetPath(rel);
  const variant = parsed ? parseWidgetVariantKey(parsed.key) : undefined;
  if (!parsed || !variant) return undefined;
  return fetch.blob(widgetVariantBlobId(variant, variantOf!, parsed.rel), local).catch(() => undefined);
}

/** `width`/`height` value that asks for the whole monitor (`window: false` widgets). */
const FILL = 'fill';

/** `{ kind: "submit", ... }`: the message that answers a `widgets.ask` form. */
export function isSubmitMessage(message: unknown): message is Record<string, Json> {
  return Boolean(message) && typeof message === 'object' && !Array.isArray(message) && (message as Record<string, unknown>).kind === 'submit';
}

function clampDim(v: unknown, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return fallback;
  return Math.max(64, Math.min(4096, Math.round(v)));
}

export class WidgetsHandler implements CapabilityHandler {
  readonly moduleId = 'widgets';
  private readonly live = new Map<string, Live>();
  /** Open `widgets.ask` forms by widget id: settling one answers its caller. */
  private readonly asks = new Map<string, { owner: string; settle: (value: Json) => void }>();

  constructor(private readonly deps: WidgetsHandlerDeps) {}

  /**
   * Widget HTML with every `{{asset:…}}` placeholder replaced by a URL the page can load.
   * Throws INVALID_ARGUMENT naming the placeholder when a path is not an asset of the pack.
   */
  renderHtml(html: string, packId: string, owner: string): string {
    return substituteAssetPlaceholders(html, (inner) => {
      const { asset, options } = splitWidgetAssetPlaceholder(inner);
      return this.resolveAsset(asset, options, packId, owner, `Widget placeholder {{asset:${inner}}}`);
    });
  }

  /**
   * The page URL of one asset of `owner` (a character of `packId`): a pack path, or `home:<path>` in
   * that character's own home and nowhere else. With options, the URL of the server-made variant.
   */
  resolveAsset(asset: string, options: WidgetAssetOptions | undefined, packId: string, owner: string, what: string): string {
    const { source, path: raw } = widgetAssetSource(asset.trim());
    let url: string;
    if (source === 'home') {
      const homes = this.deps.homes;
      if (!homes) throw new RpError('INVALID_ARGUMENT', `${what}: home files are not available here`);
      const n = normalizeRelativePath(raw);
      if (!n.ok) throw new RpError('PATH_ESCAPE', `${what}: unsafe path "${raw}": ${n.reason}`, { path: raw });
      const mime = mimeFor(n.path);
      if (!mime.startsWith('image/') && !mime.startsWith('video/')) throw new RpError('INVALID_ARGUMENT', `${what}: "${raw}" is not a picture or a video`, { path: raw });
      url = options ? assetUrl(homes.variantHost({ source: 'home', ref: owner }), variantAssetPath(n.path, options)) : assetUrl(homes.host(owner), n.path);
    } else {
      const packs = this.deps.packs;
      if (!packs) throw new RpError('INVALID_ARGUMENT', `${what}: pack assets are not available here`);
      let ref: { path: string };
      try {
        ref = resolvePackAsset(packs.getLoaded(packId), raw);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new RpError('INVALID_ARGUMENT', `${what} is not a pack asset: ${reason}`, { path: raw });
      }
      if (options) {
        if (!this.deps.homes) throw new RpError('INVALID_ARGUMENT', `${what}: blurred or downsized pictures are not available here`);
        url = assetUrl(this.deps.homes.variantHost({ source: 'pack', packId }), variantAssetPath(ref.path, options));
      } else url = assetUrl(packId, ref.path);
    }
    const backend = this.deps.backend();
    return backend.pageAssetUrl ? backend.pageAssetUrl(url) : url;
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'show':
        return (await this.show(owner, context.packId, args[0])) as unknown as Json;
      case 'ask':
        return this.ask(owner, context.packId, args[0]);
      case 'update':
        await this.update(owner, context.packId, args[0], args[1]);
        return;
      case 'navigate':
        await this.navigate(owner, context.packId, args[0], args[1]);
        return;
      case 'close':
        await this.close(owner, args[0]);
        return;
      case 'closeAll':
        for (const [id, w] of [...this.live]) if (w.owner === owner) await this.close(owner, id);
        return;
      case 'assetUrl': {
        // The dispatcher has made an AssetRef `home:<path>` or a pack path; a ref object is taken too.
        const a = args[0];
        const asset = typeof a === 'string' ? a : a && typeof a === 'object' && !Array.isArray(a) && typeof (a as { path?: unknown }).path === 'string' ? ((a as { source?: unknown }).source === 'home' ? `home:${(a as { path: string }).path}` : (a as { path: string }).path) : undefined;
        if (asset === undefined || !asset.trim()) throw new RpError('INVALID_ARGUMENT', 'assetUrl takes a pack path, "home:<path>" or an AssetRef');
        return this.resolveAsset(asset, checkWidgetAssetOptions(args[1], 'opts'), context.packId, owner, 'assetUrl');
      }
      case 'list':
        return [...this.live.values()].filter((w) => w.owner === owner).map((w) => ({ id: w.spec.id, ...(w.spec.title !== undefined ? { title: w.spec.title } : {}) }));
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.widgets.${method}`);
    }
  }

  /** The widgets on screen, as records a later launch can show again (`restore`). */
  snapshot(): WidgetRecord[] {
    // An open `widgets.ask` form belongs to a call that does not survive a restart: leave it out.
    return [...this.live.values()].filter((w) => !this.asks.has(w.spec.id)).map((w) => ({ ...w.record, overlay: { ...w.record.overlay } }));
  }

  /**
   * Show the widgets a previous launch had up, under their old ids. `owns` says whether the
   * character is still installed; a widget whose pack is gone, or whose HTML no longer resolves
   * against it, is skipped. Returns how many were put back.
   */
  async restore(records: WidgetRecord[], owns: (packId: string, characterId: string) => boolean): Promise<number> {
    let restored = 0;
    for (const r of records) {
      if (this.live.has(r.id) || !owns(r.packId, r.characterId)) continue;
      try {
        await this.show(characterRef(r.packId, r.characterId), r.packId, { ...r.overlay, id: r.id, html: r.html, width: r.width, height: r.height, ...(r.title !== undefined ? { title: r.title } : {}) });
        restored++;
      } catch (err) {
        this.deps.logger?.warn(`[widgets] could not restore widget ${r.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return restored;
  }

  private async show(owner: string, packId: string, specArg: unknown): Promise<{ id: string; title?: string }> {
    const s = specArg && typeof specArg === 'object' ? (specArg as Record<string, unknown>) : {};
    if (typeof s.html !== 'string' || s.html.length === 0) throw new RpError('INVALID_ARGUMENT', 'html must be a non-empty string');
    if (s.html.length > WIDGET_HTML_MAX) throw new RpError('INVALID_ARGUMENT', `html exceeds ${WIDGET_HTML_MAX} characters`);
    const id = typeof s.id === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(s.id) ? s.id : randomUUID();
    if (s.window !== undefined && typeof s.window !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'window must be a boolean');
    const windowed = s.window !== false;
    const wantsFill = s.fullscreen === true || s.width === FILL || s.height === FILL;
    if (windowed && wantsFill) {
      throw new RpError('INVALID_ARGUMENT', 'fullscreen (or width/height "fill") needs window: false: only an overlay widget can cover the monitor');
    }
    const fullscreen = !windowed && wantsFill;
    const existing = this.live.get(id);
    if (existing) {
      if (existing.owner !== owner) throw new RpError('PERMISSION_DENIED', `Widget "${id}" belongs to another character`);
      // Same kind of surface: swap the content in place. A window that becomes an overlay (or the
      // other way round) needs a different surface, so the old one goes first.
      if ((existing.spec.window !== false) === windowed && (existing.spec.fullscreen === true) === fullscreen) {
        await this.update(owner, packId, id, { html: s.html, ...(typeof s.title === 'string' ? { title: s.title } : {}) });
        return { id, ...(existing.spec.title !== undefined ? { title: existing.spec.title } : {}) };
      }
      this.renderHtml(s.html, packId, owner); // a bad placeholder fails before the old surface goes, not after
      await this.close(owner, id);
    }
    const html = this.renderHtml(s.html, packId, owner);
    if ([...this.live.values()].filter((w) => w.owner === owner).length >= WIDGETS_PER_CHARACTER) {
      throw new RpError('INVALID_ARGUMENT', `At most ${WIDGETS_PER_CHARACTER} widgets per character`);
    }
    const widget: WidgetSpec = {
      id,
      html,
      width: clampDim(s.width, WIDGET_DEFAULT_WIDTH),
      height: clampDim(s.height, WIDGET_DEFAULT_HEIGHT),
      ...(typeof s.title === 'string' ? { title: s.title.slice(0, 120) } : {}),
      ...(windowed ? {} : { window: false }),
      ...(fullscreen ? { fullscreen: true } : {}),
    };
    const backend = this.deps.backend();
    const monitors = await backend.monitors();
    const { html: _html, id: _id, title: _title, window: _window, fullscreen: _fullscreen, ...overlayOpts } = s;
    let options = resolveOverlayOptions({ monitor: 'primary', position: 'top-right', ...(overlayOpts as OverlayOptions), width: widget.width, height: widget.height }, monitors, { layer: await this.deps.defaultLayer() });
    if (fullscreen) {
      // The whole monitor, edge to edge: its size, its top-left corner, no margin.
      const { x: _x, y: _y, randomSeed: _seed, maxHeight: _max, ...rest } = options;
      options = { ...rest, anchor: 'top-left', marginPx: 0, width: options.monitor.width, height: options.monitor.height };
      widget.width = options.monitor.width;
      widget.height = options.monitor.height;
    }
    const spec: OverlaySpec = { id: `widget-${id}`, kind: 'widget', file: '', assetUrl: '', packId, asset: '', options, page: {}, widget };
    const handle = await backend.createOverlay(spec);
    // The `widgets.ask` form this surface was opened for, if any (registered before `show`).
    const form = this.asks.get(id);
    const offs = [
      handle.on('widget-message', (message) => {
        // A form's answer goes to the `widgets.ask` caller, not to the event subscriptions; a
        // second submit from a form that is already answered (and closing) goes nowhere.
        if (form && form.owner === owner && isSubmitMessage(message)) {
          form.settle(message as Json);
          return;
        }
        this.deps.emit({ name: 'widget-message', data: { widgetId: id, message: (message ?? null) as Json, characterRef: owner, by: 'desktop' }, at: new Date().toISOString() });
      }),
      handle.on('closed', () => {
        if (this.live.get(id)?.handle === handle) {
          this.live.delete(id);
          this.asks.get(id)?.settle(null);
        }
      }),
    ];
    const { characterId } = parseCharacterRef(owner);
    const { width: _width, height: _height, ...placement } = overlayOpts as Record<string, unknown>;
    if (!windowed) placement.window = false;
    if (fullscreen) placement.fullscreen = true;
    const record: WidgetRecord = { id, packId, characterId, html: s.html, ...(widget.title !== undefined ? { title: widget.title } : {}), width: widget.width, height: widget.height, overlay: placement };
    this.live.set(id, { owner, spec: widget, handle, off: () => offs.forEach((o) => o()), record });
    return { id, ...(widget.title !== undefined ? { title: widget.title } : {}) };
  }

  /**
   * `widgets.ask`: show a widget and wait for its first `{ kind: "submit", ... }` message, which is
   * the answer. Null when it times out or the widget is closed first (by the character, the app or
   * a replacement). The widget is closed either way. Independent of event routing, so it works from
   * any action — `onInstall` included, where no session exists yet.
   */
  private async ask(owner: string, packId: string, specArg: unknown): Promise<Json> {
    const s = specArg && typeof specArg === 'object' && !Array.isArray(specArg) ? (specArg as Record<string, unknown>) : {};
    const wanted = s.timeoutMs;
    if (wanted !== undefined && (typeof wanted !== 'number' || !Number.isFinite(wanted) || wanted <= 0)) throw new RpError('INVALID_ARGUMENT', 'timeoutMs must be a positive number');
    const timeoutMs = wanted === undefined ? WIDGET_ASK_DEFAULT_TIMEOUT_MS : Math.min(WIDGET_ASK_MAX_TIMEOUT_MS, Math.max(WIDGET_ASK_MIN_TIMEOUT_MS, Math.round(wanted)));
    const id = typeof s.id === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(s.id) ? s.id : `ask-${randomUUID().slice(0, 8)}`;
    const { timeoutMs: _timeout, ...spec } = s;
    // A form already up under this id is replaced: its caller gets null.
    if (this.live.has(id)) {
      this.requireOwn(owner, id);
      await this.close(owner, id);
    }
    let resolveAnswer!: (value: Json) => void;
    const answer = new Promise<Json>((resolve) => {
      resolveAnswer = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const entry = {
      owner,
      settle: (value: Json) => {
        if (this.asks.get(id) !== entry) return;
        this.asks.delete(id);
        if (timer !== undefined) clearTimeout(timer);
        resolveAnswer(value);
      },
    };
    this.asks.set(id, entry);
    try {
      await this.show(owner, packId, { ...spec, id });
    } catch (err) {
      entry.settle(null);
      throw err;
    }
    if (this.asks.get(id) === entry) timer = setTimeout(() => entry.settle(null), timeoutMs);
    const value = await answer;
    // Answered or timed out: the form goes. (Closed by someone else: it is gone already.)
    if (this.live.get(id)?.owner === owner) await this.close(owner, id).catch(() => undefined);
    return value;
  }

  private requireOwn(owner: string, idArg: unknown): Live {
    if (typeof idArg !== 'string') throw new RpError('INVALID_ARGUMENT', 'id must be a string');
    const live = this.live.get(idArg);
    if (!live) throw new RpError('NOT_FOUND', `No widget "${idArg}"`);
    if (live.owner !== owner) throw new RpError('PERMISSION_DENIED', `Widget "${idArg}" belongs to another character`);
    return live;
  }

  private async update(owner: string, packId: string, idArg: unknown, patchArg: unknown): Promise<void> {
    const live = this.requireOwn(owner, idArg);
    const p = patchArg && typeof patchArg === 'object' ? (patchArg as { html?: unknown; title?: unknown; postMessage?: unknown; width?: unknown; height?: unknown }) : {};
    const width = p.width === undefined ? undefined : clampDim(p.width, live.spec.width);
    const height = p.height === undefined ? undefined : clampDim(p.height, live.spec.height);
    const cmd: Extract<Parameters<OverlayHandle['send']>[0], { type: 'widget-update' }> = { type: 'widget-update', id: live.handle.id };
    if (typeof p.html === 'string') {
      if (p.html.length > WIDGET_HTML_MAX) throw new RpError('INVALID_ARGUMENT', `html exceeds ${WIDGET_HTML_MAX} characters`);
      const html = this.renderHtml(p.html, packId, owner);
      cmd.html = html;
      live.spec.html = html;
      live.record.html = p.html;
    }
    if (typeof p.title === 'string') {
      cmd.title = p.title.slice(0, 120);
      live.spec.title = cmd.title;
      live.record.title = cmd.title;
    }
    if (p.postMessage !== undefined) cmd.postMessage = p.postMessage as Json;
    // Resize before the content changes (the HTML is already validated above): a character that
    // grows the widget and swaps in bigger content in one call gets it at the new size.
    if (width !== undefined || height !== undefined) {
      live.spec.width = width ?? live.spec.width;
      live.spec.height = height ?? live.spec.height;
      live.record.width = live.spec.width;
      live.record.height = live.spec.height;
      await live.handle.update({ width: live.spec.width, height: live.spec.height });
    }
    if (cmd.html === undefined && cmd.title === undefined && cmd.postMessage === undefined) return;
    await live.handle.send(cmd);
  }

  /**
   * `navigate`: a new page in the same widget — same window or overlay, same place and size, same
   * id and event subscriptions — brought in with a transition the media page draws. Page messages
   * keep flowing: they come from whichever page is current.
   */
  private async navigate(owner: string, packId: string, idArg: unknown, argsArg: unknown): Promise<void> {
    const live = this.requireOwn(owner, idArg);
    const { html: raw, transition, title } = parseNavigateArgs(argsArg);
    const html = this.renderHtml(raw, packId, owner);
    live.spec.html = html;
    live.record.html = raw;
    if (title !== undefined) {
      live.spec.title = title;
      live.record.title = title;
    }
    await live.handle.send({ type: 'widget-update', id: live.handle.id, html, transition, ...(title !== undefined ? { title } : {}) });
  }

  private async close(owner: string, idArg: unknown): Promise<void> {
    if (typeof idArg !== 'string' || !this.live.has(idArg)) return;
    const live = this.requireOwn(owner, idArg);
    this.live.delete(idArg);
    live.off();
    this.asks.get(idArg)?.settle(null);
    await live.handle.close();
  }

  async dispose(): Promise<void> {
    for (const [id, w] of [...this.live]) {
      this.live.delete(id);
      w.off();
      this.asks.get(id)?.settle(null);
      await w.handle.close().catch(() => undefined);
    }
  }
}
