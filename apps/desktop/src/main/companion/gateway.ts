/**
 * `CompanionGateway`: the desktop end of the phone companion (docs/spec/companion.md §2.1).
 *
 * - Its own HTTP + WebSocket server, never the loopback one. It listens on the Tailscale IPv4
 *   when there is one (re-checked every minute), and on 127.0.0.1 when there is none, when a
 *   tunnel is in use (Cloudflare named or quick tunnel, `tunnel.ts`) or when the user set a
 *   companion tunnel URL. A Tailscale address that cannot be bound falls back to 127.0.0.1 and is
 *   tried again at the next check. The callback server's tunnel reaches it through
 *   `handleUpgrade` (`/companion`).
 * - Every WebSocket message is binary and holds one Noise message. The phone is the IK
 *   initiator; this side is the responder (`@rp/companion-protocol`).
 * - Pairing: a one-time code (10 minutes, one use) in a QR code. Message 1 from an unknown key
 *   must carry a valid proof; then the user is asked "Pair <device>?" before the device is stored.
 *   Known keys skip all that. Revoked keys get `bye: revoked` and close code 4004.
 * - Per device: an `Outbox` whose state is persisted, so reliable frames (`send`, `event`) are
 *   delivered once across reconnects and restarts.
 * - Chat sync, live updates, `send` into the chat, ability calls (`notifications.show`) and the
 *   phone's events (`button`, `notify-action`, `safe-stop`, `presence`, `todo-action`,
 *   `calendar-edit`, `calendar-answer`). Other events go to
 *   `onPhoneEvent` listeners (`audio-track`, `audio-ended`: `phone-audio.ts`).
 * - Push (§4): a phone that sent a push token in `hello` and is not connected gets a content-free
 *   push for a new assistant message, or when a notification for it could not be shown
 *   (`push.ts` decides about hush, debounce and credentials).
 * - Blobs: avatars through `deps.blob`, and any file offered for a while with `offerBlob`.
 * - Media from the phone (`media.ts`): uploads, trusted captures (`capture.take`), voice messages
 *   and photos (`send.media`).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import * as path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  ACK_DELAY_MS,
  CLOSE_CODES,
  drivingRefuses,
  FRAME_INFO,
  MAX_BLOB_BYTES,
  HandshakeState,
  Outbox,
  PAIRING_CODE_TTL_MS,
  PROTOCOL_VERSION,
  blobChunks,
  decodeFrame,
  encodeFrame,
  encodeQrPayload,
  generatePairingCode,
  readPairingPayload,
  toBase64Url,
  verifyPairingProof,
  validateEventData,
} from '@rp/companion-protocol';
import type { ByeReason, CalendarChange, EventFrame, Frame, HelloFrame, KeyPair, NowPlaying as ProtocolNowPlaying, OutgoingFrame, PresenceFrame, ResultFrame, SyncRequestFrame, Transport, Character, Battery, DrivingSource } from '@rp/companion-protocol';
import { RpError } from '@rp/shared';
import type { ChatEvent, ChatMessage, CompanionActiveConnection, CompanionDeviceGuard, CompanionDeviceInfo, CompanionPairing, CompanionPushInput, CompanionPushStatus, CompanionSettings, CompanionStatus, CompanionTunnelStatus, HostEvent, Json, MessageVia, PresenceDevice, Session } from '@rp/shared';
import { ChangeJournal, DeviceRegistry, DeviceStateStore, type PairedDevice } from './store.js';
import { COMPANION_KIND } from '../reply-route.js';
import { decodeCursor, encodeCursor, isVisibleMessage, syncPage, wireMessage, wireSession } from './sync.js';
import { parseWireFenceId } from '../capabilities/location.js';
import type { PushNotifier, PushReason } from './push.js';
import { chatButtonEvent } from '../chat-buttons.js';
import { CAPTURE_VIDEO_MAX_SECONDS, CompanionMedia, type CaptureInfo, type PhoneCapture } from './media.js';

/** The channel kind of replies and messages that go through the companion (`MessageVia.kind`). */
export { COMPANION_KIND };
/** The WebSocket path behind a tunnel (and accepted on the gateway's own server too). */
export const COMPANION_PATH = '/companion';
export const DEFAULT_COMPANION_PORT = 47841;
/** A phone that dropped off this recently still counts as reachable for routing: it will sync on reconnect. */
export const REACHABLE_GRACE_MS = 2 * 60_000;
/** `notifications.show` and other calls wait this long for a result by default. */
export const CALL_TIMEOUT_MS = 15_000;
/** How long a shared pack asset (`asset:<token>`) may be fetched by the device it was shared with. */
export const SHARED_BLOB_TTL_MS = 5 * 60_000;
/** At most this many shared assets wait per device; the oldest go first. */
export const SHARED_BLOB_MAX = 16;
/** `capture.take` waits this long by default: the user frames, takes and confirms the shot, then it uploads. */
export const CAPTURE_TIMEOUT_MS = 5 * 60_000;
/** Phone notifications older than this when they reach the desktop are dropped (stale after a long offline spell). */
export const PHONE_NOTIFICATION_MAX_AGE_MS = 5 * 60_000;
/** Largest `stream.delta.delta`. */
const DELTA_MAX = 16_384;
const MAX_NOISE_MESSAGE = 65_535;

export interface GatewayTiming {
  /** Time allowed for Noise message 1 after the socket opens. */
  handshakeMs: number;
  /** Time allowed for `hello` after the handshake. */
  helloMs: number;
  /** Time the user has to answer "Pair <device>?". */
  confirmMs: number;
  /** No frame from the phone for this long closes the connection (`bye: idle`). */
  idleMs: number;
  /** The desktop pings this often. */
  pingMs: number;
  /** How often the Tailscale address is checked again. */
  tailscaleCheckMs: number;
}

export const DEFAULT_TIMING: GatewayTiming = {
  handshakeMs: 10_000,
  helloMs: 30_000,
  confirmMs: 5 * 60_000,
  idleMs: 90_000,
  pingMs: 30_000,
  tailscaleCheckMs: 60_000,
};

export interface GatewayLogger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  debug(message: string, ...rest: unknown[]): void;
}

export interface GatewayDeps {
  /** `userData/companion`. */
  dir: string;
  settings(): Promise<{ companion: CompanionSettings; callbackBaseUrl: string }>;
  /** The desktop's static X25519 key pair (kept in the secret store). */
  staticKey(): Promise<KeyPair>;
  /** `tailscale ip -4`, or null without Tailscale. */
  tailscaleIp(): Promise<string | null>;
  /** The desktop's label in the QR code and `welcome`. */
  desktopName(): string;
  /** Every character, with its default avatar's blob id when it has one. */
  characters(): Character[];
  /** A blob by id (avatars: `avatar:<ref>`). */
  blob(id: string): Promise<{ data: Uint8Array; mime?: string } | undefined>;
  sessions: {
    list(): Promise<Session[]>;
    get(id: string): Promise<Session | undefined>;
    messages(id: string): Promise<ChatMessage[]>;
  };
  /** Subscribe to chat events; returns the unsubscribe. */
  onChat(listener: (event: ChatEvent) => void): () => void;
  /** A message the user wrote on the phone, into the chat (`engine.chat.send`). */
  send(sessionId: string, text: string, via: MessageVia): Promise<void>;
  /** Raise a host event. */
  emit(event: HostEvent): void;
  /** Ask the user "Pair <device>?"; true to pair. */
  confirmPairing(device: { name: string; platform: string; abilities: string[] }): Promise<boolean>;
  /** The phone's Stop button: stop toys and media, hush, raise `safe-stop`. */
  safeStop(info: { at: string; source: string; device: string }): Promise<void>;
  logger: GatewayLogger;
  now?: () => number;
  /** Tests: where to listen instead of the Tailscale / loopback rule. */
  hosts?: string[];
  /** The connection setting and cloudflared behind it (`tunnel.ts`); without it, Tailscale and the own URL only. */
  tunnel?: GatewayTunnel;
  /**
   * Optional HTTP request handler for non-upgrade paths shared through the companion's tunnel
   * (`WebCallbacks.handleRequest` for `/cb/<token>`). Returns true when it took the response.
   */
  onRequest?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean;
  timing?: Partial<GatewayTiming>;
  /** Called when the status Settings shows has changed (a device came or went). */
  onStatusChange?(): void;
  /** A phone finished connecting (after `welcome`): the to-do sync sends it the lists. */
  onDeviceReady?(deviceId: string): void;
  /** The user acted on a to-do item on the phone (`todo-action`). */
  todoAction?(action: { characterRef: string; id: string; action: 'done' | 'snooze' | 'decline' | 'open'; device: string; deviceId: string }): Promise<void>;
  /** Wakes offline phones with a content-free push (APNs / FCM). Absent: no push. */
  push?: Pick<PushNotifier, 'wake' | 'reset'>;
  /** The stored push credentials (Settings → Companion → Push). */
  pushCredentials?: {
    summary(): Promise<CompanionPushStatus>;
    update(input: CompanionPushInput): Promise<unknown>;
  };
  /** The label of an answer on one of a character's own events, or undefined when there is no such event or answer. */
  calendarAnswer?(characterRef: string, eventId: string, answerId: string): Promise<{ label: string; title: string } | undefined>;
  /**
   * The user created, edited or deleted an event on the phone (`calendar-edit` with `kind: "event"`).
   * When an existing visible event was deleted, returns its id and title so `calendar-deleted` fires.
   */
  calendarEventEdit?(edit: { characterRef: string; id?: string; change: CalendarChange; device: string }): Promise<{ deleted?: { id: string; title: string } } | void>;
  /** A character's home folder, where phone media is saved (under `companion/`). */
  homeDir?(characterRef: string): string;
  /** The user's `sttFile` command over a voice message; absent when there is none. */
  transcribe?(file: string): Promise<{ transcript?: string; error?: string }>;
}

/** What the gateway needs of `CompanionTunnel`. */
export interface GatewayTunnel {
  resolve(c: CompanionSettings): Promise<{ active: CompanionActiveConnection }>;
  apply(r: { active: CompanionActiveConnection } | null, port: number | null, c: CompanionSettings): Promise<void>;
  endpoints(): { named?: string; quick?: string };
  status(c: CompanionSettings): Promise<CompanionTunnelStatus>;
  /** Waits for a quick tunnel that is starting. */
  settled(): Promise<void>;
  stop(): void;
}

interface PairingCode {
  code: string;
  expiresAt: number;
}

/** Live presence a phone reported (frame or late event). */
interface DevicePresence {
  foreground: boolean;
  chatVisible: string | null;
  screenOn: boolean;
  battery?: Battery;
  /** The phone's sensors; undefined when it does not know (or is too old to say). */
  driving?: boolean;
  drivingSource?: DrivingSource;
  onCall?: boolean;
  headphones?: boolean;
  nowPlaying?: ProtocolNowPlaying;
  /** When the phone said so (ms). */
  at: number;
}

/** What a `presence` frame or late `presence` event carries. */
type PresenceUpdate = Pick<PresenceFrame, 'foreground' | 'chatVisible' | 'screenOn' | 'battery' | 'driving' | 'drivingSource' | 'onCall' | 'headphones' | 'nowPlaying'>;

function phoneSongKey(n: ProtocolNowPlaying | undefined): string | null {
  if (!n || !n.title) return null;
  return `${n.title}\u0000${n.artist ?? ''}\u0000${n.album ?? ''}`;
}

type ConnState = 'handshake' | 'hello' | 'confirm' | 'ready' | 'closed';

interface PendingCall {
  device: string;
  resolve(value: unknown): void;
  reject(err: unknown): void;
  timer: NodeJS.Timeout;
}

/** A blob a device may fetch with `blob.request` until it expires (`shareBlob`, `offerBlob`). */
interface SharedBlob {
  /** Only this device may fetch it, when set. */
  device?: string;
  expires: number;
  read: () => Promise<{ data: Uint8Array; mime?: string } | undefined>;
}

/** A phone's lock event as the host event of the same name (`endsAt` as ISO, `device` added). */
export function lockEventData(event: EventFrame, device: string): Record<string, Json> {
  const d = event.data as unknown as Record<string, Json>;
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(d)) {
    if (v === undefined) continue;
    out[k] = k === 'endsAt' && typeof v === 'number' ? new Date(v).toISOString() : v;
  }
  out['device'] = device;
  return out;
}

/** An event from a phone that the gateway does not handle itself (`onPhoneEvent`). */
export interface PhoneEvent {
  device: { id: string; name: string };
  name: string;
  data: Record<string, unknown>;
  /** When it happened on the phone (ms). */
  at: number;
}

const errorCodes = new Set(['INVALID_ARGUMENT', 'NOT_FOUND', 'PERMISSION_DENIED', 'CAPABILITY_UNKNOWN', 'CAPABILITY_FAILED', 'SANDBOX_TIMEOUT', 'INTERNAL']);

/** One WebSocket from a phone. */
class Connection {
  state: ConnState = 'handshake';
  transport: Transport | undefined;
  remoteKey = '';
  /** Set once the device is known (paired before, or just now). */
  device: PairedDevice | undefined;
  /** Pairing in progress: the hello waits for the user's answer. */
  pairing = false;
  outbox: Outbox = new Outbox();
  hello: HelloFrame | undefined;
  lastFrameAt: number;
  private timers: NodeJS.Timeout[] = [];
  private ackTimer: NodeJS.Timeout | undefined;
  /** Frames are handled one at a time, in order. */
  private chain: Promise<void> = Promise.resolve();
  /** The cursor of the last answered sync, for the live batches. */
  lastCursor = encodeCursor({ t: 0 });

  constructor(
    readonly ws: WebSocket,
    readonly gateway: CompanionGateway,
    now: number,
  ) {
    this.lastFrameAt = now;
  }

  later(ms: number, fn: () => void): void {
    const t = setTimeout(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  every(ms: number, fn: () => void): void {
    const t = setInterval(fn, ms);
    t.unref?.();
    this.timers.push(t);
  }

  queue(fn: () => Promise<void>): void {
    this.chain = this.chain.then(fn).catch((err: unknown) => this.gateway.protocolError(this, err));
  }

  /** Sends one frame (gives it seq and ack). */
  send(body: OutgoingFrame): void {
    if (this.state === 'closed' || !this.transport) return;
    this.sendFrame(this.outbox.send(body));
  }

  sendFrame(frame: Frame): void {
    if (this.state === 'closed' || !this.transport) return;
    const bytes = encodeFrame(frame);
    this.ws.send(this.transport.send.encrypt(bytes), { binary: true });
    if (!this.outbox.needsAck && this.ackTimer) {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
    }
  }

  scheduleAck(): void {
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined;
      if (this.outbox.needsAck) this.sendFrame(this.outbox.ackFrame());
    }, ACK_DELAY_MS);
    this.ackTimer.unref?.();
  }

  /** `bye`, then close. */
  bye(reason: ByeReason, code: number, message?: string): void {
    try {
      this.send({ t: 'bye', reason, ...(message ? { message } : {}) });
    } catch {
      /* closing anyway */
    }
    this.close(code);
  }

  close(code: number): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.ackTimer) clearTimeout(this.ackTimer);
    try {
      this.ws.close(code);
    } catch {
      this.ws.terminate();
    }
    this.gateway.dropped(this);
  }
}

export class CompanionGateway {
  private readonly registry: DeviceRegistry;
  private readonly states: DeviceStateStore;
  private readonly journal: ChangeJournal;
  private readonly timing: GatewayTiming;
  private readonly wss: WebSocketServer;
  private servers: Array<{ host: string; server: http.Server }> = [];
  private readonly conns = new Set<Connection>();
  /** The ready connection of each device. */
  private readonly live = new Map<string, Connection>();
  /** One outbox per device, shared by its successive connections. */
  private readonly outboxes = new Map<string, Outbox>();
  private readonly presence = new Map<string, DevicePresence>();
  /** The last actively-playing track key emitted as `song-changed` per device, to avoid repeats on pause/resume or reconnect. */
  private readonly lastPlayingSong = new Map<string, string>();
  /** What each phone said the policy's `companion` block engaged (`policy-sync.ts`). */
  private readonly guards = new Map<string, CompanionDeviceGuard>();
  /** When each device's connection ended (ms), for the routing grace. */
  private readonly droppedAt = new Map<string, number>();
  private readonly calls = new Map<string, PendingCall>();
  /**
   * Blobs handed to a device for a while, by id: `asset:<uuid>` (`shareBlob`, a pack image for one
   * call) and `offer:<uuid>` (`offerBlob`, a file such as phone audio). Who may read it, until when.
   */
  private readonly shared = new Map<string, SharedBlob>();
  private readonly eventListeners = new Set<(event: PhoneEvent) => void>();
  private readonly connectionListeners = new Set<(device: { id: string; name: string }, online: boolean) => void>();
  private pairingCode: PairingCode | undefined;
  private key: KeyPair | undefined;
  private tailscale: string | null = null;
  private active: CompanionActiveConnection = 'tailscale';
  private port: number | null = null;
  private lastError: string | undefined;
  private enabled = false;
  private tailscaleTimer: NodeJS.Timeout | undefined;
  private unsubscribeChat: (() => void) | undefined;
  private starting: Promise<void> = Promise.resolve();
  /** Assistant messages a push was already considered for (an edit or the end of a stream does not push again). */
  private readonly pushedMessages = new Set<string>();
  /** Active turns per session, so reconnecting and resumed phones see typing indicators too. */
  private readonly activeTurns = new Map<string, Set<string>>();
  /** Uploads, trusted captures, voice messages and photos. */
  private readonly media: CompanionMedia;

  constructor(private readonly deps: GatewayDeps) {
    this.registry = new DeviceRegistry(path.join(deps.dir, 'devices.json'));
    this.states = new DeviceStateStore(path.join(deps.dir, 'state'));
    this.journal = new ChangeJournal(path.join(deps.dir, 'changes.json'));
    this.timing = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) };
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_NOISE_MESSAGE });
    this.wss.on('connection', (ws) => this.accept(ws));
    this.media = new CompanionMedia({
      dir: deps.dir,
      homeDir: (ref) => {
        if (!deps.homeDir) throw new RpError('CAPABILITY_FAILED', 'Phone media has nowhere to go in this app');
        return deps.homeDir(ref);
      },
      ...(deps.transcribe ? { transcribe: (file: string) => deps.transcribe!(file) } : {}),
      sessions: { get: (id) => deps.sessions.get(id) },
      send: (sessionId, text, via) => deps.send(sessionId, text, via),
      emit: (event) => deps.emit(event),
      logger: deps.logger,
      now: () => this.now(),
    });
    // The journal follows the chat whether or not the gateway runs, so a phone catches up on
    // what changed while it was switched off.
    this.unsubscribeChat = deps.onChat((event) => this.onChat(event));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  // ---- lifecycle ------------------------------------------------------------------------

  /** Start, stop or rebind to match the settings. Safe to call on every settings change. */
  refresh(): Promise<void> {
    this.starting = this.starting.then(() => this.apply()).catch((err: unknown) => {
      this.lastError = (err as Error).message;
      this.deps.logger.warn('[companion] starting the gateway failed', err);
    });
    return this.starting;
  }

  private async apply(): Promise<void> {
    const { companion } = await this.deps.settings();
    this.expire(companion.pairingExpiryDays);
    if (!companion.enabled) {
      this.enabled = false;
      await this.closeServers();
      this.stopTailscaleWatch();
      await this.deps.tunnel?.apply(null, null, companion);
      this.lastError = undefined;
      this.changed();
      return;
    }
    this.enabled = true;
    // Watch first: whatever fails below, a Tailscale address that comes or goes is picked up.
    this.watchTailscale();
    this.key ??= await this.deps.staticKey();
    this.tailscale = await this.deps.tailscaleIp().catch(() => null);
    const resolved = await this.deps.tunnel?.resolve(companion).catch((err: unknown) => {
      this.deps.logger.warn('[companion] reading the connection setting failed', err);
      return undefined;
    });
    this.active = resolved?.active ?? 'tailscale';
    const port = validPort(companion.port) ? companion.port : DEFAULT_COMPANION_PORT;
    const tunnelled = this.active === 'cloudflare' || this.active === 'quick-tunnel' || Boolean(companion.publicUrl?.trim());
    const hosts = this.deps.hosts ?? bindHosts(this.tailscale, tunnelled);
    const current = this.servers.map((s) => s.host);
    const missing = hosts.filter((h) => !current.includes(h));
    const extra = current.some((h) => !hosts.includes(h));
    let bindError: string | undefined;
    if (extra || (this.port !== port && port !== 0 && this.servers.length > 0)) await this.closeServers();
    if (extra || missing.length || !this.servers.length) {
      const todo = hosts.filter((h) => !this.servers.some((s) => s.host === h));
      try {
        for (const host of todo) {
          try {
            await this.listen(host, port === 0 && this.port ? this.port : port);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            // An address that is not ours (a stopped Tailscale) or taken: listen on loopback so
            // tunnels still work, and try the address again at the next check.
            if (host === LOOPBACK || (code !== 'EADDRNOTAVAIL' && code !== 'EADDRINUSE')) throw err;
            bindError = `Could not listen on ${host} (${code}); listening on ${LOOPBACK} only for now`;
            this.deps.logger.warn(`[companion] ${bindError}`);
            if (!this.servers.some((s) => s.host === LOOPBACK) && !todo.includes(LOOPBACK)) todo.push(LOOPBACK);
          }
        }
        this.lastError = bindError;
        this.deps.logger.info(`[companion] gateway listening on ${this.servers.map((s) => s.host).join(', ')} port ${this.port}`);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        this.lastError = code === 'EADDRINUSE' ? `Port ${port} is in use; pick another port` : `The gateway could not start: ${(err as Error).message}`;
        await this.closeServers();
        await this.deps.tunnel?.apply(null, null, companion);
        throw err;
      }
    } else {
      this.lastError = undefined;
    }
    await this.deps.tunnel?.apply(resolved ?? null, this.port, companion);
    this.changed();
  }

  private async listen(host: string, port: number): Promise<void> {
    const server = http.createServer((req, res) => {
      if (this.deps.onRequest?.(req, res)) return;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('rpchat companion: connect with the phone app\n');
    });
    server.headersTimeout = 10_000;
    server.requestTimeout = 15_000;
    server.maxHeadersCount = 100;
    server.on('upgrade', (req, socket, head) => {
      if (!this.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.port = (server.address() as AddressInfo).port;
    this.servers.push({ host, server });
  }

  private async closeServers(): Promise<void> {
    for (const c of [...this.conns]) c.bye('shutdown', CLOSE_CODES.normal);
    const servers = this.servers;
    this.servers = [];
    await Promise.all(
      servers.map(
        ({ server }) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections?.();
            server.close(() => resolve());
          }),
      ),
    );
    if (servers.length) this.port = null;
  }

  private watchTailscale(): void {
    if (this.tailscaleTimer || this.deps.hosts) return;
    this.tailscaleTimer = setInterval(() => {
      void this.deps
        .tailscaleIp()
        .catch(() => null)
        .then((ip) => {
          if (ip !== this.tailscale) {
            this.deps.logger.info(`[companion] Tailscale address changed (${this.tailscale ?? 'none'} → ${ip ?? 'none'})`);
            void this.refresh();
          } else if (ip && !this.servers.some((s) => s.host === ip)) {
            // The address is there but not bound (it failed before, or the start did): try again.
            void this.refresh();
          }
        });
    }, this.timing.tailscaleCheckMs);
    this.tailscaleTimer.unref?.();
  }

  private stopTailscaleWatch(): void {
    if (this.tailscaleTimer) clearInterval(this.tailscaleTimer);
    this.tailscaleTimer = undefined;
  }

  async dispose(): Promise<void> {
    this.enabled = false;
    this.stopTailscaleWatch();
    this.deps.tunnel?.stop();
    this.unsubscribeChat?.();
    this.unsubscribeChat = undefined;
    await this.closeServers();
    for (const c of this.calls.values()) {
      clearTimeout(c.timer);
      c.reject(new RpError('CAPABILITY_FAILED', 'The companion gateway stopped', { reason: 'device-offline' }));
    }
    this.calls.clear();
    this.shared.clear();
    this.journal.flush();
    this.wss.close();
  }

  /** The port it listens on, or null. */
  get listeningPort(): number | null {
    return this.port;
  }

  /**
   * A WebSocket upgrade for the gateway, from its own server or from the callback server's
   * tunnel. False when it is not ours (wrong path, or the gateway is off).
   */
  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!this.enabled) return false;
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    if (pathname !== '/' && pathname !== COMPANION_PATH) return false;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    return true;
  }

  // ---- pairing and devices -------------------------------------------------------------

  /** The endpoints a QR code lists: the connection in use first, then Tailscale as a fallback (`companionEndpoints`). */
  async endpoints(): Promise<string[]> {
    const { companion, callbackBaseUrl } = await this.deps.settings();
    const port = this.port ?? (validPort(companion.port) ? companion.port : DEFAULT_COMPANION_PORT);
    const tunnels = this.deps.tunnel?.endpoints() ?? {};
    return companionEndpoints({
      active: this.active,
      tailscale: this.tailscale,
      port,
      ...(tunnels.named ? { named: tunnels.named } : {}),
      ...(tunnels.quick ? { quick: tunnels.quick } : {}),
      own: tunnelEndpoint(companion.publicUrl || callbackBaseUrl),
    });
  }

  /** A fresh one-time pairing code (replaces an open one). */
  async pair(): Promise<CompanionPairing> {
    const { companion } = await this.deps.settings();
    if (!companion.enabled) throw new RpError('CAPABILITY_FAILED', 'Switch the companion on first (Settings → Companion)');
    await this.refresh();
    if (!this.servers.length) throw new RpError('CAPABILITY_FAILED', this.lastError ?? 'The gateway is not running');
    await this.deps.tunnel?.settled();
    const key = (this.key ??= await this.deps.staticKey());
    const code = generatePairingCode();
    const expiresAt = this.now() + PAIRING_CODE_TTL_MS;
    this.pairingCode = { code, expiresAt };
    const endpoints = await this.endpoints();
    const qr = encodeQrPayload({ v: 1, endpoints, code, desktop: toBase64Url(key.publicKey), name: clip(this.deps.desktopName() || 'rpchat', 100) });
    this.changed();
    return { qr, expiresAt: new Date(expiresAt).toISOString(), endpoints };
  }

  cancelPairing(): void {
    this.pairingCode = undefined;
    this.changed();
  }

  /** Revoke a phone: forget it, refuse its key, close its connection. */
  revoke(id: string): boolean {
    const d = this.registry.revoke(id, new Date(this.now()).toISOString());
    if (!d) return false;
    this.live.get(id)?.bye('revoked', CLOSE_CODES.revoked);
    this.outboxes.delete(id);
    this.presence.delete(id);
    this.lastPlayingSong.delete(id);
    this.guards.delete(id);
    this.states.remove(id);
    this.deps.push?.reset(id);
    void this.media.uploads.forget(id);
    this.deps.logger.info(`[companion] revoked ${d.name}`);
    this.changed();
    return true;
  }

  private expire(days: number): void {
    const d = Number.isFinite(days) && days > 0 ? days : 30;
    for (const gone of this.registry.expire(this.now(), d * 24 * 60 * 60 * 1000)) {
      this.deps.logger.info(`[companion] forgot ${gone.name}: not seen for ${d} days`);
      this.states.remove(gone.id);
      this.outboxes.delete(gone.id);
    }
  }

  async status(): Promise<CompanionStatus> {
    const { companion } = await this.deps.settings();
    const code = this.livePairingCode();
    return {
      enabled: companion.enabled,
      running: this.servers.length > 0,
      port: this.port,
      hosts: this.servers.map((s) => s.host),
      tailscale: { detected: this.tailscale !== null, ip: this.tailscale },
      endpoints: await this.endpoints(),
      ...(this.lastError ? { error: this.lastError } : {}),
      devices: this.registry.list().map((d) => this.deviceInfo(d)),
      pairing: code ? { expiresAt: new Date(code.expiresAt).toISOString() } : null,
      ...(this.deps.pushCredentials ? { push: await this.deps.pushCredentials.summary() } : {}),
      ...(this.deps.tunnel ? { tunnel: await this.deps.tunnel.status(companion) } : {}),
    };
  }

  /** Settings → Companion → Push: check and store (or delete) credentials, then the new status. */
  async setPush(input: CompanionPushInput): Promise<CompanionStatus> {
    if (!this.deps.pushCredentials) throw new RpError('CAPABILITY_FAILED', 'Push is not available in this build');
    await this.deps.pushCredentials.update(input);
    return this.status();
  }

  private deviceInfo(d: PairedDevice): CompanionDeviceInfo {
    const p = this.presence.get(d.id);
    return {
      id: d.id,
      name: d.name,
      platform: d.platform,
      abilities: [...d.abilities],
      ...(d.appVersion ? { appVersion: d.appVersion } : {}),
      pairedAt: d.pairedAt,
      lastSeen: this.live.has(d.id) ? new Date(this.now()).toISOString() : d.lastSeen,
      online: this.live.has(d.id),
      ...(p?.battery ? { battery: { ...p.battery } } : {}),
      ...(d.push ? { push: d.push.kind } : {}),
      ...(this.guards.has(d.id) ? { guard: { ...this.guards.get(d.id)! } } : {}),
    };
  }

  /** A phone answered `policy.apply`: keep what it engaged for Settings → Companion. */
  setGuard(deviceId: string, guard: CompanionDeviceGuard): void {
    if (!this.registry.list().some((d) => d.id === deviceId)) return;
    this.guards.set(deviceId, guard);
    this.changed();
  }

  /** `presence.devices`, seen from one session (its chat open on the phone or not). */
  presenceDevices(sessionId?: string): PresenceDevice[] {
    return this.registry.list().map((d) => {
      const online = this.live.has(d.id);
      const p = online ? this.presence.get(d.id) : undefined;
      return {
        id: d.id,
        kind: 'phone' as const,
        name: d.name,
        online,
        lastSeen: online ? new Date(this.now()).toISOString() : d.lastSeen,
        chatVisible: p ? (sessionId ? p.foreground && p.screenOn && p.chatVisible === sessionId : p.foreground && p.screenOn && p.chatVisible !== null) : null,
        foreground: p ? p.foreground : null,
        screenOn: p ? p.screenOn : null,
        driving: p?.driving ?? null,
        onCall: p?.onCall ?? null,
        headphones: p?.headphones ?? null,
        nowPlaying: p?.nowPlaying ? { ...p.nowPlaying } : null,
        ...(this.presence.get(d.id)?.battery ? { battery: { ...this.presence.get(d.id)!.battery! } } : {}),
      };
    });
  }

  /** Whether any phone shows this session's chat in the foreground right now. */
  chatVisible(sessionId: string): boolean {
    return this.presenceDevices(sessionId).some((d) => d.online && d.chatVisible === true);
  }

  /**
   * The phone replies should go to: a connected one, else one that dropped off within the grace
   * (it syncs when it is back). Undefined: no phone to reach.
   */
  reachableDevice(): PairedDevice | undefined {
    const devices = this.registry.list();
    const online = devices.filter((d) => this.live.has(d.id));
    if (online.length) return online.sort(byLastSeen)[0];
    const now = this.now();
    return devices.filter((d) => now - (this.droppedAt.get(d.id) ?? -Infinity) <= REACHABLE_GRACE_MS).sort(byLastSeen)[0];
  }

  // ---- ability calls ------------------------------------------------------------------

  /** The ids of the connected phones that offer an ability right now. */
  liveDevices(ability: string): string[] {
    return [...this.live.values()].filter((c) => c.device?.abilities.includes(ability)).map((c) => c.device!.id);
  }

  /** The paired device `device` names (`"phone"`, an id or a name), without calling it. */
  resolveDevice(device: string): { id: string; name: string } | undefined {
    const d = this.target(device);
    return d ? { id: d.id, name: d.name } : undefined;
  }

  /**
   * Hears the phone events the gateway does not handle itself, after they passed the schema.
   * Returns the unsubscribe.
   */
  onPhoneEvent(listener: (event: PhoneEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * Hears a phone come online (after its hello) and drop off. Returns the unsubscribe. The phone
   * toys use it to report "phone toy lost" the moment the phone goes away.
   */
  onConnectionChange(listener: (device: { id: string; name: string }, online: boolean) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private connectionChanged(device: { id: string; name: string }, online: boolean): void {
    for (const l of this.connectionListeners) {
      try {
        l({ id: device.id, name: device.name }, online);
      } catch (err) {
        this.deps.logger.warn('[companion] a connection listener failed', err);
      }
    }
  }

  // ---- blob offers --------------------------------------------------------------------

  /**
   * Lets a phone fetch `file` with `blob.request` for `ttlMs`, under a fresh random blob id
   * (`offer:<uuid>`). Only that id reaches the file, so a phone can never name a path itself. With
   * `device` (a device id), only that phone may fetch it. The file is read when asked for, so it
   * must stay in place until then. Returns the blob id.
   */
  offerBlob(file: string, mime: string | undefined, ttlMs: number, device?: string): string {
    this.pruneShared();
    const id = `offer:${randomUUID()}`;
    const ttl = Number.isFinite(ttlMs) ? Math.max(1, Math.round(ttlMs)) : 1;
    const absolute = path.resolve(file);
    const read = async (): Promise<{ data: Uint8Array; mime?: string } | undefined> => {
      const stat = await fs.promises.stat(absolute).catch(() => undefined);
      if (!stat?.isFile()) return undefined;
      if (stat.size > MAX_BLOB_BYTES) throw new RpError('INVALID_ARGUMENT', 'blob too large');
      return { data: new Uint8Array(await fs.promises.readFile(absolute)), ...(mime ? { mime } : {}) };
    };
    this.shared.set(id, { ...(device ? { device } : {}), expires: this.now() + ttl, read });
    return id;
  }

  /** Ends an offer (or a share) early. True when there was one. */
  withdrawBlob(id: string): boolean {
    return this.shared.delete(id);
  }

  private pruneShared(): void {
    const now = this.now();
    for (const [id, s] of this.shared) if (s.expires <= now) this.shared.delete(id);
  }

  /** The device a call goes to: `"phone"` (the most recently seen phone) or a device id or name. */
  private target(device: string): PairedDevice | undefined {
    const all = this.registry.list();
    if (device === 'phone') return all.sort((a, b) => Number(this.live.has(b.id)) - Number(this.live.has(a.id)) || byLastSeen(a, b))[0];
    return all.find((d) => d.id === device) ?? all.find((d) => d.name === device);
  }

  /** The paired device `device` names ("phone", an id or a name), or undefined. */
  device(device: string): { id: string; name: string; online: boolean; abilities: string[] } | undefined {
    const d = this.target(device);
    return d ? { id: d.id, name: d.name, online: this.live.has(d.id), abilities: [...d.abilities] } : undefined;
  }

  /** The connected devices that offer `ability`. */
  onlineWith(ability: string): Array<{ id: string; name: string }> {
    return this.registry
      .list()
      .filter((d) => this.live.has(d.id) && d.abilities.includes(ability))
      .map((d) => ({ id: d.id, name: d.name }));
  }

  /**
   * One ability call. Never queued: an offline device fails at once with `CAPABILITY_FAILED`,
   * `details: { reason: 'device-offline', lastSeen }`.
   */
  async call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const d = this.target(device);
    if (!d) throw new RpError('CAPABILITY_FAILED', 'No phone is paired with rpchat (Settings → Companion)', { reason: 'no-device' });
    const conn = this.live.get(d.id);
    if (!conn) throw new RpError('CAPABILITY_FAILED', `${d.name} is offline`, { reason: 'device-offline', lastSeen: d.lastSeen });
    // The phone refuses these itself while driving (design §6.4); don't even ask.
    if (this.presence.get(d.id)?.driving === true && drivingRefuses(ability, method)) {
      throw new RpError('PERMISSION_DENIED', `${d.name} says the user is driving, so "${ability}" is refused`, { reason: 'driving', device: d.id });
    }
    if (!d.abilities.includes(ability)) throw new RpError('PERMISSION_DENIED', `"${ability}" is switched off on ${d.name}`, { reason: 'ability-off', device: d.id });
    const id = randomUUID();
    const wait = Math.min(600_000, Math.max(1, Math.round(timeoutMs)));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.calls.delete(id);
        reject(new RpError('SANDBOX_TIMEOUT', `${d.name} did not answer ${ability}.${method} in time`, { device: d.id }));
      }, wait);
      timer.unref?.();
      this.calls.set(id, { device: d.id, resolve, reject, timer });
      try {
        conn.send({ t: 'call', id, ability, method, args, timeoutMs: wait });
      } catch (err) {
        clearTimeout(timer);
        this.calls.delete(id);
        reject(err instanceof RpError ? err : new RpError('INVALID_ARGUMENT', (err as Error).message));
      }
    });
  }

  /**
   * Lets one device fetch one pack asset with `blob.request`, for a call about to be made (a
   * wallpaper, an overlay image). The id is a fresh random token, valid for that device only and
   * for {@link SHARED_BLOB_TTL_MS}, so a phone can never read arbitrary pack files. Returns the
   * blob id and the device id to call (the same target `call` would pick).
   */
  shareBlob(device: string, read: () => Promise<{ data: Uint8Array; mime?: string } | undefined>, ttlMs = SHARED_BLOB_TTL_MS): { blob: string; device: string } {
    const d = this.target(device);
    if (!d) throw new RpError('CAPABILITY_FAILED', 'No phone is paired with rpchat (Settings → Companion)', { reason: 'no-device' });
    const now = this.now();
    this.pruneShared();
    // The cap counts this device's shared pack assets only; offers (audio) have their own lifetime.
    const mine = [...this.shared].filter(([id, s]) => id.startsWith('asset:') && s.device === d.id);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - SHARED_BLOB_MAX + 1))) this.shared.delete(id);
    const blob = `asset:${randomUUID()}`;
    this.shared.set(blob, { device: d.id, expires: now + ttlMs, read });
    return { blob, device: d.id };
  }

  /**
   * `sdk.ui.notify(..., { device: "phone" })`: `notifications.show` with
   * `{ id, title, body, characterRef, actions? }`. A tap on an action comes back as the
   * `notify-action` event.
   */
  async notify(
    device: string,
    n: { characterRef: string; title: string; body: string; actions?: Array<{ id: string; label: string }>; message?: { threadId: string | null } },
  ): Promise<{ notificationId: string; device: string; actions: boolean }> {
    const d = this.target(device);
    const id = randomUUID();
    const args: Record<string, unknown> = { id, title: n.title, body: n.body, characterRef: n.characterRef, ...(n.actions?.length ? { actions: n.actions } : {}) };
    try {
      await this.call(device, 'notifications', 'show', args);
    } catch (err) {
      // Still never queued: the call fails, but an offline phone with a push token is woken, so
      // the user sees "New message" and opens the app.
      if (d && err instanceof RpError && (err.details as { reason?: string } | undefined)?.reason === 'device-offline' && !this.live.has(d.id)) void this.wake(d, 'notification');
      throw err;
    }
    if (d) this.states.rememberNotification(d.id, id, { characterRef: n.characterRef, actions: n.actions ?? [], at: new Date(this.now()).toISOString(), ...(n.message ? { message: n.message } : {}) });
    return { notificationId: id, device: d?.name ?? device, actions: Boolean(n.actions?.length) };
  }

  /**
   * `sdk.phone.capture`: `capture.take` with `{ kind, seconds?, facing?, overlay? }`. The phone
   * shows its own camera screen, the user takes and confirms, it uploads the file and answers with
   * `{ upload, proof, durationMs? }`. The capture is verified and saved under `companion/` in the
   * character's home. A cancel comes back as `CAPABILITY_FAILED` with `reason: 'cancelled'`.
   */
  async capture(
    device: string,
    characterRef: string,
    opts: { kind: 'photo' | 'video'; seconds?: number; facing?: 'front' | 'back'; overlay?: string; timeoutMs?: number },
  ): Promise<PhoneCapture> {
    const d = this.target(device);
    if (d && this.live.has(d.id) && d.abilities.includes('capture') && !d.signingKey) {
      throw new RpError('CAPABILITY_FAILED', `${d.name} has an app too old for trusted captures; update it`, { reason: 'no-signing-key', device: d.id });
    }
    const args: Record<string, unknown> = {
      kind: opts.kind,
      characterRef,
      ...(opts.kind === 'video' ? { seconds: Math.min(CAPTURE_VIDEO_MAX_SECONDS, Math.max(1, Math.round(opts.seconds ?? 10))) } : {}),
      ...(opts.facing ? { facing: opts.facing } : {}),
      ...(opts.overlay ? { overlay: opts.overlay } : {}),
    };
    const startedAt = this.now();
    const value = await this.call(device, 'capture', 'take', args, opts.timeoutMs ?? CAPTURE_TIMEOUT_MS);
    // The registry copy as it is now (call() has already failed when there is no device).
    const dev = this.target(device) ?? d!;
    const helloDeviceId = this.live.get(dev.id)?.hello?.deviceId ?? dev.id;
    return this.media.finishCapture(dev, helloDeviceId, value, { characterRef, startedAt, kind: opts.kind });
  }

  /** `sdk.vision.meta()`: the signed facts of a file that is a trusted capture, else null. */
  captureInfo(file: string): Promise<CaptureInfo | null> {
    return this.media.captures.forFile(file);
  }

  // ---- connections --------------------------------------------------------------------

  private accept(ws: WebSocket): void {
    const conn = new Connection(ws, this, this.now());
    this.conns.add(conn);
    conn.later(this.timing.handshakeMs, () => {
      if (conn.state === 'handshake') conn.close(CLOSE_CODES.protocolError);
    });
    ws.on('message', (data, isBinary) => {
      const bytes = toBytes(data);
      if (!isBinary || !bytes) {
        conn.close(CLOSE_CODES.protocolError);
        return;
      }
      conn.queue(() => this.onMessage(conn, bytes));
    });
    ws.on('close', () => conn.close(CLOSE_CODES.normal));
    ws.on('error', (err) => {
      this.deps.logger.debug('[companion] socket error', err);
      conn.close(CLOSE_CODES.protocolError);
    });
  }

  /** Called by a connection when it closes. */
  dropped(conn: Connection): void {
    this.conns.delete(conn);
    const id = conn.device?.id;
    if (id && this.live.get(id) === conn) {
      this.live.delete(id);
      this.droppedAt.set(id, this.now());
      this.registry.update(id, { lastSeen: new Date(this.now()).toISOString() });
      this.persistOutbox(id);
      // A call waiting on a phone that dropped will not be answered: fail it now.
      for (const [callId, call] of this.calls) {
        if (call.device !== id) continue;
        this.calls.delete(callId);
        clearTimeout(call.timer);
        call.reject(new RpError('CAPABILITY_FAILED', `${conn.device!.name} went offline before answering`, { reason: 'device-offline', lastSeen: new Date(this.now()).toISOString() }));
      }
      this.changed();
      this.connectionChanged(conn.device!, false);
    }
  }

  protocolError(conn: Connection, err: unknown): void {
    this.deps.logger.debug('[companion] protocol error', err);
    if (conn.state === 'closed') return;
    if (conn.transport) conn.bye('protocol-error', CLOSE_CODES.protocolError, err instanceof Error ? clip(err.message, 200) : undefined);
    else conn.close(CLOSE_CODES.protocolError);
  }

  private async onMessage(conn: Connection, bytes: Uint8Array): Promise<void> {
    if (conn.state === 'closed') return;
    conn.lastFrameAt = this.now();
    if (conn.state === 'handshake') return this.onHandshake(conn, bytes);
    const plain = conn.transport!.receive.decrypt(bytes);
    const frame = decodeFrame(plain);
    const dir = FRAME_INFO[frame.t].direction;
    if (dir === 'desktop-to-phone') throw new Error(`${frame.t} is not a phone frame`);
    const fresh = conn.outbox.receive(frame);
    if (FRAME_INFO[frame.t].reliable) {
      if (!fresh) {
        // A repeat: the phone missed our ack. Say it again at once.
        conn.sendFrame(conn.outbox.ackFrame());
        return;
      }
    }
    if (conn.state === 'hello' || conn.state === 'confirm') {
      if (frame.t === 'hello' && conn.state === 'hello') return this.onHello(conn, frame);
      if (frame.t === 'ping') return conn.send({ t: 'pong', time: frame.time });
      if (frame.t === 'bye') return conn.close(CLOSE_CODES.normal);
      if (conn.state === 'confirm') return; // waiting for the user; the rest comes after welcome
      throw new Error(`expected hello, got ${frame.t}`);
    }
    await this.onFrame(conn, frame);
    if (FRAME_INFO[frame.t].reliable && conn.device) {
      this.persistOutbox(conn.device.id);
      conn.scheduleAck();
    }
  }

  private async onHandshake(conn: Connection, msg: Uint8Array): Promise<void> {
    const key = (this.key ??= await this.deps.staticKey());
    const hs = HandshakeState.responder({ s: key });
    let payload: Uint8Array;
    try {
      payload = hs.readMessage(msg);
    } catch {
      conn.close(CLOSE_CODES.protocolError);
      return;
    }
    const remote = toBase64Url(hs.remoteStatic!);
    conn.remoteKey = remote;
    const known = this.registry.byKey(remote);
    let proof: ReturnType<typeof readPairingPayload> = null;
    if (!known) {
      try {
        proof = readPairingPayload(payload);
      } catch {
        conn.close(CLOSE_CODES.badPairing);
        return;
      }
      if (proof) {
        const code = this.livePairingCode();
        if (!code || !verifyPairingProof(proof, code.code, hs.remoteStatic!, key.publicKey)) {
          this.deps.logger.info('[companion] refused a pairing attempt: wrong or expired code');
          conn.close(CLOSE_CODES.badPairing);
          return;
        }
        // One use: the code is gone whatever the user answers.
        this.pairingCode = undefined;
        conn.pairing = true;
        this.changed();
      } else if (!this.registry.isRevoked(remote)) {
        conn.close(CLOSE_CODES.unknownDevice);
        return;
      }
    }
    const m2 = hs.writeMessage();
    conn.transport = hs.split();
    conn.ws.send(m2, { binary: true });
    if (!known && !proof) {
      // Revoked: finish the handshake only to say so.
      conn.state = 'hello';
      conn.bye('revoked', CLOSE_CODES.revoked);
      return;
    }
    if (known) {
      conn.device = known;
      conn.outbox = this.outboxFor(known.id);
    }
    conn.state = 'hello';
    conn.later(this.timing.helloMs, () => {
      if (conn.state === 'hello') conn.close(CLOSE_CODES.protocolError);
    });
  }

  private outboxFor(id: string): Outbox {
    let o = this.outboxes.get(id);
    if (!o) {
      const state = this.states.get(id).outbox;
      o = new Outbox(state ? { state } : {});
      this.outboxes.set(id, o);
    }
    return o;
  }

  private persistOutbox(id: string): void {
    const o = this.outboxes.get(id);
    if (o) this.states.setOutbox(id, o.state());
  }

  private async onHello(conn: Connection, hello: HelloFrame): Promise<void> {
    if (hello.protocol !== PROTOCOL_VERSION) {
      conn.bye('unsupported-version', CLOSE_CODES.unsupportedVersion, `this desktop speaks protocol ${PROTOCOL_VERSION}`);
      return;
    }
    conn.hello = hello;
    if (conn.pairing) {
      conn.state = 'confirm';
      const answer = await withTimeout(
        this.deps.confirmPairing({ name: hello.name, platform: hello.platform, abilities: [...hello.abilities] }).catch(() => false),
        this.timing.confirmMs,
        false,
      );
      if ((conn.state as ConnState) === 'closed') return;
      if (!answer) {
        this.deps.logger.info(`[companion] the user did not pair ${hello.name}`);
        conn.bye('rejected', CLOSE_CODES.normal);
        return;
      }
      const taken = this.registry.get(hello.deviceId);
      const id = taken && taken.publicKey !== conn.remoteKey ? randomUUID() : hello.deviceId;
      const nowIso = new Date(this.now()).toISOString();
      const device: PairedDevice = { id, name: hello.name, platform: hello.platform === 'ios' ? 'ios' : 'android', publicKey: conn.remoteKey, abilities: [...hello.abilities], appVersion: hello.appVersion, pairedAt: nowIso, lastSeen: nowIso, ...(hello.push ? { push: { ...hello.push } } : {}), ...(hello.signingKey ? { signingKey: hello.signingKey } : {}) };
      this.registry.add(device);
      // A fresh pairing starts the seq over on both sides.
      this.states.remove(id);
      const outbox = new Outbox();
      outbox.receive(hello);
      this.outboxes.set(id, outbox);
      conn.outbox = outbox;
      conn.device = this.registry.get(id)!;
      this.persistOutbox(id);
      this.deps.logger.info(`[companion] paired ${hello.name} (${hello.platform})`);
    }
    this.ready(conn, hello);
  }

  private ready(conn: Connection, hello: HelloFrame): void {
    const device = conn.device!;
    const previous = this.live.get(device.id);
    if (previous && previous !== conn) previous.bye('replaced', CLOSE_CODES.normal);
    conn.state = 'ready';
    this.live.set(device.id, conn);
    this.droppedAt.delete(device.id);
    // The capture signing key is pinned: the first one a device sends is the one it keeps.
    const pin = hello.signingKey && !device.signingKey ? { signingKey: hello.signingKey } : {};
    if (hello.signingKey && device.signingKey && hello.signingKey !== device.signingKey) this.deps.logger.warn(`[companion] ${hello.name} sent another capture signing key; keeping the first (pair it again to change it)`);
    conn.device = this.registry.update(device.id, {
      name: hello.name,
      platform: hello.platform === 'ios' ? 'ios' : 'android',
      abilities: [...hello.abilities],
      appVersion: hello.appVersion,
      lastSeen: new Date(this.now()).toISOString(),
      // No token in this hello: the phone has none now (push switched off, or not granted).
      push: hello.push ? { ...hello.push } : undefined,
      ...pin,
    })!;
    if (hello.battery) this.presence.set(device.id, { ...(this.presence.get(device.id) ?? { foreground: true, chatVisible: null, screenOn: true, at: 0 }), battery: hello.battery });
    conn.send({ t: 'welcome', name: clip(this.deps.desktopName() || 'rpchat', 100), protocol: PROTOCOL_VERSION, characters: this.deps.characters().slice(0, 1000), serverTime: this.now() });
    for (const f of conn.outbox.replay()) conn.sendFrame(f);
    if (this.presence.get(device.id)?.foreground !== false) {
      for (const sessionId of this.activeTurns.keys()) conn.send({ t: 'typing', sessionId, typing: true });
    }
    this.persistOutbox(device.id);
    conn.every(this.timing.pingMs, () => conn.send({ t: 'ping', time: this.now() }));
    conn.every(Math.min(this.timing.idleMs, 5000), () => {
      if (this.now() - conn.lastFrameAt >= this.timing.idleMs) conn.bye('idle', CLOSE_CODES.normal);
    });
    this.changed();
    this.connectionChanged(conn.device!, true);
    try {
      this.deps.onDeviceReady?.(device.id);
    } catch (err) {
      this.deps.logger.warn('[companion] a device-ready listener failed', err);
    }
  }

  private async onFrame(conn: Connection, frame: Frame): Promise<void> {
    const device = conn.device!;
    switch (frame.t) {
      case 'hello':
        throw new Error('hello twice');
      case 'sync.request':
        return this.onSync(conn, frame);
      case 'send': {
        if (!this.states.rememberClientMessage(device.id, frame.clientMessageId)) return;
        const session = await this.deps.sessions.get(frame.sessionId);
        if (!session) {
          this.deps.logger.info(`[companion] ${device.name} wrote to a session that does not exist (${frame.sessionId})`);
          return;
        }
        const via: MessageVia = { kind: COMPANION_KIND, channel: device.name, ref: frame.clientMessageId };
        // Raised before the message is queued, like a Telegram reply (`message-received`).
        this.deps.emit({
          name: 'message-received',
          data: { characterRef: session.characterRef, channel: device.name, kind: COMPANION_KIND, text: frame.text, photos: [] },
          at: new Date(this.now()).toISOString(),
        });
        void this.deps.send(session.id, frame.text, via).catch((err: unknown) => this.deps.logger.warn(`[companion] the reply to a message from ${device.name} failed`, err));
        return;
      }
      case 'result': {
        const call = this.calls.get(frame.id);
        if (!call) return;
        this.calls.delete(frame.id);
        clearTimeout(call.timer);
        if (frame.ok) call.resolve(frame.value ?? null);
        else call.reject(resultError(frame, device));
        return;
      }
      case 'event':
        return this.onEvent(conn, frame);
      case 'presence':
        return this.setPresence(device, frame, this.now());
      case 'blob.request':
        return this.onBlob(conn, frame.id, frame.offset ?? 0);
      case 'upload.start':
      case 'upload.chunk':
      case 'upload.done':
        return this.media.onUploadFrame(device, frame, (body) => conn.send(body));
      case 'send.media':
        if (!this.states.rememberClientMessage(device.id, frame.clientMessageId)) return;
        return this.media.onSendMedia(device, conn.hello?.deviceId ?? device.id, frame);
      case 'ping':
        return conn.send({ t: 'pong', time: frame.time });
      case 'pong':
      case 'ack':
        return;
      case 'bye':
        conn.close(CLOSE_CODES.normal);
        return;
      default:
        throw new Error(`unexpected ${frame.t}`);
    }
  }

  private setPresence(device: PairedDevice, p: PresenceUpdate, at: number): void {
    const old = this.presence.get(device.id);
    if (old && old.at > at) return;
    this.presence.set(device.id, {
      foreground: p.foreground,
      chatVisible: p.chatVisible,
      screenOn: p.screenOn,
      ...(p.battery ? { battery: p.battery } : old?.battery ? { battery: old.battery } : {}),
      ...(p.driving !== undefined ? { driving: p.driving } : {}),
      ...(p.driving !== undefined && p.drivingSource ? { drivingSource: p.drivingSource } : {}),
      ...(p.onCall !== undefined ? { onCall: p.onCall } : {}),
      ...(p.headphones !== undefined ? { headphones: p.headphones } : {}),
      ...(p.nowPlaying !== undefined ? { nowPlaying: { ...p.nowPlaying } } : {}),
      at,
    });
    // Unknown after driving counts as the end: the guard lifts, so packs should hear it.
    const was = old?.driving === true;
    const is = p.driving === true;
    if (was !== is) {
      const source = (is ? p.drivingSource : old?.drivingSource) ?? 'activity';
      this.deps.logger.info(`[companion] ${device.name}: driving ${is ? 'started' : 'ended'} (${source})`);
      this.deps.emit({ name: is ? 'phone-driving-started' : 'phone-driving-ended', data: { device: device.name, source }, at: new Date(at).toISOString() });
    }
    const song = phoneSongKey(p.nowPlaying);
    if (!song) {
      this.lastPlayingSong.delete(device.id);
    } else if (p.nowPlaying?.status === 'playing' && this.lastPlayingSong.get(device.id) !== song) {
      this.lastPlayingSong.set(device.id, song);
      this.deps.emit({ name: 'song-changed', data: { ...p.nowPlaying, device: device.name }, at: new Date(at).toISOString() });
    }
    if (old?.foreground === false && p.foreground) {
      const conn = this.live.get(device.id);
      if (conn?.state === 'ready') {
        for (const sessionId of this.activeTurns.keys()) conn.send({ t: 'typing', sessionId, typing: true });
      }
    }
    this.changed();
  }

  private async onEvent(conn: Connection, event: EventFrame): Promise<void> {
    const device = conn.device!;
    const check = validateEventData(event.name, event.data);
    if (!check.ok) {
      this.deps.logger.warn(`[companion] ${device.name} sent a bad ${event.name} event: ${check.errors.join('; ')}`);
      return;
    }
    const at = new Date(event.at).toISOString();
    switch (event.name) {
      case 'safe-stop':
        this.deps.logger.info(`[companion] Stop pressed on ${device.name} (${event.data.source})`);
        await this.deps.safeStop({ at, source: event.data.source, device: device.name }).catch((err: unknown) => this.deps.logger.warn('[companion] safe-stop failed', err));
        return;
      case 'presence':
        return this.setPresence(device, event.data, event.at);
      case 'notify-action': {
        const shown = this.states.notification(device.id, event.data.notificationId);
        if (!shown) {
          this.deps.logger.info(`[companion] a notification action from ${device.name} for an unknown notification`);
          return;
        }
        const label = shown.actions.find((a) => a.id === event.data.actionId)?.label ?? event.data.actionId;
        if (shown.message) {
          // A button under a sdk.messaging.notify message: the same event as a tap in Telegram.
          this.deps.emit({
            name: 'message-button',
            data: { characterRef: shown.characterRef, channel: device.name, kind: 'companion', id: event.data.actionId, label, messageId: event.data.notificationId, threadId: shown.message.threadId },
            at,
          });
          return;
        }
        this.deps.emit({
          name: 'notify-action',
          data: { characterRef: shown.characterRef, id: event.data.actionId, label, notificationId: event.data.notificationId, by: 'phone', device: device.name },
          at,
        });
        return;
      }
      case 'todo-action': {
        if (!this.deps.todoAction) return;
        const { characterRef, id, action } = event.data;
        await this.deps.todoAction({ characterRef, id, action, device: device.name, deviceId: device.id }).catch((err: unknown) => this.deps.logger.info(`[companion] a to-do ${action} from ${device.name} was not applied: ${(err as Error).message}`));
        return;
      }
      case 'geofence': {
        // Fence ids on the phone are `<characterRef>:<id>` (capabilities/location.ts).
        const fence = parseWireFenceId(event.data.id);
        if (!fence || !this.deps.characters().some((c) => c.ref === fence.characterRef)) {
          this.deps.logger.info(`[companion] a geofence crossing from ${device.name} for a character that is gone`);
          return;
        }
        this.deps.emit({
          name: 'geofence',
          data: { characterRef: fence.characterRef, id: fence.id, transition: event.data.transition, at: new Date(event.data.at).toISOString(), device: device.name },
          at,
        });
        return;
      }
      case 'button': {
        const found = await this.findMessage(event.data.messageId);
        if (!found) {
          this.deps.logger.info(`[companion] a button tap from ${device.name} on a message that is gone`);
          return;
        }
        // The label comes from the message's own buttons, and a button it does not have is no tap.
        const tap = chatButtonEvent(found.session, found.message, event.data.buttonId, { kind: COMPANION_KIND, channel: device.name }, at);
        if (!tap) {
          this.deps.logger.info(`[companion] a tap from ${device.name} on a button the message does not have`);
          return;
        }
        this.deps.emit(tap);
        return;
      }
      case 'calendar-edit': {
        const ref = event.data.characterRef;
        if (!this.deps.characters().some((c) => c.ref === ref)) {
          this.deps.logger.info(`[companion] a calendar edit from ${device.name} for an unknown character`);
          return;
        }
        let deleted: { id: string; title: string } | undefined;
        if (event.data.kind === 'event' && this.deps.calendarEventEdit) {
          const outcome = await this.deps
            .calendarEventEdit({ characterRef: ref, ...(event.data.id !== undefined ? { id: event.data.id } : {}), change: event.data.change, device: device.name })
            .catch((err: unknown) => {
              this.deps.logger.info(`[companion] a calendar event edit from ${device.name} was not applied: ${(err as Error).message}`);
              return undefined;
            });
          deleted = outcome?.deleted;
        }
        if (deleted) {
          this.deps.emit({
            name: 'calendar-deleted',
            data: { characterRef: ref, eventId: deleted.id, title: deleted.title, by: 'phone', device: device.name },
            at,
          });
        }
        const change = event.data.change as unknown as Record<string, Json>;
        this.deps.emit({
          name: 'calendar-edit',
          data: { characterRef: ref, kind: event.data.kind, ...(event.data.id !== undefined ? { id: event.data.id } : {}), change: { ...change }, by: 'phone', device: device.name },
          at,
        });
        return;
      }
      case 'calendar-answer': {
        const ref = event.data.characterRef;
        const found = await this.deps.calendarAnswer?.(ref, event.data.eventId, event.data.answerId).catch(() => undefined);
        if (!found) {
          this.deps.logger.info(`[companion] a calendar answer from ${device.name} for an event or answer that is gone`);
          return;
        }
        this.deps.emit({
          name: 'calendar-answer',
          data: { characterRef: ref, eventId: event.data.eventId, id: event.data.answerId, label: found.label, title: found.title, by: 'phone', device: device.name },
          at,
        });
        return;
      }
      case 'lock-changed':
      case 'lock-request':
      case 'lock-proposal': {
        // Only to the keyholder (data.characterRef scopes the dispatch), and only while it exists.
        const ref = event.data.characterRef;
        if (!this.deps.characters().some((c) => c.ref === ref)) {
          this.deps.logger.info(`[companion] a ${event.name} from ${device.name} for an unknown character`);
          return;
        }
        this.deps.emit({ name: event.name, data: lockEventData(event, device.name), at });
        return;
      }
      case 'phone-notification': {
        if (this.now() - event.at > PHONE_NOTIFICATION_MAX_AGE_MS) return;
        const d = event.data;
        this.deps.emit({
          name: 'phone-notification',
          data: {
            ...(d.id !== undefined ? { id: d.id } : {}),
            packageName: d.packageName,
            ...(d.app !== undefined ? { app: d.app } : {}),
            ...(d.title !== undefined ? { title: d.title } : {}),
            ...(d.text !== undefined ? { text: d.text } : {}),
            ...(d.subText !== undefined ? { subText: d.subText } : {}),
            ...(d.category !== undefined ? { category: d.category } : {}),
            postedAt: new Date(d.postedAt).toISOString(),
            device: device.name,
          },
          at,
        });
        return;
      }
      case 'phone-notification-removed': {
        if (this.now() - event.at > PHONE_NOTIFICATION_MAX_AGE_MS) return;
        const d = event.data;
        this.deps.emit({
          name: 'phone-notification-removed',
          data: {
            id: d.id,
            packageName: d.packageName,
            ...(d.app !== undefined ? { app: d.app } : {}),
            ...(d.title !== undefined ? { title: d.title } : {}),
            ...(d.text !== undefined ? { text: d.text } : {}),
            ...(d.category !== undefined ? { category: d.category } : {}),
            reason: d.reason,
            ...(d.postedAt !== undefined ? { postedAt: new Date(d.postedAt).toISOString() } : {}),
            removedAt: new Date(d.removedAt).toISOString(),
            device: device.name,
          },
          at,
        });
        return;
      }
      default:
        for (const l of this.eventListeners) {
          try {
            l({ device: { id: device.id, name: device.name }, name: event.name, data: event.data as unknown as Record<string, unknown>, at: event.at });
          } catch (err) {
            this.deps.logger.warn(`[companion] a ${event.name} listener failed`, err);
          }
        }
    }
  }

  private async findMessage(id: string): Promise<{ characterRef: string; session: Session; message: ChatMessage } | undefined> {
    for (const s of await this.deps.sessions.list()) {
      const m = (await this.deps.sessions.messages(s.id)).find((x) => x.id === id);
      if (m) return { characterRef: s.characterRef, session: s, message: m };
    }
    return undefined;
  }

  private async onSync(conn: Connection, req: SyncRequestFrame): Promise<void> {
    const page = await syncPage({
      requestId: req.requestId,
      cursor: decodeCursor(req.cursor),
      ...(req.limit !== undefined ? { limit: req.limit } : {}),
      ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
      sessions: await this.deps.sessions.list(),
      messagesOf: (id) => this.deps.sessions.messages(id),
      journal: this.journal,
      now: this.now(),
    });
    conn.lastCursor = page.cursor;
    conn.send(page);
  }

  private async onBlob(conn: Connection, id: string, offset: number): Promise<void> {
    const fail = (code: string, message: string): void => conn.send({ t: 'blob.chunk', id, offset, total: 0, data: '', last: true, error: { code, message } });
    let blob: { data: Uint8Array; mime?: string } | undefined;
    try {
      if (id.startsWith('asset:') || id.startsWith('offer:')) {
        // Only the device it was handed to, and only while it lives. Never falls through to deps.blob.
        const s = this.shared.get(id);
        blob = s && (!s.device || s.device === conn.device?.id) && s.expires > this.now() ? await s.read() : undefined;
      } else {
        blob = await this.deps.blob(id);
      }
    } catch (err) {
      if (err instanceof RpError && err.code === 'INVALID_ARGUMENT') return fail('INVALID_ARGUMENT', 'blob too large');
      this.deps.logger.warn(`[companion] reading blob ${id} failed`, err);
      return fail('INTERNAL', 'the blob could not be read');
    }
    if (!blob) return fail('NOT_FOUND', 'no such blob');
    let chunks;
    try {
      chunks = blobChunks(id, blob.data, blob.mime && /^[a-z]+\/[a-zA-Z0-9.+-]{1,100}$/.test(blob.mime) ? blob.mime : undefined, offset);
    } catch {
      return fail('INVALID_ARGUMENT', 'blob too large');
    }
    for (const c of chunks) {
      if (conn.state !== 'ready') return;
      conn.send(c);
      // Let the socket drain between chunks of a big avatar.
      if (conn.ws.bufferedAmount > 1 << 20) await new Promise((r) => setTimeout(r, 20));
    }
  }

  // ---- live chat updates ----------------------------------------------------------------

  private onChat(event: ChatEvent): void {
    const now = this.now();
    switch (event.type) {
      case 'message-updated':
        this.journal.changed(event.message.id, event.sessionId, now);
        void this.pushMessage(event.sessionId, event.message);
        this.maybeWake(event.message);
        return;
      case 'message-added':
        void this.pushMessage(event.sessionId, event.message);
        this.maybeWake(event.message);
        return;
      case 'message-removed':
        this.journal.removed(event.messageId, event.sessionId, now);
        void this.pushRemoved(event.sessionId, [event.messageId]);
        return;
      case 'text-delta':
        this.pushDelta(event.sessionId, event.messageId, event.delta);
        return;
      case 'turn-started': {
        let turns = this.activeTurns.get(event.sessionId);
        const wasTyping = (turns?.size ?? 0) > 0;
        if (!turns) {
          turns = new Set();
          this.activeTurns.set(event.sessionId, turns);
        }
        turns.add(event.turnId);
        if (!wasTyping) this.pushTyping(event.sessionId, true);
        return;
      }
      case 'turn-finished': {
        const turns = this.activeTurns.get(event.sessionId);
        if (!turns) return;
        turns.delete(event.turnId);
        if (turns.size === 0) {
          this.activeTurns.delete(event.sessionId);
          this.pushTyping(event.sessionId, false);
        }
        return;
      }
      // A thread was opened, renamed, archived or muted, or a session or thread deleted: the phone's list follows.
      case 'session-updated':
        this.pushSession(event.session, []);
        return;
      case 'session-removed':
        if (this.activeTurns.delete(event.sessionId)) this.pushTyping(event.sessionId, false);
        this.journal.sessionRemoved(event.sessionId, now);
        this.pushSession(undefined, [event.sessionId]);
        return;
      default:
        return;
    }
  }

  // ---- push ---------------------------------------------------------------------------------

  /** A new assistant message (once it has text): wake every offline phone that has a push token. */
  private maybeWake(message: ChatMessage): void {
    if (!this.deps.push || message.role !== 'assistant' || !isVisibleMessage(message)) return;
    if (this.pushedMessages.has(message.id)) return;
    this.pushedMessages.add(message.id);
    if (this.pushedMessages.size > 1000) this.pushedMessages.delete(this.pushedMessages.values().next().value!);
    for (const d of this.registry.list()) if (d.push && !this.live.has(d.id)) void this.wake(d, 'message');
  }

  private async wake(d: PairedDevice, reason: PushReason): Promise<void> {
    if (!this.deps.push || !d.push || this.live.has(d.id)) return;
    await this.deps.push.wake({ id: d.id, name: d.name, push: d.push }, reason);
  }

  /** The push service said this device's token is dead: forget it until the next `hello`. */
  forgetPushToken(deviceId: string): void {
    if (this.registry.get(deviceId)?.push) {
      this.registry.update(deviceId, { push: undefined });
      this.changed();
    }
  }

  private readyConns(): Connection[] {
    return [...this.live.values()].filter((c) => c.state === 'ready');
  }

  private async pushMessage(sessionId: string, message: ChatMessage): Promise<void> {
    const conns = this.readyConns();
    if (conns.length === 0) return;
    if (!isVisibleMessage(message)) return;
    const session = await this.deps.sessions.get(sessionId).catch(() => undefined);
    for (const c of conns) {
      try {
        c.send({ t: 'sync.batch', requestId: null, sessions: session ? [wireSession(session)] : [], messages: [wireMessage(message)], cursor: c.lastCursor, more: false });
      } catch (err) {
        this.deps.logger.warn('[companion] a live update did not fit a frame', err);
      }
    }
  }

  private async pushRemoved(sessionId: string, ids: string[]): Promise<void> {
    const conns = this.readyConns();
    if (conns.length === 0) return;
    const session = await this.deps.sessions.get(sessionId).catch(() => undefined);
    for (const c of conns) c.send({ t: 'sync.batch', requestId: null, sessions: session ? [wireSession(session)] : [], messages: [], removedMessageIds: ids, cursor: c.lastCursor, more: false });
  }

  private pushSession(session: Session | undefined, removed: string[]): void {
    for (const c of this.readyConns()) {
      c.send({ t: 'sync.batch', requestId: null, sessions: session ? [wireSession(session)] : [], messages: [], ...(removed.length ? { removedSessionIds: removed } : {}), cursor: c.lastCursor, more: false });
    }
  }

  private pushDelta(sessionId: string, messageId: string, delta: string): void {
    if (!delta) return;
    for (const c of this.readyConns()) {
      // Streaming is for a phone that is looking; a phone in the background gets the final text.
      if (this.presence.get(c.device!.id)?.foreground === false) continue;
      for (let i = 0; i < delta.length; i += DELTA_MAX) c.send({ t: 'stream.delta', sessionId, messageId, delta: delta.slice(i, i + DELTA_MAX) });
    }
  }

  private pushTyping(sessionId: string, typing: boolean): void {
    for (const c of this.readyConns()) {
      // Typing indicators are for a phone that is looking; stopping still goes out so it never gets stuck.
      if (typing && this.presence.get(c.device!.id)?.foreground === false) continue;
      c.send({ t: 'typing', sessionId, typing });
    }
  }

  // ---- helpers ------------------------------------------------------------------------

  private livePairingCode(): PairingCode | undefined {
    const c = this.pairingCode;
    if (c && c.expiresAt <= this.now()) this.pairingCode = undefined;
    return this.pairingCode;
  }

  private changed(): void {
    try {
      this.deps.onStatusChange?.();
    } catch {
      /* a listener's problem */
    }
  }
}

function resultError(frame: ResultFrame, device: PairedDevice): RpError {
  const e = frame.error;
  const code = e && errorCodes.has(e.code) ? (e.code as ConstructorParameters<typeof RpError>[0]) : 'CAPABILITY_FAILED';
  const details = e?.details && typeof e.details === 'object' && !Array.isArray(e.details) ? { ...(e.details as Record<string, Json>), device: device.id } : { ...(e?.details !== undefined ? { phone: e.details as Json } : {}), device: device.id, ...(e && !errorCodes.has(e.code) ? { phoneCode: e.code } : {}) };
  return new RpError(code, e?.message ? `${device.name}: ${e.message}` : `${device.name} refused the call`, details);
}

function byLastSeen(a: PairedDevice, b: PairedDevice): number {
  return Date.parse(b.lastSeen ?? b.pairedAt) - Date.parse(a.lastSeen ?? a.pairedAt);
}

function validPort(p: unknown): p is number {
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p <= 65535;
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

const LOOPBACK = '127.0.0.1';

/**
 * Where to listen: the Tailscale address, plus loopback when there is none or a tunnel is in use
 * (tunnels connect locally). `tunnelled` may be the own tunnel URL (set means tunnelled).
 */
export function bindHosts(tailscale: string | null, tunnelled: boolean | string): string[] {
  if (!tailscale) return [LOOPBACK];
  const t = typeof tunnelled === 'string' ? Boolean(tunnelled.trim()) : tunnelled;
  return t ? [tailscale, LOOPBACK] : [tailscale];
}

/**
 * The endpoints a QR code lists, in order: the connection in use first, then Tailscale as the
 * fallback, then the own / callback tunnel URL. 127.0.0.1 when there is nothing else.
 */
export function companionEndpoints(o: { active: CompanionActiveConnection; tailscale: string | null; port: number; named?: string; quick?: string; own?: string }): string[] {
  const tail = o.tailscale ? `ws://${o.tailscale}:${o.port}` : undefined;
  const order: Array<string | undefined> =
    o.active === 'cloudflare' ? [o.named, tail, o.own] : o.active === 'quick-tunnel' ? [o.quick, tail, o.own] : o.active === 'own-url' ? [o.own, tail] : [tail, o.own];
  const out = [...new Set(order.filter((e): e is string => Boolean(e)))];
  return out.length ? out : [`ws://${LOOPBACK}:${o.port}`];
}

/** `https://host/base` → `wss://host/base/companion`; undefined for anything else. */
export function tunnelEndpoint(base: string): string | undefined {
  const text = base.trim();
  if (!text) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'wss:') return undefined;
  const prefix = url.pathname.replace(/\/+$/, '');
  return `wss://${url.host}${prefix}${COMPANION_PATH}`;
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data) && data.every((d) => d instanceof Uint8Array)) return new Uint8Array(Buffer.concat(data as Uint8Array[]));
  return undefined;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    t.unref?.();
    void p.then((v) => {
      clearTimeout(t);
      resolve(v);
    });
  });
}
