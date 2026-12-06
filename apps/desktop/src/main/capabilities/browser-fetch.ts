/**
 * Pure parts of `sdk.browser.fetchAs`: which origins a pack may read with the user's browser
 * sign-in, and the URL, Accept header and size cap of one request. The handler (browser.ts) asks
 * the user once per pack and origin and keeps the answer in `settings.browser.fetchOrigins`.
 */
import type { BrowserFetchOrigin, Json } from '@rp/shared';
import { ANY_PACK, RpError, fetchPatternMatches } from '@rp/shared';

/** Body cap when the caller gives none, and the most it may ask for (text, in bytes). */
export const FETCH_AS_DEFAULT_BYTES = 256 * 1024;
export const FETCH_AS_MAX_BYTES = 1024 * 1024;
export const FETCH_AS_PATH_MAX = 4096;
/** How long the extension may take for one request; the bridge waits a little longer. */
export const FETCH_AS_TIMEOUT_MS = 30_000;
/** Most approvals kept in settings (all packs together); the oldest goes first. */
export const FETCH_ORIGINS_MAX = 200;
export const DEFAULT_FETCH_ACCEPT = 'text/html,application/json;q=0.9,*/*;q=0.8';

function isLocalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h.endsWith('.local');
}

/**
 * `"bambicloud.com"`, `"https://bambicloud.com"` or `"https://bambicloud.com/"` → `"https://bambicloud.com"`.
 * http is kept when asked for; a bare host means https. A path, query, user name or a loopback host is refused.
 */
export function normaliseFetchOrigin(raw: Json | undefined): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'origin must be a site such as "https://example.com"');
  const text = raw.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new RpError('INVALID_ARGUMENT', `origin is not a valid site: ${text.slice(0, 80)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RpError('INVALID_ARGUMENT', 'origin must be an http(s) site');
  if (url.username || url.password) throw new RpError('INVALID_ARGUMENT', 'origin must not carry a user name or password');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new RpError('INVALID_ARGUMENT', 'origin is the site only (e.g. "https://example.com"); put the page in path');
  }
  if (isLocalHost(url.hostname)) throw new RpError('INVALID_ARGUMENT', 'fetchAs is for websites, not this computer');
  return url.origin;
}

/** The URL `path` names on `origin`. It must start with "/" and stay on that origin. */
export function fetchAsUrl(origin: string, rawPath: Json | undefined): string {
  const path = rawPath === undefined || rawPath === null ? '/' : rawPath;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new RpError('INVALID_ARGUMENT', 'path must start with "/" (e.g. "/account/points")');
  if (path.length > FETCH_AS_PATH_MAX) throw new RpError('INVALID_ARGUMENT', `path is longer than ${FETCH_AS_PATH_MAX} characters`);
  if (/[\x00-\x1f\x7f\\]/.test(path)) throw new RpError('INVALID_ARGUMENT', 'path must not contain line breaks, tabs or backslashes');
  const url = new URL(path, `${origin}/`);
  if (url.origin !== origin) throw new RpError('INVALID_ARGUMENT', 'path must stay on the origin');
  url.hash = '';
  return url.toString();
}

/** The only header a caller may set: printable ASCII, at most 200 characters. */
export function fetchAsAccept(raw: Json | undefined): string {
  if (raw === undefined || raw === null) return DEFAULT_FETCH_ACCEPT;
  if (typeof raw !== 'string' || !/^[\x20-\x7e]{1,200}$/.test(raw)) throw new RpError('INVALID_ARGUMENT', 'accept must be a short header value such as "application/json"');
  return raw;
}

export function fetchAsMaxBytes(raw: Json | undefined): number {
  if (raw === undefined || raw === null) return FETCH_AS_DEFAULT_BYTES;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new RpError('INVALID_ARGUMENT', 'maxBytes must be a positive number');
  return Math.min(FETCH_AS_MAX_BYTES, Math.max(1024, Math.floor(raw)));
}

/** The stored approvals, skipping malformed entries (settings are user-editable JSON). */
export function parseFetchOrigins(raw: unknown): BrowserFetchOrigin[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e) => {
    if (!e || typeof e !== 'object') return [];
    const r = e as Record<string, unknown>;
    if (typeof r['packId'] !== 'string' || typeof r['origin'] !== 'string' || r['packId'].length === 0 || r['origin'].length === 0) return [];
    return [{ packId: r['packId'], origin: r['origin'], approvedAt: typeof r['approvedAt'] === 'string' ? r['approvedAt'] : '' }];
  });
}

/** Approved when an entry for this pack (or for every pack, `*`) names the origin or a `*.` pattern covering it. */
export function isFetchOriginApproved(list: readonly BrowserFetchOrigin[], packId: string, origin: string): boolean {
  return list.some((e) => (e.packId === packId || e.packId === ANY_PACK) && fetchPatternMatches(e.origin, origin));
}

/** The list with this approval added once (already there: unchanged), capped at `FETCH_ORIGINS_MAX`. */
export function withFetchOrigin(list: readonly BrowserFetchOrigin[], packId: string, origin: string, at: Date): BrowserFetchOrigin[] {
  if (list.some((e) => e.packId === packId && e.origin === origin)) return [...list];
  return [...list, { packId, origin, approvedAt: at.toISOString() }].slice(-FETCH_ORIGINS_MAX);
}

export function withoutFetchOrigin(list: readonly BrowserFetchOrigin[], packId: string, origin: string): BrowserFetchOrigin[] {
  return list.filter((e) => !(e.packId === packId && e.origin === origin));
}

/** What the extension's `net.fetch` answered, checked: the body only when the response stayed on the origin. */
export function fetchAsResult(raw: Json, origin: string): Json {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, Json>) : {};
  const status = typeof r['status'] === 'number' ? r['status'] : 0;
  const contentType = typeof r['contentType'] === 'string' ? r['contentType'] : '';
  const finalUrl = typeof r['url'] === 'string' ? r['url'] : '';
  let finalOrigin = origin;
  try {
    if (finalUrl) finalOrigin = new URL(finalUrl).origin;
  } catch {
    finalOrigin = '';
  }
  if (finalOrigin !== origin) {
    // A sign-in page on another site, usually: say where it went, hand back nothing from there.
    return { status, contentType, body: '', url: finalUrl, redirectedTo: finalOrigin || finalUrl, truncated: false };
  }
  return { status, contentType, body: typeof r['body'] === 'string' ? r['body'] : '', url: finalUrl, truncated: r['truncated'] === true };
}
