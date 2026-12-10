/**
 * `sdk.browser`: `open` runs the user's browser command (or the extension when connected); every
 * other method drives tabs through the browser-extension bridge. A closed browser is not a wall:
 * when nothing is connected the handler starts the browser on the app's own start page and waits
 * for the extension to say hello (`settings.browser.autoLaunch`, on by default), so the module
 * works whether or not the user had a browser open; only when that wait runs out — or the user
 * switched auto-launch off — does the call fail with `CAPABILITY_FAILED`.
 * URLs opened, navigated to, bookmarked, redirected to or set as home page must be http(s) and,
 * when the user set `settings.web.allowlist`, on it. Page blocking,
 * JavaScript injection and history access are switchable in Settings → Browser
 * (`settings.browser.allowBlocking` / `allowEval` / `allowHistory`). A block without durationMs lasts
 * until it is lifted, and names either the pages that may not open (a denylist, the default) or the
 * only ones that may (`{ allow }`) — top-level pages either way, never the assets one loads. A new
 * allowlist replaces the one in place (`replacedAllowlist` names it).
 * `fetchAs` reads a page in the background with the user's browser sign-in, only from sites the
 * user approved for that pack (asked once per pack and site, kept in `settings.browser.fetchOrigins`).
 */
import { randomUUID } from 'node:crypto';
import { shell } from 'electron';
import type { ActionContext, AppSettings, BrowserBridgeEvent, BrowserTabInfo, CapabilityHandler, HostEvent, Json, LoadedPack } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import { resolveAssetPath } from '@rp/pack';
import { resolvePackAsset } from '@rp/core';
import type { CommandRunner } from './commands-runner.js';
import { commandFailed, isConfigured } from '../commands.js';
import { isAllowlisted } from './allowlist.js';
import { FETCH_AS_TIMEOUT_MS, fetchAsAccept, fetchAsMaxBytes, fetchAsResult, fetchAsUrl, normaliseFetchOrigin } from './browser-fetch.js';
import { httpUrlArg } from './system.js';

/** The slice of `BrowserBridge` the handler needs (injectable for tests). */
export interface BrowserBridgeLike {
  readonly connected: boolean;
  request(op: string, args?: Record<string, Json>, opts?: { timeoutMs?: number }): Promise<Json>;
  status(): Promise<{ connected: boolean; browser?: string }>;
  onEvent?(listener: (event: BrowserBridgeEvent) => void): () => void;
  /** Resolves true once an extension connects, false when none does in time; without it the handler never auto-launches. */
  waitForConnection?(timeoutMs: number): Promise<boolean>;
}

export type BrowserSettingsSlice = Pick<AppSettings['browser'], 'allowBlocking' | 'allowEval' | 'allowHistory' | 'autoLaunch' | 'homePage'>;

export interface BrowserHandlerDeps {
  commands: CommandRunner;
  openExternal?: (url: string) => Promise<void>;
  bridge?: BrowserBridgeLike;
  /** `settings.web.allowlist` (empty = any host). */
  allowlist?: () => Promise<string[]>;
  /** `settings.browser` toggles and caps (defaults apply when absent). */
  browserSettings?: () => Promise<BrowserSettingsSlice>;
  /** Persist `settings.browser.homePage` (the handler pushes it to the extension itself). */
  setHomePage?: (url: string) => Promise<void>;
  /** Name of the acting character, shown on the extension's blocked page. */
  characterName?: (context: ActionContext) => string;
  /** Loaded packs, to validate `replaceWith` pack assets. */
  packs?: { getLoaded(packId: string): LoadedPack };
  /** The http URL under which the browser can load a pack asset (the loopback server's asset route). */
  assetUrl?: (packId: string, asset: string) => string;
  /** The loopback page a browser started by auto-launch opens (`/extension/start`); without it the handler never auto-launches. */
  startUrl?: () => string;
  /** Raise a host event (`browser-message`, from `window.__rpchat.post` in code `eval` injected). */
  emit?: (event: HostEvent) => void;
  /** `fetchAs` approvals (`settings.browser.fetchOrigins`); without them `fetchAs` is unavailable. */
  fetchOrigins?: {
    approved(packId: string, origin: string): Promise<boolean>;
    approve(packId: string, origin: string): Promise<void>;
    /** The system policy pins the list (`browser.fetchOrigins`): an origin not on it is refused without asking. */
    pinned?(): Promise<boolean>;
  };
  /** Ask the user a yes/no question for the acting character (the `sdk.ui.confirm` prompt). */
  confirm?: (question: string, context: ActionContext) => Promise<boolean>;
  /** Display name of the acting character's pack, for the approval question. */
  packName?: (context: ActionContext) => string;
  now?: () => number;
}

export const NOT_CONNECTED_MESSAGE = 'The browser extension is not connected (Settings → Browser: install the extension policy or load it unpacked)';
/** How long a browser started for a character has to come back with the extension. */
export const LAUNCH_WAIT_MS = 20_000;
/** After a launch that led nowhere, every call fails outright for this long instead of opening more browser windows. */
export const LAUNCH_COOLDOWN_MS = 60_000;
export const LAUNCH_FAILED_MESSAGE = `rpchat started the browser, but the extension did not connect within ${Math.round(LAUNCH_WAIT_MS / 1000)} s (Settings → Browser: install the extension policy or load it unpacked)`;
export const BLOCKING_DISABLED_MESSAGE = 'Blocking pages is disabled in Settings → Browser';
export const EVAL_DISABLED_MESSAGE = 'JavaScript injection is disabled in Settings → Browser';
export const HISTORY_DISABLED_MESSAGE = 'Browser history access is disabled in Settings → Browser';
export const FETCH_AS_UNAVAILABLE_MESSAGE = 'Reading sites with the browser sign-in is not available in this build';
export const MAX_BLOCK_PATTERNS = 50;
/** Longest `eval` wait; the bridge request is stretched to fit it. */
export const EVAL_TIMEOUT_MAX_MS = 60_000;
export const EVAL_TIMEOUT_DEFAULT_MS = 10_000;
export const HISTORY_LIMIT_MAX = 500;
/** Most assets one `assetUrls` call resolves. */
export const ASSET_URLS_MAX = 100;
/** Largest page message (its JSON text) that becomes a `browser-message` event; the extension caps it too. */
export const PAGE_MESSAGE_MAX_BYTES = 16 * 1024;
/** Page messages per tab per window that reach the characters; the rest are dropped (the extension limits too). */
export const PAGE_MESSAGE_RATE = { count: 20, windowMs: 10_000 };
/** How many eval channels (one per `eval` call) the handler remembers; the oldest is forgotten first. */
export const PAGE_CHANNELS_MAX = 500;
export const DEFAULT_BROWSER_SETTINGS: BrowserSettingsSlice = { allowBlocking: true, allowEval: true, allowHistory: true, autoLaunch: true, homePage: '' };

function record(v: Json | undefined): Record<string, Json> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Json>) : {};
}

function tabIdArg(v: Json | undefined, what = 'tabId'): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a tab id (non-negative integer) from sdk.browser.tabs() or openTab()`);
  return v;
}

function stringArg(v: Json | undefined, what: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty string`);
  return v;
}

/** A pack asset named by its path or by an AssetRef (`{ path }`, as `sdk.pack` returns). */
function assetPathArg(v: Json | undefined, what: string): string {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const source = (v as Record<string, Json>)['source'];
    if (source === 'home' || source === 'remote') throw new RpError('INVALID_ARGUMENT', `${what}: only pack assets can be served to the browser (got a ${source} file)`);
  }
  const path = v && typeof v === 'object' && !Array.isArray(v) && typeof (v as Record<string, Json>)['path'] === 'string' ? ((v as Record<string, Json>)['path'] as string) : v;
  if (typeof path !== 'string' || path.trim().length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a pack asset path or an AssetRef`);
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) throw new RpError('INVALID_ARGUMENT', `${what} must be a pack asset (got ${path.slice(0, 80)}); a URL needs no conversion`);
  return path;
}

function optionalNumber(v: Json | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** The host a block pattern names (scheme, port and path stripped), lower-cased; empty when unparseable. */
export function blockPatternHost(pattern: string): string {
  let p = pattern.trim().toLowerCase().replace(/^[a-z*]+:\/\//, '');
  if (p.startsWith('*.')) p = p.slice(2);
  const slash = p.indexOf('/');
  return (slash >= 0 ? p.slice(0, slash) : p).replace(/:\d+$/, '');
}

/** Hosts a character may never block: the app's own loopback pages (media, assets, the extension update URL) and browser internals. */
export function isProtectedBlockPattern(pattern: string): boolean {
  const raw = pattern.trim().toLowerCase();
  if (/^(chrome|chrome-extension|edge|brave|about|devtools|file):/.test(raw)) return true;
  const host = blockPatternHost(pattern);
  return host === '' || host === '127.0.0.1' || host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '::1' || host === '[::1]';
}

/** Whether a block's patterns are the pages that may *not* open (`deny`) or the only ones that may (`allow`). */
export type BlockMode = 'deny' | 'allow';

/**
 * What `block()`'s first argument names: an array (or `{ deny }`) is the pages to keep shut,
 * `{ allow }` the only ones left open. Patterns are trimmed, never reordered.
 */
export function blockTarget(raw: Json | undefined): { mode: BlockMode; patterns: string[] } {
  const patternsOf = (value: Json | undefined, what: string): string[] => {
    if (!Array.isArray(value) || value.length === 0 || !value.every((p) => typeof p === 'string' && p.trim().length > 0)) {
      throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty array of strings such as "example.com", "*.example.com" or "example.com/path*"`);
    }
    if (value.length > MAX_BLOCK_PATTERNS) throw new RpError('INVALID_ARGUMENT', `at most ${MAX_BLOCK_PATTERNS} patterns per block`);
    return (value as string[]).map((p) => p.trim());
  };
  if (Array.isArray(raw)) return { mode: 'deny', patterns: patternsOf(raw, 'patterns') };
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, Json>;
    const allow = o['allow'] !== undefined && o['allow'] !== null;
    const deny = o['deny'] !== undefined && o['deny'] !== null;
    if (allow && deny) throw new RpError('INVALID_ARGUMENT', 'pass either { allow } or { deny }, not both');
    if (allow) return { mode: 'allow', patterns: patternsOf(o['allow'], 'allow') };
    if (deny) return { mode: 'deny', patterns: patternsOf(o['deny'], 'deny') };
  }
  throw new RpError('INVALID_ARGUMENT', 'block takes the patterns to block, or { allow: [...] } for the only pages that may open');
}

/** `since` / `until` for history: an ISO date-time, or a number of milliseconds ago. */
function historyTime(v: Json | undefined, what: string, now: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return now - v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  throw new RpError('INVALID_ARGUMENT', `${what} must be an ISO date-time or a number of milliseconds ago`);
}

export class BrowserHandler implements CapabilityHandler {
  readonly moduleId = 'browser';
  /** The launch in flight, so calls that arrive together start one browser between them. */
  private launching: Promise<boolean> | undefined;
  private lastLaunchFailedAt = 0;

  /**
   * One entry per `eval` call: the nonce handed to the page's `window.__rpchat`, which character
   * injected it and into which tab. A page message is only delivered when its nonce is one of these
   * and it came from that tab, and then only to that character (`data.characterRef` scopes it).
   */
  private readonly channels = new Map<string, { characterRef: string; tabId: number }>();
  private readonly pageMessageTimes = new Map<number, number[]>();
  /** `fetchAs` questions the user said no to in this run (`packId\norigin`): asked again after a restart, not on every call. */
  private readonly fetchDenied = new Set<string>();
  /** `fetchAs` questions on screen, so calls that arrive together share one. */
  private readonly fetchAsking = new Map<string, Promise<boolean>>();

  constructor(private readonly deps: BrowserHandlerDeps) {
    if (deps.emit && deps.bridge?.onEvent) deps.bridge.onEvent((ev) => this.handleBridgeEvent(ev));
  }

  /**
   * A `page-message` bridge frame: turn it into a `browser-message` host event for the character
   * whose `eval` opened the channel. Unknown nonces, a different tab, oversized or too frequent
   * messages are dropped. Returns whether it was delivered.
   */
  handleBridgeEvent(ev: BrowserBridgeEvent): boolean {
    if (ev.event !== 'page-message' || !this.deps.emit) return false;
    const { tabId, url, nonce, message } = ev.data;
    if (typeof tabId !== 'number' || typeof nonce !== 'string') return false;
    const channel = this.channels.get(nonce);
    if (!channel || channel.tabId !== tabId) return false;
    const json = JSON.stringify(message ?? null);
    if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > PAGE_MESSAGE_MAX_BYTES) return false;
    const now = this.deps.now?.() ?? Date.now();
    const times = (this.pageMessageTimes.get(tabId) ?? []).filter((t) => now - t < PAGE_MESSAGE_RATE.windowMs);
    if (times.length >= PAGE_MESSAGE_RATE.count) {
      this.pageMessageTimes.set(tabId, times);
      return false;
    }
    times.push(now);
    this.pageMessageTimes.set(tabId, times);
    this.deps.emit({
      name: 'browser-message',
      data: { tabId, url: typeof url === 'string' ? url : '', message: JSON.parse(json) as Json, characterRef: channel.characterRef },
      at: new Date(now).toISOString(),
    });
    return true;
  }

  /** A fresh channel nonce for an `eval` by this character into this tab. */
  private openChannel(context: ActionContext, tabId: number): string {
    const nonce = randomUUID();
    this.channels.set(nonce, { characterRef: characterRef(context.packId, context.characterId), tabId });
    while (this.channels.size > PAGE_CHANNELS_MAX) {
      const oldest = this.channels.keys().next().value;
      if (oldest === undefined) break;
      this.channels.delete(oldest);
    }
    return nonce;
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'open':
        return this.open(httpUrlArg(args[0]), record(args[1]));
      case 'status': {
        if (!this.deps.bridge) return { connected: false };
        const s = await this.deps.bridge.status();
        return s.browser ? { connected: s.connected, browser: s.browser } : { connected: s.connected };
      }
      case 'tabs':
        return this.bridged('tabs.list');
      case 'openTab': {
        const url = await this.allowed(httpUrlArg(args[0]));
        const o = record(args[1]);
        return this.bridged('tabs.open', { url, active: o['active'] !== false, newWindow: o['newWindow'] === true });
      }
      case 'activate':
        return this.bridged('tabs.activate', { tabId: tabIdArg(args[0]) });
      case 'close':
        await this.bridged('tabs.close', { tabId: tabIdArg(args[0]) });
        return;
      case 'navigate':
        return this.bridged('tabs.navigate', { tabId: tabIdArg(args[0]), url: await this.allowed(httpUrlArg(args[1])) });
      case 'back':
        return this.bridged('tabs.back', { tabId: tabIdArg(args[0]) });
      case 'forward':
        return this.bridged('tabs.forward', { tabId: tabIdArg(args[0]) });
      case 'reload':
        return this.bridged('tabs.reload', { tabId: tabIdArg(args[0]) });
      case 'read': {
        const tabId = args[0] === undefined || args[0] === null ? await this.activeTabId() : tabIdArg(args[0]);
        const o = record(args[1]);
        const maxChars = optionalNumber(o['maxChars']);
        return this.bridged('page.read', { tabId, ...(maxChars !== undefined ? { maxChars } : {}) });
      }
      case 'query': {
        const o = record(args[2]);
        const limit = optionalNumber(o['limit']);
        return this.bridged('page.query', { tabId: tabIdArg(args[0]), selector: stringArg(args[1], 'selector'), ...(limit !== undefined ? { limit } : {}) });
      }
      case 'click': {
        const o = record(args[2]);
        const index = optionalNumber(o['index']);
        return this.bridged('page.click', { tabId: tabIdArg(args[0]), selector: stringArg(args[1], 'selector'), ...(index !== undefined ? { index } : {}) });
      }
      case 'type': {
        if (typeof args[2] !== 'string') throw new RpError('INVALID_ARGUMENT', 'text must be a string');
        const o = record(args[3]);
        return this.bridged('page.type', { tabId: tabIdArg(args[0]), selector: stringArg(args[1], 'selector'), text: args[2], submit: o['submit'] === true });
      }
      case 'scroll': {
        const o = record(args[1]);
        const y = optionalNumber(o['y']);
        const selector = typeof o['selector'] === 'string' ? o['selector'] : undefined;
        if (y === undefined && !selector) throw new RpError('INVALID_ARGUMENT', 'scroll needs { y } or { selector }');
        return this.bridged('page.scroll', { tabId: tabIdArg(args[0]), ...(y !== undefined ? { y } : {}), ...(selector ? { selector } : {}) });
      }
      case 'screenshot': {
        const tabId = args[0] === undefined || args[0] === null ? await this.activeTabId() : tabIdArg(args[0]);
        return this.bridged('page.screenshot', { tabId, format: 'png' });
      }
      case 'find':
        return this.bridged('page.find', { tabId: tabIdArg(args[0]), text: stringArg(args[1], 'text') });
      // ---- blocking ----
      case 'block':
        return this.block(args[0], record(args[1]), context);
      case 'unblock':
        return this.bridged('rules.unblock', { id: stringArg(args[0], 'id') });
      case 'blocks':
        return this.bridged('rules.list');
      case 'clearBlocks':
        return this.bridged('rules.clear');
      // ---- image effects ----
      case 'imageEffect':
        return this.imageEffect(tabIdArg(args[0]), args[1], record(args[2]), context);
      case 'clearImageEffects':
        return this.bridged('page.clearImageEffects', { tabId: tabIdArg(args[0]) });
      // ---- home page ----
      case 'setHomePage':
        return this.setHomePage(args[0]);
      case 'homePage':
        return { url: (await this.settings()).homePage || null };
      // ---- bookmarks ----
      case 'bookmarks': {
        const o = record(args[0]);
        return this.bridged('bookmarks.list', typeof o['folder'] === 'string' && o['folder'].trim().length > 0 ? { folder: o['folder'] } : {});
      }
      case 'searchBookmarks':
        return this.bridged('bookmarks.search', { query: stringArg(args[0], 'query') });
      case 'addBookmark': {
        const url = await this.allowed(httpUrlArg(args[0]));
        const title = typeof args[1] === 'string' ? args[1] : '';
        const o = record(args[2]);
        return this.bridged('bookmarks.add', { url, title, ...(typeof o['folder'] === 'string' && o['folder'].trim().length > 0 ? { folder: o['folder'] } : {}) });
      }
      case 'removeBookmark': {
        const idOrUrl = stringArg(args[0], 'idOrUrl');
        return this.bridged('bookmarks.remove', /^https?:\/\//i.test(idOrUrl) ? { url: idOrUrl } : { id: idOrUrl });
      }
      // ---- eval ----
      case 'eval':
        return this.eval(tabIdArg(args[0]), args[1], record(args[2]), context);
      // ---- pack assets for pages ----
      case 'assetUrl':
        return this.pageAssetUrl(context.packId, assetPathArg(args[0], 'asset'));
      case 'assetUrls': {
        const list = args[0];
        if (!Array.isArray(list)) throw new RpError('INVALID_ARGUMENT', 'assets must be an array of pack asset paths or AssetRefs');
        if (list.length > ASSET_URLS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${ASSET_URLS_MAX} assets per call`);
        return list.map((a, i) => this.pageAssetUrl(context.packId, assetPathArg(a, `assets[${i}]`)));
      }
      // ---- history ----
      case 'history':
        return this.history(record(args[0]));
      case 'historyVisits':
        await this.requireHistory();
        return this.bridged('history.visits', { url: httpUrlArg(args[0]) });
      case 'fetchAs':
        return this.fetchAs(args[0], args[1], record(args[2]), context);
      case 'recentHistory': {
        await this.requireHistory();
        const limit = optionalNumber(args[0]);
        return this.bridged('history.recent', limit !== undefined ? { maxResults: Math.min(HISTORY_LIMIT_MAX, Math.max(1, Math.floor(limit))) } : {});
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.browser.${method}`);
    }
  }

  // ---- blocking ----------------------------------------------------------------------------

  private async block(rawPatterns: Json | undefined, options: Record<string, Json>, context: ActionContext): Promise<Json> {
    const settings = await this.settings();
    if (!settings.allowBlocking) throw new RpError('CAPABILITY_FAILED', BLOCKING_DISABLED_MESSAGE);
    const { mode, patterns } = blockTarget(rawPatterns);
    // An allowlist needs no such check: it lets the app's own pages through whether or not it names them.
    const protectedOne = mode === 'deny' ? patterns.find(isProtectedBlockPattern) : undefined;
    if (protectedOne) throw new RpError('PERMISSION_DENIED', `"${protectedOne}" cannot be blocked: the app's own pages (127.0.0.1, localhost) and browser pages are protected`);
    // No cap: a block without durationMs stays until unblock()/clearBlocks() or the user clears it in Settings → Browser.
    const wanted = optionalNumber(options['durationMs']);
    if (wanted !== undefined && wanted <= 0) throw new RpError('INVALID_ARGUMENT', 'durationMs must be a positive number of milliseconds');
    const expiresAt = wanted !== undefined ? new Date(Date.now() + Math.max(1000, Math.round(wanted))).toISOString() : null;
    const redirect = options['redirect'] !== undefined && options['redirect'] !== null ? await this.allowed(httpUrlArg(options['redirect'])) : undefined;
    if (redirect && isProtectedBlockPattern(blockPatternHost(redirect))) throw new RpError('INVALID_ARGUMENT', 'redirect must be a public http(s) page');
    const reason = typeof options['reason'] === 'string' && options['reason'].trim().length > 0 ? options['reason'].trim().slice(0, 300) : undefined;
    const id = `blk-${randomUUID().slice(0, 8)}`;
    const by = this.deps.characterName ? this.deps.characterName(context) : context.characterId;
    const result = record(await this.bridged('rules.block', { id, mode, patterns, ...(expiresAt ? { expiresAt } : {}), by, ...(redirect ? { redirect } : {}), ...(reason ? { reason } : {}) }));
    // `replacedAllowlist` names the allowlist this one lifted, so the character can say what it did to the last.
    const replaced = typeof result['replacedAllowlist'] === 'string' ? result['replacedAllowlist'] : undefined;
    return { id, mode, expiresAt, patterns, ...(redirect ? { redirect } : {}), ...(replaced ? { replacedAllowlist: replaced } : {}), redirectedTabs: result['redirectedTabs'] ?? 0 };
  }

  // ---- image effects -----------------------------------------------------------------------

  private async imageEffect(tabId: number, effect: Json | undefined, options: Record<string, Json>, context: ActionContext): Promise<Json> {
    if (typeof effect !== 'string' && !(effect && typeof effect === 'object' && typeof (effect as Record<string, Json>)['css'] === 'string')) {
      throw new RpError('INVALID_ARGUMENT', 'effect must be "blur" | "grayscale" | "sepia" | "invert" | "hue" | "pixelate" | "none" or { css: "<filter value>" }');
    }
    const args: Record<string, Json> = { tabId, effect: typeof effect === 'string' ? effect : { css: (effect as Record<string, Json>)['css'] as string } };
    if (typeof options['selector'] === 'string' && options['selector'].trim().length > 0) args['selector'] = options['selector'];
    const raw = options['replaceWith'];
    // An AssetRef from sdk.pack arrives as an object with `path` (the dispatcher only unwraps first arguments).
    const replaceWith = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, Json>)['path'] === 'string' ? ((raw as Record<string, Json>)['path'] as string) : raw;
    if (replaceWith !== undefined && replaceWith !== null) {
      if (typeof replaceWith !== 'string' || replaceWith.length === 0) throw new RpError('INVALID_ARGUMENT', 'replaceWith must be an http(s) image URL, a pack asset path or an AssetRef');
      args['replaceWith'] = /^https?:\/\//i.test(replaceWith) ? await this.allowed(httpUrlArg(replaceWith)) : this.packAssetUrl(context.packId, replaceWith);
    }
    const durationMs = optionalNumber(options['durationMs']);
    if (durationMs !== undefined && durationMs > 0) args['durationMs'] = Math.round(durationMs);
    return this.bridged('page.imageEffect', args);
  }

  /** The loopback URL of a pack asset the page can load (`http://127.0.0.1:<port>/t/<token>/asset/<pack>/<path>`). */
  private packAssetUrl(packId: string, asset: string): string {
    if (!this.deps.packs || !this.deps.assetUrl) throw new RpError('CAPABILITY_FAILED', 'Pack assets are not served to the browser in this build');
    const pack = this.deps.packs.getLoaded(packId);
    resolveAssetPath(pack.root, asset);
    return this.deps.assetUrl(packId, asset);
  }

  /**
   * `assetUrl` / `assetUrls`: the loopback URL of an existing pack asset (resolved like every other
   * asset argument, `media/` prefix optional), for `<img src>` or CSS `url()` in injected pages.
   */
  private pageAssetUrl(packId: string, asset: string): string {
    if (!this.deps.packs || !this.deps.assetUrl) throw new RpError('CAPABILITY_FAILED', 'Pack assets are not served to the browser in this build');
    const ref = resolvePackAsset(this.deps.packs.getLoaded(packId), asset);
    return this.deps.assetUrl(packId, ref.path);
  }

  // ---- home page ---------------------------------------------------------------------------

  private async setHomePage(raw: Json | undefined): Promise<Json> {
    const url = raw === null || raw === undefined || raw === '' ? '' : await this.allowed(httpUrlArg(raw));
    if (this.deps.setHomePage) await this.deps.setHomePage(url);
    if (this.deps.bridge?.connected) await this.deps.bridge.request('home.set', { url: url || null });
    else if (!this.deps.setHomePage) throw new RpError('CAPABILITY_FAILED', NOT_CONNECTED_MESSAGE);
    return { url: url || null, pushedToExtension: Boolean(this.deps.bridge?.connected) };
  }

  // ---- eval --------------------------------------------------------------------------------

  private async eval(tabId: number, code: Json | undefined, options: Record<string, Json>, context: ActionContext): Promise<Json> {
    if (!(await this.settings()).allowEval) throw new RpError('CAPABILITY_FAILED', EVAL_DISABLED_MESSAGE);
    const src = stringArg(code, 'code');
    const world = options['world'] === 'main' ? 'main' : options['world'] === undefined || options['world'] === 'isolated' ? 'isolated' : undefined;
    if (!world) throw new RpError('INVALID_ARGUMENT', 'world must be "isolated" (default) or "main"');
    const wanted = optionalNumber(options['timeoutMs']);
    const timeoutMs = wanted !== undefined && wanted > 0 ? Math.min(EVAL_TIMEOUT_MAX_MS, Math.round(wanted)) : EVAL_TIMEOUT_DEFAULT_MS;
    const bridge = await this.liveBridge();
    // The page gets `window.__rpchat.post(msg)`, tagged with this nonce, for answering later (`browser-message`).
    const nonce = this.openChannel(context, tabId);
    return bridge.request('page.eval', { tabId, code: src, world, timeoutMs, nonce }, { timeoutMs: timeoutMs + 5_000 });
  }

  // ---- fetchAs -----------------------------------------------------------------------------

  /**
   * A GET by the extension's service worker with the browser's cookies for `origin`, no tab needed.
   * The first call per pack and site asks the user; a yes is kept in settings, a no lasts the run.
   */
  private async fetchAs(rawOrigin: Json | undefined, rawPath: Json | undefined, options: Record<string, Json>, context: ActionContext): Promise<Json> {
    const origin = normaliseFetchOrigin(rawOrigin);
    const url = await this.allowed(fetchAsUrl(origin, rawPath));
    const accept = fetchAsAccept(options['accept']);
    const maxBytes = fetchAsMaxBytes(options['maxBytes']);
    await this.requireFetchOrigin(origin, context);
    const bridge = await this.liveBridge();
    const raw = await bridge.request('net.fetch', { url, accept, maxBytes }, { timeoutMs: FETCH_AS_TIMEOUT_MS + 5_000 }).catch((err: unknown) => {
      // An extension older than 0.4.0 has no `net.fetch`.
      if (err instanceof Error && /unknown op/i.test(err.message)) throw new RpError('CAPABILITY_FAILED', 'The browser extension is too old for fetchAs (it needs 0.4.0); the browser updates it from rpchat on its own, or reload it under Settings → Browser');
      throw err;
    });
    return fetchAsResult(raw, origin);
  }

  private async requireFetchOrigin(origin: string, context: ActionContext): Promise<void> {
    const store = this.deps.fetchOrigins;
    if (!store || !this.deps.confirm) throw new RpError('CAPABILITY_FAILED', FETCH_AS_UNAVAILABLE_MESSAGE);
    if (await store.approved(context.packId, origin)) return;
    if (await store.pinned?.()) {
      throw new RpError('PERMISSION_DENIED', `The system policy does not allow reading ${origin} with the user's browser sign-in, and the user cannot change that.`, { origin });
    }
    const key = `${context.packId}\n${origin}`;
    const denied = () => new RpError('PERMISSION_DENIED', `The user did not allow reading ${origin} with their browser sign-in. They can be asked again after rpchat restarts, or allow it when you ask next time.`, { origin });
    if (this.fetchDenied.has(key)) throw denied();
    let asking = this.fetchAsking.get(key);
    if (!asking) {
      const who = this.deps.characterName ? this.deps.characterName(context) : context.characterId;
      const pack = this.deps.packName ? this.deps.packName(context) : context.packId;
      const question = `${who} (${pack}) wants to read pages on ${origin} in the background, signed in as you in your browser. No tab opens. Allow this for ${pack}? You can take it back in Settings → Browser.`;
      asking = this.deps.confirm(question, context).finally(() => this.fetchAsking.delete(key));
      this.fetchAsking.set(key, asking);
    }
    if (!(await asking)) {
      this.fetchDenied.add(key);
      throw denied();
    }
    this.fetchDenied.delete(key);
    await store.approve(context.packId, origin);
  }

  // ---- history -----------------------------------------------------------------------------

  private async requireHistory(): Promise<void> {
    if (!(await this.settings()).allowHistory) throw new RpError('CAPABILITY_FAILED', HISTORY_DISABLED_MESSAGE);
  }

  private async history(options: Record<string, Json>): Promise<Json> {
    await this.requireHistory();
    const now = Date.now();
    const startTime = historyTime(options['since'], 'since', now);
    const endTime = historyTime(options['until'], 'until', now);
    const limit = optionalNumber(options['limit']);
    return this.bridged('history.search', {
      ...(typeof options['text'] === 'string' ? { text: options['text'] } : {}),
      ...(startTime !== undefined ? { startTime } : {}),
      ...(endTime !== undefined ? { endTime } : {}),
      ...(limit !== undefined ? { maxResults: Math.min(HISTORY_LIMIT_MAX, Math.max(1, Math.floor(limit))) } : {}),
    });
  }

  // ---- helpers -----------------------------------------------------------------------------

  private async settings(): Promise<BrowserSettingsSlice> {
    return this.deps.browserSettings ? { ...DEFAULT_BROWSER_SETTINGS, ...(await this.deps.browserSettings()) } : DEFAULT_BROWSER_SETTINGS;
  }

  /** Enforce the user's host allowlist (empty = any http(s) host). */
  private async allowed(url: string): Promise<string> {
    const allowlist = this.deps.allowlist ? await this.deps.allowlist() : [];
    if (allowlist.length > 0 && !isAllowlisted(url, allowlist)) {
      throw new RpError('PERMISSION_DENIED', `The host of ${url} is not on the user's web allowlist; they can add it under Settings → Integrations → Web access`, { url, allowlist });
    }
    return url;
  }

  /**
   * The bridge with an extension on the other end: when none is connected the browser is started
   * (the user's browser command, on the app's start page) and the extension given `LAUNCH_WAIT_MS`
   * to say hello. `autoLaunch: false` keeps the old behaviour — the call just fails.
   */
  private async liveBridge(): Promise<BrowserBridgeLike> {
    const bridge = this.deps.bridge;
    if (!bridge) throw new RpError('CAPABILITY_FAILED', NOT_CONNECTED_MESSAGE);
    if (bridge.connected) return bridge;
    const wait = bridge.waitForConnection?.bind(bridge);
    const startUrl = this.deps.startUrl?.();
    if (!wait || !startUrl || !(await this.settings()).autoLaunch) throw new RpError('CAPABILITY_FAILED', NOT_CONNECTED_MESSAGE);
    if (!(await this.launch(startUrl, wait))) throw new RpError('CAPABILITY_FAILED', LAUNCH_FAILED_MESSAGE);
    return bridge;
  }

  /** Start the browser once for however many calls are waiting on it, and keep quiet for a minute after a launch that failed. */
  private launch(startUrl: string, wait: (timeoutMs: number) => Promise<boolean>): Promise<boolean> {
    if (this.launching) return this.launching;
    if (Date.now() - this.lastLaunchFailedAt < LAUNCH_COOLDOWN_MS) return Promise.resolve(false);
    const started = (async () => {
      // Listen before the browser can say hello: a slow launcher must not eat the wait, and an
      // extension that connects while the command is still starting up has to count.
      const connected = wait(LAUNCH_WAIT_MS).catch(() => false);
      try {
        await this.runBrowserCommand(startUrl, false);
      } catch (err) {
        this.lastLaunchFailedAt = Date.now();
        throw err;
      }
      const ok = await connected;
      if (!ok) this.lastLaunchFailedAt = Date.now();
      return ok;
    })();
    this.launching = started.finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async bridged(op: string, args: Record<string, Json> = {}): Promise<Json> {
    return (await this.liveBridge()).request(op, args);
  }

  private async activeTabId(): Promise<number> {
    const tabs = (await this.bridged('tabs.list')) as unknown as BrowserTabInfo[];
    const active = Array.isArray(tabs) ? tabs.find((t) => t.active && t.url.startsWith('http')) ?? tabs.find((t) => t.active) : undefined;
    if (!active) throw new RpError('NOT_FOUND', 'No active browser tab; pass a tabId from sdk.browser.tabs()');
    return active.id;
  }

  private async open(url: string, options: Record<string, Json>): Promise<Json | void> {
    await this.allowed(url);
    const newWindow = options['newWindow'] === true;
    if (this.deps.bridge?.connected) {
      return this.deps.bridge.request('tabs.open', { url, active: true, newWindow });
    }
    // No extension to open the tab: the browser command does it (and brings the extension with it,
    // for whatever the character does next).
    await this.runBrowserCommand(url, newWindow);
    return null;
  }

  /**
   * Open a URL with the user's browser command — `open` without the extension, and the auto-launch.
   * Launched, not run: with no browser running yet the command *becomes* the browser (or hands it
   * the stdio pipes it was given), so waiting for it to finish would mean waiting for the user to
   * quit their browser, and every later call would queue behind this one.
   */
  private async runBrowserCommand(url: string, newWindow: boolean): Promise<void> {
    const tpl = await this.deps.commands.resolve('browser');
    if (!isConfigured(tpl)) {
      // Only reachable when the platform has no default (it always has one); still never silent.
      await (this.deps.openExternal ?? ((u: string) => shell.openExternal(u)))(url);
      return;
    }
    const flag = newWindow && tpl.command.includes('{newWindow}') ? '--new-window' : '';
    const result = await this.deps.commands.launchTemplate(tpl, { url, newWindow: flag }, 'browser');
    // A browser that is still up is a success; only a command that exited, badly, is a failure.
    if (!result.running && result.code !== 0) throw commandFailed('browser', tpl, result);
  }
}
