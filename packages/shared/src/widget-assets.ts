/**
 * Pictures and videos in `sdk.widgets` pages: the `{{asset:…}}` placeholder syntax and the asset
 * `sdk.widgets.assetUrl` takes. Pure and shared, so the server (which checks home files) and the
 * desktop (which builds the URLs a widget page loads) read them the same way.
 *
 * A placeholder is `{{asset:<asset>}}`, where `<asset>` is a pack path or `home:<path>` for a file
 * in the character's own home. There are no options: a page that wants a picture blurred blurs it
 * with CSS (`filter: blur(24px)`).
 */
import { RpError } from './errors.js';
import { HOME_ASSET_PREFIX } from './media.js';

/** `{{asset:media/images/x.png}}`, `{{asset:home:images/a.png}}` (whitespace around the inside tolerated). */
export const WIDGET_ASSET_PLACEHOLDER_RE = /\{\{\s*asset:\s*([^{}]*?)\s*\}\}/g;

const USE_CSS_BLUR = 'widget pictures have no blur or size options; blur them in the page with CSS (style="filter: blur(24px)")';

/**
 * The asset named inside a placeholder (`home:images/a.png`). Throws INVALID_ARGUMENT for a
 * `?…` query (the old `?blur=&maxSize=` options), which says to use CSS `filter: blur()` instead.
 */
export function widgetPlaceholderAsset(text: string): string {
  const asset = text.trim();
  if (asset.includes('?')) throw new RpError('INVALID_ARGUMENT', `{{asset:${asset}}}: ${USE_CSS_BLUR}`, { path: asset });
  return asset;
}

/**
 * `sdk.widgets.assetUrl` takes only the asset. Throws INVALID_ARGUMENT, saying to use CSS
 * `filter: blur()`, when a second argument (the old `{ blur, maxSize }`) is given.
 */
export function rejectWidgetAssetOptions(raw: unknown, what = 'assetUrl'): void {
  if (raw === undefined || raw === null) return;
  throw new RpError('INVALID_ARGUMENT', `${what}: ${USE_CSS_BLUR}`);
}

/** A placeholder or `assetUrl` asset: `home:<path>` or a pack path, with the source split off. */
export function widgetAssetSource(asset: string): { source: 'home' | 'pack'; path: string } {
  return asset.startsWith(HOME_ASSET_PREFIX) ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : { source: 'pack', path: asset };
}
