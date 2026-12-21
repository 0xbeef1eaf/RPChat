/**
 * Server-side capability handlers and remote capability proxies.
 *
 * - Server-local capabilities: `presence`, `secrets`, `files`, `web`, `todo`, `calendar`, `oauth`,
 *   `messaging`, `vision` (uses server LLM), and `screen.look` (captures on desktop, describes on server).
 * - Desktop-proxied capabilities: `display`, `media`, `ui`, `wallpaper`, `browser`, `input`,
 *   `avatar`, `widgets`, `desktop`, `webcam`, `crypto`, `system` — dispatched
 *   over encrypted WebSocket `call` / `result` frames to a connected desktop client. A webcam
 *   clip's `transcribe`/`expect` is done here, with the server's speech engine.
 * - `voice` is the server's alone (`voice.ts`): speech is made and transcribed here, and the
 *   desktop has no voice capability.
 * - Phone capabilities: `location` (the shared handler, fence ids kept per character), and
 *   `phone`, `toys`, `lock` forwarded as they are (plus `wallpaper` when targeting
 *   `{ device: 'phone' }`, and `media.control` / `media.openUri` on a phone's `media-control`). `ui.notify` runs here: the phone (named, or when no desktop is
 *   connected) or the desktop shows it, and one with buttons is kept in the chat as a card.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CaptureOptions, LookOptions, NotificationCard, OwnCalendarStore, SensesProvider, TodoStore, VisionRequest } from '@rp/core';
import { CONTROL_SETTLE_MS, CalendarHandler, LocationHandler, LockHandler, PhoneHandler, TodoHandler, checkMediaUri, cleanNowPlaying, parseControlRequest, parseLookOptions, phoneDevice, readImageMeta } from '@rp/core';
import { mimeFor, normalizeRelativePath, resolveAssetPath } from '@rp/pack';
import type {
  ActionContext,
  AppSettings,
  CapabilityHandler,
  HostEvent,
  HostEventName,
  Json,
} from '@rp/shared';
import { RpError, clampVisionMaxImagePx, parseCharacterRef } from '@rp/shared';
import { CameraHandler, type CameraService } from './camera.js';
import { matchTranscript } from './transcript-match.js';
import { assetFile, closeAllPhoneMedia, closePhoneMedia, deviceOption, withoutDevice, phoneAudio, phoneFlood, phoneOverlay, phonePip, type AssetFiles } from './routing.js';
import { isPhoneExtraMethod, phoneExtra } from './phone-extras.js';
import type { ClientGateway } from './gateway.js';
import type { ServerPresenceProvider } from './presence.js';
import type { SpeechService } from './speech.js';
import { ServerVoiceHandler, type ServerVoiceDeps } from './voice.js';
import type { VoiceAskService } from './voice-ask.js';
import type { VoiceCallService } from './voice-call.js';
import { ServerWidgetsHandler, type PhoneWidgets } from './phone-widgets.js';
import { ServerImagesHandler, type ImageGenService } from './images.js';
import type { VideoJoinService } from './video-join.js';
import type { ImageDownscaler } from './vision-image.js';
import { ServerVideosHandler, type VideoGenService } from './videos.js';
import { ServerMessagingHandler, type ServerMessagingDeps } from './messaging.js';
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
  'desktop',
  'webcam',
  'crypto',
  'system',
] as const;

/**
 * Modules forwarded as they are to a connected phone. `location`, `phone` and `lock` have their
 * own handlers: their SDK arguments are not what the phone ability reads.
 */
export const PHONE_PROXY_MODULES = ['toys'] as const;

// ---- Presence ---------------------------------------------------------------

export { DESKTOP_PRESENCE_STALE_MS, ServerPresenceProvider } from './presence.js';

function refOf(context: ActionContext): string {
  return `${context.packId}/${context.characterId}`;
}

/** `sdk.presence`: every method the SDK declares, from the provider's per-device view. */
export class ServerPresenceHandler implements CapabilityHandler {
  readonly moduleId = 'presence';
  constructor(private readonly provider: ServerPresenceProvider) {}

  async invoke(method: string, args: Json[] = [], context?: ActionContext): Promise<Json> {
    const ctx = context ? { characterRef: refOf(context), sessionId: context.sessionId } : {};
    switch (method) {
      case 'status':
        return this.provider.status(ctx) as unknown as Json;
      // The older merged snapshot (settings page, older callers).
      case 'snapshot':
      case 'now':
      case 'get':
        return (await this.provider.snapshot(context?.sessionId)) as unknown as Json;
      case 'where': {
        const ability = args[0];
        if (typeof ability !== 'string' || ability.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'sdk.presence.where expects an ability name');
        return this.provider.where(ability.trim(), ctx) as unknown as Json;
      }
      case 'idleMs':
        return this.provider.status(ctx).user.idleMs;
      case 'appIdleMs': {
        // Since the user was last with rpchat anywhere: the chat open on a phone, or the app on a desktop.
        const st = this.provider.status(ctx);
        if (st.user.chatOpenOn) return 0;
        const known = st.devices.map((d) => d.desktop?.appIdleMs).filter((v): v is number => typeof v === 'number');
        return known.length > 0 ? Math.min(...known) : st.user.idleMs;
      }
      case 'activeWindow': {
        const st = this.provider.status(ctx);
        const desktops = st.devices.filter((d) => d.kind === 'desktop' && d.online);
        const on = desktops.find((d) => d.id === st.user.activeOn) ?? desktops.find((d) => d.active) ?? desktops[0];
        return (on?.desktop?.activeWindow ?? null) as unknown as Json;
      }
      case 'nowPlaying': {
        const opts = args[0];
        if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
          throw new RpError('INVALID_ARGUMENT', 'sdk.presence.nowPlaying expects { device? }');
        }
        const device = opts && typeof opts === 'object' ? (opts as { device?: unknown }).device : undefined;
        if (device !== undefined && device !== null && (typeof device !== 'string' || device.trim().length === 0)) {
          throw new RpError('INVALID_ARGUMENT', 'device must be a non-empty string');
        }
        const st = this.provider.status(ctx);
        const playingOn = (d: (typeof st.devices)[number]) => (d.kind === 'desktop' ? d.desktop?.nowPlaying : d.phone?.nowPlaying) ?? null;
        const online = st.devices.filter((d) => d.online);
        let pool = online;
        if (device === 'desktop' || device === 'phone') pool = online.filter((d) => d.kind === device);
        else if (typeof device === 'string' && device !== 'auto') pool = online.filter((d) => d.id === device || d.name === device);
        // The device the user is on first, then any that plays something.
        const ranked = [...pool].sort((a, b) => Number(b.id === st.user.activeOn) - Number(a.id === st.user.activeOn));
        const hit = ranked.map(playingOn).find((np) => np && np.status !== 'stopped') ?? ranked.map(playingOn).find((np) => np !== null);
        return (hit ?? null) as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.presence.${method}`);
    }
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
  /** Picks the device for `device: 'auto'` (or an explicit one). Without it every call goes to a desktop. */
  presence?: ServerPresenceProvider;
  /** The character home folder, for `AssetRef`s from `sdk.files` shown on a phone. */
  homeDir?: (characterRef: string) => string;
  /**
   * The server's speech to text, for `sdk.webcam.takeVideo({ transcribe, expect })`: the desktop
   * records the clip, the server transcribes it. Absent: no speech engine, so `transcribeError`.
   */
  transcribe?: (file: string) => Promise<string>;
}

/** The status ability a desktop-module call needs, for routing and guards. */
function abilityFor(moduleId: string, method: string): string {
  if (moduleId === 'media') {
    if (method === 'showImage') return 'image';
    if (method === 'overlay') return 'overlay';
    if (method === 'playVideo') return 'video';
    if (method === 'playAudio' || method === 'playPlaylist') return 'audio';
    if (method === 'control' || method === 'openUri') return 'media-control';
  }
  if (moduleId === 'webcam') return method === 'motion' ? 'motion' : 'camera-silent';
  if (moduleId === 'ui' && method === 'notify') return 'notify';
  return moduleId;
}

/** Calls that may run on a phone too; everything else needs a desktop. */
const PHONE_CAPABLE = new Set(['ui.notify', 'media.showImage', 'media.overlay', 'media.playVideo', 'media.playAudio', 'media.control', 'media.openUri', 'wallpaper.set', 'wallpaper.restore']);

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

  /**
   * The device for this call: `device` from the arguments, or 'auto' (the device the user is on,
   * else the best one that can). Calls only a desktop can run are pinned to desktops. Undefined
   * without a presence provider (tests, older wiring): the first connected desktop then.
   */
  private route(method: string, args: Json[], context: ActionContext): { id: string; kind: 'desktop' | 'phone' } | undefined {
    const presence = this.opts.presence;
    if (!presence) return undefined;
    const ability = abilityFor(this.moduleId, method);
    const wanted = deviceOption(args);
    const device = PHONE_CAPABLE.has(`${this.moduleId}.${method}`) ? wanted : wanted && wanted !== 'auto' && wanted !== 'phone' ? wanted : 'desktop';
    const ctx = { characterRef: `${context.packId}/${context.characterId}`, sessionId: context.sessionId };
    const picked = presence.pick(ability, device, ctx);
    // "auto" for the player: where the user is, unless something plays elsewhere and nothing there.
    if (this.moduleId === 'media' && method === 'control' && (device === undefined || device === 'auto')) {
      const playing = (d: { desktop?: { nowPlaying?: { status?: string } | null }; phone?: { nowPlaying?: { status?: string } | null } }) =>
        (d.desktop?.nowPlaying ?? d.phone?.nowPlaying)?.status === 'playing';
      if (!playing(picked)) {
        const other = presence.status(ctx).devices.find((d) => d.id !== picked.id && d.can.includes(ability) && playing(d));
        if (other) return { id: other.id, kind: other.kind };
      }
    }
    return { id: picked.id, kind: picked.kind };
  }

  private files(): AssetFiles {
    return {
      packRoot: (packId) => this.opts.packRoot?.(packId),
      homeDir: (ref) => {
        if (!this.opts.homeDir) throw new RpError('CAPABILITY_FAILED', 'home files are not available here');
        return this.opts.homeDir(ref);
      },
    };
  }

  private async onDesktop(gw: ClientGateway, deviceId: string | undefined, method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const body = { args, context: wireContext(context) };
    const result = deviceId ? await gw.call(deviceId, this.moduleId, method, body) : await gw.callDesktop(this.moduleId, method, body);
    return result === undefined ? undefined : (result as Json);
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const gw = this.opts.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');

    if (this.moduleId === 'ui' && method === 'notify') return this.notify(gw, args, context);

    // A media handle that lives on a phone closes there.
    if (this.moduleId === 'media' && method === 'close' && (await closePhoneMedia(gw, args[0]))) return;
    // closeAll: the character's phone windows too, then the desktop as before.
    if (this.moduleId === 'media' && method === 'closeAll') {
      await closeAllPhoneMedia(gw, context);
      if (!gw.hasDesktopClient('media')) return;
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

    const target = this.route(method, args, context);
    if (target?.kind === 'phone') {
      if (this.moduleId === 'media' && (method === 'showImage' || method === 'overlay' || method === 'playVideo')) return phoneOverlay(gw, target.id, method, args, context, this.files());
      if (this.moduleId === 'media' && method === 'playAudio') return phoneAudio(gw, target.id, args, context, this.files());
      if (this.moduleId === 'wallpaper' && (method === 'set' || method === 'restore')) return this.phoneWallpaper(gw, target.id, method, args, context);
      if (this.moduleId === 'media' && method === 'control') return this.phoneMediaControl(gw, target.id, args, context);
      if (this.moduleId === 'media' && method === 'openUri') {
        await gw.call(target.id, 'media-control', 'open', { characterRef: `${context.packId}/${context.characterId}`, uri: checkMediaUri(args[0]) });
        return;
      }
      throw new RpError('CAPABILITY_FAILED', `sdk.${this.moduleId}.${method} cannot run on a phone`, { reason: 'no-device', ability: abilityFor(this.moduleId, method) } as never);
    }
    // Routed here by the server: the desktop must not route again. Other calls keep their device
    // (playPlaylist's "phone" is still the desktop's own business), but never 'auto'.
    const routed = PHONE_CAPABLE.has(`${this.moduleId}.${method}`) || deviceOption(args) === 'auto';
    const wire = routed ? withoutDevice(args) : args;
    if (this.moduleId === 'webcam' && method === 'takeVideo') return this.takeVideo(gw, target?.id, wire, context);
    return this.onDesktop(gw, target?.id, method, wire, context);
  }

  /**
   * `sdk.webcam.takeVideo(seconds, { transcribe?, expect? })`: the desktop records the clip (and
   * uploads it to the character home before answering); the server transcribes it with its own
   * speech engine and, with `expect`, checks the transcript against the phrase. Transcription never
   * fails the call: without a speech engine, or when it fails, the clip comes back with
   * `transcribeError` instead of `transcript`/`matched`.
   */
  private async takeVideo(gw: ClientGateway, deviceId: string | undefined, args: Json[], context: ActionContext): Promise<Json | void> {
    const opts = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? (args[1] as Record<string, Json>) : undefined;
    if (!opts) return this.onDesktop(gw, deviceId, 'takeVideo', args, context);
    if (opts.expect !== undefined && opts.expect !== null && typeof opts.expect !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.expect must be a string');
    const expect = typeof opts.expect === 'string' && opts.expect.trim().length > 0 ? opts.expect.trim() : undefined;
    const { transcribe: wanted, expect: _expect, ...rest } = opts;
    const forwarded: Json[] = [args[0] ?? null, rest, ...args.slice(2)];
    const result = await this.onDesktop(gw, deviceId, 'takeVideo', forwarded, context);
    if (wanted !== true && expect === undefined) return result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const clip = result as Record<string, Json>;
    const nested = clip.clip && typeof clip.clip === 'object' && !Array.isArray(clip.clip) ? (clip.clip as Record<string, Json>) : undefined;
    const ref = clip.source === 'home' && typeof clip.path === 'string' ? clip : nested?.source === 'home' && typeof nested.path === 'string' ? nested : undefined;
    return { ...clip, ...(await this.transcribeClip(ref, expect, context)) };
  }

  private async transcribeClip(ref: Record<string, Json> | undefined, expect: string | undefined, context: ActionContext): Promise<Record<string, Json>> {
    if (!this.opts.transcribe) return { transcribeError: "The server has no speech engine to transcribe with; build it with `pnpm build:speech` or set RP_SPEECH_BIN" };
    if (!ref) return { transcribeError: 'The clip did not reach the character home on the server, so it could not be transcribed' };
    let transcript: string;
    try {
      const { file } = assetFile(ref, context, this.files());
      transcript = (await this.opts.transcribe(file)).trim();
    } catch (err) {
      return { transcribeError: `Transcription failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (expect === undefined) return { transcript };
    const { matched, score } = matchTranscript(transcript, expect);
    return { transcript, matched, matchScore: score };
  }

  /**
   * `sdk.media.control` on a phone: its `media-control` ability drives the playing app's media
   * session; after a short settle the phone says what plays (a `NowPlaying`, or null).
   */
  private async phoneMediaControl(gw: ClientGateway, deviceId: string, args: Json[], context: ActionContext): Promise<Json> {
    const req = parseControlRequest(args[0]);
    const value = await gw.call(deviceId, 'media-control', 'control', {
      characterRef: `${context.packId}/${context.characterId}`,
      action: req.action,
      ...(req.value !== undefined ? { value: req.value } : {}),
      settleMs: CONTROL_SETTLE_MS,
    });
    const np = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)['nowPlaying'] : undefined;
    return cleanNowPlaying(np) as unknown as Json;
  }

  private async phoneWallpaper(gw: ClientGateway, deviceId: string, method: 'set' | 'restore', args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    if (method === 'restore') return (await gw.call(deviceId, 'wallpaper', 'restore', { characterRef: ref })) as Json;
    const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
    const { file, mime } = assetFile(args[0], context, this.files());
    const shared = gw.shareBlob(deviceId, async () => {
      const buf = await fs.promises.readFile(file).catch(() => undefined);
      return buf ? { data: new Uint8Array(buf), mime } : undefined;
    });
    return (await gw.call(deviceId, 'wallpaper', 'set', { blob: shared.blob, screen: typeof opts.screen === 'string' ? opts.screen : 'both', characterRef: ref })) as Json;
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

    const device = typeof opts['device'] === 'string' && opts['device'].trim() ? opts['device'].trim() : undefined;
    let target: { id?: string; kind: 'desktop' | 'phone' } | undefined;
    let noDevice: unknown;
    if (this.opts.presence) {
      try {
        const picked = this.opts.presence.pick('notify', device, { characterRef: ref, sessionId: context.sessionId });
        target = { id: picked.id, kind: picked.kind };
      } catch (err) {
        noDevice = err;
      }
    } else {
      // Older wiring: a named phone, else the desktop, else a phone.
      const named = device && device !== 'desktop' && device !== 'auto';
      if (named || (!gw.hasDesktopClient('ui') && gw.hasPhoneClient('notifications'))) target = { kind: 'phone', ...(named && device !== 'phone' ? { id: device } : {}) };
      else if (gw.hasDesktopClient('ui')) target = { kind: 'desktop' };
    }
    let result: Record<string, Json>;
    if (target?.kind === 'phone') {
      const shown = await gw.notifyPhone(target.id, { characterRef: ref, title: shownTitle, body, ...(actions ? { actions } : {}) });
      result = { notificationId: shown.id, actions: Boolean(actions), device: target.id ?? 'phone' };
    } else if (target?.kind === 'desktop') {
      const wireArgs: Json[] = withoutDevice(legacy ? args : [shownTitle, ...args.slice(1)]);
      const body2 = { args: wireArgs, context: wireContext(context) };
      const shown = (target.id ? await gw.call(target.id, 'ui', 'notify', body2) : await gw.callDesktop('ui', 'notify', body2)) as Record<string, Json> | undefined;
      result = { ...(shown && typeof shown === 'object' ? shown : { notificationId: fallbackId, actions: false }), ...(target.id ? { device: target.id } : {}) };
    } else if (actions) {
      // Nothing to show it on: the card in the conversation is the only way to answer.
      result = { notificationId: fallbackId, actions: false, shown: false };
    } else {
      if (noDevice) throw noDevice;
      throw new RpError('CAPABILITY_FAILED', 'No desktop or phone is connected to show the notification', { reason: 'no-device', ability: 'notify', devices: [] } as never);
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

// ---- sdk.phone ---------------------------------------------------------------

/**
 * `sdk.phone` on the server: the shared `PhoneHandler` (each method a phone ability: vibrate,
 * alarm, focus, health, overlay, capture, phone-notifications) over the gateway.
 */
/** The gateway, or CAPABILITY_FAILED while it is not up yet. */
function readyGateway(gateway: () => ClientGateway | undefined): ClientGateway {
  const g = gateway();
  if (!g) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');
  return g;
}

/** "phone" (a connected one, else the one seen last) or a device id or name, to an online phone id. */
function onlinePhoneId(gw: ClientGateway, device: string): string {
  const found = gw.phoneDevice(device);
  if (!found) throw new RpError('CAPABILITY_FAILED', device === 'phone' ? 'No phone is paired' : `Phone "${device}" is not paired`, { reason: 'no-device' });
  if (!found.online) throw new RpError('CAPABILITY_FAILED', `${found.name} is not connected`, { reason: 'device-offline', lastSeen: found.lastSeen });
  return found.id;
}

/**
 * `sdk.lock` on the server: the shared `LockHandler`, which turns the SDK's arguments
 * (`addTime(ms)`, `setHidden(true)`, `propose({ … })`, …) into what the phone's `lock` ability
 * reads, adds the calling character, links tasks to its to-do items and takes verification photos.
 */
export function serverLockHandler(gateway: () => ClientGateway | undefined, todo: TodoStore, camera: CameraService | undefined): LockHandler {
  return new LockHandler({
    call: (device, ability, method, args, timeoutMs) => {
      const gw = readyGateway(gateway);
      return gw.call(onlinePhoneId(gw, device), ability, method, args, timeoutMs);
    },
    addTodo: (ref, item) => todo.add(ref, item),
    removeTodo: (ref, id) => todo.remove(ref, id),
    ...(camera
      ? {
          capture: (device: string, characterRef: string, opts: CaptureOptions) => {
            const gw = readyGateway(gateway);
            return camera.phoneCapture(gw, onlinePhoneId(gw, device), characterRef, opts);
          },
        }
      : {}),
  });
}

export function serverPhoneHandler(
  gateway: () => ClientGateway | undefined,
  camera: CameraService,
  packRoot: (packId: string) => string | undefined,
  allowNotify: (ref: string) => boolean,
  homeDir?: (characterRef: string) => string,
): CapabilityHandler {
  const gw = (): ClientGateway => readyGateway(gateway);
  const phoneId = (device: string): string => onlinePhoneId(gw(), device);
  const files: AssetFiles = {
    packRoot,
    homeDir: (ref) => {
      if (!homeDir) throw new RpError('CAPABILITY_FAILED', 'home files are not available here');
      return homeDir(ref);
    },
  };
  const base = new PhoneHandler({
    call: (device, ability, method, args, timeoutMs) => gw().call(phoneId(device), ability, method, args, timeoutMs),
    shareAsset: (device, packId, asset) => {
      const id = phoneId(device);
      const root = packRoot(packId);
      if (!root) throw new RpError('NOT_FOUND', `pack ${packId} is not installed`);
      const file = resolveAssetPath(root, asset);
      const mime = mimeFor(asset);
      const shared = gw().shareBlob(id, async () => {
        const buf = await fs.promises.readFile(file).catch(() => undefined);
        return buf ? { data: new Uint8Array(buf), mime } : undefined;
      });
      return { blob: shared.blob, device: id };
    },
    allowNotify,
    capture: (device, characterRef, opts) => camera.phoneCapture(gw(), phoneId(device), characterRef, opts),
    widgetTap: (device, widgetId, characterRef, action) => gw().rememberWidgetTap(phoneId(device), widgetId, characterRef, action),
  });
  // flood and pip open windows like media.showImage/playVideo on the phone (pack or home files).
  return {
    moduleId: base.moduleId,
    async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
      if (isPhoneExtraMethod(method)) return phoneExtra(method, args, context, { gw, phoneId, files, allowNotify });
      if (method !== 'flood' && method !== 'pip') return base.invoke(method, args, context);
      const optsArg = method === 'flood' ? args[0] : args[1];
      const opts = optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? (optsArg as Record<string, Json>) : {};
      const device = phoneDevice(opts.device);
      // The quiet window after Stop, as for flash.
      if (!allowNotify(`${context.packId}/${context.characterId}`)) return method === 'flood' ? { items: [], hushed: true } : { id: '', kind: 'video', asset: '', state: 'closed', hushed: true };
      const id = phoneId(device);
      return method === 'flood' ? phoneFlood(gw(), id, args, context, files) : phonePip(gw(), id, args, context, files);
    },
  };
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

export interface ServerVisionDeps {
  packRoot: (packId: string) => string | undefined;
  files: ServerFilesStore;
  /** Core's `LlmHandler.look`, with the request (question and `answer` spec) as the pack gave it. */
  look: ServerLook;
  /** For `vision.maxImagePx`, the longest side a picture is sent at unless the call sets `maxSize`. */
  settings: () => Promise<AppSettings>;
  /** Shrinks a picture to fit `maxPx`; `undefined` sends the original. Absent: pictures go at full size. */
  downscale?: ImageDownscaler;
}

export type ServerLook = (
  sessionId: string,
  images: Array<{ data: string; mime: string; label?: string }>,
  request: VisionRequest,
  subject: { kind: 'asset'; label: string },
) => Promise<unknown>;

/**
 * `sdk.vision` on the server.
 *
 * `look(asset, opts)`: `opts` is the SDK's options object, parsed exactly as the desktop parses it
 * (`parseLookOptions` in @rp/core: `question`, `answer`, `maxSize`, …). A bare string is still taken
 * as the question, for older callers. Pictures go through `downscale`, which turns them upright.
 *
 * `meta(asset)`: size as displayed, capture time, GPS and camera from the file's own bytes
 * (`readImageMeta` in @rp/core, as on the desktop). No model, nothing leaves the server.
 */
export class ServerVisionHandler implements CapabilityHandler {
  readonly moduleId = 'vision';

  constructor(private readonly deps: ServerVisionDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    if (method === 'meta') {
      const { bytes } = await this.load(args[0], context, 'meta');
      return readImageMeta(bytes) as unknown as Json;
    }
    if (method !== 'look') throw new RpError('CAPABILITY_UNKNOWN', `Unknown vision method "${method}"`);
    const opts: LookOptions = typeof args[1] === 'string' ? lookOptionsForQuestion(args[1]) : parseLookOptions(args[1]);
    const loaded = await this.load(args[0], context, 'look');
    let bytes = loaded.bytes;
    const label = loaded.label;

    let mime = mimeFor(label);
    if (this.deps.downscale && mime.startsWith('image/')) {
      const maxPx = opts.maxSize ?? clampVisionMaxImagePx((await this.deps.settings()).vision?.maxImagePx);
      const small = await this.deps.downscale(bytes, maxPx);
      if (small) {
        bytes = small.data;
        mime = small.mime;
      }
    }
    const res = await this.deps.look(context.sessionId, [{ data: bytes.toString('base64'), mime, label }], opts.request, { kind: 'asset', label });
    return res as Json;
  }

  /** The bytes behind an AssetRef or path: `home:` (or an AssetRef from home) reads the character home; otherwise the pack, then home. */
  private async load(target: Json | undefined, context: ActionContext, method: string): Promise<{ bytes: Buffer; label: string }> {
    const rawPath = typeof target === 'string' ? target : (target as { path?: string } | null)?.path;
    const source = typeof target === 'object' && target !== null ? (target as { source?: string }).source : undefined;
    if (!rawPath) throw new RpError('INVALID_ARGUMENT', `vision.${method} requires an asset path`);

    const ref = `${context.packId}/${context.characterId}`;
    let bytes: Buffer;
    let label = rawPath;

    if (source === 'home' || rawPath.startsWith('home:')) {
      const rel = rawPath.startsWith('home:') ? rawPath.slice('home:'.length) : rawPath;
      const homeBytes = await this.deps.files.readBinary(ref, rel);
      if (!homeBytes) throw new RpError('NOT_FOUND', `"${rel}" is not a file in your home folder (sdk.files.list shows what is there)`);
      bytes = Buffer.from(homeBytes);
      label = rel;
    } else {
      const root = this.deps.packRoot(context.packId);
      let loaded: Buffer | undefined;
      if (root) {
        try {
          loaded = await fs.promises.readFile(resolveAssetPath(root, rawPath));
        } catch {
          loaded = undefined;
        }
      }
      if (!loaded) {
        const homeBytes = await this.deps.files.readBinary(ref, rawPath);
        if (homeBytes) loaded = Buffer.from(homeBytes);
      }
      if (!loaded) {
        throw new RpError('NOT_FOUND', `"${rawPath}" is neither a pack asset nor a file in your home folder (sdk.files.list shows what is there)`);
      }
      bytes = loaded;
    }
    return { bytes, label };
  }
}

/** `look(asset, "question")`, the older string form: the same checks as `opts.question`. */
function lookOptionsForQuestion(question: string): LookOptions {
  return parseLookOptions({ question });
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

  /** The file at `relPath` in `ref`'s home, path-checked; undefined when it is not a regular file. */
  async homeFile(ref: string, relPath: string): Promise<{ file: string; size: number } | undefined> {
    try {
      const { absolute } = resolveServerHomePath(this.homeDir(ref), relPath);
      const stat = await fs.promises.stat(absolute);
      return stat.isFile() ? { file: absolute, size: stat.size } : undefined;
    } catch {
      return undefined;
    }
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

/**
 * Whether a host is on the user's web allowlist. `*` is any host and `*.example.com` any subdomain, as on the
 * desktop; a bare `example.com` also covers its subdomains here, as it always has.
 */
export function webHostAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return allowlist.some((entry) => {
    const pat = entry.trim().toLowerCase().replace(/\.$/, '');
    if (!pat) return false;
    if (pat === '*') return true;
    const base = pat.startsWith('*.') ? pat.slice(2) : pat;
    if (host.endsWith(`.${base}`)) return true;
    return !pat.startsWith('*.') && host === base;
  });
}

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
      if (cfg.allowlist.length > 0 && !webHostAllowed(host, cfg.allowlist)) {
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
  /** `sdk.camera` and the phone path of `sdk.phone.capture`. Absent: neither is registered. */
  camera?: CameraService;
  /** The server's speech engine and how to find a character's voice. Absent (tests, RP_SPEECH=0): `sdk.voice` and webcam transcription fail, saying so. */
  speech?: { service: SpeechService; character: ServerVoiceDeps['character']; complete?: ServerVoiceDeps['complete']; logger?: ServerVoiceDeps['logger'] };
  /** `sdk.voice.ask` / `pending` / `cancel`. Absent: they fail with CAPABILITY_FAILED. */
  voiceAsk?: VoiceAskService;
  /** `sdk.voice.call` / `endCall`. Absent: `call` fails with CAPABILITY_FAILED. */
  voiceCall?: VoiceCallService;
  /** `sdk.images`: pictures drawn by the ComfyUI in Settings → Images. Absent: not registered. */
  images?: ImageGenService;
  /** `sdk.videos`: clips made by the same ComfyUI from the character's video workflow. Absent: not registered. */
  videos?: VideoGenService;
  /** `sdk.videos.join` (ffmpeg on the server). */
  videoJoin?: VideoJoinService;
  /** Keeps a message sent to the phone with files in the character's chat (`sdk.messaging` attach). */
  recordMessage?: ServerMessagingDeps['record'];
  /** Pack widgets on the phone's home screen (`sdk.widgets.show({ phone })`). Absent: `phone` reaches the desktop, which ignores it. */
  phoneWidgets?: PhoneWidgets;
  /** A pack asset's path from the pack root (see `ServerWidgetsDeps.packAssetPath`). */
  packAssetPath?: (packId: string, asset: string) => string | undefined;
  /** A remote media item's local file as a home file of the character (widget pages). */
  remoteToHome?: (assetPath: string, context: ActionContext) => Promise<string>;
  trayMenus?: ServerTrayMenus;
  cards?: RemoteDesktopHandlerOptions['cards'];
  threadOf?: RemoteDesktopHandlerOptions['threadOf'];
  look: ServerLook;
  /** Shrinks pictures for `sdk.vision.look` (ffmpeg on the server). Absent: they are sent at full size. */
  downscale?: ImageDownscaler;
}): CapabilityHandler[] {
  const handlers: CapabilityHandler[] = [
    new ServerPresenceHandler(opts.presence),
    new ServerSecretsHandler(opts.secrets, opts.gateway),
    new ServerFilesHandler(opts.files, opts.gateway),
    new ServerOAuthHandler(opts.secrets),
    new ServerWebHandler(opts.settings),
    new TodoHandler(opts.todo),
    serverLockHandler(opts.gateway, opts.todo, opts.camera),
    opts.calendar,
    serverLocationHandler(opts.gateway),
    ...(opts.camera ? [new CameraHandler(opts.camera), serverPhoneHandler(opts.gateway, opts.camera, opts.packRoot, opts.allowNotify, (ref) => opts.files.homeDir(ref))] : []),
    new ServerMessagingHandler({
      gateway: opts.gateway,
      characterName: opts.characterName,
      files: { packRoot: opts.packRoot, homeDir: (ref) => opts.files.homeDir(ref) },
      ...(opts.recordMessage ? { record: opts.recordMessage } : {}),
    }),
    new ServerScreenHandler(opts.gateway, opts.describeImage),
    new ServerVisionHandler({ packRoot: opts.packRoot, files: opts.files, look: opts.look, settings: opts.settings, ...(opts.downscale ? { downscale: opts.downscale } : {}) }),
    ...(opts.images ? [new ServerImagesHandler(opts.images, { packRoot: opts.packRoot, homeDir: (ref) => opts.files.homeDir(ref) })] : []),
    ...(opts.videos ? [new ServerVideosHandler(opts.videos, { packRoot: opts.packRoot, homeDir: (ref) => opts.files.homeDir(ref) }, opts.videoJoin)] : []),
  ];

  const speech = opts.speech?.service;
  const proxies = new Map<string, RemoteDesktopHandler>();
  for (const moduleId of DESKTOP_PROXY_MODULES) {
    proxies.set(
      moduleId,
      new RemoteDesktopHandler({
        moduleId,
        gateway: opts.gateway,
        packRoot: opts.packRoot,
        allowNotify: opts.allowNotify,
        ...(opts.trayMenus ? { trayMenus: opts.trayMenus } : {}),
        ...(opts.cards ? { cards: opts.cards } : {}),
        ...(opts.threadOf ? { threadOf: opts.threadOf } : {}),
        presence: opts.presence,
        homeDir: (ref) => opts.files.homeDir(ref),
        ...(moduleId === 'webcam' && speech?.available ? { transcribe: async (file: string) => (await speech.transcribe(file)).text } : {}),
      }),
    );
  }
  // `sdk.voice` is the server's alone; without a speech engine it says so on every call.
  handlers.push(
    new ServerVoiceHandler({
      ...(speech ? { speech } : {}),
      character: opts.speech?.character ?? (() => undefined),
      files: { packRoot: opts.packRoot, homeDir: (ref) => opts.files.homeDir(ref) },
      media: proxies.get('media')!,
      ...(opts.voiceAsk ? { asks: opts.voiceAsk } : {}),
      ...(opts.voiceCall ? { calls: opts.voiceCall } : {}),
      ...(opts.speech?.complete ? { complete: opts.speech.complete } : {}),
      ...(opts.speech?.logger ? { logger: opts.speech.logger } : {}),
    }),
  );
  const files = { packRoot: opts.packRoot, homeDir: (ref: string) => opts.files.homeDir(ref) };
  for (const [moduleId, proxy] of proxies) {
    if (moduleId === 'widgets' && opts.phoneWidgets) {
      handlers.push(
        new ServerWidgetsHandler({
          desktop: proxy,
          phone: opts.phoneWidgets,
          pictureFile: (picture, context) => assetFile(picture, context, files),
          hasDesktop: () => opts.gateway()?.hasDesktopClient('widgets') === true,
          ...(opts.packAssetPath ? { packAssetPath: opts.packAssetPath } : {}),
          ...(opts.remoteToHome ? { remoteToHome: opts.remoteToHome } : {}),
        }),
      );
    } else {
      handlers.push(proxy);
    }
  }

  for (const moduleId of PHONE_PROXY_MODULES) {
    handlers.push(new RemotePhoneHandler(moduleId, opts.gateway));
  }

  return handlers;
}

export function refParts(ref: string): { packId: string; characterId: string } {
  return parseCharacterRef(ref);
}
