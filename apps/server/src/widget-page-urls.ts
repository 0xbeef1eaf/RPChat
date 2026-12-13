/**
 * Asset URLs that work on every client that draws a widget page (`sdk.widgets`).
 *
 * Each client loads a page's pictures and videos from its own place: the desktop from
 * `rp-asset://…` (or a loopback URL for its native views), the phone from a loopback server of its
 * own that changes every time a page opens. So the server speaks a client-neutral form,
 * `rpchat-asset://home/<path>` (a file in the character's own home) or
 * `rpchat-asset://pack/<path>` (a file of the character's pack, from the pack root), and each
 * client's side turns it into its own URL:
 *
 * - what goes to the phone (page HTML, `postMessage` payloads) carries neutral URLs only; the phone
 *   swaps the `rpchat-asset://` prefix for its page server's address;
 * - what goes to a desktop gets every neutral URL replaced with the desktop's own URL;
 * - `assetUrl` with a desktop connected returns the desktop URL tagged with its neutral form in the
 *   fragment (`rp-asset://h/images/a.png#rpchat-asset://home/images/a.png`): it loads on the desktop
 *   as before (a fragment never reaches the file), and the server reads the neutral form back out
 *   of it when the same URL goes to the phone. With no desktop connected it returns the neutral URL.
 *
 * Pure, no I/O.
 */
import type { Json } from '@rp/shared';

export const NEUTRAL_ASSET_PREFIX = 'rpchat-asset://';
export type NeutralAssetSource = 'home' | 'pack';

/** Characters that end a URL inside HTML, CSS or JSON text. */
const STOP = `\\s"'<>()\\\\\`#?`;
/** One neutral URL (not the fragment of a tagged desktop URL): its source and its (percent-encoded) path. */
const NEUTRAL_RE = new RegExp(`(?<!#)rpchat-asset://(home|pack)/([^${STOP}]+)`, 'g');
/** A desktop URL that carries its neutral form in the fragment: the neutral form is group 1. */
const TAGGED_RE = new RegExp(`(?:rp-asset|https?)://[^${STOP}]*#(rpchat-asset://(?:home|pack)/[^${STOP}]+)`, 'g');

/** `rpchat-asset://home/images/a%20b.png` for `home`, `images/a b.png` (each segment encoded). */
export function neutralAssetUrl(source: NeutralAssetSource, relPath: string): string {
  return `${NEUTRAL_ASSET_PREFIX}${source}/${relPath.split('/').map(encodeURIComponent).join('/')}`;
}

/** A desktop URL tagged with its neutral form (what `assetUrl` returns with a desktop connected). */
export function tagDesktopAssetUrl(desktopUrl: string, neutral: string): string {
  return `${desktopUrl.split('#')[0]}#${neutral}`;
}

/** Every tagged desktop URL in `text` replaced with its neutral form: what the phone can resolve. */
export function untagDesktopAssetUrls(text: string): string {
  return text.includes('#rpchat-asset://') ? text.replace(TAGGED_RE, '$1') : text;
}

/**
 * The neutral URLs in `text`: the asset each names (`home:<path>` or a pack path, decoded), keyed
 * by the URL as written. A URL whose path does not decode is left out.
 */
export function neutralAssetsIn(text: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!text.includes(NEUTRAL_ASSET_PREFIX)) return out;
  for (const m of text.matchAll(NEUTRAL_RE)) {
    let rel: string;
    try {
      rel = m[2]!.split('/').map(decodeURIComponent).join('/');
    } catch {
      continue;
    }
    out.set(m[0], m[1] === 'home' ? `home:${rel}` : rel);
  }
  return out;
}

/** `text` with each neutral URL that `urls` maps (as `neutralAssetsIn` keyed them) replaced. */
export function replaceNeutralAssetUrls(text: string, urls: Map<string, string>): string {
  if (urls.size === 0) return text;
  return text.replace(NEUTRAL_RE, (m) => urls.get(m) ?? m);
}

/** Every string in a JSON value (keys left alone) through `f`. */
export function mapJsonStrings(v: Json, f: (s: string) => string): Json {
  if (typeof v === 'string') return f(v);
  if (Array.isArray(v)) return v.map((x) => mapJsonStrings(x, f));
  if (v && typeof v === 'object') {
    const out: Record<string, Json> = {};
    for (const [k, x] of Object.entries(v)) out[k] = mapJsonStrings(x as Json, f);
    return out;
  }
  return v;
}

/** Every string in a JSON value, for scanning. */
export function jsonStrings(v: Json, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) jsonStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) jsonStrings(x as Json, out);
  return out;
}
