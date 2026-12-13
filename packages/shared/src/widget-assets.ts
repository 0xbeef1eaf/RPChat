/**
 * Pictures and videos in `sdk.widgets` pages: the `{{asset:…}}` placeholder syntax, the options of
 * `sdk.widgets.assetUrl`, and the blurred / downsized variants the server makes of them. Pure and
 * shared, so the server (which makes and checks variants) and the desktop (which builds the URLs a
 * widget page loads) read them the same way.
 *
 * A placeholder is `{{asset:<asset>[?blur=<px>&maxSize=<px>]}}`, where `<asset>` is a pack path or
 * `home:<path>` for a file in the character's own home. A variant is a JPEG no bigger than `size` on
 * its longer side, blurred by `blur` px at that size; a video's variant is a still of its first
 * second. The widget only ever gets the variant, never the full file.
 */
import { RpError } from './errors.js';
import { HOME_ASSET_PREFIX } from './media.js';

/** `{{asset:media/images/x.png}}`, `{{asset:home:images/a.png?blur=24}}` (whitespace around the inside tolerated). */
export const WIDGET_ASSET_PLACEHOLDER_RE = /\{\{\s*asset:\s*([^{}]*?)\s*\}\}/g;

/** `blur` and `maxSize` as a pack gives them (`assetUrl` options, or a placeholder's query). */
export interface WidgetAssetOptions {
  /** Gaussian-like blur radius in px of the variant, 1–64. */
  blur?: number;
  /** Longest side of the variant in px, 32–2048 (never upscaled). */
  maxSize?: number;
}

export const WIDGET_ASSET_BLUR_MIN = 1;
export const WIDGET_ASSET_BLUR_MAX = 64;
export const WIDGET_ASSET_SIZE_MIN = 32;
export const WIDGET_ASSET_SIZE_MAX = 2048;
/** A blur with no `maxSize` makes a variant this big: a blurred picture needs no more. */
export const WIDGET_ASSET_BLUR_DEFAULT_SIZE = 512;

/** A variant as it is made and cached: `blur` 0 is none; `size` is the longest side. */
export interface WidgetVariant {
  blur: number;
  size: number;
}

function intIn(v: unknown, what: string, min: number, max: number): number {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new RpError('INVALID_ARGUMENT', `${what} must be a number of px (${min}–${max})`);
  const r = Math.round(n);
  if (r < min || r > max) throw new RpError('INVALID_ARGUMENT', `${what} must be ${min}–${max} px (got ${n})`);
  return r;
}

/** Checked `{ blur?, maxSize? }`; undefined when neither is given. Throws INVALID_ARGUMENT. */
export function checkWidgetAssetOptions(raw: unknown, what = 'options'): WidgetAssetOptions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', `${what} must be { blur?, maxSize? }`);
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'blur' && k !== 'maxSize') throw new RpError('INVALID_ARGUMENT', `${what}.${k} is not an option (blur, maxSize)`);
  const out: WidgetAssetOptions = {};
  if (o.blur !== undefined && o.blur !== null) out.blur = intIn(o.blur, `${what}.blur`, WIDGET_ASSET_BLUR_MIN, WIDGET_ASSET_BLUR_MAX);
  if (o.maxSize !== undefined && o.maxSize !== null) out.maxSize = intIn(o.maxSize, `${what}.maxSize`, WIDGET_ASSET_SIZE_MIN, WIDGET_ASSET_SIZE_MAX);
  return out.blur === undefined && out.maxSize === undefined ? undefined : out;
}

/**
 * The inside of a placeholder (`home:images/a.png?blur=24&maxSize=256`) split into the asset and
 * its checked options. Throws INVALID_ARGUMENT for an unknown or out-of-range option.
 */
export function splitWidgetAssetPlaceholder(text: string): { asset: string; options?: WidgetAssetOptions } {
  const q = text.indexOf('?');
  if (q < 0) return { asset: text.trim() };
  const asset = text.slice(0, q).trim();
  const raw: Record<string, string> = {};
  for (const part of text.slice(q + 1).split('&')) {
    if (!part.trim()) continue;
    const eq = part.indexOf('=');
    const key = (eq < 0 ? part : part.slice(0, eq)).trim();
    raw[key] = eq < 0 ? '' : part.slice(eq + 1).trim();
  }
  const options = checkWidgetAssetOptions(raw, `{{asset:${asset}}}`);
  return options ? { asset, options } : { asset };
}

/** The variant `options` ask for, or undefined for the file itself. */
export function widgetVariant(options: WidgetAssetOptions | undefined): WidgetVariant | undefined {
  if (!options || (options.blur === undefined && options.maxSize === undefined)) return undefined;
  return { blur: options.blur ?? 0, size: options.maxSize ?? WIDGET_ASSET_BLUR_DEFAULT_SIZE };
}

/** `b24-s256`: a variant as one path segment (and cache key part). */
export function widgetVariantKey(v: WidgetVariant): string {
  return `b${v.blur}-s${v.size}`;
}

export function parseWidgetVariantKey(key: string): WidgetVariant | undefined {
  const m = /^b(\d{1,2})-s(\d{2,4})$/.exec(key);
  if (!m) return undefined;
  const blur = Number(m[1]);
  const size = Number(m[2]);
  if ((blur !== 0 && (blur < WIDGET_ASSET_BLUR_MIN || blur > WIDGET_ASSET_BLUR_MAX)) || size < WIDGET_ASSET_SIZE_MIN || size > WIDGET_ASSET_SIZE_MAX) return undefined;
  return { blur, size };
}

/** Where a variant's source file lives: a character's home, or a pack. */
export type WidgetVariantSource = { source: 'home'; ref: string } | { source: 'pack'; packId: string };

/**
 * Blob ids of variants start with this: `wvar:b24-s256:home:<packId>/<characterId>/<path>` or
 * `wvar:b0-s256:pack:<packId>/<path>`. Nothing is URI-encoded, so an id stays inside the companion
 * protocol's blob id pattern for ordinary file names.
 */
export const WIDGET_VARIANT_BLOB_PREFIX = 'wvar:';

export function widgetVariantBlobId(v: WidgetVariant, src: WidgetVariantSource, rel: string): string {
  const where = src.source === 'home' ? `home:${src.ref}` : `pack:${src.packId}`;
  return `${WIDGET_VARIANT_BLOB_PREFIX}${widgetVariantKey(v)}:${where}/${rel}`;
}

/** The parts of a variant blob id; undefined when it is not one. The path is not checked here. */
export function parseWidgetVariantBlobId(id: string): { variant: WidgetVariant; src: WidgetVariantSource; rel: string } | undefined {
  if (!id.startsWith(WIDGET_VARIANT_BLOB_PREFIX)) return undefined;
  const rest = id.slice(WIDGET_VARIANT_BLOB_PREFIX.length);
  const c1 = rest.indexOf(':');
  if (c1 <= 0) return undefined;
  const variant = parseWidgetVariantKey(rest.slice(0, c1));
  if (!variant) return undefined;
  const after = rest.slice(c1 + 1);
  const home = after.startsWith('home:');
  if (!home && !after.startsWith('pack:')) return undefined;
  const loc = after.slice(5);
  // A home's ref is `<packId>/<characterId>`: two segments before the path.
  const slash = home ? loc.indexOf('/', loc.indexOf('/') + 1) : loc.indexOf('/');
  if (slash <= 0 || slash === loc.length - 1) return undefined;
  const rel = loc.slice(slash + 1);
  const packId = home ? loc.slice(0, loc.indexOf('/')) : loc.slice(0, slash);
  if (home) {
    const ref = loc.slice(0, slash);
    if (!/^[a-z0-9]+(\.[a-z0-9-]+)+\/[^/]+$/.test(ref)) return undefined;
    return { variant, src: { source: 'home', ref }, rel };
  }
  if (!/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(packId)) return undefined;
  return { variant, src: { source: 'pack', packId }, rel };
}

/** A placeholder or `assetUrl` asset: `home:<path>` or a pack path, with the source split off. */
export function widgetAssetSource(asset: string): { source: 'home' | 'pack'; path: string } {
  return asset.startsWith(HOME_ASSET_PREFIX) ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : { source: 'pack', path: asset };
}
