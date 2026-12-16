/**
 * Pack widgets on the companion phone's home screen (`sdk.widgets.show({ phone })`).
 *
 * A home-screen widget cannot run HTML, so a pack describes the phone version of a widget as data
 * (title, picture, lines, progress bars, buttons) and the phone draws it natively in its
 * "Character widgets". The server is the host: it keeps every character's phone widgets here (on
 * disk, so a restart keeps them), pushes each change to the connected phones over the companion's
 * `widget` ability, and brings a phone that was offline up to date when it connects.
 *
 * Wire calls on the phone's `widget` ability (the phone gates each by the character's "Home screen
 * widget" permission, as it does `widget.set`):
 *
 * - `packSet { characterRef, id, key, rev, who?, title?, lines?, progress?, buttons?, accent?, discreet?, picture? }`:
 *   add or replace one widget. `id` is the phone's id for it (the `notificationId` of its taps),
 *   `key` the pack's own widget id, `rev` grows with every change. `picture` is `{ sha, blob }`:
 *   the phone fetches the blob only when it does not have that picture yet.
 * - `packRemove { id }`: take one away (no `characterRef`: the per-character switch never keeps one up).
 * - `packRetain { keep: [{ id, rev }] }`: sent first on each connection; the phone drops every widget
 *   not named and answers `{ have }`, the ids it already has at that rev. The rest follow as `packSet`.
 *
 * A button tap comes back as the phone's `notify-action { notificationId: id, actionId: buttonId }`
 * (the tap id and debounce path of the simple widget); [PhoneWidgets.tap] turns it into the
 * `widget-message` a desktop widget's `postMessage` raises.
 *
 * **Pages** (`phone: { page: true | { width } }`): the widget's HTML page itself, which the phone shows
 * full screen in the app (a sandboxed web view) when the user taps the widget. The server keeps the
 * page's HTML with the widget (asset URLs already turned client-neutral, `widget-page-urls.ts`), so
 * the phone has it while the desktop is off. More `widget` calls:
 *
 * - `pageSet { characterRef, id, key, rev, who?, title?, html, width? }`: add or replace the page of
 *   widget `id` (`rev`: the page's own version).
 * - `pageRemove { id }`: the widget stays, its page goes (`packRemove` takes the page with it).
 * - `pageRetain { keep: [{ id, rev }] }`: sent after `packRetain`; answers `{ have }` like it.
 * - `pagePost { id, message }`: a message for the page's script; answers `{ open }`. A page that is
 *   not open drops it (a page asks for what it needs when it loads).
 *
 * The page's own `parent.postMessage(msg, "*")` comes back as the event
 * `widget-page-message { id, message }`; [PhoneWidgets.pageMessage] turns it into `widget-message`.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { HOME_ASSET_PREFIX, REMOTE_ASSET_PREFIX, RpError, WIDGET_ASSET_PLACEHOLDER_RE, characterRef, parseCharacterRef, rejectWidgetAssetOptions, widgetAssetSource, widgetPlaceholderAsset } from '@rp/shared';
import { normalizeRelativePath } from '@rp/pack';
import { readJsonFile, writeJsonFile } from './store.js';
import { jsonStrings, mapJsonStrings, neutralAssetUrl, neutralAssetsIn, replaceNeutralAssetUrls, tagDesktopAssetUrl, untagDesktopAssetUrls } from './widget-page-urls.js';

export const PHONE_WIDGET_ABILITY = 'widget';
/** A failed connection sync goes again this many times, this far apart. */
const SYNC_RETRIES = 3;
const SYNC_RETRY_MS = 10_000;
/** The phone ids of pack widgets start with this, so a tap on one is told apart from a notification's. */
export const PHONE_WIDGET_ID_PREFIX = 'pw:';
export const PHONE_WIDGET_TITLE_MAX = 60;
export const PHONE_WIDGET_LINES_MAX = 4;
export const PHONE_WIDGET_LINE_MAX = 120;
export const PHONE_WIDGET_PROGRESS_MAX = 3;
export const PHONE_WIDGET_PROGRESS_LABEL_MAX = 40;
export const PHONE_WIDGET_BUTTONS_MAX = 4;
export const PHONE_WIDGET_BUTTON_LABEL_MAX = 24;
/** A button's `message` stays on the server; this bounds what one tap hands back. */
export const PHONE_WIDGET_MESSAGE_MAX = 4096;
/** A phone page's HTML, like a desktop widget's. */
export const PHONE_PAGE_HTML_MAX = 256 * 1024;
/** A message to or from a phone page, as JSON (a desktop widget's limit). */
export const PHONE_PAGE_MESSAGE_MAX = 16 * 1024;
/** `page.width`: the CSS width the phone lays the page out at. */
export const PHONE_PAGE_WIDTH_MIN = 240;
export const PHONE_PAGE_WIDTH_MAX = 2400;
/** A page message waits this long for each phone. */
const PAGE_POST_TIMEOUT_MS = 10_000;
/** Phone widgets one character may have at once (desktop widgets have the same cap). */
export const PHONE_WIDGETS_PER_CHARACTER = 8;
/** The companion protocol's `ButtonId`: what a phone's `notify-action.actionId` may be. */
const BUTTON_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
const ACCENT_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** A picture travels by blob first: give the phone time to fetch it. */
const PICTURE_CALL_TIMEOUT_MS = 60_000;

/** One button, checked. `message` is what a tap raises (default `{ button: id }`). */
export interface PhoneWidgetButton {
  id: string;
  label: string;
  message?: Json;
}

/** `sdk.widgets` `phone`, checked: the phone version of a widget. */
export interface PhoneWidgetSpec {
  title?: string;
  /** The picture as the pack gave it (a pack path or an `AssetRef`), resolved by the caller. */
  picture?: Json;
  lines?: string[];
  progress?: Array<{ value: number; max: number; label?: string }>;
  buttons?: PhoneWidgetButton[];
  /** `#RRGGBB` or `#AARRGGBB`. */
  accent?: string;
  discreet?: { title?: string; lines?: string[] };
  /** The widget's HTML page opens on the phone when the widget is tapped; `width` in CSS px (default: the phone's). */
  page?: { width?: number };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function text(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${what} must be a string`);
  const t = v.trim();
  if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${what} must be at most ${max} characters`);
  return t || undefined;
}

function lines(v: unknown, what: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an array of strings`);
  if (v.length > PHONE_WIDGET_LINES_MAX) throw new RpError('INVALID_ARGUMENT', `${what} may have at most ${PHONE_WIDGET_LINES_MAX} lines`);
  const out = v.map((l, i) => {
    if (typeof l !== 'string') throw new RpError('INVALID_ARGUMENT', `${what}[${i}] must be a string`);
    const t = l.trim();
    if (t.length > PHONE_WIDGET_LINE_MAX) throw new RpError('INVALID_ARGUMENT', `${what}[${i}] must be at most ${PHONE_WIDGET_LINE_MAX} characters`);
    return t;
  });
  // Blank lines in the middle keep their place; trailing ones go.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.length > 0 ? out : undefined;
}

/** `#rgb` becomes `#rrggbb`; the rest is kept (upper case). */
function accent(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !ACCENT_RE.test(v.trim())) throw new RpError('INVALID_ARGUMENT', 'accent must be a hex colour: "#rgb", "#rrggbb" or "#aarrggbb"');
  const hex = v.trim().slice(1);
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
  return `#${full.toUpperCase()}`;
}

/**
 * Pure: the phone version of a widget, checked against the limits (title ≤60; ≤4 lines of ≤120;
 * ≤3 progress bars; ≤4 buttons with protocol-safe ids; a hex accent). It needs something to show:
 * a title, a line, a picture or a progress bar.
 */
export function phoneWidgetSpec(raw: unknown): PhoneWidgetSpec {
  if (!isObj(raw)) throw new RpError('INVALID_ARGUMENT', 'phone must be an object: { title?, picture?, lines?, progress?, buttons?, accent?, discreet? }');
  const known = new Set(['title', 'picture', 'lines', 'progress', 'buttons', 'accent', 'discreet', 'page']);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new RpError('INVALID_ARGUMENT', `phone.${k} is not a phone widget field`);
  const out: PhoneWidgetSpec = {};
  const title = text(raw['title'], 'phone.title', PHONE_WIDGET_TITLE_MAX);
  if (title) out.title = title;
  const pic = raw['picture'];
  if (pic !== undefined && pic !== null) {
    if (!(typeof pic === 'string' && pic.trim()) && !(isObj(pic) && typeof pic['path'] === 'string' && pic['path'].trim())) {
      throw new RpError('INVALID_ARGUMENT', 'phone.picture must be a pack image path or an AssetRef');
    }
    out.picture = (typeof pic === 'string' ? pic.trim() : { ...pic }) as Json;
  }
  const ls = lines(raw['lines'], 'phone.lines');
  if (ls) out.lines = ls;
  const progress = raw['progress'];
  if (progress !== undefined && progress !== null) {
    if (!Array.isArray(progress)) throw new RpError('INVALID_ARGUMENT', 'phone.progress must be an array of { value, max?, label? }');
    if (progress.length > PHONE_WIDGET_PROGRESS_MAX) throw new RpError('INVALID_ARGUMENT', `phone.progress may have at most ${PHONE_WIDGET_PROGRESS_MAX} bars`);
    const bars = progress.map((b, i) => {
      if (!isObj(b)) throw new RpError('INVALID_ARGUMENT', `phone.progress[${i}] must be { value, max?, label? }`);
      const value = b['value'];
      const max = b['max'] ?? 100;
      if (typeof value !== 'number' || !Number.isFinite(value)) throw new RpError('INVALID_ARGUMENT', `phone.progress[${i}].value must be a number`);
      if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) throw new RpError('INVALID_ARGUMENT', `phone.progress[${i}].max must be a number above 0`);
      const label = text(b['label'], `phone.progress[${i}].label`, PHONE_WIDGET_PROGRESS_LABEL_MAX);
      return { value: Math.min(max, Math.max(0, value)), max, ...(label ? { label } : {}) };
    });
    if (bars.length > 0) out.progress = bars;
  }
  const buttons = raw['buttons'];
  if (buttons !== undefined && buttons !== null) {
    if (!Array.isArray(buttons)) throw new RpError('INVALID_ARGUMENT', 'phone.buttons must be an array of { id, label, message? }');
    if (buttons.length > PHONE_WIDGET_BUTTONS_MAX) throw new RpError('INVALID_ARGUMENT', `phone.buttons may have at most ${PHONE_WIDGET_BUTTONS_MAX} buttons`);
    const seen = new Set<string>();
    const list = buttons.map((b, i) => {
      if (!isObj(b)) throw new RpError('INVALID_ARGUMENT', `phone.buttons[${i}] must be { id, label, message? }`);
      const id = b['id'];
      if (typeof id !== 'string' || !BUTTON_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', `phone.buttons[${i}].id must be 1-48 letters, digits, "_", ".", ":" or "-"`);
      if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `phone.buttons has "${id}" twice`);
      seen.add(id);
      const label = text(b['label'], `phone.buttons[${i}].label`, PHONE_WIDGET_BUTTON_LABEL_MAX);
      if (!label) throw new RpError('INVALID_ARGUMENT', `phone.buttons[${i}].label is required`);
      const out: PhoneWidgetButton = { id, label };
      if (b['message'] !== undefined) {
        let json: string | undefined;
        try {
          json = JSON.stringify(b['message']);
        } catch {
          json = undefined;
        }
        if (json === undefined) throw new RpError('INVALID_ARGUMENT', `phone.buttons[${i}].message must be JSON`);
        if (json.length > PHONE_WIDGET_MESSAGE_MAX) throw new RpError('INVALID_ARGUMENT', `phone.buttons[${i}].message must be at most ${PHONE_WIDGET_MESSAGE_MAX} characters of JSON`);
        out.message = JSON.parse(json) as Json;
      }
      return out;
    });
    if (list.length > 0) out.buttons = list;
  }
  const a = accent(raw['accent']);
  if (a) out.accent = a;
  const d = raw['discreet'];
  if (d !== undefined && d !== null) {
    if (!isObj(d)) throw new RpError('INVALID_ARGUMENT', 'phone.discreet must be { title?, lines? }');
    const dt = text(d['title'], 'phone.discreet.title', PHONE_WIDGET_TITLE_MAX);
    const dl = lines(d['lines'], 'phone.discreet.lines');
    if (dt || dl) out.discreet = { ...(dt ? { title: dt } : {}), ...(dl ? { lines: dl } : {}) };
  }
  const page = raw['page'];
  if (page !== undefined && page !== null && page !== false) {
    if (page === true) out.page = {};
    else if (isObj(page)) {
      for (const k of Object.keys(page)) if (k !== 'width') throw new RpError('INVALID_ARGUMENT', `phone.page.${k} is not a page field (only width)`);
      const w = page['width'];
      if (w !== undefined && w !== null && (typeof w !== 'number' || !Number.isInteger(w) || w < PHONE_PAGE_WIDTH_MIN || w > PHONE_PAGE_WIDTH_MAX)) {
        throw new RpError('INVALID_ARGUMENT', `phone.page.width must be a whole number of CSS px from ${PHONE_PAGE_WIDTH_MIN} to ${PHONE_PAGE_WIDTH_MAX}`);
      }
      out.page = typeof w === 'number' ? { width: w } : {};
    } else throw new RpError('INVALID_ARGUMENT', 'phone.page must be true or { width? }');
  }
  if (!out.title && !out.lines && out.picture === undefined && !out.progress && !out.page) {
    throw new RpError('INVALID_ARGUMENT', 'phone needs something to show: a title, lines, a picture or a progress bar');
  }
  return out;
}

/**
 * Pure: a partial phone update on top of the current spec. Each field given replaces the old one;
 * a field set to `null` goes. Without a current spec the patch is the whole spec.
 */
export function mergePhoneWidgetSpec(current: PhoneWidgetSpec | undefined, patch: unknown): PhoneWidgetSpec {
  if (!isObj(patch)) throw new RpError('INVALID_ARGUMENT', 'phone must be an object, or null to take the widget off the phone');
  const merged: Record<string, unknown> = { ...(current ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete merged[k];
    else merged[k] = v;
  }
  return phoneWidgetSpec(merged);
}

/** The file behind a picture, as the caller resolved it. */
export interface PictureFile {
  file: string;
  mime: string;
}

/** One phone widget as the server keeps it. */
export interface PhoneWidgetEntry {
  characterRef: string;
  /** The pack's own id. */
  widgetId: string;
  /** The phone's id: `pw:<uuid>`, the `notificationId` of its taps. */
  phoneId: string;
  /** Grows with every change, so a phone that has this version is not sent it again. */
  rev: number;
  spec: PhoneWidgetSpec;
  picture?: PictureFile & { sha256: string };
  /** It also has a desktop window (shown with `html`). */
  desktop: boolean;
  createdAt: number;
  /** Its HTML page on the phone (`spec.page`): the HTML with client-neutral asset URLs, and the page's own version. */
  page?: { html: string; width?: number; rev: number };
}

/** What `show` / `update` report about the phone. */
export interface PhonePushResult {
  /** A phone has it now (on a placed widget when `placed`). */
  shown: boolean;
  /** A "Character widgets" widget is on the phone's home screen. */
  placed: boolean;
  /** No phone took it now; a phone gets it when it connects. */
  pending?: true;
  /** Why the phone refused it: "ability-off" (the user switched the widget off for this character) or the phone's error code. */
  reason?: string;
  device?: string;
}

export interface PhoneWidgetsGateway {
  livePhones(ability: string): Array<{ id: string; name: string }>;
  call(deviceId: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  shareBlob(deviceId: string | undefined, read: () => Promise<{ data: Uint8Array; mime?: string } | undefined>): { blob: string };
}

export interface PhoneWidgetsDeps {
  /** The JSON file the widgets are kept in. */
  file: string;
  gateway: () => PhoneWidgetsGateway | undefined;
  /** Whether a character still exists; widgets of one that is gone are dropped on the next sync. */
  known?: (characterRef: string) => boolean;
  /** The character's name, for the phone's widget picker. */
  characterName?: (characterRef: string) => string | undefined;
  logger: { info(message: string, ...rest: unknown[]): void; debug(message: string, ...rest: unknown[]): void };
  now?: () => number;
}

const keyOf = (ref: string, widgetId: string): string => `${ref}\u0000${widgetId}`;

function checkPageHtml(html: string): void {
  if (typeof html !== 'string' || html.length === 0) throw new RpError('INVALID_ARGUMENT', 'html must be a non-empty string');
  if (html.length > PHONE_PAGE_HTML_MAX) throw new RpError('INVALID_ARGUMENT', `html exceeds ${PHONE_PAGE_HTML_MAX} characters`);
}

function errorReason(err: unknown): string {
  const e = err as { code?: unknown; details?: { reason?: unknown } };
  if (typeof e?.details?.reason === 'string') return e.details.reason;
  if (typeof e?.code === 'string') return e.code;
  return 'failed';
}

export class PhoneWidgets {
  private readonly entries = new Map<string, PhoneWidgetEntry>();
  private chain: Promise<unknown> = Promise.resolve();
  private lastRev = 0;
  /** Sync retries per phone after a sync that failed while it stayed connected. */
  private readonly syncRetries = new Map<string, number>();

  constructor(private readonly deps: PhoneWidgetsDeps) {
    const saved = readJsonFile<PhoneWidgetEntry[]>(deps.file);
    if (Array.isArray(saved)) {
      for (const e of saved) {
        if (!e || typeof e.characterRef !== 'string' || typeof e.widgetId !== 'string' || typeof e.phoneId !== 'string' || typeof e.rev !== 'number' || !isObj(e.spec)) continue;
        this.entries.set(keyOf(e.characterRef, e.widgetId), e);
        this.lastRev = Math.max(this.lastRev, e.rev);
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private nextRev(): number {
    this.lastRev = Math.max(this.lastRev + 1, this.now());
    return this.lastRev;
  }

  private save(): void {
    try {
      writeJsonFile(this.deps.file, [...this.entries.values()]);
    } catch (err) {
      this.deps.logger.info('[phone-widgets] could not save the phone widgets', err);
    }
  }

  /** One at a time, so a widget's calls never interleave with a sync. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Throws when a new widget would pass the per-character cap. */
  checkRoom(characterRef: string, widgetId: string): void {
    if (!this.entries.has(keyOf(characterRef, widgetId)) && this.list(characterRef).length >= PHONE_WIDGETS_PER_CHARACTER) {
      throw new RpError('INVALID_ARGUMENT', `a character may have at most ${PHONE_WIDGETS_PER_CHARACTER} phone widgets; close one first`);
    }
  }

  get(characterRef: string, widgetId: string): PhoneWidgetEntry | undefined {
    return this.entries.get(keyOf(characterRef, widgetId));
  }

  /** A character's phone widgets, oldest first. */
  list(characterRef: string): PhoneWidgetEntry[] {
    return [...this.entries.values()].filter((e) => e.characterRef === characterRef).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * Add or replace a character's phone widget and push it to every connected phone. `picture`
   * is the file behind `spec.picture` (the caller resolves it against the pack or the home).
   */
  async set(characterRef: string, widgetId: string, spec: PhoneWidgetSpec, opts: { picture?: PictureFile; desktop: boolean; pageHtml?: string }): Promise<PhonePushResult> {
    const key = keyOf(characterRef, widgetId);
    const old = this.entries.get(key);
    this.checkRoom(characterRef, widgetId);
    let page: PhoneWidgetEntry['page'];
    if (spec.page) {
      const html = opts.pageHtml ?? old?.page?.html;
      if (html === undefined) throw new RpError('INVALID_ARGUMENT', 'phone.page shows the widget\'s HTML on the phone: give html with it');
      checkPageHtml(html);
      const same = old?.page && old.page.html === html && old.page.width === spec.page.width;
      page = same ? old.page : { html, ...(spec.page.width !== undefined ? { width: spec.page.width } : {}), rev: this.nextRev() };
    }
    let picture: PhoneWidgetEntry['picture'];
    if (opts.picture) {
      const data = await fs.promises.readFile(opts.picture.file).catch(() => undefined);
      if (!data) throw new RpError('NOT_FOUND', 'phone.picture is not a file');
      picture = { ...opts.picture, sha256: createHash('sha256').update(data).digest('hex') };
    }
    const entry: PhoneWidgetEntry = {
      characterRef,
      widgetId,
      phoneId: old?.phoneId ?? `${PHONE_WIDGET_ID_PREFIX}${randomUUID()}`,
      rev: this.nextRev(),
      spec,
      ...(picture ? { picture } : {}),
      desktop: opts.desktop,
      createdAt: old?.createdAt ?? this.now(),
      ...(page ? { page } : {}),
    };
    this.entries.set(key, entry);
    this.save();
    const pageChange = page !== old?.page ? (page ? 'set' : 'remove') : undefined;
    return this.serial(() => this.pushAll(entry, pageChange));
  }

  /** A new page HTML for a widget that has a page (`update`/`navigate` with html). False when it has none. */
  async setPageHtml(characterRef: string, widgetId: string, html: string): Promise<boolean> {
    const e = this.entries.get(keyOf(characterRef, widgetId));
    if (!e?.page) return false;
    checkPageHtml(html);
    if (e.page.html === html) return true;
    e.page = { ...e.page, html, rev: this.nextRev() };
    this.save();
    await this.serial(async () => {
      const gw = this.deps.gateway();
      for (const p of gw?.livePhones(PHONE_WIDGET_ABILITY) ?? []) {
        await this.pushPage(gw!, p.id, e).catch((err: unknown) => this.deps.logger.info(`[phone-widgets] could not send the page of ${e.widgetId} to ${p.name}: ${errorReason(err)}`));
      }
    });
    return true;
  }

  /**
   * A message for a widget's page on the phone (`update({ postMessage })`), already JSON-checked.
   * Goes to every connected phone; one that does not have the page open drops it. Resolves on how
   * many phones had it open.
   */
  async post(characterRef: string, widgetId: string, message: Json): Promise<number> {
    const e = this.entries.get(keyOf(characterRef, widgetId));
    const gw = this.deps.gateway();
    if (!e?.page || !gw) return 0;
    let open = 0;
    await Promise.all(
      gw.livePhones(PHONE_WIDGET_ABILITY).map(async (p) => {
        try {
          const r = (await gw.call(p.id, PHONE_WIDGET_ABILITY, 'pagePost', { id: e.phoneId, message }, PAGE_POST_TIMEOUT_MS)) as { open?: unknown } | null;
          if (r?.open === true) open++;
        } catch (err) {
          this.deps.logger.debug(`[phone-widgets] a message for the page of ${e.widgetId} did not reach ${p.name}: ${errorReason(err)}`);
        }
      }),
    );
    return open;
  }

  /** The phone id of widget `widgetId`'s page for `characterRef` (a button's `open`); undefined without a page. */
  pageIdFor(characterRef: string, widgetId: string): string | undefined {
    for (const e of this.entries.values()) if (e.characterRef === characterRef && e.widgetId === widgetId && e.page) return e.phoneId;
    return undefined;
  }

  /**
   * A message the page sent (`widget-page-message { id, message }`): the character, its widget id
   * and the message. Undefined when the widget or its page is gone, or the message is too big.
   */
  pageMessage(phoneId: string, message: unknown): { characterRef: string; widgetId: string; message: Json } | undefined {
    const e = [...this.entries.values()].find((x) => x.phoneId === phoneId);
    if (!e?.page) return undefined;
    let json: string | undefined;
    try {
      json = JSON.stringify(message);
    } catch {
      json = undefined;
    }
    if (json === undefined || Buffer.byteLength(json) > PHONE_PAGE_MESSAGE_MAX) return undefined;
    return { characterRef: e.characterRef, widgetId: e.widgetId, message: JSON.parse(json) as Json };
  }

  /** Take one widget off the phones. Resolves whether there was one. */
  async remove(characterRef: string, widgetId: string): Promise<boolean> {
    const e = this.entries.get(keyOf(characterRef, widgetId));
    if (!e) return false;
    this.entries.delete(keyOf(characterRef, widgetId));
    this.save();
    await this.serial(() => this.removeEverywhere([e]));
    return true;
  }

  /** Take all of a character's widgets off the phones. Resolves how many there were. */
  async removeAll(characterRef: string): Promise<number> {
    return this.removeWhere((e) => e.characterRef === characterRef);
  }

  /** A pack was uninstalled: its widgets go. */
  async removePack(packId: string): Promise<number> {
    return this.removeWhere((e) => {
      try {
        return parseCharacterRef(e.characterRef).packId === packId;
      } catch {
        return false;
      }
    });
  }

  private async removeWhere(match: (e: PhoneWidgetEntry) => boolean): Promise<number> {
    const gone = [...this.entries.values()].filter(match);
    if (gone.length === 0) return 0;
    for (const e of gone) this.entries.delete(keyOf(e.characterRef, e.widgetId));
    this.save();
    await this.serial(() => this.removeEverywhere(gone));
    return gone.length;
  }

  /**
   * Stop (the user's safe stop): every phone widget is forgotten. The phone clears its own at the
   * same moment, and nothing comes back when it reconnects.
   */
  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.save();
  }

  /**
   * A phone connected: it keeps the widgets it already has at their current version, drops the
   * rest, and gets every widget it lacks or has an older version of.
   */
  deviceReady(deviceId: string): Promise<void> {
    return this.serial(async () => {
      const gw = this.deps.gateway();
      if (!gw || !gw.livePhones(PHONE_WIDGET_ABILITY).some((p) => p.id === deviceId)) return;
      if (this.deps.known) {
        const stale = [...this.entries.values()].filter((e) => !this.deps.known!(e.characterRef));
        for (const e of stale) this.entries.delete(keyOf(e.characterRef, e.widgetId));
        if (stale.length > 0) this.save();
      }
      const all = [...this.entries.values()].sort((a, b) => a.createdAt - b.createdAt);
      let have: string[] = [];
      try {
        const answer = (await gw.call(deviceId, PHONE_WIDGET_ABILITY, 'packRetain', { keep: all.map((e) => ({ id: e.phoneId, rev: e.rev })) })) as { have?: unknown } | null;
        have = Array.isArray(answer?.have) ? answer.have.filter((v): v is string => typeof v === 'string') : [];
      } catch (err) {
        const reason = errorReason(err);
        if (reason === 'CAPABILITY_UNKNOWN') {
          // An app from before pack widgets: nothing to sync.
          this.deps.logger.debug(`[phone-widgets] ${deviceId} has no pack widgets (an older app)`);
          return;
        }
        if (reason === 'replaced' || reason === 'device-offline') {
          // The phone's next connection syncs again.
          this.deps.logger.info(`[phone-widgets] ${deviceId} reconnected during the widget sync; syncing on the new connection`);
          return;
        }
        this.retrySync(deviceId, `packRetain failed (${reason})`);
        return;
      }
      let failed = 0;
      for (const e of all) {
        if (have.includes(e.phoneId)) continue;
        await this.push(gw, deviceId, e).catch((err: unknown) => {
          failed++;
          this.deps.logger.info(`[phone-widgets] could not send ${e.widgetId} of ${e.characterRef} to ${deviceId}: ${errorReason(err)}`);
        });
      }
      if (all.length > 0) this.deps.logger.info(`[phone-widgets] synced ${deviceId}: ${all.length} widget(s), ${have.length} already there, ${all.length - have.length - failed} sent${failed ? `, ${failed} failed` : ''}`);
      failed += await this.syncPages(gw, deviceId, all.filter((e) => e.page));
      if (failed === 0) this.syncRetries.delete(deviceId);
    });
  }

  /** The pages part of a sync (`pageRetain`, then `pageSet` for each page the phone lacks). Resolves how many failed. */
  private async syncPages(gw: PhoneWidgetsGateway, deviceId: string, withPage: PhoneWidgetEntry[]): Promise<number> {
    let have: string[] = [];
    try {
      const answer = (await gw.call(deviceId, PHONE_WIDGET_ABILITY, 'pageRetain', { keep: withPage.map((e) => ({ id: e.phoneId, rev: e.page!.rev })) })) as { have?: unknown } | null;
      have = Array.isArray(answer?.have) ? answer.have.filter((v): v is string => typeof v === 'string') : [];
    } catch (err) {
      const reason = errorReason(err);
      // An app from before pages: its cards still work.
      if (reason === 'CAPABILITY_UNKNOWN') return 0;
      this.deps.logger.info(`[phone-widgets] ${deviceId}: pageRetain failed (${reason})`);
      return withPage.length > 0 ? 1 : 0;
    }
    let failed = 0;
    for (const e of withPage) {
      if (have.includes(e.phoneId)) continue;
      await this.pushPage(gw, deviceId, e).catch((err: unknown) => {
        failed++;
        this.deps.logger.info(`[phone-widgets] could not send the page of ${e.widgetId} to ${deviceId}: ${errorReason(err)}`);
      });
    }
    return failed;
  }

  /** A sync that failed while the phone stayed connected goes again a little later, a few times. */
  private retrySync(deviceId: string, why: string): void {
    const n = (this.syncRetries.get(deviceId) ?? 0) + 1;
    if (n > SYNC_RETRIES) {
      this.syncRetries.delete(deviceId);
      this.deps.logger.info(`[phone-widgets] ${deviceId}: ${why}; gave up after ${SYNC_RETRIES} retries (the next connection syncs again)`);
      return;
    }
    this.syncRetries.set(deviceId, n);
    this.deps.logger.info(`[phone-widgets] ${deviceId}: ${why}; trying again in ${SYNC_RETRY_MS / 1000}s`);
    const t = setTimeout(() => void this.deviceReady(deviceId), SYNC_RETRY_MS);
    t.unref?.();
  }

  /**
   * A tap on a button of a phone widget (`notify-action { notificationId, actionId }`): the
   * character, its widget id and what the tap raises. Undefined when the widget or the button is gone.
   */
  tap(phoneId: string, buttonId: string): { characterRef: string; widgetId: string; message: Json } | undefined {
    const e = [...this.entries.values()].find((x) => x.phoneId === phoneId);
    const button = e?.spec.buttons?.find((b) => b.id === buttonId);
    if (!e || !button) return undefined;
    return { characterRef: e.characterRef, widgetId: e.widgetId, message: button.message ?? { button: button.id } };
  }

  private async pushAll(entry: PhoneWidgetEntry, pageChange?: 'set' | 'remove'): Promise<PhonePushResult> {
    const gw = this.deps.gateway();
    const phones = gw?.livePhones(PHONE_WIDGET_ABILITY) ?? [];
    if (!gw || phones.length === 0) return { shown: false, placed: false, pending: true };
    let best: PhonePushResult | undefined;
    for (const p of phones) {
      let r: PhonePushResult;
      try {
        const answer = (await this.push(gw, p.id, entry)) as { shown?: unknown; placed?: unknown } | null;
        r = { shown: answer?.shown === true, placed: answer?.placed === true, device: p.name };
        if (pageChange) {
          const call = pageChange === 'set' ? this.pushPage(gw, p.id, entry) : gw.call(p.id, PHONE_WIDGET_ABILITY, 'pageRemove', { id: entry.phoneId });
          await call.catch((err: unknown) => {
            const reason = errorReason(err);
            this.deps.logger.info(`[phone-widgets] could not ${pageChange} the page of ${entry.widgetId} on ${p.name}: ${reason}`);
            // An app from before pages shows the card but cannot open the page.
            if (pageChange === 'set') r.reason = reason === 'CAPABILITY_UNKNOWN' ? 'no-pages' : reason;
          });
        }
      } catch (err) {
        r = { shown: false, placed: false, reason: errorReason(err), device: p.name };
      }
      // The phone that shows it says most; else one where a widget is placed; else the first.
      if (!best || (r.shown && !best.shown) || (r.placed && !best.placed && !best.shown)) best = r;
    }
    return best!;
  }

  private push(gw: PhoneWidgetsGateway, deviceId: string, e: PhoneWidgetEntry): Promise<unknown> {
    const s = e.spec;
    const args: Record<string, unknown> = { characterRef: e.characterRef, id: e.phoneId, key: e.widgetId, rev: e.rev };
    const who = this.deps.characterName?.(e.characterRef);
    if (who) args['who'] = who.slice(0, 100);
    if (s.title) args['title'] = s.title;
    if (s.lines) args['lines'] = s.lines;
    // The phone draws whole steps of a thousand: no floats to round differently on each side.
    if (s.progress) args['progress'] = s.progress.map((b) => ({ permille: Math.round((b.value / b.max) * 1000), ...(b.label ? { label: b.label } : {}) }));
    if (s.buttons) args['buttons'] = s.buttons.map((b) => ({ id: b.id, label: b.label }));
    if (s.accent) args['accent'] = s.accent;
    if (s.discreet) args['discreet'] = s.discreet;
    if (e.page) args['page'] = true;
    const pic = e.picture;
    if (pic) {
      const { blob } = gw.shareBlob(deviceId, async () => {
        const buf = await fs.promises.readFile(pic.file).catch(() => undefined);
        return buf ? { data: new Uint8Array(buf), mime: pic.mime } : undefined;
      });
      args['picture'] = { sha: pic.sha256, blob };
    }
    return gw.call(deviceId, PHONE_WIDGET_ABILITY, 'packSet', args, pic ? PICTURE_CALL_TIMEOUT_MS : undefined);
  }

  private pushPage(gw: PhoneWidgetsGateway, deviceId: string, e: PhoneWidgetEntry): Promise<unknown> {
    const page = e.page!;
    const args: Record<string, unknown> = { characterRef: e.characterRef, id: e.phoneId, key: e.widgetId, rev: page.rev, html: page.html };
    const who = this.deps.characterName?.(e.characterRef);
    if (who) args['who'] = who.slice(0, 100);
    if (e.spec.title) args['title'] = e.spec.title;
    if (page.width !== undefined) args['width'] = page.width;
    return gw.call(deviceId, PHONE_WIDGET_ABILITY, 'pageSet', args);
  }

  private async removeEverywhere(gone: PhoneWidgetEntry[]): Promise<void> {
    const gw = this.deps.gateway();
    if (!gw) return;
    for (const p of gw.livePhones(PHONE_WIDGET_ABILITY)) {
      for (const e of gone) {
        await gw
          .call(p.id, PHONE_WIDGET_ABILITY, 'packRemove', { id: e.phoneId })
          .catch((err: unknown) => this.deps.logger.debug(`[phone-widgets] could not take ${e.widgetId} off ${p.name}`, err));
      }
    }
  }
}

// ---- sdk.widgets on the server -----------------------------------------------------------

/** The desktop fields of `update`'s patch: anything but `phone`. */
const DESKTOP_PATCH_KEYS = ['width', 'height', 'html', 'title', 'postMessage'] as const;
/** The fields of `update`'s patch only a desktop window has. */
const WINDOW_ONLY_PATCH_KEYS = ['width', 'height', 'title'] as const;

export interface ServerWidgetsDeps {
  /** The desktop proxy for `sdk.widgets` (the window part). */
  desktop: CapabilityHandler;
  phone: PhoneWidgets;
  /** The file behind a picture (a pack path or an `AssetRef`), checked against the pack or the character home. */
  pictureFile(picture: Json, context: ActionContext): PictureFile;
  /** Whether a desktop that draws widgets is connected. */
  hasDesktop(): boolean;
  /**
   * A pack asset's path from the pack root (the desktop's lookup: the path itself, else under the
   * pack's media root), or undefined when the pack has no such file. Without it the path is taken as is.
   */
  packAssetPath?(packId: string, asset: string): string | undefined;
  /** A remote media item (`remote:<path>` without the prefix) as a home file of the character: its home path. */
  remoteToHome?(assetPath: string, context: ActionContext): Promise<string>;
}

/** The HTML a widget call carries: `show`/`ask` spec.html, `update`/`navigate` patch.html. */
function htmlOf(method: string, args: Json[]): string | undefined {
  const o = method === 'show' || method === 'ask' ? args[0] : method === 'update' || method === 'navigate' ? args[1] : undefined;
  return isObj(o) && typeof o['html'] === 'string' ? o['html'] : undefined;
}

/** A phone version with nothing of its own to show (a page alone) gets a title. */
function hasCardContent(spec: PhoneWidgetSpec): boolean {
  return Boolean(spec.title || spec.lines || spec.picture !== undefined || spec.progress);
}

/** A message for a phone page: plain JSON of at most PHONE_PAGE_MESSAGE_MAX bytes. */
function pageMessageArg(v: unknown): Json {
  let json: string | undefined;
  try {
    json = JSON.stringify(v);
  } catch {
    json = undefined;
  }
  if (json === undefined) throw new RpError('INVALID_ARGUMENT', 'postMessage must be JSON');
  if (Buffer.byteLength(json) > PHONE_PAGE_MESSAGE_MAX) throw new RpError('INVALID_ARGUMENT', `postMessage must be at most ${PHONE_PAGE_MESSAGE_MAX} bytes of JSON for a phone page`);
  return JSON.parse(json) as Json;
}

/**
 * `sdk.widgets` on the server: the window goes to a desktop as before, and the `phone` part of a
 * widget is kept and pushed here (`PhoneWidgets`). A widget with `phone` and no `html` is the
 * phone's alone: no desktop is asked; so is one with `phone.page` and `desktop: false`.
 *
 * Asset URLs: what goes to the phone carries client-neutral URLs (`widget-page-urls.ts`), what
 * goes to a desktop carries the desktop's own.
 */
export class ServerWidgetsHandler implements CapabilityHandler {
  readonly moduleId = 'widgets';

  constructor(private readonly deps: ServerWidgetsDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const ref = characterRef(context.packId, context.characterId);
    const html = htmlOf(method, args);
    if (html !== undefined) this.checkHtmlAssets(html, context);
    switch (method) {
      case 'assetUrl':
        return this.assetUrl(args, context);
      case 'show':
        return this.show(ref, args, context);
      case 'update':
        return this.update(ref, args, context);
      case 'navigate':
        return this.navigate(ref, args, context);
      case 'close': {
        const id = args[0];
        const e = typeof id === 'string' ? this.deps.phone.get(ref, id) : undefined;
        if (e) await this.deps.phone.remove(ref, e.widgetId);
        if (e && (!e.desktop || !this.deps.hasDesktop())) return;
        return this.deps.desktop.invoke(method, args, context);
      }
      case 'closeAll': {
        const removed = await this.deps.phone.removeAll(ref);
        if (removed > 0 && !this.deps.hasDesktop()) return;
        return this.deps.desktop.invoke(method, args, context);
      }
      case 'list': {
        const phone = this.deps.phone.list(ref);
        if (phone.length > 0 && !this.deps.hasDesktop()) return phone.map((e) => this.info(e));
        const listed = await this.deps.desktop.invoke(method, args, context);
        const out: Json[] = [];
        const seen = new Set<string>();
        for (const w of Array.isArray(listed) ? listed : []) {
          const id = isObj(w) && typeof w['id'] === 'string' ? w['id'] : undefined;
          if (!id) continue;
          seen.add(id);
          out.push(this.deps.phone.get(ref, id) ? ({ ...(w as Record<string, Json>), phone: true } as Json) : w);
        }
        for (const e of phone) if (!seen.has(e.widgetId)) out.push(this.info(e));
        return out;
      }
      case 'ask': {
        if (isObj(args[0]) && args[0]['phone'] !== undefined) throw new RpError('INVALID_ARGUMENT', 'ask() shows a form on the desktop; it takes no phone version');
        return this.deps.desktop.invoke(method, [await this.forDesktop(args[0] as Json, context), ...args.slice(1)], context);
      }
      default:
        return this.deps.desktop.invoke(method, args, context);
    }
  }

  /**
   * The file behind a widget asset (`home:<path>` in the caller's own home, or a path in its own
   * pack), checked: a safe relative path, a picture or a video. Undefined when there is no such file.
   * Throws for anything a pack may not ask for.
   */
  private widgetAsset(asset: string, context: ActionContext, what: string): { file: string; mime: string; neutral: string } | undefined {
    const { source, path: raw } = widgetAssetSource(asset.trim());
    const n = normalizeRelativePath(raw);
    if (!n.ok) throw new RpError('PATH_ESCAPE', `${what}: unsafe path "${raw}": ${n.reason}`, { path: raw });
    let rel = n.path;
    if (source === 'pack' && this.deps.packAssetPath) {
      const r = this.deps.packAssetPath(context.packId, n.path);
      if (r === undefined) return undefined;
      rel = r;
    }
    let found: { file: string; mime: string };
    try {
      found = this.deps.pictureFile((source === 'home' ? { source: 'home', path: rel } : rel) as Json, context);
    } catch (err) {
      if (err instanceof RpError && err.code === 'PATH_ESCAPE') throw new RpError('PATH_ESCAPE', `${what}: ${err.message}`, { path: raw });
      return undefined;
    }
    if (!found.mime.startsWith('image/') && !found.mime.startsWith('video/')) throw new RpError('INVALID_ARGUMENT', `${what}: "${raw}" is not a picture or a video`, { path: raw });
    if (!fs.existsSync(found.file) || !fs.statSync(found.file).isFile()) return undefined;
    return { ...found, neutral: neutralAssetUrl(source, rel) };
  }

  /**
   * Every `{{asset:home:…}}` in widget HTML must be a picture or video in the caller's own home, and
   * no placeholder may carry a `?…` query (blur is CSS's job). Whether a pack path is in the pack is
   * the desktop's to check (it resolves media-root-relative paths against the pack's file list).
   * Throws INVALID_ARGUMENT naming the placeholder.
   */
  private checkHtmlAssets(html: string, context: ActionContext): void {
    for (const m of html.matchAll(WIDGET_ASSET_PLACEHOLDER_RE)) {
      const inner = (m[1] ?? '').trim();
      const asset = widgetPlaceholderAsset(inner);
      const what = `Widget placeholder {{asset:${inner}}}`;
      if (!asset.startsWith(HOME_ASSET_PREFIX)) continue;
      if (!this.widgetAsset(asset, context, what)) {
        throw new RpError('INVALID_ARGUMENT', `${what}: there is no such file in your home (sdk.files.list shows what is there)`, { path: asset });
      }
    }
  }

  /**
   * A page's HTML as the phone keeps it: each `{{asset:…}}` placeholder (home or pack) becomes a
   * client-neutral URL, and each tagged desktop URL (from `assetUrl`) its neutral form. Throws
   * INVALID_ARGUMENT for a placeholder whose file is not there.
   */
  private phoneHtml(html: string, context: ActionContext): string {
    const out = html.replace(WIDGET_ASSET_PLACEHOLDER_RE, (_m, inner: string) => {
      const asset = widgetPlaceholderAsset(inner.trim());
      const what = `Widget placeholder {{asset:${inner.trim()}}}`;
      const found = this.widgetAsset(asset, context, what);
      if (!found) throw new RpError('INVALID_ARGUMENT', `${what}: there is no such file`, { path: asset });
      return found.neutral;
    });
    return untagDesktopAssetUrls(out);
  }

  /**
   * `value` (HTML, a `postMessage` payload, a whole spec) for a desktop: each client-neutral asset
   * URL in its strings replaced by the desktop's own URL. Left as it is without a desktop.
   */
  private async forDesktop(value: Json, context: ActionContext): Promise<Json> {
    if (value === undefined || value === null) return value;
    const assets = new Map<string, string>();
    for (const s of jsonStrings(value)) for (const [url, asset] of neutralAssetsIn(s)) assets.set(url, asset);
    if (assets.size === 0 || !this.deps.hasDesktop()) return value;
    const urls = new Map<string, string>();
    for (const [url, asset] of assets) {
      const desk = await this.deps.desktop.invoke('assetUrl', [asset], context).catch(() => undefined);
      if (typeof desk === 'string') urls.set(url, tagDesktopAssetUrl(desk, url));
    }
    return mapJsonStrings(value, (s) => replaceNeutralAssetUrls(s, urls));
  }

  /**
   * `assetUrl(ref)`: the URL a widget page loads the file from. With a desktop that draws widgets
   * connected, the desktop's URL tagged with the client-neutral one (it loads on the desktop as
   * before, and the server hands the phone the neutral form); else the neutral URL, which the
   * server turns into each client's own when it carries it there. Null when the file is not there.
   */
  private async assetUrl(args: Json[], context: ActionContext): Promise<Json> {
    let asset = args[0];
    if (typeof asset !== 'string' || !asset.trim()) throw new RpError('INVALID_ARGUMENT', 'assetUrl takes a pack path, "home:<path>" or an AssetRef');
    rejectWidgetAssetOptions(args[1]);
    // A remote item with a local file (a Stash scene) is linked into the home, which every client serves.
    if (asset.startsWith(REMOTE_ASSET_PREFIX)) {
      if (!this.deps.remoteToHome) throw new RpError('INVALID_ARGUMENT', 'assetUrl cannot take a remote media item here');
      asset = `${HOME_ASSET_PREFIX}${await this.deps.remoteToHome(asset.slice(REMOTE_ASSET_PREFIX.length), context)}`;
    }
    const found = this.widgetAsset(asset, context, 'assetUrl');
    if (!found) return null;
    if (!this.deps.hasDesktop()) return found.neutral;
    const url = await this.deps.desktop.invoke('assetUrl', [asset], context);
    return typeof url === 'string' ? tagDesktopAssetUrl(url, found.neutral) : found.neutral;
  }

  /**
   * The window part of a call on a widget that has a phone page: the page works with the desktop
   * off, so no desktop connected skips it, and a window the desktop does not have (it was away when
   * the widget was shown, or closed it) is no error.
   */
  private async desktopForPage(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    if (!this.deps.hasDesktop()) return undefined;
    try {
      return await this.deps.desktop.invoke(method, args, context);
    } catch (err) {
      if ((err as { code?: unknown })?.code === 'NOT_FOUND') return undefined;
      throw err;
    }
  }

  private info(e: PhoneWidgetEntry): Json {
    return { id: e.widgetId, ...(e.spec.title ? { title: e.spec.title } : {}), phone: true };
  }

  private picture(spec: PhoneWidgetSpec, context: ActionContext): PictureFile | undefined {
    if (spec.picture === undefined) return undefined;
    const pic = this.deps.pictureFile(spec.picture, context);
    if (!pic.mime.startsWith('image/')) throw new RpError('INVALID_ARGUMENT', 'phone.picture must be an image');
    if (!fs.existsSync(pic.file)) throw new RpError('NOT_FOUND', 'phone.picture is not a file');
    return pic;
  }

  private async show(ref: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const spec = args[0];
    if (!isObj(spec) || spec['phone'] === undefined || spec['phone'] === null) {
      if (isObj(spec) && spec['desktop'] === false) throw new RpError('INVALID_ARGUMENT', 'desktop: false is for a phone page: give phone: { page: true } with it');
      // No phone version: the desktop's show, as before. Showing an id again without one takes the old one off the phone.
      const { desktop: _desktop, ...deskSpec } = isObj(spec) ? spec : {};
      const shown = await this.deps.desktop.invoke('show', [isObj(spec) ? await this.forDesktop(deskSpec as Json, context) : (spec as Json), ...args.slice(1)], context);
      const id = isObj(shown) && typeof shown['id'] === 'string' ? shown['id'] : isObj(spec) && typeof spec['id'] === 'string' ? spec['id'] : undefined;
      if (id) await this.deps.phone.remove(ref, id);
      return shown;
    }
    const phone = phoneWidgetSpec(spec['phone']);
    const { phone: _phone, desktop: deskFlag, ...rest } = spec;
    if (deskFlag !== undefined && typeof deskFlag !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'desktop must be true or false');
    const rawId = rest['id'];
    if (rawId !== undefined && (typeof rawId !== 'string' || !rawId.trim() || rawId.length > 128)) throw new RpError('INVALID_ARGUMENT', 'id must be a non-empty string of at most 128 characters');
    const id = typeof rawId === 'string' ? rawId : randomUUID();
    const html = rest['html'];
    if (phone.page && typeof html !== 'string') throw new RpError('INVALID_ARGUMENT', "phone.page shows the widget's HTML on the phone: give html with it");
    if (deskFlag === false && !phone.page) throw new RpError('INVALID_ARGUMENT', 'desktop: false is for a phone page: give phone: { page: true } with it');
    if (phone.page && !hasCardContent(phone)) phone.title = (typeof rest['title'] === 'string' && rest['title'].trim() ? rest['title'].trim() : id).slice(0, PHONE_WIDGET_TITLE_MAX);
    const picture = this.picture(phone, context);
    const pageHtml = phone.page ? this.phoneHtml(html as string, context) : undefined;
    let shown: Json | void = { id, ...(phone.title ? { title: phone.title } : {}) };
    const desktop = html !== undefined && html !== null && deskFlag !== false;
    this.deps.phone.checkRoom(ref, id);
    if (desktop) {
      const deskArgs: Json[] = [{ ...((await this.forDesktop(rest as Json, context)) as Record<string, Json>), id }, ...args.slice(1)];
      // A page shows on the phone with the desktop off; the window is the desktop's when it is there.
      const deskShown = phone.page ? await this.desktopForPage('show', deskArgs, context) : await this.deps.desktop.invoke('show', deskArgs, context);
      if (deskShown !== undefined) shown = deskShown;
    }
    const result = await this.deps.phone.set(ref, id, phone, { ...(picture ? { picture } : {}), desktop, ...(pageHtml !== undefined ? { pageHtml } : {}) });
    return { ...(isObj(shown) ? (shown as Record<string, Json>) : { id }), phone: result as unknown as Json };
  }

  private async update(ref: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const id = args[0];
    const patch = args[1];
    const current = typeof id === 'string' ? this.deps.phone.get(ref, id) : undefined;
    if (typeof id !== 'string' || !isObj(patch) || (!current && !('phone' in patch))) {
      // A desktop widget alone.
      return this.deps.desktop.invoke('update', typeof id === 'string' && isObj(patch) ? [id, await this.forDesktop(patch, context), ...args.slice(2)] : args, context);
    }
    const { phone: phonePatch, ...rest } = patch;
    const onDesktop = current ? current.desktop : true;
    // The phone version after this update (null: it goes).
    let next: PhoneWidgetSpec | null | undefined = current?.spec;
    if ('phone' in patch) next = phonePatch === null ? null : mergePhoneWidgetSpec(current?.spec, phonePatch);
    const pageAfter = Boolean(next?.page);
    if (!onDesktop) {
      const windowOnly = WINDOW_ONLY_PATCH_KEYS.some((k) => rest[k] !== undefined);
      const pageOnly = rest['html'] !== undefined || rest['postMessage'] !== undefined;
      if (windowOnly || (pageOnly && !pageAfter)) {
        throw new RpError('INVALID_ARGUMENT', `widget "${id}" is on the phone only: change it with { phone${pageAfter ? ', html, postMessage' : ''} }`);
      }
    }
    const message = rest['postMessage'] !== undefined && pageAfter ? pageMessageArg(rest['postMessage']) : undefined;
    if (rest['html'] !== undefined && typeof rest['html'] !== 'string') throw new RpError('INVALID_ARGUMENT', 'html must be a string');
    const pageHtml = typeof rest['html'] === 'string' && pageAfter ? this.phoneHtml(rest['html'], context) : undefined;
    let picture: PictureFile | undefined;
    if (next) {
      if (next.page && !hasCardContent(next)) next = { ...next, title: id.slice(0, PHONE_WIDGET_TITLE_MAX) };
      picture = this.picture(next, context);
    }
    if (onDesktop && DESKTOP_PATCH_KEYS.some((k) => rest[k] !== undefined)) {
      const deskArgs: Json[] = [id, await this.forDesktop(rest, context)];
      if (current?.page || pageAfter) await this.desktopForPage('update', deskArgs, context);
      else await this.deps.desktop.invoke('update', deskArgs, context);
    }
    let result: PhonePushResult | undefined;
    if ('phone' in patch) {
      if (next === null || next === undefined) await this.deps.phone.remove(ref, id);
      // A desktop widget that gains a phone version keeps its window; one only the phone has stays so.
      else result = await this.deps.phone.set(ref, id, next, { ...(picture ? { picture } : {}), desktop: onDesktop, ...(pageHtml !== undefined ? { pageHtml } : {}) });
    } else if (pageHtml !== undefined) {
      await this.deps.phone.setPageHtml(ref, id, pageHtml);
    }
    if (message !== undefined) await this.deps.phone.post(ref, id, mapJsonStrings(message, untagDesktopAssetUrls));
    return result ? { phone: result as unknown as Json } : undefined;
  }

  /** `navigate(id, { html })`: the phone page (if any) gets the new HTML too; transitions are the desktop's. */
  private async navigate(ref: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const id = args[0];
    const page = args[1];
    const current = typeof id === 'string' ? this.deps.phone.get(ref, id) : undefined;
    if (current?.page && isObj(page) && typeof page['html'] === 'string') await this.deps.phone.setPageHtml(ref, current.widgetId, this.phoneHtml(page['html'], context));
    if (current && !current.desktop) {
      if (!current.page) throw new RpError('INVALID_ARGUMENT', `widget "${current.widgetId}" is on the phone only: change it with { phone }`);
      return;
    }
    const deskArgs = isObj(page) ? [id as Json, await this.forDesktop(page, context), ...args.slice(2)] : args;
    return current?.page ? this.desktopForPage('navigate', deskArgs, context) : this.deps.desktop.invoke('navigate', deskArgs, context);
  }
}
