/**
 * Browser extension bridge (docs/browser-extension.md): the desktop app accepts one WebSocket per
 * trusted extension id on its loopback server; characters drive tabs through `sdk.browser`.
 */

import type { Json } from './ids.js';

/** Default TCP port of the app's loopback server, and so of the bridge (`settings.browser.bridgePort`). */
export const BROWSER_BRIDGE_DEFAULT_PORT = 47821;
/** Chrome extension ids are 32 characters, `a`–`p` (hex of the key hash mapped onto letters). */
export const EXTENSION_ID_RE = /^[a-p]{32}$/;

/**
 * A site a pack may read with the user's browser sign-in (`sdk.browser.fetchAs`), approved by the
 * user the first time the pack asked (`settings.browser.fetchOrigins`).
 */
export interface BrowserFetchOrigin {
  /** The pack it is for, or `*` for every pack. */
  packId: string;
  /**
   * `https://example.com` (scheme, host and port only), or a pattern the user added in Settings:
   * `https://*.example.com` matches every subdomain of example.com (not example.com itself, as in
   * the web allowlist).
   */
  origin: string;
  /** ISO date-time of the approval. */
  approvedAt: string;
}

export interface BrowserTabInfo {
  id: number;
  windowId: number;
  /** Empty (or just `chrome://`) for pages the extension does not expose. */
  url: string;
  title: string;
  active: boolean;
  index: number;
}

/** What asking the connected extension to update itself came to (`IpcApi.browser.updateExtension`). */
export interface BrowserExtensionUpdate {
  /**
   * `current`: it already runs the bundled version. `update_available`: the browser found it and
   * the extension reloads onto it. `no_update` / `throttled`: the browser's answer (throttled: it
   * checked too recently; it tries again on its own). `unsupported`: the connected extension is
   * too old to update on request (before 0.4.0); the browser still updates it within a few hours.
   */
  status: 'current' | 'update_available' | 'no_update' | 'throttled' | 'unsupported' | 'not-connected' | 'failed';
  from?: string;
  to?: string;
  message?: string;
}

export interface BrowserBridgeStatus {
  /** A trusted extension is connected and has said hello. */
  connected: boolean;
  /** Id of the connected extension. */
  extensionId?: string;
  /** Browser brands reported by the connected extension ("Chromium 141; Google Chrome 141"). */
  browser?: string;
  /** Port the loopback server is actually listening on. */
  port: number;
  /** `settings.browser.bridgePort`; differs from `port` when that port was taken at start. */
  requestedPort: number;
  /** Extension ids the user has allowed (`settings.browser.trustedExtensionIds`). */
  trusted: string[];
  /** Id the bundled extension gets when installed through the policy (derived from this user's key). */
  installedExtensionId?: string;
  /** Version of the bundled extension (its manifest). */
  extensionVersion?: string;
  /** Version the connected extension reported; older than `extensionVersion` until the browser updates it. */
  connectedVersion?: string;
  /** `http://127.0.0.1:<port>/extension/update.xml` — what the policy points the browser at. */
  updateUrl: string;
  /** Absolute path of the unpacked extension for "Load unpacked"; absent when not bundled. */
  extensionDir?: string;
  /** Extension ids that asked to connect and were refused this run (until trusted in Settings). */
  denied: string[];
  /** `settings.browser.homePage`: what a character last set, mirrored to the extension. Read-only for the user. */
  homePage: string;
}

/** A page block installed through `sdk.browser.block` (as `rules.list` reports it). */
export interface BrowserBlock {
  id: string;
  /** `deny`: the patterns are the pages kept shut. `allow`: they are the only ones left open. */
  mode: 'deny' | 'allow';
  patterns: string[];
  redirect?: string;
  expiresAt?: string;
  /** Character name shown on the blocked page. */
  by?: string;
  /** The character's stated reason, shown on the blocked page. */
  reason?: string;
  createdAt: string;
}

/**
 * Events the extension pushes; `tab-updated` with `status: 'complete'` becomes the `browser-navigated` host event,
 * and `page-message` (a `window.__rpchat.post(message)` from code `sdk.browser.eval` injected, tagged with that
 * eval's `nonce`) becomes `browser-message` for the character that injected it.
 */
export interface BrowserBridgeEvent {
  event: 'tab-updated' | 'tab-activated' | 'tab-removed' | 'page-message';
  data: { tabId: number; windowId?: number; url?: string; title?: string; status?: string; nonce?: string; message?: Json };
}

/**
 * Chromium policy JSON the installer writes into every managed-policy directory (`policy.ts`), as
 * one file per user. It force-installs the extension, pins its update URL for subsequent updates
 * (`ExtensionSettings` with `override_update_url: true`, since `ExtensionInstallForcelist` only
 * supplies the URL for the initial install), pins the port, and allows loopback/local network
 * access so pages and the extension can reach the app's loopback server without LNA prompts — and
 * nothing else: the home page is a character's to set (`sdk.browser.setHomePage`), not the policy's.
 */
export interface BrowserPolicyJson {
  ExtensionInstallForcelist: string[];
  ExtensionSettings: Record<
    string,
    {
      installation_mode: 'force_installed';
      update_url: string;
      override_update_url: boolean;
    }
  >;
  ExtensionInstallSources: string[];
  LoopbackNetworkAllowedForUrls: string[];
  LocalNetworkAccessAllowedForUrls: string[];
  '3rdparty': { extensions: Record<string, { policy: { port: number } }> };
}

/** `packId` of an approval that applies to every pack. */
export const ANY_PACK = '*';

/** An approval `origin` that covers every website (never this computer). */
export const ANY_SITE = '*';

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h.endsWith('.local');
}

/**
 * Pure: a site pattern typed into Settings → Browser → "Sites read with your sign-in", normalised:
 * `example.com` → `https://example.com`, `*.example.com` → `https://*.example.com`, `http://…` kept.
 * Returns undefined for anything else: a path, a bare `*`, a wildcard over a top-level domain
 * (`*.com`), a wildcard anywhere but the front, or this computer.
 */
export function normaliseFetchPattern(raw: string): string | undefined {
  const text = raw.trim().toLowerCase();
  if (!text) return undefined;
  // `*` alone: every website (http or https, any port). This computer stays out: fetchAs refuses
  // loopback and local hosts before any approval is looked at.
  if (text === ANY_SITE) return ANY_SITE;
  const m = /^(?:(https?):\/\/)?(\*\.)?([a-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(text);
  if (!m) return undefined;
  const [, scheme = 'https', star, host = '', port] = m;
  if (host.includes('*') || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return undefined;
  if (star && !host.includes('.')) return undefined;
  if (isLoopbackHost(host)) return undefined;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) return undefined;
  const defaultPort = scheme === 'https' ? '443' : '80';
  return `${scheme}://${star ?? ''}${host}${port && port !== defaultPort ? `:${port}` : ''}`;
}

/** Pure: whether an approval's `origin` (an exact origin, a `*.` pattern, or `*`) covers `origin`. */
export function fetchPatternMatches(pattern: string, origin: string): boolean {
  if (pattern === ANY_SITE) {
    try {
      const { protocol, hostname } = new URL(origin);
      return (protocol === 'https:' || protocol === 'http:') && !isLoopbackHost(hostname);
    } catch {
      return false;
    }
  }
  if (!pattern.includes('*')) return pattern === origin;
  let site: URL;
  let pat: URL;
  try {
    site = new URL(origin);
    pat = new URL(pattern.replace('://*.', '://wildcard.'));
  } catch {
    return false;
  }
  if (site.protocol !== pat.protocol || site.port !== pat.port) return false;
  const suffix = pat.hostname.slice('wildcard.'.length);
  return suffix.length > 0 && site.hostname.endsWith(`.${suffix}`);
}
