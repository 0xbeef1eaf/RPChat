/**
 * Server-side capability handlers and remote capability proxies.
 *
 * - Server-local capabilities: `presence`, `secrets`, `web`, `todo`, `calendar`, `oauth`,
 *   `messaging`, `vision` (uses server LLM), and `screen.look` (captures on desktop, describes on server).
 * - Desktop-proxied capabilities: `display`, `media`, `ui`, `wallpaper`, `browser`, `input`,
 *   `avatar`, `widgets`, `voice`, `desktop`, `files`, `webcam`, `crypto`, `system` — dispatched
 *   over Noise IK `call` / `result` frames to a connected desktop client.
 * - Phone-proxied capabilities: `phone`, `toys`, `location`, `lock` (plus `ui.notify` and
 *   `wallpaper` when targeting `{ device: 'phone' }`).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SensesProvider } from '@rp/core';
import { mimeFor, resolveAssetPath } from '@rp/pack';
import type {
  ActionContext,
  AppSettings,
  CapabilityHandler,
  CharacterCalendarEvent,
  HostEvent,
  HostEventName,
  Json,
  PresenceSnapshot,
  TodoItem,
  TodoList,
  TodoUserAction,
} from '@rp/shared';
import { RpError, parseCharacterRef } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import type { ServerSecretStore } from './secrets.js';
import { readJsonFile, writeJsonFile } from './store.js';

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
  'files',
  'webcam',
  'crypto',
  'system',
] as const;

/** Modules executed on a connected phone companion client. */
export const PHONE_PROXY_MODULES = ['phone', 'toys', 'location', 'lock'] as const;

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
}

export class RemoteDesktopHandler implements CapabilityHandler {
  readonly moduleId: string;

  constructor(private readonly opts: RemoteDesktopHandlerOptions) {
    this.moduleId = opts.moduleId;
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const gw = this.opts.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');

    // Route phone-targeted `ui.notify` directly to a connected phone client.
    if (this.moduleId === 'ui' && method === 'notify') {
      const first = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
      const ref = `${context.packId}/${context.characterId}`;
      if (this.opts.allowNotify && !this.opts.allowNotify(ref)) {
        return { id: 'hushed', hushed: true };
      }
      if (typeof first.device === 'string' && first.device.length > 0 && first.device !== 'desktop') {
        const title = typeof first.title === 'string' ? first.title : context.characterId;
        const body = typeof first.body === 'string' ? first.body : '';
        const actions = Array.isArray(first.actions)
          ? (first.actions as Array<{ id: string; label: string }>).filter((a) => a && typeof a.id === 'string' && typeof a.label === 'string')
          : undefined;
        return (await gw.notifyPhone(first.device === 'phone' ? undefined : first.device, {
          characterRef: ref,
          title,
          body,
          ...(actions ? { actions } : {}),
        })) as unknown as Json;
      }
    }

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
    const assetPath = typeof target === 'string' ? target : (target as { path?: string } | null)?.path;
    if (!assetPath) throw new RpError('INVALID_ARGUMENT', 'vision.look requires an asset path');
    const root = this.packRoot(context.packId);
    if (!root) throw new RpError('NOT_FOUND', `Pack "${context.packId}" not loaded`);
    const file = resolveAssetPath(root, assetPath);
    const bytes = await fs.promises.readFile(file);
    const mime = mimeFor(assetPath);
    const res = await this.look(
      context.sessionId,
      [{ data: bytes.toString('base64'), mime, label: assetPath }],
      question ? { question } : {},
      { kind: 'asset', label: assetPath },
    );
    return res as Json;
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

// ---- Server Todo Store & Handler --------------------------------------------

export class ServerTodoStore {
  private readonly listeners = new Set<(characterRef: string) => void>();

  constructor(
    private readonly dir: string,
    private readonly emitHostEvent: (event: HostEvent) => void,
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private fileFor(ref: string): string {
    return path.join(this.dir, `${encodeURIComponent(ref)}.json`);
  }

  async list(characterRef: string): Promise<TodoList> {
    const items = readJsonFile<TodoItem[]>(this.fileFor(characterRef)) ?? [];
    return { characterRef, items };
  }

  async add(characterRef: string, input: Partial<TodoItem> & { title: string }): Promise<TodoItem> {
    const cur = (await this.list(characterRef)).items;
    const now = new Date().toISOString();
    const item: TodoItem = {
      id: input.id ?? randomUUID(),
      title: input.title,
      ...(input.notes ? { notes: input.notes } : {}),
      ...(input.due ? { due: input.due } : {}),
      ...(input.steps ? { steps: input.steps } : {}),
      proof: input.proof ?? 'none',
      locked: Boolean(input.locked),
      ...(input.discreetTitle ? { discreetTitle: input.discreetTitle } : {}),
      ...(input.snooze ? { snooze: input.snooze } : {}),
      status: 'open',
      createdAt: now,
      updatedAt: now,
      snoozedTimes: 0,
    };
    cur.push(item);
    writeJsonFile(this.fileFor(characterRef), cur);
    this.notify(characterRef);
    return item;
  }

  async act(characterRef: string, id: string, action: TodoUserAction, meta: { by: 'desktop' | 'phone' }): Promise<TodoItem> {
    const cur = (await this.list(characterRef)).items;
    const item = cur.find((x) => x.id === id);
    if (!item) throw new RpError('NOT_FOUND', `To-do item "${id}" not found`);
    const now = new Date().toISOString();
    if (action === 'done') {
      item.status = 'done';
      item.closedAt = now;
      item.closedBy = meta.by;
    } else if (action === 'decline') {
      item.status = 'declined';
      item.closedAt = now;
      item.closedBy = meta.by;
    } else if (action === 'open') {
      item.status = 'open';
      delete item.closedAt;
      delete item.closedBy;
    } else if (action === 'snooze') {
      const minutes = item.snooze?.minutes ?? 15;
      item.snoozedTimes += 1;
      item.snoozedUntil = new Date(Date.now() + minutes * 60_000).toISOString();
    }
    item.updatedAt = now;
    writeJsonFile(this.fileFor(characterRef), cur);
    const eventName =
      action === 'done' ? 'todo-done' : action === 'decline' ? 'todo-declined' : action === 'snooze' ? 'todo-snoozed' : 'todo-opened';
    this.emitHostEvent({ name: eventName, data: { characterRef, id, by: meta.by }, at: now });
    this.notify(characterRef);
    return item;
  }

  async userRemove(characterRef: string, id: string): Promise<boolean> {
    const cur = (await this.list(characterRef)).items;
    const item = cur.find((x) => x.id === id);
    if (!item) return false;
    if (item.locked) throw new RpError('PERMISSION_DENIED', 'This to-do item is locked by the character');
    writeJsonFile(this.fileFor(characterRef), cur.filter((x) => x.id !== id));
    this.notify(characterRef);
    return true;
  }

  async remove(characterRef: string, id: string): Promise<boolean> {
    const cur = (await this.list(characterRef)).items;
    const next = cur.filter((x) => x.id !== id);
    if (next.length === cur.length) return false;
    writeJsonFile(this.fileFor(characterRef), next);
    this.notify(characterRef);
    return true;
  }

  async clearOwner(characterRef: string): Promise<void> {
    try {
      fs.rmSync(this.fileFor(characterRef), { force: true });
    } catch {
      /* ignore */
    }
    this.notify(characterRef);
  }

  async clearPack(packId: string): Promise<void> {
    const prefix = encodeURIComponent(`${packId}/`);
    for (const file of fs.readdirSync(this.dir)) {
      if (file.startsWith(prefix)) {
        try {
          fs.rmSync(path.join(this.dir, file), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  onChange(listener: (characterRef: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(ref: string): void {
    for (const fn of [...this.listeners]) fn(ref);
  }
}

export class ServerTodoHandler implements CapabilityHandler {
  readonly moduleId = 'todo';
  constructor(private readonly store: ServerTodoStore) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'list':
        return (await this.store.list(ref)).items as unknown as Json;
      case 'add': {
        const input = (args[0] && typeof args[0] === 'object' ? args[0] : { title: String(args[0] ?? '') }) as unknown as Partial<TodoItem> & { title: string };
        return (await this.store.add(ref, input)) as unknown as Json;
      }
      case 'remove':
        return await this.store.remove(ref, String(args[0] ?? ''));
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown todo method "${method}"`);
    }
  }
}

// ---- Server Calendar Store & Handler ----------------------------------------

export class ServerCalendarStore {
  private readonly listeners = new Set<(characterRef: string) => void>();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private fileFor(ref: string): string {
    return path.join(this.dir, `${encodeURIComponent(ref)}.json`);
  }

  async list(characterRef: string): Promise<CharacterCalendarEvent[]> {
    return readJsonFile<CharacterCalendarEvent[]>(this.fileFor(characterRef)) ?? [];
  }

  async create(characterRef: string, input: Omit<CharacterCalendarEvent, 'id'> & { id?: string }): Promise<CharacterCalendarEvent> {
    const cur = await this.list(characterRef);
    const ev: CharacterCalendarEvent = {
      id: input.id ?? randomUUID(),
      title: input.title,
      start: input.start,
      ...(input.end ? { end: input.end } : {}),
      allDay: Boolean(input.allDay),
      ...(input.description ? { description: input.description } : {}),
      ...(input.discreetTitle ? { discreetTitle: input.discreetTitle } : {}),
      ...(input.answers ? { answers: input.answers } : {}),
    };
    cur.push(ev);
    writeJsonFile(this.fileFor(characterRef), cur);
    this.notify(characterRef);
    return ev;
  }

  async update(characterRef: string, id: string, patch: Partial<Omit<CharacterCalendarEvent, 'id'>>): Promise<CharacterCalendarEvent> {
    const cur = await this.list(characterRef);
    const ev = cur.find((x) => x.id === id);
    if (!ev) throw new RpError('NOT_FOUND', `Calendar event "${id}" not found`);
    Object.assign(ev, patch);
    writeJsonFile(this.fileFor(characterRef), cur);
    this.notify(characterRef);
    return ev;
  }

  async remove(characterRef: string, id: string): Promise<CharacterCalendarEvent | undefined> {
    const cur = await this.list(characterRef);
    const ev = cur.find((x) => x.id === id);
    if (!ev) return undefined;
    writeJsonFile(this.fileFor(characterRef), cur.filter((x) => x.id !== id));
    this.notify(characterRef);
    return ev;
  }

  async clearOwner(characterRef: string): Promise<void> {
    try {
      fs.rmSync(this.fileFor(characterRef), { force: true });
    } catch {
      /* ignore */
    }
    this.notify(characterRef);
  }

  async clearPack(packId: string): Promise<void> {
    const prefix = encodeURIComponent(`${packId}/`);
    for (const file of fs.readdirSync(this.dir)) {
      if (file.startsWith(prefix)) {
        try {
          fs.rmSync(path.join(this.dir, file), { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  onChange(listener: (characterRef: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(ref: string): void {
    for (const fn of [...this.listeners]) fn(ref);
  }
}

export class ServerCalendarHandler implements CapabilityHandler {
  readonly moduleId = 'calendar';
  constructor(private readonly store: ServerCalendarStore) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'list':
      case 'events':
      case 'upcoming':
        return (await this.store.list(ref)) as unknown as Json;
      case 'create': {
        const input = (args[0] ?? {}) as unknown as Omit<CharacterCalendarEvent, 'id'>;
        return (await this.store.create(ref, input)) as unknown as Json;
      }
      case 'update': {
        const id = String(args[0] ?? '');
        const patch = (args[1] ?? {}) as unknown as Partial<Omit<CharacterCalendarEvent, 'id'>>;
        return (await this.store.update(ref, id, patch)) as unknown as Json;
      }
      case 'delete':
      case 'remove':
        return Boolean(await this.store.remove(ref, String(args[0] ?? '')));
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown calendar method "${method}"`);
    }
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

export function buildServerHostHandlers(opts: {
  gateway: () => ClientGateway | undefined;
  presence: ServerPresenceProvider;
  secrets: ServerSecretStore;
  todo: ServerTodoStore;
  calendars: ServerCalendarStore;
  settings: () => Promise<AppSettings>;
  packRoot: (packId: string) => string | undefined;
  characterName: (ref: string) => string;
  allowNotify: (ref: string) => boolean;
  describeImage: (sessionId: string, pngBase64: string, question?: string) => Promise<string>;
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
    new ServerOAuthHandler(opts.secrets),
    new ServerWebHandler(opts.settings),
    new ServerTodoHandler(opts.todo),
    new ServerCalendarHandler(opts.calendars),
    new ServerMessagingHandler(opts.gateway, opts.characterName),
    new ServerScreenHandler(opts.gateway, opts.describeImage),
    new ServerVisionHandler(opts.packRoot, opts.look),
  ];

  for (const moduleId of DESKTOP_PROXY_MODULES) {
    handlers.push(
      new RemoteDesktopHandler({
        moduleId,
        gateway: opts.gateway,
        packRoot: opts.packRoot,
        allowNotify: opts.allowNotify,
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
