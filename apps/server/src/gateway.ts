/**
 * Unified TLS (`wss://`) + Bearer Token JSON WebSocket gateway for `@rp/server`.
 *
 * Replaces Noise IK custom binary handshakes with standard TLS encryption (`https.Server` +
 * `wss://`) and per-client bearer tokens:
 * - Every WebSocket message is a plain UTF-8 JSON object encrypted in transit by TLS 1.3.
 * - No 64 KiB packet cap, no custom cipher state or nonce desync across reconnects.
 * - Pairing exchanges a single-use `pairCode` in `hello` for a persistent random bearer `token`
 *   returned in `welcome` (stored SHA-256 hashed on the server).
 * - Reconnecting clients authenticate with `token` (in `hello` or `Authorization: Bearer ...`).
 * - Immediately pushes `config.sync` (authoritative settings + policy) on connect and broadcasts
 *   live updates on every settings/policy change.
 */
import { blobCacheControl, blobIdFromHttpPath, serveBlobBuffer, serveBlobFile } from './blob-http.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CLOSE_CODES,
  FRAME_INFO,
  MAX_BLOB_BYTES,
  PAIRING_CODE_TTL_MS,
  LEGACY_BLOB_ID,
  PROTOCOL_VERSION,
  blobChunks,
  blobIdFromWire,
  validateEventData,
} from '@rp/companion-protocol';
import type {
  Battery,
  ByeReason,
  CalendarChange,
  Character,
  ClientKind,
  DrivingSource,
  NowPlaying as ProtocolNowPlaying,
  PushToken,
} from '@rp/companion-protocol';
import type {
  ChatEvent,
  ChatMessage,
  ClientConfigPush,
  ClientPlatform,
  CompanionDeviceInfo,
  CompanionPairing,
  CompanionStatus,
  ConnectedClientInfo,
  HostEvent,
  HostEventName,
  Json,
  MessageVia,
  PresenceDevice,
  ServerPairPayload,
  Session,
} from '@rp/shared';
import { RpError } from '@rp/shared';
import { PHONE_WIDGET_ID_PREFIX } from './phone-widgets.js';
import { chatButtonEvent, parseWireFenceId, tokenFromCalendarPath } from '@rp/core';
import {
  ChangeJournal,
  ClientRegistry,
  ClientStateStore,
  generateBearerToken,
  generatePairCode,
  hashToken,
  safeEqualString,
  type PairedClient,
} from './store.js';
import { castNames, decodeCursor, encodeCursor, isVisibleMessage, syncPage, wireMessage, THREAD_CAST_MARKER, THREAD_LOCK_MARKER, WIDGET_LINK_MARKER, wireSession } from './sync.js';
import type { WireCast } from './sync.js';
import type { TlsMaterial } from './tls.js';
import { ServerUploadStore, type CompletedUpload } from './uploads.js';

export const GATEWAY_PATH = '/ws';
export const LEGACY_COMPANION_PATH = '/companion';
export const DEFAULT_SERVER_PORT = 47841;
export const CALL_TIMEOUT_MS = 30_000;
/** How long `call.busy` can keep one client call alive in all (a slow download of a huge video). */
export const MAX_BUSY_CALL_MS = 30 * 60_000;
/** Raw bytes per `blob.chunk` when streaming a file to a desktop (larger than phones' chunks). */
const FILE_BLOB_CHUNK_BYTES = 256 * 1024;
/** Raw bytes per `blob.chunk` to a phone (what its frame schema allows). */
const PHONE_BLOB_CHUNK_BYTES = 32 * 1024;
/** A `message-button` for the same button of the same message within this long is one tap. */
const BUTTON_REPEAT_MS = 2000;
/** Socket backlog above which file streaming waits. */
const FILE_BLOB_MAX_BUFFERED = 4 * 1024 * 1024;
/** The largest file streamed (to a desktop whole, to a phone by ranges). */
const MAX_FILE_BLOB_BYTES = 16 * 1024 * 1024 * 1024;
export const REACHABLE_GRACE_MS = 2 * 60_000;
export const SHARED_BLOB_TTL_MS = 5 * 60_000;
export const SHARED_BLOB_MAX = 32;
const DELTA_MAX = 16_384;
/** Max JSON WebSocket frame size (16 MiB — plenty for typings, large history, config.sync). */
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface GatewayTiming {
  helloMs: number;
  idleMs: number;
  pingMs: number;
}

export const DEFAULT_GATEWAY_TIMING: GatewayTiming = {
  helloMs: 15_000,
  idleMs: 90_000,
  pingMs: 30_000,
};

export interface GatewayLogger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  debug(message: string, ...rest: unknown[]): void;
}

export interface ClientGatewayDeps {
  dir: string;
  host: string;
  port: number;
  /** TLS cert + key for `wss://`. Omit ONLY when terminating TLS at a reverse proxy. */
  tls?: TlsMaterial;
  advertiseUrls?: string[];
  serverName: string;
  characters(): Character[];
  configPush(): Promise<ClientConfigPush>;
  blob(id: string): Promise<{ data: Uint8Array; mime?: string } | undefined>;
  /**
   * The file behind a blob id, when it is one on disk. Such blobs are streamed to a desktop in
   * ranges straight from the file, with no size cap; phones still get them whole from `blob`.
   */
  blobFile?(id: string): Promise<{ file: string; size: number; mime?: string } | undefined>;
  sessions: {
    list(): Promise<Session[]>;
    get(id: string): Promise<Session | undefined>;
    messages(id: string): Promise<ChatMessage[]>;
  };
  onChat(listener: (event: ChatEvent) => void): () => void;
  send(sessionId: string, text: string, via: MessageVia): Promise<void>;
  emit(event: HostEvent): void;
  /** A desktop's periodic presence sample (`presence-snapshot`), with the desktop that sent it. */
  onDesktopPresence?(snapshot: Record<string, unknown>, client: PairedClient): void;
  /** A phone's presence changed (`presence` frame or event). */
  onPhonePresence?(client: PairedClient): void;
  onRpc(method: string, args: unknown[], client: PairedClient): Promise<unknown>;
  confirmPairing?(client: { name: string; platform: string; clientKind: ClientKind; abilities: string[] }): Promise<boolean>;
  safeStop?(info: { at: string; source: string; device: string }): Promise<void>;
  /**
   * A tap on a button of a pack widget on the phone (`notify-action` on a `pw:` id, `phone-widgets.ts`):
   * the character, its widget id and the message the tap raises; undefined when the widget or button is gone.
   */
  phoneWidgetTap?(notificationId: string, actionId: string): { characterRef: string; widgetId: string; message: Json } | undefined;
  /** The phone page id of a character's widget, for a button's `open` (`PhoneWidgets.pageIdFor`). */
  phonePageId?(characterRef: string, widgetId: string): string | undefined;
  /**
   * A message from a pack widget's page on the phone (`widget-page-message { id, message }`): the
   * character, its widget id and the message; undefined when the page is gone or the message too big.
   */
  phoneWidgetPageMessage?(id: string, message: unknown): { characterRef: string; widgetId: string; message: Json } | undefined;
  todoAction?(action: { characterRef: string; id: string; action: 'done' | 'snooze' | 'decline' | 'open'; device: string; deviceId: string }): Promise<void>;
  /** The label and title behind a `calendar-answer` tap; undefined when the event or answer is gone (or hidden). */
  calendarAnswer?(characterRef: string, eventId: string, answerId: string): Promise<{ label: string; title: string } | undefined>;
  /**
   * The user created, edited or deleted one of a character's events on the phone (`calendar-edit`
   * with `kind: "event"`). Resolves `deleted` when an event went, for `calendar-deleted`.
   */
  calendarEventEdit?(edit: { characterRef: string; id?: string; change: CalendarChange; device: string }): Promise<{ deleted?: { id: string; title: string }; refused?: boolean } | void>;
  /** The ICS text behind a calendar feed secret (`GET /calendar/<token>.ics`), or undefined. */
  calendarIcs?(token: string): Promise<string | undefined>;
  onUploadComplete?(upload: CompletedUpload, client: PairedClient): Promise<void> | void;
  /** A voice message or photo the user sent from the phone (`send.media`); resolves once it is stored. */
  onSendMedia?(client: PairedClient, frame: Record<string, unknown>): Promise<void>;
  onClientReady?(client: PairedClient): void;
  onClientsChange?(): void;
  logger: GatewayLogger;
  now?: () => number;
  timing?: Partial<GatewayTiming>;
}

interface PairingCode {
  code: string;
  expiresAt: number;
  grantAdmin?: boolean;
}

interface ClientPresence {
  foreground: boolean;
  chatVisible: string | null;
  screenOn: boolean;
  battery?: Battery;
  driving?: boolean;
  drivingSource?: DrivingSource;
  onCall?: boolean;
  headphones?: boolean;
  nowPlaying?: ProtocolNowPlaying;
  at: number;
  /** When the user was last seen using the phone (app in front, screen on); undefined when never. */
  activeAt?: number;
}

/** One paired desktop or phone, as `sdk.presence.status()` builds its devices from. */
export interface GatewayDevice {
  id: string;
  name: string;
  kind: 'desktop' | 'phone';
  online: boolean;
  lastSeen: string | null;
  /** What the client offered in `hello` (module ids for a desktop, companion abilities for a phone). */
  abilities: string[];
  /** A phone's last presence report (kept while offline; `online` says whether it is current). */
  phone?: {
    foreground: boolean;
    /** The session shown in front, or null. */
    chatVisible: string | null;
    screenOn: boolean;
    driving: boolean | null;
    onCall: boolean | null;
    headphones: boolean | null;
    nowPlaying: { title: string; artist?: string; album?: string } | null;
    battery: Battery | null;
    /** When the user last used it (ms), or null. */
    activeAt: number | null;
  };
}

/** What the phones say about the user, for the server's merged presence snapshot. */
export interface PhoneActivity {
  /** A connected phone has the app in front with the screen on. */
  active: boolean;
  /** A connected phone shows this session's chat (any chat when no session is given). */
  chatVisible: boolean;
  /** The latest time any phone was in use (ms), or null when never seen. */
  lastActiveAt: number | null;
}

/** `call.method` in the companion protocol schema (frames.json): a phone cannot read any other. */
const CALL_METHOD = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/;

interface PendingCall {
  deviceId: string;
  /** The connection the call went out on: its answer can only come back there. */
  conn: ClientConnection;
  resolve(value: unknown): void;
  reject(err: unknown): void;
  timer: NodeJS.Timeout;
  /** Re-arms the timeout: a client that is still working on the call says so with `call.busy`. */
  extend(): void;
}

interface SharedBlob {
  deviceId?: string;
  expires: number;
  read: () => Promise<{ data: Uint8Array; mime?: string } | undefined>;
  /** A share of a file on disk: streamed in the ranges asked for, never read whole. */
  file?: { file: string; mime?: string };
}

type ConnState = 'hello' | 'confirm' | 'ready' | 'closed';

/** Loose incoming JSON message over TLS WebSocket. */
type WireMsg = Record<string, unknown> & { t: string };

/** How long to wait before acking reliable frames, so a burst gets one ack. */
const ACK_DELAY_MS = 50;

class ClientConnection {
  state: ConnState = 'hello';
  client: PairedClient | undefined;
  headerToken: string | undefined;
  lastFrameAt: number;
  lastCursor = encodeCursor({ t: 0 });
  private seq = 1;
  private timers: NodeJS.Timeout[] = [];
  /** The highest reliable seq received from the client. */
  private lastReceived = 0;
  private ackTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly ws: WebSocket,
    now: number,
    headerToken?: string,
  ) {
    this.lastFrameAt = now;
    this.headerToken = headerToken;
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

  send(body: Record<string, unknown>): void {
    if (this.state === 'closed' || this.ws.readyState !== this.ws.OPEN) return;
    const msg = { seq: this.seq++, ...body };
    this.ws.send(JSON.stringify(msg));
  }

  /**
   * A reliable frame (`send`, `event`, `send.media`) was handled: ack it, so the client drops it
   * from its outbox. Acks are cumulative and sent shortly after, one for a burst (a reconnect
   * replays every unacked frame at once). Replays are acked again: the client missed our ack.
   */
  received(seq: number): void {
    if (seq > this.lastReceived) this.lastReceived = seq;
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = undefined;
      if (this.lastReceived === 0) return;
      this.send({ t: 'ack', ack: this.lastReceived });
    }, ACK_DELAY_MS);
    this.ackTimer.unref?.();
  }

  /** The client said `bye` (for the disconnect log). */
  closedByClientBye = false;

  bye(reason: ByeReason, code: number): void {
    if (this.state === 'closed') return;
    try {
      this.send({ t: 'bye', reason });
    } catch {
      /* ignore */
    }
    this.close(code, reason);
  }

  close(code?: number, reason?: string): void {
    if (this.state === 'closed') return;
    this.state = 'closed';
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.ackTimer) clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
    try {
      if (this.ws.readyState === this.ws.OPEN || this.ws.readyState === this.ws.CONNECTING) {
        if (code !== undefined) this.ws.close(code, reason);
        else this.ws.close();
      }
    } catch {
      /* ignore */
    }
  }
}

export class ClientGateway {
  readonly registry: ClientRegistry;
  readonly stateStore: ClientStateStore;
  readonly journal: ChangeJournal;
  readonly uploads: ServerUploadStore;

  private readonly timing: GatewayTiming;
  private readonly now: () => number;
  private server: http.Server | https.Server | undefined;
  private wss: WebSocketServer | undefined;
  private listeningPort: number | null = null;
  private extraEndpoints: string[] = [];
  private pairingCode: PairingCode | undefined;
  private readonly live = new Map<string, ClientConnection>();
  private readonly allConns = new Set<ClientConnection>();
  private readonly presence = new Map<string, ClientPresence>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly sharedBlobs = new Map<string, SharedBlob>();
  /** When each `character + message + button` last raised `message-button` ([emitButton]). */
  private readonly recentButtons = new Map<string, number>();
  private offChat: (() => void) | undefined;
  /** Running turns per session and who is writing in each (a cast member's id, null: the character), for typing frames. */
  private readonly activeTurns = new Map<string, Map<string, string | null>>();
  /** The cast names of group-chat threads by session id, for phones that get "Name: " before a member's message. */
  private castNameMap = new Map<string, Map<string, string>>();
  private stopped = false;

  constructor(private readonly deps: ClientGatewayDeps) {
    this.timing = { ...DEFAULT_GATEWAY_TIMING, ...(deps.timing ?? {}) };
    this.now = deps.now ?? (() => Date.now());
    this.registry = new ClientRegistry(`${deps.dir}/clients.json`);
    this.stateStore = new ClientStateStore(`${deps.dir}/state`);
    this.journal = new ChangeJournal(`${deps.dir}/changes.json`);
    this.uploads = new ServerUploadStore(`${deps.dir}/uploads`);
  }

  get port(): number | null {
    return this.listeningPort;
  }

  get tlsFingerprint(): string | undefined {
    return this.deps.tls?.fingerprintSha256;
  }

  get tlsEnabled(): boolean {
    return this.deps.tls !== undefined;
  }

  async start(): Promise<{ host: string; port: number; wsUrl: string; tlsFingerprint?: string }> {
    this.stopped = false;

    const onRequest: http.RequestListener = (req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            serverName: this.deps.serverName,
            protocol: PROTOCOL_VERSION,
            tls: this.tlsEnabled,
          }),
        );
        return;
      }
      const blobWire = blobIdFromHttpPath((req.url ?? '/').split('?')[0] ?? '/');
      if (blobWire !== undefined) {
        void this.serveBlobHttp(req, res, blobWire).catch((err: unknown) => {
          this.deps.logger.warn(`[gateway] serving a blob over HTTP failed: ${(err as Error).message}`);
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end();
        });
        return;
      }
      const token = tokenFromCalendarPath((req.url ?? '/').split('?')[0] ?? '/');
      if (token && this.deps.calendarIcs && (req.method === 'GET' || req.method === 'HEAD')) {
        void this.serveCalendar(req, res, token);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('rpchat server');
    };

    const server = this.deps.tls
      ? https.createServer({ cert: this.deps.tls.certPem, key: this.deps.tls.keyPem }, onRequest)
      : http.createServer(onRequest);

    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD_BYTES });
    server.on('upgrade', (req, socket, head) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath !== '/' && urlPath !== GATEWAY_PATH && urlPath !== LEGACY_COMPANION_PATH) {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : undefined;
      wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, bearer));
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.deps.port, this.deps.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    this.listeningPort = addr.port;
    this.server = server;
    this.wss = wss;

    this.offChat = this.deps.onChat((event) => this.handleChatEvent(event));
    void this.deps.sessions
      .list()
      .then((sessions) => {
        for (const [id, names] of castNames(sessions)) this.castNameMap.set(id, names);
      })
      .catch(() => undefined);

    const wsUrl = this.localWsUrl();
    this.deps.logger.info(
      `[gateway] listening on ${wsUrl}${this.tlsFingerprint ? ` (TLS SHA-256 ${this.tlsFingerprint.slice(0, 16)}…)` : ' (plain HTTP behind proxy)'}`,
    );
    return {
      host: this.deps.host,
      port: addr.port,
      wsUrl,
      ...(this.tlsFingerprint ? { tlsFingerprint: this.tlsFingerprint } : {}),
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.offChat?.();
    this.offChat = undefined;
    for (const [id, call] of this.pendingCalls) {
      clearTimeout(call.timer);
      call.reject(new RpError('CAPABILITY_FAILED', 'Server shutting down'));
      this.pendingCalls.delete(id);
    }
    for (const conn of [...this.allConns]) {
      conn.bye('shutdown', CLOSE_CODES.normal);
    }
    this.allConns.clear();
    this.live.clear();
    this.journal.flush();
    this.uploads.close();

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss!.close(() => resolve()));
      this.wss = undefined;
    }
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    this.listeningPort = null;
  }

  /**
   * `GET|HEAD /blob/<wire id>`: a file blob (pack or home media) with byte ranges, for a paired
   * device's bearer token (the one its socket uses; a revoked or unknown one is 401).
   */
  private async serveBlobHttp(req: http.IncomingMessage, res: http.ServerResponse, wireId: string): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain' });
      res.end();
      return;
    }
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
    const th = bearer ? hashToken(bearer) : undefined;
    const client = th && !this.registry.isRevoked(th) ? this.registry.byTokenHash(th) : undefined;
    if (!client) {
      res.writeHead(401, { 'Content-Type': 'text/plain', 'WWW-Authenticate': 'Bearer' });
      res.end();
      return;
    }
    // The same blobs as `blob.request`: a file on disk, else a share (only for its device) or a blob held in memory.
    const blobId = blobIdFromWire(wireId);
    const cache = blobCacheControl(blobId);
    this.pruneSharedBlobs();
    const sharedFile = this.sharedFile(blobId, client.id);
    if (sharedFile) {
      await serveBlobFile(req, res, sharedFile, { cache });
      return;
    }
    if (!this.sharedBlobs.has(blobId) && this.deps.blobFile) {
      const file = await this.deps.blobFile(blobId).catch(() => undefined);
      if (file) {
        await serveBlobFile(req, res, file, { cache });
        return;
      }
    }
    const shared = this.sharedBlobs.get(blobId);
    const blob = shared && (!shared.deviceId || shared.deviceId === client.id) ? await shared.read().catch(() => undefined) : await this.deps.blob(blobId).catch(() => undefined);
    if (!blob) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    serveBlobBuffer(req, res, blob, { cache });
  }

  /** A character's calendar feed, read-only, for calendar apps that subscribe to it. */
  private async serveCalendar(req: http.IncomingMessage, res: http.ServerResponse, token: string): Promise<void> {
    let ics: string | undefined;
    try {
      ics = await this.deps.calendarIcs?.(token);
    } catch (err) {
      this.deps.logger.warn('[gateway] could not read a calendar feed', err);
    }
    if (!ics) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Content-Length': String(Buffer.byteLength(ics, 'utf8')), 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : ics);
  }

  /** The http(s) address of a path on this server, on its first advertised endpoint (the tailnet one when there is one). */
  httpUrl(pathname: string): string {
    const ws = this.endpoints()[0] ?? this.localWsUrl();
    const url = new URL(ws.replace(/^ws/i, 'http'));
    url.pathname = pathname;
    url.search = '';
    return url.toString();
  }

  localWsUrl(): string {
    const scheme = this.tlsEnabled ? 'wss' : 'ws';
    const host = this.deps.host === '0.0.0.0' || this.deps.host === '::' ? '127.0.0.1' : this.deps.host;
    return `${scheme}://${host}:${this.listeningPort ?? this.deps.port}${GATEWAY_PATH}`;
  }

  /** Dynamically register extra advertised endpoints (e.g. from the embedded userspace tailnet). */
  setExtraEndpoints(urls: string[]): void {
    this.extraEndpoints = urls.filter((u) => typeof u === 'string' && u.length > 0);
  }

  endpoints(): string[] {
    const list: string[] = [];
    for (const u of this.extraEndpoints) if (!list.includes(u)) list.push(u);
    if (this.deps.advertiseUrls?.length) {
      for (const u of this.deps.advertiseUrls) if (u && !list.includes(u)) list.push(u);
    }
    const local = this.localWsUrl();
    if (!list.includes(local)) list.push(local);
    return list;
  }

  /** Create a single-use pairing invite payload (`v: 2`, `wss://` + optional self-signed `tlsFingerprint` & pre-authorized tailnet key). */
  pair(extra: { tailnetAuthKey?: string; tailnetControlUrl?: string; grantAdmin?: boolean } = {}): CompanionPairing {
    if (this.listeningPort === null) {
      throw new RpError('INTERNAL', 'Server gateway is not listening');
    }
    const code = generatePairCode();
    const expiresAt = this.now() + PAIRING_CODE_TTL_MS;
    this.pairingCode = { code, expiresAt, ...(extra.grantAdmin ? { grantAdmin: true } : {}) };
    const endpoints = this.endpoints();
    const payload: ServerPairPayload = {
      v: 2,
      endpoints,
      code,
      name: this.deps.serverName,
      ...(this.deps.tls?.selfSigned ? { tlsFingerprint: this.deps.tls.fingerprintSha256 } : {}),
      ...(extra.tailnetAuthKey ? { tailnetAuthKey: extra.tailnetAuthKey } : {}),
      ...(extra.tailnetControlUrl ? { tailnetControlUrl: extra.tailnetControlUrl } : {}),
    };
    return {
      qr: JSON.stringify(payload),
      expiresAt: new Date(expiresAt).toISOString(),
      endpoints,
    };
  }

  cancelPairing(): void {
    this.pairingCode = undefined;
  }

  clients(): ConnectedClientInfo[] {
    return this.registry.list().map((c) => {
      const live = this.live.get(c.id);
      return {
        deviceId: c.id,
        name: c.name,
        clientKind: c.clientKind,
        platform: c.platform,
        abilities: [...c.abilities],
        appVersion: c.appVersion ?? '0.1.0',
        online: Boolean(live && live.state === 'ready'),
        lastSeen: c.lastSeen ?? c.pairedAt,
        pairedAt: c.pairedAt,
        isAdmin: c.isAdmin === true,
        ...(c.guard ? { guard: c.guard } : {}),
      };
    });
  }

  companionStatus(): CompanionStatus {
    const endpoints = this.endpoints();
    const devices: CompanionDeviceInfo[] = this.registry.list().map((c) => {
      const live = this.live.get(c.id);
      const pres = this.presence.get(c.id);
      return {
        id: c.id,
        name: c.name,
        platform: c.platform === 'ios' ? 'ios' : 'android',
        abilities: [...c.abilities],
        ...(c.appVersion ? { appVersion: c.appVersion } : {}),
        online: Boolean(live && live.state === 'ready'),
        lastSeen: c.lastSeen,
        pairedAt: c.pairedAt,
        ...(pres?.battery ? { battery: pres.battery } : {}),
        ...(c.guard ? { guard: c.guard } : {}),
      };
    });
    return {
      enabled: true,
      running: this.listeningPort !== null,
      port: this.listeningPort,
      hosts: [this.deps.host],
      endpoints,
      tailscale: { detected: false, ip: null },
      devices,
      pairing: this.pairingCode && this.pairingCode.expiresAt > this.now() ? { expiresAt: new Date(this.pairingCode.expiresAt).toISOString() } : null,
    };
  }

  revoke(deviceId: string): boolean {
    const conn = this.live.get(deviceId);
    if (conn) {
      conn.bye('revoked', CLOSE_CODES.revoked);
      this.live.delete(deviceId);
    }
    this.stateStore.remove(deviceId);
    this.presence.delete(deviceId);
    this.uploads.abortAllForDevice(deviceId);
    const removed = this.registry.revoke(deviceId, new Date(this.now()).toISOString());
    if (removed) this.deps.onClientsChange?.();
    return Boolean(removed);
  }

  /**
   * Grant or revoke server administrator permissions for a paired client.
   * Takes effect immediately on live connections and pushes a fresh `config.sync` frame.
   */
  async setClientAdmin(deviceId: string, isAdmin: boolean): Promise<boolean> {
    const updated = this.registry.update(deviceId, { isAdmin });
    if (!updated) return false;
    const conn = this.live.get(deviceId);
    if (conn?.client) {
      conn.client.isAdmin = isAdmin;
      try {
        const push = await this.deps.configPush();
        this.sendConfigSyncTo(conn, push);
      } catch (err) {
        this.deps.logger.warn(`[gateway] failed to push config.sync after admin change for ${deviceId}`, err);
      }
    }
    this.deps.logger.info(`[gateway] ${isAdmin ? 'granted' : 'revoked'} server admin for "${updated.name}" (${deviceId})`);
    this.deps.onClientsChange?.();
    return true;
  }

  async broadcastConfigSync(push?: ClientConfigPush): Promise<void> {
    const payload = push ?? (await this.deps.configPush());
    for (const conn of this.live.values()) {
      if (conn.state !== 'ready' || !conn.client) continue;
      this.sendConfigSyncTo(conn, payload);
    }
  }

  sendEventToClient(clientId: string, channel: string, payload: unknown): boolean {
    const conn = this.live.get(clientId);
    if (!conn || conn.state !== 'ready' || !conn.client) return false;
    try {
      conn.send({ t: 'server.event', channel, payload });
      return true;
    } catch (err) {
      this.deps.logger.warn(`[gateway] failed to send server.event ${channel} to ${clientId}`, err);
      return false;
    }
  }

  broadcastEvent(channel: string, payload: unknown, filter?: (client: PairedClient) => boolean): number {
    let sent = 0;
    for (const conn of this.live.values()) {
      if (conn.state !== 'ready' || !conn.client) continue;
      if (filter ? !filter(conn.client) : conn.client.clientKind === 'phone') continue;
      try {
        conn.send({ t: 'server.event', channel, payload });
        sent++;
      } catch (err) {
        this.deps.logger.warn(`[gateway] failed to send server.event ${channel} to ${conn.client.id}`, err);
      }
    }
    return sent;
  }

  call(deviceId: string, ability: string, method: string, args: Record<string, unknown> = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const conn = this.live.get(deviceId);
    if (!conn || conn.state !== 'ready' || !conn.client) {
      const known = this.registry.get(deviceId);
      return Promise.reject(
        new RpError('CAPABILITY_FAILED', `Client "${known?.name ?? deviceId}" is not connected`, {
          reason: 'device-offline',
          deviceId,
          lastSeen: known?.lastSeen ?? null,
        }),
      );
    }
    // The phone drops a frame outside the protocol schema without answering: fail now, not at the
    // timeout. (Desktop calls may name dotted methods, such as `tray.setMenu`.)
    if (conn.client.clientKind === 'phone' && !CALL_METHOD.test(method)) {
      return Promise.reject(new RpError('INTERNAL', `"${method}" is not a call method a phone can read (letters and digits only)`, { reason: 'invalid-method', deviceId }));
    }
    const id = randomUUID();
    const startedAt = this.now();
    return new Promise<unknown>((resolve, reject) => {
      const expire = (): void => {
        this.pendingCalls.delete(id);
        reject(new RpError('CAPABILITY_FAILED', `Client call ${ability}.${method} timed out after ${timeoutMs}ms`, { reason: 'timeout', deviceId }));
      };
      const arm = (): NodeJS.Timeout => {
        const t = setTimeout(expire, timeoutMs);
        t.unref?.();
        return t;
      };
      const pending: PendingCall = {
        deviceId,
        conn,
        resolve,
        reject,
        timer: arm(),
        // A client fetching a large asset before it can act keeps the call alive, up to a hard limit.
        extend: () => {
          if (this.now() - startedAt > MAX_BUSY_CALL_MS) return;
          clearTimeout(pending.timer);
          pending.timer = arm();
        },
      };
      const timer = pending.timer;
      this.pendingCalls.set(id, pending);
      try {
        conn.send({ t: 'call', id, ability, method, args });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCalls.delete(id);
        reject(err);
      }
    });
  }

  callDesktop(ability: string, method: string, args: Record<string, unknown> = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const target = this.pickClient('desktop', ability);
    if (!target) {
      return Promise.reject(
        new RpError('CAPABILITY_FAILED', `No desktop client with "${ability}" capability is connected to the server`, {
          reason: 'no-desktop-client',
          ability,
        }),
      );
    }
    return this.call(target.id, ability, method, args, timeoutMs);
  }

  callPhone(device: string | undefined, ability: string, method: string, args: Record<string, unknown> = {}, timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    const target = this.pickPhone(device, ability);
    if (!target) {
      // When the phone was last here, so a character can say "your phone has been off since …".
      const known = this.phoneDevice(device ?? 'phone');
      return Promise.reject(
        new RpError('CAPABILITY_FAILED', device ? `Phone "${device}" is not connected` : `No phone client with "${ability}" capability is connected`, {
          reason: 'device-offline',
          ability,
          lastSeen: known?.lastSeen ?? null,
        }),
      );
    }
    return this.call(target.id, ability, method, args, timeoutMs);
  }

  /**
   * A paired phone by id or name; `"phone"` is a connected phone, else the one seen most recently.
   * Undefined when no paired phone matches.
   */
  phoneDevice(device: string): { id: string; name: string; online: boolean; lastSeen: string | null } | undefined {
    const phones = this.registry.list().filter((c) => c.clientKind === 'phone');
    const view = (c: PairedClient) => ({ id: c.id, name: c.name, online: this.live.get(c.id)?.state === 'ready', lastSeen: c.lastSeen ?? null });
    if (device !== 'phone') {
      const found = phones.find((c) => c.id === device) ?? phones.find((c) => c.name === device);
      return found ? view(found) : undefined;
    }
    const online = phones.find((c) => this.live.get(c.id)?.state === 'ready');
    if (online) return view(online);
    const recent = [...phones].sort((a, b) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? ''))[0];
    return recent ? view(recent) : undefined;
  }

  /** Connected phones that offer `ability`. */
  livePhones(ability: string): Array<{ id: string; name: string }> {
    const out: Array<{ id: string; name: string }> = [];
    for (const conn of this.live.values()) {
      if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone' || !conn.client.abilities.includes(ability)) continue;
      out.push({ id: conn.client.id, name: conn.client.name });
    }
    return out;
  }

  hasDesktopClient(ability?: string): boolean {
    return this.pickClient('desktop', ability) !== undefined;
  }

  hasPhoneClient(ability?: string): boolean {
    return this.pickPhone(undefined, ability) !== undefined;
  }

  shareBlob(deviceId: string | undefined, read: () => Promise<{ data: Uint8Array; mime?: string } | undefined>, file?: { file: string; mime?: string }): { blob: string } {
    this.pruneSharedBlobs();
    const token = `asset:${randomUUID()}`;
    this.sharedBlobs.set(token, {
      ...(deviceId ? { deviceId } : {}),
      expires: this.now() + SHARED_BLOB_TTL_MS,
      read,
      ...(file ? { file } : {}),
    });
    while (this.sharedBlobs.size > SHARED_BLOB_MAX) {
      const oldest = this.sharedBlobs.keys().next().value;
      if (oldest) this.sharedBlobs.delete(oldest);
      else break;
    }
    return { blob: token };
  }

  /**
   * One file shared with one device (or any, without one) for a while: streamed from disk in
   * ranges like a pack file, so a large video is never read into memory.
   */
  shareFile(deviceId: string | undefined, file: string, mime?: string): { blob: string } {
    return this.shareBlob(
      deviceId,
      async () => {
        const buf = await fs.promises.readFile(file).catch(() => undefined);
        return buf ? { data: new Uint8Array(buf), ...(mime ? { mime } : {}) } : undefined;
      },
      { file, ...(mime ? { mime } : {}) },
    );
  }

  /** The file behind a file share, when `blobId` is one this client may read. */
  private sharedFile(blobId: string, clientId: string): { file: string; mime?: string } | undefined {
    const shared = this.sharedBlobs.get(blobId);
    if (!shared?.file) return undefined;
    if (shared.deviceId && shared.deviceId !== clientId) return undefined;
    return shared.file;
  }

  presenceDevices(): PresenceDevice[] {
    const out: PresenceDevice[] = [];
    for (const c of this.registry.list()) {
      if (c.clientKind !== 'phone') continue;
      const live = this.live.get(c.id);
      const pres = this.presence.get(c.id);
      const online = Boolean(live && live.state === 'ready');
      out.push({
        id: c.id,
        kind: 'phone',
        name: c.name,
        online,
        lastSeen: c.lastSeen,
        chatVisible: online && pres ? Boolean(pres.foreground && pres.chatVisible) : null,
        foreground: online && pres ? pres.foreground : null,
        screenOn: online && pres ? pres.screenOn : null,
        driving: online && pres?.driving !== undefined ? pres.driving : null,
        onCall: online && pres?.onCall !== undefined ? pres.onCall : null,
        headphones: online && pres?.headphones !== undefined ? pres.headphones : null,
        nowPlaying:
          online && pres?.nowPlaying
            ? {
                title: pres.nowPlaying.title,
                ...(pres.nowPlaying.artist ? { artist: pres.nowPlaying.artist } : {}),
                ...(pres.nowPlaying.album ? { album: pres.nowPlaying.album } : {}),
                status: 'playing',
              }
            : null,
        ...(pres?.battery ? { battery: pres.battery } : {}),
      });
    }
    return out;
  }

  reachablePhone(): { id: string; name: string } | undefined {
    const now = this.now();
    for (const c of this.registry.list()) {
      if (c.clientKind !== 'phone') continue;
      if (this.live.get(c.id)?.state === 'ready') return { id: c.id, name: c.name };
      if (c.lastSeen && now - Date.parse(c.lastSeen) < REACHABLE_GRACE_MS) return { id: c.id, name: c.name };
    }
    return undefined;
  }

  chatVisibleOnPhone(sessionId: string): boolean {
    for (const [id, conn] of this.live) {
      if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
      const p = this.presence.get(id);
      if (p?.foreground && p.chatVisible === sessionId) return true;
    }
    return false;
  }

  async notifyPhone(
    device: string | undefined,
    n: { characterRef: string; title: string; body: string; actions?: Array<{ id: string; label: string }>; message?: { threadId: string | null } },
  ): Promise<{ id: string }> {
    const target = this.pickPhone(device, 'notifications');
    if (!target) {
      throw new RpError('CAPABILITY_FAILED', 'No phone with notifications capability is connected', { reason: 'device-offline' });
    }
    const id = randomUUID();
    await this.call(target.id, 'notifications', 'show', {
      id,
      characterRef: n.characterRef,
      title: n.title,
      body: n.body,
      ...(n.actions ? { actions: n.actions } : {}),
    });
    this.stateStore.rememberNotification(target.id, id, {
      characterRef: n.characterRef,
      actions: n.actions ?? [],
      at: new Date(this.now()).toISOString(),
      ...(n.message ? { message: n.message } : {}),
    });
    return { id };
  }

  /**
   * A companion widget's tap action (`sdk.phone.widget.set({ tapAction })`), kept like a notification
   * the phone showed: its `notify-action { notificationId: widgetId, actionId }` then raises
   * `message-button` (`kind: 'companion'`) for that character, as a messaging notification's button does.
   */
  /** Phone windows and PiP the server opened (by device and window id), for their media-closed. */
  private readonly phoneMedia = new Map<string, { mediaId: string; asset: string; packId: string; kind: string }>();

  /** Remembers a window opened on a phone, so its `media-closed` reaches the pack (the newest 500). */
  rememberPhoneMedia(deviceId: string, windowId: string, info: { mediaId: string; asset: string; packId: string; kind: string }): void {
    this.phoneMedia.set(`${deviceId}\u0000${windowId}`, info);
    while (this.phoneMedia.size > 500) this.phoneMedia.delete(this.phoneMedia.keys().next().value!);
  }

  /**
   * A full-screen alert's buttons (`sdk.phone.alert`), kept like a notification the phone showed:
   * a tap comes back as `notify-action { notificationId: alertId, actionId }` and raises
   * `notify-action` for that character.
   */
  rememberAlert(deviceId: string, alertId: string, characterRef: string, actions: Array<{ id: string; label: string }>): void {
    this.stateStore.rememberNotification(deviceId, alertId, { characterRef, actions, at: new Date(this.now()).toISOString() });
  }

  rememberWidgetTap(deviceId: string, widgetId: string, characterRef: string, action: { id: string; label: string }): void {
    this.stateStore.rememberNotification(deviceId, widgetId, {
      characterRef,
      actions: [action],
      at: new Date(this.now()).toISOString(),
      message: { threadId: null },
    });
  }

  // ---- connection lifecycle -------------------------------------------------

  private accept(ws: WebSocket, headerToken?: string): void {
    if (this.stopped) {
      ws.close(CLOSE_CODES.normal, 'shutdown');
      return;
    }
    const conn = new ClientConnection(ws, this.now(), headerToken);
    this.allConns.add(conn);

    conn.later(this.timing.helloMs, () => {
      if (conn.state === 'hello') conn.bye('protocol-error', CLOSE_CODES.protocolError);
    });

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8');
      void this.onMessage(conn, text);
    });

    ws.on('close', (code, reason) => this.onClose(conn, code, reason.toString()));
    ws.on('error', (err) => this.deps.logger.debug(`[gateway] socket error: ${err.message}`));
  }

  private async onMessage(conn: ClientConnection, text: string): Promise<void> {
    if (conn.state === 'closed') return;
    conn.lastFrameAt = this.now();

    let msg: WireMsg;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { t?: unknown }).t !== 'string') {
        throw new Error('Frame must be a JSON object with string "t"');
      }
      msg = parsed as WireMsg;
    } catch (err) {
      this.deps.logger.warn(`[gateway] malformed JSON frame: ${(err as Error).message}`);
      conn.bye('protocol-error', CLOSE_CODES.protocolError);
      return;
    }

    if (conn.state === 'hello') {
      if (msg.t !== 'hello') {
        conn.bye('protocol-error', CLOSE_CODES.protocolError);
        return;
      }
      await this.handleHello(conn, msg);
      return;
    }

    if (conn.state !== 'ready' || !conn.client) return;

    await this.handleFrame(conn, conn.client, msg);
    // Ack after handling: `send` and `event` are deduplicated by id, so a replay is harmless.
    if (FRAME_INFO[msg.t as keyof typeof FRAME_INFO]?.reliable && typeof msg.seq === 'number' && Number.isInteger(msg.seq) && msg.seq > 0) {
      conn.received(msg.seq);
    }
  }

  private async handleHello(conn: ClientConnection, msg: WireMsg): Promise<void> {
    const protocol = typeof msg.protocol === 'number' ? msg.protocol : PROTOCOL_VERSION;
    if (protocol !== PROTOCOL_VERSION) {
      conn.bye('unsupported-version', CLOSE_CODES.unsupportedVersion);
      return;
    }

    const deviceId = typeof msg.deviceId === 'string' && msg.deviceId.length > 0 ? msg.deviceId : '';
    const name = typeof msg.name === 'string' && msg.name.length > 0 ? msg.name : '';
    const platform = (typeof msg.platform === 'string' ? msg.platform : 'linux') as ClientPlatform;
    const abilities = Array.isArray(msg.abilities) ? msg.abilities.filter((a): a is string => typeof a === 'string') : [];
    const appVersion = typeof msg.appVersion === 'string' ? msg.appVersion : '0.1.0';
    const inferredKind: ClientKind =
      msg.clientKind === 'phone' || msg.clientKind === 'desktop' || msg.clientKind === 'web'
        ? msg.clientKind
        : platform === 'android' || platform === 'ios'
          ? 'phone'
          : platform === 'web'
            ? 'web'
            : 'desktop';

    if (!deviceId || !name) {
      conn.bye('protocol-error', CLOSE_CODES.protocolError);
      return;
    }

    const rawToken = typeof msg.token === 'string' && msg.token.length > 0 ? msg.token : conn.headerToken;
    const pairCode = typeof msg.pairCode === 'string' && msg.pairCode.length > 0 ? msg.pairCode : undefined;

    let issuedToken: string | undefined;
    let client: PairedClient | undefined;

    if (rawToken) {
      const th = hashToken(rawToken);
      if (this.registry.isRevoked(th)) {
        conn.bye('revoked', CLOSE_CODES.revoked);
        return;
      }
      const existing = this.registry.byTokenHash(th);
      if (!existing) {
        conn.close(CLOSE_CODES.unknownDevice, 'unknown-token');
        return;
      }
      client = this.registry.update(existing.id, {
        name,
        clientKind: inferredKind,
        platform,
        abilities,
        appVersion,
        lastSeen: new Date(this.now()).toISOString(),
        ...(msg.push && typeof msg.push === 'object' ? { push: msg.push as PushToken } : {}),
        ...(typeof msg.signingKey === 'string' && !existing.signingKey ? { signingKey: msg.signingKey } : {}),
      });
    } else if (pairCode) {
      if (!this.pairingCode || this.now() > this.pairingCode.expiresAt || !safeEqualString(pairCode, this.pairingCode.code)) {
        conn.close(CLOSE_CODES.badPairing, 'invalid-or-expired-pair-code');
        return;
      }
      const grantAdmin = this.pairingCode.grantAdmin === true && inferredKind !== 'phone';
      this.pairingCode = undefined;
      conn.state = 'confirm';

      if (this.deps.confirmPairing) {
        const approved = await this.deps.confirmPairing({ name, platform, clientKind: inferredKind, abilities });
        if (!approved || (conn.state as ConnState) === 'closed') {
          conn.bye('rejected', CLOSE_CODES.badPairing);
          return;
        }
      }

      issuedToken = generateBearerToken();
      const nowIso = new Date(this.now()).toISOString();
      const created: PairedClient = {
        id: deviceId,
        name,
        clientKind: inferredKind,
        platform,
        tokenHash: hashToken(issuedToken),
        abilities,
        appVersion,
        pairedAt: nowIso,
        lastSeen: nowIso,
        isAdmin: grantAdmin,
        ...(msg.push && typeof msg.push === 'object' ? { push: msg.push as PushToken } : {}),
        ...(typeof msg.signingKey === 'string' ? { signingKey: msg.signingKey } : {}),
      };
      this.registry.add(created);
      client = created;
    } else {
      conn.close(CLOSE_CODES.badPairing, 'missing-auth');
      return;
    }

    if (!client) {
      conn.bye('protocol-error', CLOSE_CODES.protocolError);
      return;
    }

    const prev = this.live.get(client.id);
    if (prev && prev !== conn) {
      prev.bye('replaced', CLOSE_CODES.normal);
      // Calls that went out on the old connection can never be answered: fail them now rather
      // than at their timeout, so their callers can go again on this one.
      this.rejectCallsOn(prev, 'replaced');
    }

    conn.client = client;
    conn.state = 'ready';
    this.live.set(client.id, conn);

    if (msg.battery && typeof msg.battery === 'object') {
      this.presence.set(client.id, {
        ...(this.presence.get(client.id) ?? { foreground: false, chatVisible: null, screenOn: true, at: this.now() }),
        battery: msg.battery as Battery,
        at: this.now(),
      });
    }

    conn.send({
      t: 'welcome',
      protocol: PROTOCOL_VERSION,
      name: this.deps.serverName,
      characters: this.deps.characters(),
      serverTime: this.now(),
      ...(issuedToken ? { token: issuedToken } : {}),
    });
    // A reply being written now shows as typing on a phone that just connected, too.
    for (const sessionId of this.activeTurns.keys()) this.sendTyping(conn, sessionId, true);

    try {
      const push = await this.deps.configPush();
      this.sendConfigSyncTo(conn, push);
    } catch (err) {
      this.deps.logger.warn(`[gateway] initial config.sync failed for ${client.id}`, err);
    }

    conn.every(this.timing.pingMs, () => {
      if (conn.state !== 'ready') return;
      if (this.now() - conn.lastFrameAt > this.timing.idleMs) {
        conn.bye('idle', CLOSE_CODES.normal);
        return;
      }
      conn.send({ t: 'ping', time: this.now() });
    });

    this.deps.logger.info(`[gateway] ${client.clientKind} client "${client.name}" (${client.id}, ${client.platform}) connected over ${this.tlsEnabled ? 'TLS wss' : 'ws'}`);
    this.deps.onClientReady?.(client);
    this.deps.onClientsChange?.();
  }

  private sendConfigSyncTo(conn: ClientConnection, push: ClientConfigPush): void {
    if (conn.state !== 'ready' || !conn.client) return;
    conn.send({
      t: 'config.sync',
      revision: push.revision,
      settings: push.settings,
      ...(push.policy ? { policy: push.policy } : {}),
      restrictions: push.restrictions,
      app: push.app,
      managed: [...push.managed],
      ...(push.managedBy ? { managedBy: push.managedBy } : {}),
      ...(push.companionPolicy ? { companionPolicy: push.companionPolicy } : {}),
      // Phones released before `isAdmin` joined the schema reject unknown keys and drop the link.
      ...(conn.client.clientKind === 'phone' ? {} : { isAdmin: conn.client.isAdmin === true }),
    });

    if (conn.client.clientKind === 'phone' && conn.client.abilities.includes('policy')) {
      const args: Record<string, unknown> = {
        policy: (push.companionPolicy ?? null) as unknown as Record<string, unknown>,
        ...(push.managedBy ? { managedBy: push.managedBy } : {}),
      };
      void this.call(conn.client.id, 'policy', 'apply', args)
        .then((res) => {
          if (res && typeof res === 'object' && conn.client) {
            const r = res as { guard?: PairedClient['guard'] };
            if (r.guard) {
              this.registry.update(conn.client.id, { guard: r.guard });
              this.deps.onClientsChange?.();
            }
          }
        })
        .catch((err) => this.deps.logger.debug(`[gateway] policy.apply skipped for ${conn.client?.id}: ${(err as Error).message}`));
    }
  }

  private async handleFrame(conn: ClientConnection, client: PairedClient, msg: WireMsg): Promise<void> {
    switch (msg.t) {
      case 'ack':
      case 'pong':
        return;

      case 'ping':
        conn.send({ t: 'pong', time: typeof msg.time === 'number' ? msg.time : this.now() });
        return;

      case 'bye':
        conn.closedByClientBye = true;
        conn.close(CLOSE_CODES.normal, typeof msg.reason === 'string' ? msg.reason : 'bye');
        return;

      case 'rpc.request':
        void this.handleRpcRequest(conn, client, msg);
        return;

      case 'result':
        this.handleCallResult(client.id, msg);
        return;

      case 'call.busy': {
        const pending = this.pendingCalls.get(typeof msg.id === 'string' ? msg.id : '');
        if (pending && pending.deviceId === client.id) pending.extend();
        return;
      }

      case 'sync.request':
        await this.handleSyncRequest(conn, msg);
        return;

      case 'send':
        void this.handleSend(client, String(msg.sessionId ?? ''), String(msg.clientMessageId ?? ''), String(msg.text ?? ''));
        return;

      case 'presence':
        this.handlePresence(client, msg);
        return;

      case 'send.media': {
        const clientMessageId = typeof msg.clientMessageId === 'string' ? msg.clientMessageId : '';
        if (clientMessageId && !this.stateStore.rememberClientMessage(client.id, clientMessageId)) return;
        try {
          await this.deps.onSendMedia?.(client, msg);
        } catch (err) {
          this.deps.logger.warn(`[gateway] send.media from ${client.id} failed: ${(err as Error).message}`);
        }
        return;
      }

      case 'event':
        await this.handleClientEvent(client, msg);
        return;

      case 'blob.request':
        void this.handleBlobRequest(
          conn,
          client,
          String(msg.id ?? ''),
          typeof msg.offset === 'number' ? msg.offset : 0,
          typeof msg.stream === 'string' ? { stream: msg.stream, ...(typeof msg.end === 'number' ? { end: msg.end } : {}) } : undefined,
        );
        return;

      case 'upload.start': {
        const res = this.uploads.start(client.id, msg as never);
        if (res.ok) conn.send({ t: 'upload.ack', id: msg.id, offset: res.offset, complete: res.complete });
        else conn.send({ t: 'upload.error', id: msg.id, error: { code: res.code, message: res.error } });
        return;
      }

      case 'upload.chunk': {
        const res = this.uploads.chunk(client.id, msg as never);
        if (res.ok) conn.send({ t: 'upload.ack', id: msg.id, offset: res.offset, complete: res.complete });
        else conn.send({ t: 'upload.error', id: msg.id, error: { code: res.code, message: res.error } });
        return;
      }

      case 'upload.done': {
        const res = this.uploads.finish(client.id, msg as never);
        if (!res.ok) {
          conn.send({ t: 'upload.error', id: msg.id, error: { code: res.code, message: res.error } });
          return;
        }
        conn.send({ t: 'upload.ack', id: msg.id, offset: res.upload.size, complete: true });
        await this.deps.onUploadComplete?.(res.upload, client);
        return;
      }

      default:
        this.deps.logger.debug(`[gateway] ignoring frame type "${msg.t}" from ${client.id}`);
    }
  }

  private async handleRpcRequest(conn: ClientConnection, client: PairedClient, msg: WireMsg): Promise<void> {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const method = typeof msg.method === 'string' ? msg.method : '';
    const args = Array.isArray(msg.args) ? msg.args : [];
    try {
      const result = await this.deps.onRpc(method, args, client);
      conn.send({
        t: 'rpc.response',
        id,
        ok: true,
        ...(result !== undefined ? { value: result } : {}),
      });
    } catch (err) {
      const rp = RpError.from(err);
      conn.send({
        t: 'rpc.response',
        id,
        ok: false,
        error: {
          code: rp.code,
          message: rp.message,
          ...(rp.details !== undefined ? { details: rp.details } : {}),
        },
      });
    }
  }

  private handleCallResult(deviceId: string, msg: WireMsg): void {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const pending = this.pendingCalls.get(id);
    if (!pending || pending.deviceId !== deviceId) return;
    this.pendingCalls.delete(id);
    clearTimeout(pending.timer);
    if (msg.ok === true) {
      pending.resolve(msg.value);
    } else {
      const err = (msg.error && typeof msg.error === 'object' ? msg.error : undefined) as { code?: string; message?: string; details?: unknown } | undefined;
      pending.reject(
        new RpError(
          (err?.code as RpError['code']) ?? 'CAPABILITY_FAILED',
          err?.message ?? 'Client ability call failed',
          err?.details,
        ),
      );
    }
  }

  private async handleSyncRequest(conn: ClientConnection, msg: WireMsg): Promise<void> {
    const sessions = await this.deps.sessions.list();
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : null;
    const cursor = typeof msg.cursor === 'string' ? msg.cursor : null;
    const limit = typeof msg.limit === 'number' ? msg.limit : undefined;
    const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
    for (const [id, names] of castNames(sessions)) this.castNameMap.set(id, names);
    const page = await syncPage({
      requestId,
      cursor: decodeCursor(cursor),
      ...(limit !== undefined ? { limit } : {}),
      sessions,
      messagesOf: (id) => this.deps.sessions.messages(id),
      journal: this.journal,
      ...(sessionId ? { sessionId } : {}),
      now: this.now(),
      threadLocks: conn.client?.abilities.includes(THREAD_LOCK_MARKER) === true,
      cast: conn.client?.abilities.includes(THREAD_CAST_MARKER) === true,
      ...(this.pageLinks(conn.client) ? { pageIdOf: this.pageLinks(conn.client)! } : {}),
    });
    conn.lastCursor = page.cursor;
    conn.send(page as unknown as Record<string, unknown>);
  }

  private async handleSend(client: PairedClient, sessionId: string, clientMessageId: string, text: string): Promise<void> {
    if (!sessionId || !clientMessageId) return;
    if (!this.stateStore.rememberClientMessage(client.id, clientMessageId)) return;
    try {
      await this.deps.send(sessionId, text, { kind: 'companion', channel: client.name, ref: clientMessageId });
    } catch (err) {
      this.deps.logger.warn(`[gateway] send failed for ${client.id}: ${(err as Error).message}`);
    }
  }

  /** Every paired desktop and phone (web clients are not devices). */
  deviceList(): GatewayDevice[] {
    const out: GatewayDevice[] = [];
    for (const c of this.registry.list()) {
      if (c.clientKind !== 'desktop' && c.clientKind !== 'phone') continue;
      const online = this.live.get(c.id)?.state === 'ready';
      const d: GatewayDevice = { id: c.id, name: c.name, kind: c.clientKind, online, lastSeen: c.lastSeen ?? null, abilities: [...c.abilities] };
      if (c.clientKind === 'phone') {
        const p = this.presence.get(c.id);
        d.phone = {
          foreground: p?.foreground ?? false,
          chatVisible: p?.chatVisible ?? null,
          screenOn: p?.screenOn ?? true,
          driving: p?.driving ?? null,
          onCall: p?.onCall ?? null,
          headphones: p?.headphones ?? null,
          nowPlaying: p?.nowPlaying
            ? { title: p.nowPlaying.title, ...(p.nowPlaying.artist ? { artist: p.nowPlaying.artist } : {}), ...(p.nowPlaying.album ? { album: p.nowPlaying.album } : {}) }
            : null,
          battery: p?.battery ?? null,
          activeAt: p?.activeAt ?? null,
        };
      }
      out.push(d);
    }
    return out;
  }

  /** Whether the user is using a phone right now, and when they last did. */
  phoneActivity(sessionId?: string): PhoneActivity {
    let active = false;
    let chatVisible = false;
    let lastActiveAt: number | null = null;
    for (const [id, p] of this.presence) {
      const online = this.live.get(id)?.state === 'ready';
      if (online && p.foreground && p.screenOn) {
        active = true;
        if (p.chatVisible && (!sessionId || p.chatVisible === sessionId)) chatVisible = true;
      }
      if (p.activeAt !== undefined && (lastActiveAt === null || p.activeAt > lastActiveAt)) lastActiveAt = p.activeAt;
    }
    if (active) lastActiveAt = this.now();
    return { active, chatVisible, lastActiveAt };
  }

  /**
   * A `presence` frame (live), or a `presence` event queued while the phone was offline (`atMs`:
   * when it happened there). An event older than the state already known only moves `activeAt`.
   */
  private handlePresence(client: PairedClient, msg: WireMsg, atMs = this.now()): void {
    const prev = this.presence.get(client.id);
    const active = Boolean(msg.foreground) && msg.screenOn !== false;
    const wasActive = Boolean(prev?.foreground && prev.screenOn);
    // In use now, or just put down: either way the user was on the phone at this moment.
    const activeAt = active || wasActive ? Math.max(atMs, prev?.activeAt ?? 0) : prev?.activeAt;
    if (prev && atMs < prev.at) {
      if (activeAt !== undefined) this.presence.set(client.id, { ...prev, activeAt });
      return;
    }
    const shownBefore = prev && prev.foreground && prev.screenOn ? prev.chatVisible : null;
    const shownNow = active && typeof msg.chatVisible === 'string' ? msg.chatVisible : null;
    this.presence.set(client.id, {
      ...(activeAt !== undefined ? { activeAt } : {}),
      foreground: Boolean(msg.foreground),
      chatVisible: typeof msg.chatVisible === 'string' ? msg.chatVisible : null,
      screenOn: msg.screenOn !== false,
      ...(msg.battery && typeof msg.battery === 'object' ? { battery: msg.battery as Battery } : {}),
      ...(typeof msg.driving === 'boolean' ? { driving: msg.driving } : {}),
      ...(typeof msg.drivingSource === 'string' ? { drivingSource: msg.drivingSource as DrivingSource } : {}),
      ...(typeof msg.onCall === 'boolean' ? { onCall: msg.onCall } : {}),
      ...(typeof msg.headphones === 'boolean' ? { headphones: msg.headphones } : {}),
      ...(msg.nowPlaying && typeof msg.nowPlaying === 'object' ? { nowPlaying: msg.nowPlaying as ProtocolNowPlaying } : {}),
      at: atMs,
    });
    if (shownBefore !== shownNow) {
      const at = new Date(atMs).toISOString();
      if (shownBefore) this.deps.emit({ name: 'chat-hidden', data: { device: client.id, sessionId: shownBefore, reason: active ? 'switched' : 'hidden' }, at });
      if (shownNow) this.deps.emit({ name: 'chat-shown', data: { device: client.id, sessionId: shownNow }, at });
    }
    this.deps.onPhonePresence?.(client);
  }

  private async handleClientEvent(client: PairedClient, msg: WireMsg): Promise<void> {
    const eventId = typeof msg.id === 'string' ? msg.id : '';
    if (eventId && !this.stateStore.rememberEvent(client.id, eventId)) return;

    const name = typeof msg.name === 'string' ? msg.name : '';
    const atMs = typeof msg.at === 'number' ? msg.at : this.now();
    const at = new Date(atMs).toISOString();
    const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as Record<string, unknown>;

    if (name === 'host-event') {
      const innerName = typeof data.eventName === 'string' ? data.eventName : typeof data.name === 'string' ? data.name : '';
      if (innerName === 'presence-snapshot' && data.data && typeof data.data === 'object') {
        this.deps.onDesktopPresence?.(data.data as Record<string, unknown>, client);
        return;
      }
      const inner0 = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<string, unknown>;
      if (innerName === 'media-closed' && typeof inner0.phoneMedia === 'string') {
        // A phone window or PiP went away by itself (a tap, its time, the clip's end).
        const key = `${client.id}\u0000${inner0.phoneMedia}`;
        const info = this.phoneMedia.get(key);
        if (!info) return;
        this.phoneMedia.delete(key);
        const reason = typeof inner0.reason === 'string' && ['click', 'timeout', 'ended', 'error'].includes(inner0.reason) ? inner0.reason : 'ended';
        this.deps.emit({ name: 'media-closed', data: { ...info, reason, device: client.name }, at });
        return;
      }
      if (innerName) {
        const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<string, Json>;
        // Which device it happened on: packs adjust per device (user-idle on the PC, chat-shown…).
        this.deps.emit({ name: innerName as HostEventName, data: { ...inner, device: typeof inner.device === 'string' ? inner.device : client.id }, at });
      }
      return;
    }
    if (name === 'presence') {
      // A change that happened while the phone was offline; the live frame after welcome follows.
      this.handlePresence(client, data as WireMsg, Math.min(atMs, this.now()));
      return;
    }
    if (name === 'safe-stop') {
      await this.deps.safeStop?.({ at, source: 'client', device: client.name });
      return;
    }
    if (name === 'todo-action') {
      const characterRef = typeof data.characterRef === 'string' ? data.characterRef : '';
      const id = typeof data.id === 'string' ? data.id : '';
      const action = data.action as 'done' | 'snooze' | 'decline' | 'open';
      if (characterRef && id && (action === 'done' || action === 'snooze' || action === 'decline' || action === 'open')) {
        await this.deps.todoAction?.({ characterRef, id, action, device: client.name, deviceId: client.id });
      }
      return;
    }
    if (name === 'geofence' || name === 'calendar-edit' || name === 'calendar-answer' || name === 'lock-changed' || name === 'lock-request' || name === 'lock-proposal') {
      await this.handleCharacterEvent(client, name, data, at);
      return;
    }
    if (name === 'button') {
      await this.handleButton(client, data, at);
      return;
    }
    if (name === 'widget-page-message') {
      // The page's parent.postMessage: the widget-message a desktop widget's page raises.
      const id = typeof data.id === 'string' ? data.id : '';
      const got = id ? this.deps.phoneWidgetPageMessage?.(id, data.message) : undefined;
      if (!got) {
        this.deps.logger.info(`[gateway] a message from ${client.name} for a phone widget page that is gone (or too big)`);
        return;
      }
      this.deps.emit({ name: 'widget-message', data: { widgetId: got.widgetId, message: got.message, characterRef: got.characterRef, by: 'phone', device: client.name }, at });
      return;
    }
    if (name === 'notify-action') {
      const notifId = typeof data.notificationId === 'string' ? data.notificationId : '';
      const actionId = typeof data.actionId === 'string' ? data.actionId : '';
      if (notifId.startsWith(PHONE_WIDGET_ID_PREFIX)) {
        // A button on a pack widget of the home screen: the widget-message a desktop widget's postMessage raises.
        const tap = this.deps.phoneWidgetTap?.(notifId, actionId);
        if (!tap) {
          this.deps.logger.info(`[gateway] a tap from ${client.name} on a phone widget or button that is gone`);
          return;
        }
        this.emitOnce(
          { name: 'widget-message', data: { widgetId: tap.widgetId, message: tap.message, characterRef: tap.characterRef, by: 'phone', device: client.name }, at },
          `${tap.characterRef}\u0000widget:${notifId}\u0000${actionId}`,
        );
        return;
      }
      const shown = notifId ? this.stateStore.notification(client.id, notifId) : undefined;
      const action = shown?.actions.find((a) => a.id === actionId);
      if (shown?.message) {
        // A button under a sdk.messaging notify message: `message-button`, not `notify-action`.
        this.emitButton({
          name: 'message-button',
          data: { characterRef: shown.characterRef, channel: client.name, kind: 'companion', id: actionId, label: action?.label ?? actionId, messageId: notifId, threadId: shown.message.threadId, by: 'phone', device: client.name },
          at,
        });
        return;
      }
      this.deps.emit({
        name: 'notify-action',
        data: {
          notificationId: notifId,
          id: actionId,
          ...(action ? { label: action.label } : {}),
          ...(shown ? { characterRef: shown.characterRef } : {}),
          by: 'phone',
          device: client.name,
        },
        at,
      });
      return;
    }
    if (name) {
      this.deps.emit({
        name: name as HostEventName,
        data: { ...(data as Record<string, Json>), device: client.name },
        at,
      });
    }
  }

  /**
   * A tap on a button under a chat message on the phone (`button { messageId, buttonId }`): the
   * same `message-button` as a tap in the app, or the card's `notify-action` for a notification
   * kept in the conversation. The label comes from the message; a button it lacks is no tap.
   */
  private async handleButton(client: PairedClient, data: Record<string, unknown>, at: string): Promise<void> {
    const check = validateEventData('button', data);
    if (!check.ok) {
      this.deps.logger.info(`[gateway] ${client.name} sent a bad button event: ${check.errors.join('; ')}`);
      return;
    }
    const { messageId, buttonId, opened } = check.value as { messageId: string; buttonId: string; opened?: boolean };
    for (const session of await this.deps.sessions.list()) {
      const message = (await this.deps.sessions.messages(session.id)).find((m) => m.id === messageId);
      if (!message) continue;
      const tap = chatButtonEvent(session, message, buttonId, { kind: 'companion', channel: client.name, by: 'phone', device: client.name, opened: opened === true }, at);
      if (tap?.name === 'message-button') this.emitButton(tap);
      else if (tap) this.deps.emit(tap);
      else this.deps.logger.info(`[gateway] a tap from ${client.name} on a button the message does not have (or a card already answered)`);
      return;
    }
    this.deps.logger.info(`[gateway] a button tap from ${client.name} on a message that is gone`);
  }

  /**
   * Phone events that belong to one character. Each is checked against the protocol, sent only
   * to that character (`characterRef` scopes the dispatch), and dropped when the character is gone.
   */
  private async handleCharacterEvent(
    client: PairedClient,
    name: 'geofence' | 'calendar-edit' | 'calendar-answer' | 'lock-changed' | 'lock-request' | 'lock-proposal',
    data: Record<string, unknown>,
    at: string,
  ): Promise<void> {
    const check = validateEventData(name, data);
    if (!check.ok) {
      this.deps.logger.warn(`[gateway] ${client.name} sent a bad ${name} event: ${check.errors.join('; ')}`);
      return;
    }
    const known = (ref: string): boolean => this.deps.characters().some((c) => c.ref === ref);
    const device = client.name;
    switch (name) {
      case 'geofence': {
        // Fence ids on the phone are `<characterRef>:<id>` (@rp/core host/location.ts); the character gets its own id.
        const d = check.value as { id: string; transition: string; at: number };
        const fence = parseWireFenceId(d.id);
        if (!fence || !known(fence.characterRef)) {
          this.deps.logger.info(`[gateway] a geofence crossing from ${device} for a character that is gone`);
          return;
        }
        this.deps.emit({
          name: 'geofence',
          data: { characterRef: fence.characterRef, id: fence.id, transition: d.transition, at: new Date(d.at).toISOString(), device },
          at,
        });
        return;
      }
      case 'calendar-edit': {
        const d = check.value as { characterRef: string; kind: string; id?: string; change: CalendarChange };
        if (!known(d.characterRef)) {
          this.deps.logger.info(`[gateway] a calendar edit from ${device} for an unknown character`);
          return;
        }
        let deleted: { id: string; title: string } | undefined;
        let refused = false;
        if (d.kind === 'event' && this.deps.calendarEventEdit) {
          const outcome = await this.deps
            .calendarEventEdit({ characterRef: d.characterRef, ...(d.id !== undefined ? { id: d.id } : {}), change: d.change, device })
            .catch((err: unknown) => {
              this.deps.logger.info(`[gateway] a calendar event edit from ${device} was not applied: ${(err as Error).message}`);
              return undefined;
            });
          deleted = outcome?.deleted;
          refused = outcome?.refused === true;
        }
        // Refused by the policy: the character is not told about a change that did not happen.
        if (refused) return;
        if (deleted) {
          this.deps.emit({ name: 'calendar-deleted', data: { characterRef: d.characterRef, eventId: deleted.id, title: deleted.title, by: 'phone', device }, at });
        }
        this.deps.emit({
          name: 'calendar-edit',
          data: { characterRef: d.characterRef, kind: d.kind, ...(d.id !== undefined ? { id: d.id } : {}), change: { ...(d.change as unknown as Record<string, Json>) }, by: 'phone', device },
          at,
        });
        return;
      }
      case 'calendar-answer': {
        const d = check.value as { characterRef: string; eventId: string; answerId: string };
        const found = known(d.characterRef) ? await this.deps.calendarAnswer?.(d.characterRef, d.eventId, d.answerId).catch(() => undefined) : undefined;
        if (!found) {
          this.deps.logger.info(`[gateway] a calendar answer from ${device} for an event or answer that is gone`);
          return;
        }
        this.deps.emit({
          name: 'calendar-answer',
          data: { characterRef: d.characterRef, eventId: d.eventId, id: d.answerId, label: found.label, title: found.title, by: 'phone', device },
          at,
        });
        return;
      }
      default: {
        // lock-changed / lock-request / lock-proposal: only to the keyholder, and only while it exists.
        const d = check.value as unknown as Record<string, Json>;
        const ref = typeof d['characterRef'] === 'string' ? d['characterRef'] : '';
        if (!known(ref)) {
          this.deps.logger.info(`[gateway] a ${name} from ${device} for an unknown character`);
          return;
        }
        const out: Record<string, Json> = {};
        for (const [k, v] of Object.entries(d)) {
          if (v === undefined) continue;
          out[k] = k === 'endsAt' && typeof v === 'number' ? new Date(v).toISOString() : v;
        }
        out['device'] = device;
        this.deps.emit({ name, data: out, at });
      }
    }
  }

  /**
   * `message-button`, once per tap: the same button of the same message for the same character
   * again within [BUTTON_REPEAT_MS] is one tap delivered twice (a launcher firing a widget's click
   * more than once, a retried send), so it is dropped. A later tap counts again.
   */
  private emitButton(event: HostEvent): void {
    const d = event.data as Record<string, unknown>;
    this.emitOnce(event, `${String(d['characterRef'])}\u0000${String(d['messageId'])}\u0000${String(d['id'])}`);
  }

  /** One tap once: the same [key] again within [BUTTON_REPEAT_MS] is dropped (`message-button`, a phone widget's `widget-message`). */
  private emitOnce(event: HostEvent, key: string): void {
    const now = this.now();
    for (const [k, t] of this.recentButtons) if (now - t >= BUTTON_REPEAT_MS) this.recentButtons.delete(k);
    const last = this.recentButtons.get(key);
    if (last !== undefined && now - last < BUTTON_REPEAT_MS) {
      this.deps.logger.info(`[gateway] dropped a repeat of the tap ${key.split('\u0000').slice(1).join(' / ')} (${now - last} ms after the first)`);
      return;
    }
    this.recentButtons.set(key, now);
    this.deps.emit(event);
  }

  /**
   * `blob.request`. A file on disk (a pack or home file, an avatar) is read from disk a chunk at a
   * time: whole to a desktop (any size) or a phone (up to MAX_BLOB_BYTES); with `range` (a phone
   * playing a video) only the bytes [offset, end), of a file of any size, each chunk carrying the
   * request's stream. Anything else (an attachment shared for a while) is sent from memory.
   */
  private async handleBlobRequest(conn: ClientConnection, client: PairedClient, blobId: string, offset: number, range?: { stream: string; end?: number }): Promise<void> {
    // Phone apps before blob wire ids drop the whole session on a blob.chunk whose id they cannot
    // parse, then ask again after reconnecting: a loop. Such a request (an attachment id with `%`,
    // a space, or over 128 characters, from a message synced before wire ids) gets no answer; the
    // app shows the picture as not loaded. Current apps ask by the `b64:` wire id instead.
    if (client.clientKind === 'phone' && !blobId.startsWith('b64:') && !LEGACY_BLOB_ID.test(blobId)) {
      this.deps.logger.info(`[gateway] not answering blob.request from ${client.name} for an id its app cannot read back (update the app): ${blobId.slice(0, 160)}`);
      return;
    }
    // The chunks answer the id as asked (a `b64:` wire id stays one); the blob is the real id's.
    const wireId = blobId;
    blobId = blobIdFromWire(blobId);
    this.pruneSharedBlobs();
    const phone = client.clientKind === 'phone';
    const streamTag = range ? { stream: range.stream } : {};
    const sharedFile = this.sharedFile(blobId, client.id);
    const sharedSize = sharedFile ? await fs.promises.stat(sharedFile.file).then((st) => st.size).catch(() => undefined) : undefined;
    if (!this.sharedBlobs.has(blobId) || sharedSize !== undefined) {
      const file =
        sharedFile && sharedSize !== undefined
          ? { file: sharedFile.file, size: sharedSize, ...(sharedFile.mime ? { mime: sharedFile.mime } : {}) }
          : this.deps.blobFile && !this.sharedBlobs.has(blobId)
            ? await this.deps.blobFile(blobId).catch(() => undefined)
            : undefined;
      if (file) {
        if (phone && !range && file.size > MAX_BLOB_BYTES) {
          conn.send({ t: 'blob.chunk', id: wireId, offset: 0, total: 0, data: '', last: true, error: { code: 'TOO_LARGE', message: 'blob too large' } });
          return;
        }
        await this.streamBlobFile(conn, wireId, file, offset, { chunkBytes: phone ? PHONE_BLOB_CHUNK_BYTES : FILE_BLOB_CHUNK_BYTES, ...(range ? range : {}) }).catch((err: unknown) => {
          this.deps.logger.warn(`[gateway] streaming ${blobId} to ${client.id} failed: ${(err as Error).message}`);
          conn.send({ t: 'blob.chunk', id: wireId, offset, total: file.size, ...streamTag, data: '', last: true, error: { code: 'READ_FAILED', message: (err as Error).message } });
        });
        return;
      }
    }
    let blob: { data: Uint8Array; mime?: string } | undefined;
    const shared = this.sharedBlobs.get(blobId);
    if (shared && (!shared.deviceId || shared.deviceId === client.id)) {
      blob = await shared.read().catch(() => undefined);
    } else {
      blob = await this.deps.blob(blobId).catch(() => undefined);
    }
    if (!blob || blob.data.byteLength > MAX_BLOB_BYTES) {
      conn.send({
        t: 'blob.chunk',
        id: wireId,
        offset: 0,
        total: 0,
        ...streamTag,
        data: '',
        last: true,
        error: { code: blob ? 'TOO_LARGE' : 'NOT_FOUND', message: blob ? 'blob too large' : 'not found' },
      });
      return;
    }
    if (range) {
      // A ranged read of a blob held in memory: [offset, end) in phone-sized chunks.
      const total = blob.data.byteLength;
      const end = Math.min(range.end ?? total, total);
      let at = Math.min(Math.max(0, Math.floor(offset)), end);
      do {
        const stop = Math.min(at + PHONE_BLOB_CHUNK_BYTES, end);
        const data = Buffer.from(blob.data.buffer, blob.data.byteOffset + at, stop - at).toString('base64');
        conn.send({ t: 'blob.chunk', id: wireId, offset: at, total, ...(blob.mime ? { mime: blob.mime } : {}), ...streamTag, data, last: stop >= end });
        at = stop;
      } while (at < end);
      return;
    }
    const chunks = blobChunks(wireId, blob.data, blob.mime, offset);
    for (const c of chunks) {
      conn.send(c as unknown as Record<string, unknown>);
    }
  }

  /**
   * Send a file as `blob.chunk` frames read from disk one range at a time, waiting while the socket
   * has a backlog, so a multi-gigabyte video neither sits in memory nor starves other frames.
   */
  private async streamBlobFile(
    conn: ClientConnection,
    blobId: string,
    file: { file: string; size: number; mime?: string },
    offset: number,
    opts: { chunkBytes: number; stream?: string; end?: number },
  ): Promise<void> {
    const streamTag = opts.stream ? { stream: opts.stream } : {};
    if (file.size > MAX_FILE_BLOB_BYTES) {
      conn.send({ t: 'blob.chunk', id: blobId, offset: 0, total: 0, ...streamTag, data: '', last: true, error: { code: 'TOO_LARGE', message: 'blob too large' } });
      return;
    }
    const total = file.size;
    // Without a stream the whole blob from offset; with one, only up to its end.
    const stop = opts.stream ? Math.min(Math.max(0, Math.floor(opts.end ?? total)), total) : total;
    let at = Math.min(Math.max(0, Math.floor(offset)), stop);
    const handle = await fs.promises.open(file.file, 'r');
    try {
      const buf = Buffer.alloc(opts.chunkBytes);
      do {
        while (conn.ws.bufferedAmount > FILE_BLOB_MAX_BUFFERED) {
          if (conn.state === 'closed') return;
          await new Promise((r) => setTimeout(r, 5));
        }
        if (conn.state === 'closed') return;
        const want = Math.min(opts.chunkBytes, stop - at);
        const { bytesRead } = want > 0 ? await handle.read(buf, 0, want, at) : { bytesRead: 0 };
        if (want > 0 && bytesRead === 0) throw new Error('file shrank while it was being sent');
        const end = at + bytesRead;
        conn.send({
          t: 'blob.chunk',
          id: blobId,
          offset: at,
          total,
          ...(file.mime ? { mime: file.mime } : {}),
          ...streamTag,
          data: buf.subarray(0, bytesRead).toString('base64'),
          last: end >= stop,
        });
        at = end;
      } while (at < stop);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** A phone that opens widget pages from buttons gets their page ids. */
  private pageLinks(client: PairedClient | undefined): ((characterRef: string, widgetId: string) => string | undefined) | undefined {
    const lookup = this.deps.phonePageId;
    if (!lookup || !client?.abilities.includes(WIDGET_LINK_MARKER)) return undefined;
    return (ref, widget) => lookup(ref, widget);
  }

  /** How `conn` gets who said a group-chat message. */
  private wireCast(conn: ClientConnection): WireCast {
    return { marker: conn.client?.abilities.includes(THREAD_CAST_MARKER) === true, nameOf: (sessionId, as) => this.castNameMap.get(sessionId)?.get(as) };
  }

  /** A typing frame for one session to one phone; a phone that shows group chats also hears who is writing. */
  private sendTyping(conn: ClientConnection, sessionId: string, typing: boolean): void {
    if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') return;
    let as: string | null = null;
    for (const who of this.activeTurns.get(sessionId)?.values() ?? []) as = who;
    const cast = typing && as && conn.client.abilities.includes(THREAD_CAST_MARKER);
    conn.send({ t: 'typing', sessionId, typing, ...(cast ? { as } : {}) });
  }

  private pushTyping(sessionId: string, typing: boolean): void {
    for (const conn of this.live.values()) this.sendTyping(conn, sessionId, typing);
  }

  /** Typing frames follow the turns: on from a session's first running turn until its last ends. */
  private trackTyping(event: ChatEvent): void {
    if (event.type === 'turn-started') {
      let turns = this.activeTurns.get(event.sessionId);
      const was = turns !== undefined && turns.size > 0;
      if (!turns) this.activeTurns.set(event.sessionId, (turns = new Map()));
      turns.set(event.turnId, null);
      if (!was) this.pushTyping(event.sessionId, true);
    } else if (event.type === 'typing') {
      const turns = this.activeTurns.get(event.sessionId);
      if (!turns?.has(event.turnId)) return;
      turns.delete(event.turnId);
      turns.set(event.turnId, event.as); // the latest set is the one shown
      this.pushTyping(event.sessionId, true);
    } else if (event.type === 'turn-finished') {
      const turns = this.activeTurns.get(event.sessionId);
      if (!turns?.delete(event.turnId)) return;
      if (turns.size === 0) {
        this.activeTurns.delete(event.sessionId);
        this.pushTyping(event.sessionId, false);
      }
    } else if (event.type === 'session-removed') {
      this.castNameMap.delete(event.sessionId);
      if (this.activeTurns.delete(event.sessionId)) this.pushTyping(event.sessionId, false);
    } else if (event.type === 'session-updated') {
      const cast = event.session.thread?.cast;
      if (cast?.length) this.castNameMap.set(event.sessionId, new Map(cast.map((m) => [m.id, m.name])));
      else this.castNameMap.delete(event.sessionId);
    }
  }

  private handleChatEvent(event: ChatEvent): void {
    this.broadcastEvent('chat:event', event);
    this.trackTyping(event);

    const now = this.now();
    if (event.type === 'message-added') {
      if (!isVisibleMessage(event.message)) return;
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        const wire = wireMessage(event.message, undefined, this.pageLinks(conn.client), this.wireCast(conn));
        conn.send({
          t: 'sync.batch',
          requestId: null,
          sessions: [],
          messages: [wire],
          cursor: encodeCursor({ t: now }),
          more: false,
        });
      }
      return;
    }
    if (event.type === 'message-updated') {
      this.journal.changed(event.message.id, event.sessionId, now);
      if (!isVisibleMessage(event.message)) return;
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        const wire = wireMessage(event.message, undefined, this.pageLinks(conn.client), this.wireCast(conn));
        conn.send({
          t: 'sync.batch',
          requestId: null,
          sessions: [],
          messages: [wire],
          cursor: encodeCursor({ t: now }),
          more: false,
        });
      }
      return;
    }
    if (event.type === 'message-removed') {
      this.journal.removed(event.messageId, event.sessionId, now);
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        conn.send({
          t: 'sync.batch',
          requestId: null,
          sessions: [],
          messages: [],
          removedMessageIds: [event.messageId],
          cursor: encodeCursor({ t: now }),
          more: false,
        });
      }
      return;
    }
    if (event.type === 'session-updated') {
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        const ws = wireSession(event.session, { threadLocks: conn.client.abilities.includes(THREAD_LOCK_MARKER), cast: conn.client.abilities.includes(THREAD_CAST_MARKER) });
        conn.send({
          t: 'sync.batch',
          requestId: null,
          sessions: [ws],
          messages: [],
          cursor: encodeCursor({ t: now }),
          more: false,
        });
      }
      return;
    }
    if (event.type === 'session-removed') {
      this.journal.sessionRemoved(event.sessionId, now);
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        conn.send({
          t: 'sync.batch',
          requestId: null,
          sessions: [],
          messages: [],
          removedSessionIds: [event.sessionId],
          cursor: encodeCursor({ t: now }),
          more: false,
        });
      }
      return;
    }
    if (event.type === 'text-delta' && event.delta.length > 0) {
      const text = event.delta.length > DELTA_MAX ? event.delta.slice(0, DELTA_MAX) : event.delta;
      for (const conn of this.live.values()) {
        if (conn.state !== 'ready' || conn.client?.clientKind !== 'phone') continue;
        conn.send({ t: 'stream.delta', sessionId: event.sessionId, messageId: event.messageId, delta: text });
      }
    }
  }

  /** Fails every call still waiting for an answer on [conn]. */
  private rejectCallsOn(conn: ClientConnection, reason: 'replaced' | 'device-offline'): void {
    const client = conn.client;
    for (const [callId, pending] of this.pendingCalls) {
      if (pending.conn !== conn) continue;
      clearTimeout(pending.timer);
      this.pendingCalls.delete(callId);
      const name = client?.name ?? pending.deviceId;
      const message = reason === 'replaced' ? `Client "${name}" reconnected before answering` : `Client "${name}" disconnected`;
      pending.reject(new RpError('CAPABILITY_FAILED', message, { reason, deviceId: pending.deviceId }));
    }
  }

  private onClose(conn: ClientConnection, code?: number, reason?: string): void {
    // Already closed here means the server ended it (idle, replaced, shutdown…); otherwise the
    // client or the network did.
    const by = conn.closedByClientBye ? 'client bye' : conn.state === 'closed' ? 'server' : 'client/network';
    conn.close();
    this.allConns.delete(conn);
    // Whether or not it was still the live one, nothing sent on it will be answered now.
    this.rejectCallsOn(conn, 'device-offline');
    const client = conn.client;
    if (!client) return;
    if (this.live.get(client.id) === conn) {
      this.live.delete(client.id);
      this.registry.update(client.id, { lastSeen: new Date(this.now()).toISOString() });
      this.uploads.abortAllForDevice(client.id);
      const idleS = Math.round((this.now() - conn.lastFrameAt) / 1000);
      this.deps.logger.info(
        `[gateway] ${client.clientKind} client "${client.name}" (${client.id}) disconnected (code ${code ?? '?'}${reason ? `: ${reason}` : ''}, closed by ${by}, last frame ${idleS}s ago)`,
      );
      this.deps.onClientsChange?.();
    }
  }

  private pickClient(kind: ClientKind, ability?: string): PairedClient | undefined {
    for (const conn of this.live.values()) {
      if (conn.state !== 'ready' || !conn.client) continue;
      if (conn.client.clientKind !== kind) continue;
      if (ability && !conn.client.abilities.includes(ability)) continue;
      return conn.client;
    }
    return undefined;
  }

  private pickPhone(device: string | undefined, ability?: string): PairedClient | undefined {
    for (const conn of this.live.values()) {
      if (conn.state !== 'ready' || !conn.client) continue;
      if (conn.client.clientKind !== 'phone') continue;
      if (device && conn.client.id !== device && conn.client.name !== device) continue;
      if (ability && !conn.client.abilities.includes(ability)) continue;
      return conn.client;
    }
    return undefined;
  }

  private pruneSharedBlobs(): void {
    const now = this.now();
    for (const [k, v] of this.sharedBlobs) {
      if (v.expires <= now) this.sharedBlobs.delete(k);
    }
  }
}
