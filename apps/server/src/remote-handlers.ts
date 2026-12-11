/**
 * Server-side capability handlers and remote capability proxies.
 *
 * - Server-local capabilities: `presence`, `secrets`, `files`, `web`, `todo`, `calendar`, `oauth`,
 *   `messaging`, `vision` (uses server LLM), and `screen.look` (captures on desktop, describes on server).
 * - Desktop-proxied capabilities: `display`, `media`, `ui`, `wallpaper`, `browser`, `input`,
 *   `avatar`, `widgets`, `voice`, `desktop`, `webcam`, `crypto`, `system` — dispatched
 *   over encrypted WebSocket `call` / `result` frames to a connected desktop client.
 * - Phone capabilities: `location` (the shared handler, fence ids kept per character), and
 *   `phone`, `toys`, `lock` forwarded as they are (plus `wallpaper` when targeting
 *   `{ device: 'phone' }`). `ui.notify` runs here: the phone (named, or when no desktop is
 *   connected) or the desktop shows it, and one with buttons is kept in the chat as a card.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { NotificationCard, OwnCalendarStore, SensesProvider, TodoStore } from '@rp/core';
import { CalendarHandler, LocationHandler, TodoHandler } from '@rp/core';
import { mimeFor, normalizeRelativePath, resolveAssetPath } from '@rp/pack';
import type {
  ActionContext,
  AppSettings,
  CapabilityHandler,
  HostEvent,
  HostEventName,
  Json,
  PresenceSnapshot,
} from '@rp/shared';
import { RpError, parseCharacterRef } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import type { ServerSecretStore } from './secrets.js';
import type { ServerTrayMenus } from './tray-menus.js';

/** Modules executed on a connected desktop client. */
export const DESKTOP_PROXY_MODULES = [
  'display',
  'media',
  'ui',
  'wallpaper',
  'browser',
  'input',
  'avatar',
  'widgets',
  'voice',
  'desktop',
  'webcam',
  'crypto',
  'system',
] as const;

/** Modules executed on a connected phone companion client. */
/** Modules forwarded as they are to a connected phone (`location` has its own handler). */
export const PHONE_PROXY_MODULES = ['phone', 'toys', 'lock'] as const;

// ---- ServerPresenceProvider -------------------------------------------------

export class ServerPresenceProvider implements SensesProvider {
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private desktopSnapshot: Partial<PresenceSnapshot> = {};
  private interest: HostEventName[] = [];

  constructor(private readonly gateway: () => ClientGateway | undefined) {}

  updateDesktopSnapshot(snap: Partial<PresenceSnapshot>): void {
    this.desktopSnapshot = { ...this.desktopSnapshot, ...snap };
  }

  push(event: HostEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(event);
      } catch {
        /* listener isolation */
      }
    }
  }

  async snapshot(): Promise<PresenceSnapshot> {
    const gw = this.gateway();
    const devices = gw?.presenceDevices() ?? [];
    const now = new Date();
    const hour = now.getHours();
    const dayPart: PresenceSnapshot['dayPart'] =
      hour < 5 ? 'night' : hour < 8 ? 'early-morning' : hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 21 ? 'evening' : 'late-evening';
    return {
      at: now.toISOString(),
      idleMs: 0,
      atKeyboard: true,
      appIdleMs: 0,
      inApp: false,
      activeWindow: null,
      screenLocked: null,
      onBattery: null,
      batteryPercent: null,
      nowPlaying: null,
      chatVisible: null,
      chatFocused: null,
      inCall: null,
      screenSharing: null,
      cameraInUseBy: null,
      sinceLastMessageMs: null,
      localTime: now.toTimeString().slice(0, 5),
      dayPart,
      ...this.desktopSnapshot,
      devices,
    };
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setInterest(events: HostEventName[]): void {
    this.interest = [...events];
    const gw = this.gateway();
    gw?.broadcastEvent('senses:interest', { events: this.interest });
  }

  currentInterest(): HostEventName[] {
    return [...this.interest];
  }
}

export class ServerPresenceHandler implements CapabilityHandler {
  readonly moduleId = 'presence';
  constructor(private readonly provider: ServerPresenceProvider) {}

  async invoke(method: string): Promise<Json> {
    if (method === 'snapshot' || method === 'now' || method === 'get') {
      return (await this.provider.snapshot()) as unknown as Json;
    }
    throw new RpError('CAPABILITY_UNKNOWN', `Unknown presence method "${method}"`);
  }
}

// ---- Remote Desktop Proxy Handler -------------------------------------------

export interface RemoteDesktopHandlerOptions {
  moduleId: string;
  gateway: () => ClientGateway | undefined;
  /** Optional pack asset resolver for sharing assets with phones (e.g. wallpaper). */
  packRoot?: (packId: string) => string | undefined;
  allowNotify?: (characterRef: string) => boolean;
  /** Where `ui.tray.setMenu` lists are kept, so a desktop that connects later still gets them. */
  trayMenus?: ServerTrayMenus;
  /** Notifications with buttons are kept in the conversation as cards (`NotificationCards`). */
  cards?: { add(card: NotificationCard): Promise<unknown> };
  /** The thread `opts.threadId` names, seen from the session (null: the main conversation). */
  threadOf?: (sessionId: string, threadId: unknown) => Promise<{ id: string; title: string; muted?: boolean } | null>;
}

function originOf(context: ActionContext): NonNullable<NotificationCard['origin']> {
  switch (context.trigger.kind) {
    case 'llm':
      return 'llm';
    case 'timer':
      return 'timer';
    case 'event':
      return 'event';
    default:
      return 'behaviour';
  }
}

function notifyActions(v: unknown): Array<{ id: string; label: string }> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v
    .filter((a): a is { id: string; label: string } => Boolean(a) && typeof a === 'object' && typeof (a as { id?: unknown }).id === 'string' && typeof (a as { label?: unknown }).label === 'string')
    .map((a) => ({ id: a.id, label: a.label }));
  return out.length > 0 ? out : undefined;
}

function wireContext(context: ActionContext): Record<string, unknown> {
  return { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger };
}

export class RemoteDesktopHandler implements CapabilityHandler {
  readonly moduleId: string;

  constructor(private readonly opts: RemoteDesktopHandlerOptions) {
    this.moduleId = opts.moduleId;
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const gw = this.opts.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');

    if (this.moduleId === 'ui' && method === 'notify') return this.notify(gw, args, context);

    // Route phone-targeted `wallpaper` directly to a connected phone client.
    if (this.moduleId === 'wallpaper' && (method === 'set' || method === 'restore')) {
      const targetArg = method === 'set' ? args[1] : args[0];
      const opts = (targetArg && typeof targetArg === 'object' ? targetArg : {}) as Record<string, unknown>;
      if (typeof opts.device === 'string' && opts.device.length > 0 && opts.device !== 'desktop') {
        const device = opts.device === 'phone' ? undefined : opts.device;
        const ref = `${context.packId}/${context.characterId}`;
        if (method === 'restore') {
          return (await gw.callPhone(device, 'wallpaper', 'restore', { characterRef: ref })) as Json;
        }
        const asset = typeof args[0] === 'string' ? args[0] : '';
        const root = this.opts.packRoot?.(context.packId);
        if (!root || !asset) throw new RpError('INVALID_ARGUMENT', 'wallpaper.set requires an asset path');
        const file = resolveAssetPath(root, asset);
        const mime = mimeFor(asset);
        const shared = gw.shareBlob(undefined, async () => {
          const buf = await fs.promises.readFile(file).catch(() => undefined);
          return buf ? { data: new Uint8Array(buf), mime } : undefined;
        });
        return (await gw.callPhone(device, 'wallpaper', 'set', {
          blob: shared.blob,
          screen: typeof opts.screen === 'string' ? opts.screen : 'both',
          characterRef: ref,
        })) as Json;
      }
    }

    // The tray menu outlives the desktop connection: remember it, then pass it on if a desktop is there.
    if (this.moduleId === 'ui' && method === 'tray.setMenu' && this.opts.trayMenus) {
      const ref = `${context.packId}/${context.characterId}`;
      if (!gw.hasDesktopClient('ui')) {
        if (!Array.isArray(args[0])) throw new RpError('INVALID_ARGUMENT', 'items must be an array of { id, label, enabled? }');
        this.opts.trayMenus.set(ref, args[0]);
        return { shown: false, pending: true };
      }
      // The desktop validates the items; only a list it accepted is kept.
      const shown = await gw.callDesktop(this.moduleId, method, { args, context: wireContext(context) });
      this.opts.trayMenus.set(ref, args[0]);
      return shown === undefined ? undefined : (shown as Json);
    }

    // Default: invoke on a connected desktop client
    const result = await gw.callDesktop(this.moduleId, method, {
      args,
      context: {
        packId: context.packId,
        characterId: context.characterId,
        sessionId: context.sessionId,
        trigger: context.trigger,
      },
    });
    return (result === undefined ? undefined : (result as Json));
  }

  /**
   * `sdk.ui.notify(title, body?, { device?, actions?, threadId?, urgency? })`, run on the server:
   * `device` names a phone; otherwise the desktop shows it, or a phone when no desktop is connected
   * (the desktop is not always on). With `actions` the notification is also kept in the
   * conversation as a card, answered by the first tap anywhere — even when nothing could show it.
   */
  private async notify(gw: ClientGateway, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    // An object first argument is the older wire shape ({ title, body, device, actions }).
    const legacy = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : undefined;
    const title = String((legacy ? legacy['title'] : args[0]) ?? context.characterId).trim() || context.characterId;
    const rawBody = legacy ? legacy['body'] : args[1];
    const body = typeof rawBody === 'string' ? rawBody : '';
    const opts = legacy ?? ((args[2] && typeof args[2] === 'object' && !Array.isArray(args[2]) ? args[2] : {}) as Record<string, unknown>);
    const actions = notifyActions(opts['actions']);
    const fallbackId = randomUUID();
    if (this.opts.allowNotify && !this.opts.allowNotify(ref)) return { notificationId: fallbackId, actions: false, hushed: true };
    const thread = this.opts.threadOf ? await this.opts.threadOf(context.sessionId, opts['threadId']).catch(() => null) : null;
    if (thread?.muted) return { notificationId: fallbackId, actions: false, muted: true };
    const shownTitle = thread ? `${title} · ${thread.title}` : title;

    const device = typeof opts['device'] === 'string' && opts['device'].trim() && opts['device'] !== 'desktop' ? opts['device'].trim() : undefined;
    const desktop = gw.hasDesktopClient('ui');
    let result: Record<string, Json>;
    if (device || (!desktop && gw.hasPhoneClient('notifications'))) {
      const shown = await gw.notifyPhone(device && device !== 'phone' ? device : undefined, { characterRef: ref, title: shownTitle, body, ...(actions ? { actions } : {}) });
      result = { notificationId: shown.id, actions: Boolean(actions), device: 'phone' };
    } else if (desktop) {
      const wireArgs: Json[] = legacy ? args : [shownTitle, ...args.slice(1)];
      const shown = (await gw.callDesktop('ui', 'notify', { args: wireArgs, context: wireContext(context) })) as Record<string, Json> | undefined;
      result = shown && typeof shown === 'object' ? shown : { notificationId: fallbackId, actions: false };
    } else if (actions) {
      // Nothing to show it on: the card in the conversation is the only way to answer.
      result = { notificationId: fallbackId, actions: false, shown: false };
    } else {
      throw new RpError('CAPABILITY_FAILED', 'No desktop or phone is connected to show the notification', { reason: 'device-offline', lastSeen: null });
    }
    const notificationId = typeof result['notificationId'] === 'string' ? result['notificationId'] : fallbackId;
    if (actions && this.opts.cards) {
      await this.opts.cards
        .add({
          characterRef: ref,
          sessionId: context.sessionId,
          threadId: opts['threadId'],
          origin: originOf(context),
          notification: { notificationId, title, body: body || title, actions },
        })
        .catch(() => undefined);
    }
    return { ...result, notificationId };
  }
}

// ---- Remote Phone Proxy Handler ---------------------------------------------

export class RemotePhoneHandler implements CapabilityHandler {
  constructor(
    readonly moduleId: string,
    private readonly gateway: () => ClientGateway | undefined,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const gw = this.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');
    const first = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : undefined) as Record<string, unknown> | undefined;
    const device = typeof first?.device === 'string' ? first.device : undefined;
    const payload: Record<string, unknown> = first
      ? { ...first, characterRef: `${context.packId}/${context.characterId}` }
      : { args, characterRef: `${context.packId}/${context.characterId}` };
    const result = await gw.callPhone(device, this.moduleId, method, payload);
    return result === undefined ? undefined : (result as Json);
  }
}

// ---- Screen & Vision (capture on desktop, LLM describe/look on server) ------

export class ServerScreenHandler implements CapabilityHandler {
  readonly moduleId = 'screen';

  constructor(
    private readonly gateway: () => ClientGateway | undefined,
    private readonly describeImage: (sessionId: string, pngBase64: string, question?: string) => Promise<string>,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const gw = this.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');

    if (method === 'look') {
      const question = typeof args[0] === 'string' ? args[0] : undefined;
      const captureOpts = args[1] && typeof args[1] === 'object' ? args[1] : undefined;
      const captured = (await gw.callDesktop('screen', 'capture', {
        args: captureOpts ? [captureOpts] : [],
        context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
      })) as { pngBase64?: string; data?: string } | string | undefined;
      const pngBase64 = typeof captured === 'string' ? captured : captured?.pngBase64 ?? captured?.data;
      if (!pngBase64) throw new RpError('CAPABILITY_FAILED', 'Desktop client did not return screenshot data');
      const description = await this.describeImage(context.sessionId, pngBase64, question);
      return { description };
    }

    const result = await gw.callDesktop('screen', method, {
      args,
      context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
    });
    return result === undefined ? undefined : (result as Json);
  }
}

export class ServerVisionHandler implements CapabilityHandler {
  readonly moduleId = 'vision';

  constructor(
    private readonly packRoot: (packId: string) => string | undefined,
    private readonly files: ServerFilesStore,
    private readonly look: (
      sessionId: string,
      images: Array<{ data: string; mime: string; label?: string }>,
      request: { question?: string },
      subject: { kind: 'asset'; label: string },
    ) => Promise<unknown>,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    if (method !== 'look') throw new RpError('CAPABILITY_UNKNOWN', `Unknown vision method "${method}"`);
    const target = args[0];
    const question = typeof args[1] === 'string' ? args[1] : undefined;
    const rawPath = typeof target === 'string' ? target : (target as { path?: string } | null)?.path;
    const source = typeof target === 'object' && target !== null ? (target as { source?: string }).source : undefined;
    if (!rawPath) throw new RpError('INVALID_ARGUMENT', 'vision.look requires an asset path');

    const ref = `${context.packId}/${context.characterId}`;
    let bytes: Buffer;
    let label = rawPath;

    if (source === 'home' || rawPath.startsWith('home:')) {
      const rel = rawPath.startsWith('home:') ? rawPath.slice('home:'.length) : rawPath;
      const homeBytes = await this.files.readBinary(ref, rel);
      if (!homeBytes) throw new RpError('NOT_FOUND', `"${rel}" is not a file in your home folder (sdk.files.list shows what is there)`);
      bytes = Buffer.from(homeBytes);
      label = rel;
    } else {
      const root = this.packRoot(context.packId);
      let loaded: Buffer | undefined;
      if (root) {
        try {
          loaded = await fs.promises.readFile(resolveAssetPath(root, rawPath));
        } catch {
          loaded = undefined;
        }
      }
      if (!loaded) {
        const homeBytes = await this.files.readBinary(ref, rawPath);
        if (homeBytes) loaded = Buffer.from(homeBytes);
      }
      if (!loaded) {
        throw new RpError('NOT_FOUND', `"${rawPath}" is neither a pack asset nor a file in your home folder (sdk.files.list shows what is there)`);
      }
      bytes = loaded;
    }

    const mime = mimeFor(label);
    const res = await this.look(
      context.sessionId,
      [{ data: bytes.toString('base64'), mime, label }],
      question ? { question } : {},
      { kind: 'asset', label },
    );
    return res as Json;
  }
}

// ---- Server Character Home Files Store & Handler ----------------------------

export const SERVER_FILES_MAX_BYTES = 5 * 1024 * 1024;
export const SERVER_FILES_MAX_COUNT = 200;
export const SERVER_FILES_READ_DEFAULT = 64 * 1024;

export function serverCharacterHomeDir(charactersDir: string, ref: string): string {
  return path.join(charactersDir, encodeURIComponent(ref), 'home');
}

function resolveServerHomePath(home: string, input: unknown): { relative: string; absolute: string } {
  if (typeof input !== 'string' || input.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'path must be a non-empty string');
  const n = normalizeRelativePath(input.trim());
  if (!n.ok) throw new RpError('PATH_ESCAPE', `Unsafe path "${input}": ${n.reason}`, { path: input });
  return { relative: n.path, absolute: resolveAssetPath(home, n.path) };
}

export class ServerFilesStore {
  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  homeDir(ref: string): string {
    return serverCharacterHomeDir(this.dir, ref);
  }

  async readBinary(ref: string, relPath: string): Promise<Uint8Array | undefined> {
    try {
      const { absolute } = resolveServerHomePath(this.homeDir(ref), relPath);
      const buf = await fs.promises.readFile(absolute);
      return new Uint8Array(buf);
    } catch {
      return undefined;
    }
  }

  async writeBinary(ref: string, relPath: string, data: Uint8Array): Promise<string> {
    const home = this.homeDir(ref);
    const { relative, absolute } = resolveServerHomePath(home, relPath);
    if (data.byteLength > 50 * 1024 * 1024) {
      throw new RpError('INVALID_ARGUMENT', 'File exceeds 50 MiB server home limit');
    }
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    const tmp = `${absolute}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, data, { mode: 0o600 });
    await fs.promises.rename(tmp, absolute);
    return relative;
  }

  async clearOwner(ref: string): Promise<void> {
    const charDir = path.join(this.dir, encodeURIComponent(ref));
    try {
      await fs.promises.rm(charDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  async clearPack(packId: string): Promise<void> {
    const prefix = encodeURIComponent(`${packId}/`);
    let entries: string[];
    try {
      entries = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(prefix)) {
        try {
          await fs.promises.rm(path.join(this.dir, entry), { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}

export class ServerFilesHandler implements CapabilityHandler {
  readonly moduleId = 'files';

  constructor(
    private readonly store: ServerFilesStore,
    private readonly gateway: () => ClientGateway | undefined,
  ) {}

  private homeFor(context: ActionContext): string {
    return this.store.homeDir(`${context.packId}/${context.characterId}`);
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const home = this.homeFor(context);
    switch (method) {
      case 'homePath':
        return home;
      case 'write':
        await this.write(home, args[0], args[1], false);
        return;
      case 'append':
        await this.write(home, args[0], args[1], true);
        return;
      case 'read':
        return this.read(home, args[0], args[1]);
      case 'list':
        return (await this.list(home, args[0])) as unknown as Json;
      case 'delete': {
        const { absolute } = resolveServerHomePath(home, args[0]);
        try {
          await fs.promises.rm(absolute, { force: false });
          return true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
          throw new RpError('CAPABILITY_FAILED', `Cannot delete: ${(err as Error).message}`);
        }
      }
      case 'open': {
        const { relative, absolute } = resolveServerHomePath(home, args[0]);
        await fs.promises.access(absolute).catch(() => {
          throw new RpError('NOT_FOUND', `${String(args[0])} does not exist`);
        });
        const gw = this.gateway();
        if (!gw?.hasDesktopClient('files')) {
          throw new RpError('CAPABILITY_FAILED', 'No desktop client is connected to open files');
        }
        await gw.callDesktop('files', 'open', {
          args: [relative],
          context: {
            packId: context.packId,
            characterId: context.characterId,
            sessionId: context.sessionId,
            trigger: context.trigger,
          },
        });
        return;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.files.${method}`);
    }
  }

  private async write(home: string, pathArg: unknown, textArg: unknown, append: boolean): Promise<void> {
    if (typeof textArg !== 'string') throw new RpError('INVALID_ARGUMENT', 'text must be a string');
    const { absolute } = resolveServerHomePath(home, pathArg);
    const incoming = Buffer.byteLength(textArg, 'utf8');
    let existing = 0;
    let isNew = true;
    try {
      const st = await fs.promises.stat(absolute);
      if (!st.isFile()) throw new RpError('INVALID_ARGUMENT', 'path is a directory');
      existing = st.size;
      isNew = false;
    } catch (err) {
      if (err instanceof RpError) throw err;
    }
    const total = append ? existing + incoming : incoming;
    if (total > SERVER_FILES_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `File would exceed ${SERVER_FILES_MAX_BYTES} bytes`);
    if (isNew && (await this.count(home)) >= SERVER_FILES_MAX_COUNT) {
      throw new RpError('INVALID_ARGUMENT', `At most ${SERVER_FILES_MAX_COUNT} files per character`);
    }
    await fs.promises.mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
    if (append) await fs.promises.appendFile(absolute, textArg, 'utf8');
    else await fs.promises.writeFile(absolute, textArg, { encoding: 'utf8', mode: 0o600 });
  }

  private async read(home: string, pathArg: unknown, maxArg: unknown): Promise<string> {
    const { absolute } = resolveServerHomePath(home, pathArg);
    const max = typeof maxArg === 'number' && maxArg > 0 ? Math.min(SERVER_FILES_MAX_BYTES, Math.round(maxArg)) : SERVER_FILES_READ_DEFAULT;
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(absolute, 'r');
    } catch {
      throw new RpError('NOT_FOUND', `${String(pathArg)} does not exist`);
    }
    try {
      const st = await handle.stat();
      const buf = Buffer.alloc(Math.min(max, st.size));
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async list(home: string, prefixArg: unknown): Promise<Array<{ path: string; bytes: number; modifiedAt: string }>> {
    let prefix = '';
    if (typeof prefixArg === 'string' && prefixArg.trim().length > 0) {
      const n = normalizeRelativePath(prefixArg.trim());
      if (!n.ok) throw new RpError('PATH_ESCAPE', `Unsafe prefix "${prefixArg}": ${n.reason}`);
      prefix = n.path;
    }
    const out: Array<{ path: string; bytes: number; modifiedAt: string }> = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(abs, entryRel);
        } else if (entry.isFile()) {
          if (prefix && entryRel !== prefix && !entryRel.startsWith(`${prefix}/`)) continue;
          const st = await fs.promises.stat(abs).catch(() => undefined);
          if (st) out.push({ path: entryRel, bytes: st.size, modifiedAt: st.mtime.toISOString() });
        }
      }
    };
    await walk(home, '');
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  private async count(home: string): Promise<number> {
    return (await this.list(home, undefined)).length;
  }
}

// ---- Server Secrets & OAuth -------------------------------------------------

export class ServerSecretsHandler implements CapabilityHandler {
  readonly moduleId = 'secrets';

  constructor(
    private readonly store: ServerSecretStore,
    private readonly gateway: () => ClientGateway | undefined,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = `${context.packId}/${context.characterId}`;
    const name = typeof args[0] === 'string' ? args[0] : '';
    switch (method) {
      case 'has':
        return await this.store.has(owner, name);
      case 'list':
        return await this.store.list(owner);
      case 'remove':
      case 'delete':
        return await this.store.remove(owner, name);
      case 'set': {
        const value = typeof args[1] === 'string' ? args[1] : '';
        if (!name) throw new RpError('INVALID_ARGUMENT', 'Secret name must be non-empty');
        await this.store.set(owner, name, value);
        return true;
      }
      case 'ask': {
        const question = typeof args[1] === 'string' ? args[1] : `Enter value for "${name}"`;
        const placeholder = typeof args[2] === 'string' ? args[2] : undefined;
        const gw = this.gateway();
        if (!gw) throw new RpError('CAPABILITY_FAILED', 'No desktop client connected to ask for secret');
        const answer = await gw.callDesktop('ui', 'askSecret', {
          args: [question, placeholder ?? ''],
          context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
        });
        if (typeof answer === 'string' && answer.length > 0) {
          await this.store.set(owner, name, answer);
          return true;
        }
        return false;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown secrets method "${method}"`);
    }
  }
}

export class ServerOAuthHandler implements CapabilityHandler {
  readonly moduleId = 'oauth';

  constructor(private readonly store: ServerSecretStore) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = `${context.packId}/${context.characterId}`;
    const id = typeof args[0] === 'string' ? args[0] : '';
    switch (method) {
      case 'status':
        return { connected: await this.store.has(owner, `oauth:${id}`) };
      case 'disconnect':
      case 'revoke':
        await this.store.remove(owner, `oauth:${id}`);
        return true;
      default:
        throw new RpError('CAPABILITY_FAILED', `OAuth "${method}" requires an interactive browser callback`);
    }
  }
}

// ---- Server Web Handler -----------------------------------------------------

export class ServerWebHandler implements CapabilityHandler {
  readonly moduleId = 'web';

  constructor(private readonly settings: () => Promise<AppSettings>) {}

  async invoke(method: string, args: Json[]): Promise<Json> {
    if (method === 'fetch' || method === 'get' || method === 'post') {
      const urlStr = typeof args[0] === 'string' ? args[0] : (args[0] as { url?: string } | null)?.url ?? '';
      if (!urlStr) throw new RpError('INVALID_ARGUMENT', 'URL is required');
      const parsed = new URL(urlStr);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new RpError('PERMISSION_DENIED', 'Only http(s) URLs are allowed');
      }
      const cfg = (await this.settings()).web;
      const host = parsed.hostname.toLowerCase();
      if (cfg.allowlist.length > 0 && !cfg.allowlist.some((d) => host === d.toLowerCase() || host.endsWith(`.${d.toLowerCase()}`))) {
        throw new RpError('PERMISSION_DENIED', `Host "${host}" is not in settings.web.allowlist`);
      }
      const initObj = (typeof args[0] === 'object' && args[0] !== null ? args[0] : args[1]) as Record<string, unknown> | undefined;
      const reqMethod = method === 'post' ? 'POST' : typeof initObj?.method === 'string' ? initObj.method : 'GET';
      const headers = (initObj?.headers && typeof initObj.headers === 'object' ? initObj.headers : undefined) as Record<string, string> | undefined;
      const body = typeof initObj?.body === 'string' ? initObj.body : undefined;
      const res = await fetch(urlStr, {
        method: reqMethod,
        ...(headers ? { headers } : {}),
        ...(body !== undefined ? { body } : {}),
      });
      const text = await res.text();
      return {
        status: res.status,
        ok: res.ok,
        contentType: res.headers.get('content-type') ?? '',
        text,
      };
    }
    throw new RpError('CAPABILITY_UNKNOWN', `Unknown web method "${method}"`);
  }
}

// ---- Server Messaging Handler -----------------------------------------------

export class ServerMessagingHandler implements CapabilityHandler {
  readonly moduleId = 'messaging';

  constructor(
    private readonly gateway: () => ClientGateway | undefined,
    private readonly characterName: (ref: string) => string,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    if (method === 'notify' || method === 'send') {
      const payload = (args[0] && typeof args[0] === 'object' ? args[0] : { text: String(args[0] ?? '') }) as {
        text?: string;
        body?: string;
        title?: string;
        buttons?: Array<{ id: string; label: string }>;
      };
      const gw = this.gateway();
      if (gw?.hasPhoneClient('notifications')) {
        const res = await gw.notifyPhone(undefined, {
          characterRef: ref,
          title: payload.title ?? this.characterName(ref),
          body: payload.text ?? payload.body ?? '',
          ...(payload.buttons ? { actions: payload.buttons } : {}),
          // A tap on one of its buttons is a `message-button`, like a tap in Telegram.
          message: { threadId: null },
        });
        return { ok: true, id: res.id, via: 'phone' };
      }
      if (gw?.hasDesktopClient('ui')) {
        await gw.callDesktop('ui', 'notify', {
          args: [{ title: payload.title ?? this.characterName(ref), body: payload.text ?? payload.body ?? '' }],
          context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
        });
        return { ok: true, via: 'desktop' };
      }
      return { ok: false, reason: 'no-connected-client' };
    }
    if (method === 'channels') return [];
    throw new RpError('CAPABILITY_UNKNOWN', `Unknown messaging method "${method}"`);
  }
}

/** `sdk.location` on the server: the shared handler, calling the phone through the gateway. */
export function serverLocationHandler(gateway: () => ClientGateway | undefined): LocationHandler {
  return new LocationHandler({
    call: (device, ability, method, args, timeoutMs) => {
      const gw = gateway();
      if (!gw) return Promise.reject(new RpError('CAPABILITY_FAILED', 'Server gateway is not ready', { reason: 'device-offline', lastSeen: null }));
      return gw.callPhone(device === 'phone' ? undefined : device, ability, method, args, timeoutMs);
    },
  });
}

/** `sdk.calendar` on the server: the user's sources (read on the server) and the characters' own calendars. */
export function serverCalendarHandler(opts: {
  gateway: () => ClientGateway | undefined;
  settings: () => Promise<AppSettings>;
  ownCalendars: OwnCalendarStore;
  characterName: (ref: string) => string;
  feedUrl: (token: string) => string;
  logger: Pick<Console, 'warn' | 'debug'>;
}): CalendarHandler {
  return new CalendarHandler({
    sources: async () => (await opts.settings()).senses.calendarSources,
    logger: opts.logger,
    own: {
      store: opts.ownCalendars,
      characterName: (context) => opts.characterName(`${context.packId}/${context.characterId}`),
      feedUrl: opts.feedUrl,
      device: (device) => {
        const found = opts.gateway()?.phoneDevice(device);
        if (!found) throw new RpError('CAPABILITY_FAILED', 'No phone is paired with the server', { reason: 'no-device' });
        return { name: found.name, online: found.online };
      },
    },
  });
}

export function buildServerHostHandlers(opts: {
  gateway: () => ClientGateway | undefined;
  presence: ServerPresenceProvider;
  secrets: ServerSecretStore;
  files: ServerFilesStore;
  todo: TodoStore;
  calendar: CalendarHandler;
  settings: () => Promise<AppSettings>;
  packRoot: (packId: string) => string | undefined;
  characterName: (ref: string) => string;
  allowNotify: (ref: string) => boolean;
  describeImage: (sessionId: string, pngBase64: string, question?: string) => Promise<string>;
  trayMenus?: ServerTrayMenus;
  cards?: RemoteDesktopHandlerOptions['cards'];
  threadOf?: RemoteDesktopHandlerOptions['threadOf'];
  look: (
    sessionId: string,
    images: Array<{ data: string; mime: string; label?: string }>,
    request: { question?: string },
    subject: { kind: 'asset'; label: string },
  ) => Promise<unknown>;
}): CapabilityHandler[] {
  const handlers: CapabilityHandler[] = [
    new ServerPresenceHandler(opts.presence),
    new ServerSecretsHandler(opts.secrets, opts.gateway),
    new ServerFilesHandler(opts.files, opts.gateway),
    new ServerOAuthHandler(opts.secrets),
    new ServerWebHandler(opts.settings),
    new TodoHandler(opts.todo),
    opts.calendar,
    serverLocationHandler(opts.gateway),
    new ServerMessagingHandler(opts.gateway, opts.characterName),
    new ServerScreenHandler(opts.gateway, opts.describeImage),
    new ServerVisionHandler(opts.packRoot, opts.files, opts.look),
  ];

  for (const moduleId of DESKTOP_PROXY_MODULES) {
    handlers.push(
      new RemoteDesktopHandler({
        moduleId,
        gateway: opts.gateway,
        packRoot: opts.packRoot,
        allowNotify: opts.allowNotify,
        ...(opts.trayMenus ? { trayMenus: opts.trayMenus } : {}),
        ...(opts.cards ? { cards: opts.cards } : {}),
        ...(opts.threadOf ? { threadOf: opts.threadOf } : {}),
      }),
    );
  }

  for (const moduleId of PHONE_PROXY_MODULES) {
    handlers.push(new RemotePhoneHandler(moduleId, opts.gateway));
  }

  return handlers;
}

export function refParts(ref: string): { packId: string; characterId: string } {
  return parseCharacterRef(ref);
}
