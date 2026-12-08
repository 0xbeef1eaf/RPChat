/**
 * `sdk.web.callbackUrl`: public URLs whose requests reach one character as a `web-callback` event.
 * Shared between the desktop host (the callback server) and the Settings UI.
 */

/** Callback ids: the same shape as secret names. */
export const WEB_CALLBACK_ID_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;
/** Live callbacks one character may hold. */
export const WEB_CALLBACKS_PER_CHARACTER = 8;
/** Largest request body the callback server accepts (413 above it). */
export const WEB_CALLBACK_MAX_BODY_BYTES = 64 * 1024;
/** Requests one callback URL takes per minute before it answers 429. */
export const WEB_CALLBACK_RATE_PER_MINUTE = 30;
/** HTTP methods a callback URL accepts (405 for the rest). */
export const WEB_CALLBACK_METHODS = ['GET', 'POST', 'PUT'] as const;
export type WebCallbackMethod = (typeof WEB_CALLBACK_METHODS)[number];

/** One live callback, as Settings lists it. */
export interface WebCallbackInfo {
  characterRef: string;
  id: string;
  /** The public URL right now, or null while no public base URL is known (no tunnel running). */
  url: string | null;
  createdAt: string;
  lastCalledAt?: string;
  calls: number;
}

/** Where public URLs come from right now (Settings → Integrations → Web access). */
export interface WebCallbackStatus {
  /** The local port to forward to; null when the server is not listening. */
  port: number | null;
  /** The port the server listens on (or will) from settings. */
  configuredPort: number;
  /**
   * `settings`: the user's base URL; `cloudflare`: the named Cloudflare tunnel from Settings → Companion;
   * `cloudflared`: a quick tunnel the app started; `none`: no public URL yet.
   */
  source: 'settings' | 'cloudflare' | 'cloudflared' | 'none';
  baseUrl: string | null;
  /** Whether `cloudflared` is installed (the quick tunnel fallback). */
  cloudflaredAvailable: boolean;
  /** The last failure starting the server or the tunnel, if any. */
  error?: string;
  callbacks: WebCallbackInfo[];
}
