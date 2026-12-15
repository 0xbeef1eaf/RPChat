/**
 * `DesktopServerClient`: the desktop thin client's encrypted TLS (`wss://`) WebSocket connection
 * to `@rp/server` with bearer token authentication.
 *
 * - Supports standard CA-signed TLS (`wss://`) as well as zero-config self-signed server
 *   certificates pinned via SHA-256 `tlsFingerprint` from the pairing payload.
 * - Exchanges a single-use `pairCode` on first connect for a persistent bearer `token` stored
 *   on disk (`server-connection.json`, mode `0600`).
 * - Receives authoritative `config.sync` pushes from the server, caches them for offline startup,
 *   and notifies local desktop subsystems to apply settings & policy.
 * - Runs RPCs, streams events, fetches blobs, uploads files/packs, and executes server-dispatched
 *   local desktop capabilities (`media`, `ui`, `display`, `wallpaper`, `browser`, etc.).
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import WebSocket from 'ws';
import { CLOSE_CODES, PROTOCOL_VERSION, type Platform, type UploadPurpose } from '@rp/companion-protocol';
import { defaultSettings, mergeSettings } from '@rp/core';
import type {
  AppPolicy,
  AppRestrictions,
  AppSettings,
  ClientConfigPush,
  CompanionPolicy,
  PolicyFile,
  ServerConnectionConfig,
  ServerConnectionState,
  ServerConnectionStatus,
  TailnetPathStatus,
} from '@rp/shared';
import {
  DEFAULT_APP_RESTRICTIONS,
  RpError,
  describeTailnetPath,
  formatTailnetPathForLog,
  parseServerPairPayload,
} from '@rp/shared';
import { findDesktopTsnetBinary, isTailnetHost, openDesktopTailnetTunnel, type TailnetTunnelHandle } from './tailnet-client.js';

const DEFAULT_APP_POLICY: AppPolicy = { allowQuit: true, users: [] };
const UPLOAD_CHUNK_BYTES = 32 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const BLOB_TIMEOUT_MS = 30_000;
/** A download to disk fails when no chunk arrived for this long. */
const BLOB_IDLE_TIMEOUT_MS = 30_000;

/** How a blob over HTTPS (`/blob`) ended when it did not arrive. */
type HttpBlobMiss = 'missing' | 'unsupported' | 'failed';
/** While a server call is still being worked on (an asset downloading), tell the server this often. */
const CALL_BUSY_INTERVAL_MS = 10_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
/**
 * A socket that has heard nothing for this long is dead even if it still looks open (the laptop
 * slept, a VPN came up, the tailnet tunnel stalled): drop it and reconnect. The server pings only
 * every 30s, so the client pings whenever it has been quiet for a third of this; the server's
 * `pong` keeps a healthy socket alive.
 */
const SILENCE_TIMEOUT_MS = 20_000;
/** After a network change, a connected socket must answer a ping within this, or it is dropped. */
const NETWORK_PROBE_TIMEOUT_MS = 5_000;
/** Opening a socket through a tailnet helper that is already running: fail fast, then start a fresh one. */
const REUSED_TUNNEL_OPEN_TIMEOUT_MS = 8_000;

interface PersistedConnectionFile {
  version: 2;
  config?: ServerConnectionConfig;
}

type WireMsg = Record<string, unknown> & { t: string };

export interface DesktopServerClientLogger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  debug(message: string, ...rest: unknown[]): void;
}

export interface DesktopServerClientOptions {
  userData: string;
  appVersion: string;
  deviceName?: string;
  abilities?: string[];
  logger?: DesktopServerClientLogger;
  autoReconnect?: boolean;
  /** How often a call still being handled is reported busy to the server (default 10s; for tests). */
  callBusyIntervalMs?: number;
  /** How long a connected socket may hear nothing before it is dropped as dead (default 20s; for tests). */
  silenceTimeoutMs?: number;
  /** How long a socket has to answer the ping sent after a network change (default 5s; for tests). */
  networkProbeTimeoutMs?: number;
  /** Overrides for the app's own userspace tailnet node (`rp-tsnet`); for tests. */
  tailnet?: {
    findBinary?: () => string | undefined;
    openTunnel?: typeof openDesktopTailnetTunnel;
  };
}

/** Shown when a tailnet endpoint cannot be reached because this build lacks `rp-tsnet`. */
export const TAILNET_MISSING_BINARY_ERROR = 'This build has no rp-tsnet, so it cannot reach the server over the tailnet; reinstall RPChat';

/**
 * Whether the developer opt-out `RP_TAILNET=0` (or `false`) is set. Only then may a tailnet
 * endpoint (`*.ts.net`, `100.64.0.0/10`) be dialed directly, which relies on the machine's
 * system Tailscale. Without it, tailnet endpoints are reached only through the app's own
 * userspace node (`rp-tsnet`).
 */
export function tailnetDirectDialOptOut(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RP_TAILNET === '0' || env.RP_TAILNET === 'false';
}

export type LocalAbilityHandler = (method: string, args: Record<string, unknown>) => Promise<unknown> | unknown;

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingBlob {
  chunks: Buffer[];
  mime?: string;
  resolve: (value: { data: Uint8Array; mime?: string } | undefined) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** Set for a download to disk: chunks are written as they come instead of held in `chunks`. */
  sink?: BlobFileSink;
}

interface BlobFileSink {
  fd: number;
  /** Bytes written so far: the offset the next chunk must start at. */
  written: number;
  /** Re-arms the idle timer: a download fails only when the server goes quiet, not when it is long. */
  touch(): void;
}

interface PendingUploadAck {
  resolve: (frame: { ok: true; offset: number; complete: boolean } | { ok: false; message: string }) => void;
  timer: NodeJS.Timeout;
}

function desktopPlatform(): Platform {
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'win32') return 'windows';
  return 'linux';
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, encoding: 'utf8' });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* best effort */
  }
}

function defaultConfigPush(): ClientConfigPush {
  return {
    revision: 0,
    settings: defaultSettings(),
    policy: null,
    restrictions: { ...DEFAULT_APP_RESTRICTIONS },
    app: { ...DEFAULT_APP_POLICY },
    managed: [],
  };
}

export class DesktopServerClient {
  private readonly userData: string;
  private readonly connFile: string;
  private readonly configCacheFile: string;
  readonly assetCacheDir: string;
  private readonly logger: DesktopServerClientLogger;
  private readonly autoReconnect: boolean;
  private readonly callBusyIntervalMs: number;
  private readonly silenceTimeoutMs: number;
  private readonly networkProbeTimeoutMs: number;
  private readonly appVersion: string;
  private readonly defaultDeviceName: string;

  private connConfig: ServerConnectionConfig | undefined;
  private cachedConfig: ClientConfigPush;
  private state: ServerConnectionState = 'unpaired';
  private activeEndpoint: string | undefined;
  private connectedAt: string | undefined;
  private lastError: string | undefined;
  private tailnetAuthUrl: string | undefined;
  private tailnetTunnel: TailnetTunnelHandle | undefined;
  /** The tailnet endpoint the running helper forwards to. */
  private tailnetTunnelRemote: string | undefined;
  private tailnetPath: TailnetPathStatus | undefined;
  private lastPingAt = 0;
  private probeTimer: NodeJS.Timeout | undefined;

  private ws: WebSocket | undefined;
  /** The live socket's server over HTTP(S): its origin (the tunnel's local one when it goes through one) and pin. */
  private httpTarget: { origin: string; pin?: string } | undefined;
  /** Origins that answered they have no `/blob` route (an older server): blobs come over the socket. */
  private readonly httpUnsupported = new Set<string>();
  private seq = 1;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private reconnectDelayMs = RECONNECT_MIN_MS;
  /** The connect in flight: a second `connect()` (the Connect button, the reconnect timer) joins it. */
  private connecting: Promise<ServerConnectionStatus> | undefined;
  /** Bumped by pair/connect/disconnect, so a dial that finishes after it was superseded is thrown away. */
  private attempt = 0;
  private lastFrameAt = 0;
  private silenceTimer: NodeJS.Timeout | undefined;
  private manualDisconnect = false;
  /** The server revoked our token (close code or `bye`); cleared by pairing again. */
  private revoked = false;
  private stopped = false;

  private readonly abilityHandlers = new Map<string, LocalAbilityHandler>();
  private readonly extraAbilities: Set<string>;
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly pendingBlobs = new Map<string, PendingBlob>();
  /** Downloads in flight by target file, so two calls for one asset share one transfer. */
  private readonly downloads = new Map<string, Promise<string | undefined>>();
  private readonly pendingUploadAcks = new Map<string, PendingUploadAck>();

  private readonly statusListeners = new Set<(status: ServerConnectionStatus) => void>();
  private readonly configListeners = new Set<(push: ClientConfigPush) => void>();
  private readonly eventListeners = new Set<(channel: string, payload: unknown) => void>();

  private readonly findTsnetBinary: () => string | undefined;
  private readonly openTailnetTunnel: typeof openDesktopTailnetTunnel;

  constructor(opts: DesktopServerClientOptions) {
    this.userData = opts.userData;
    this.connFile = path.join(opts.userData, 'server-connection.json');
    this.configCacheFile = path.join(opts.userData, 'server-config-cache.json');
    this.assetCacheDir = path.join(opts.userData, 'asset-cache');
    this.appVersion = opts.appVersion;
    this.defaultDeviceName = opts.deviceName ?? os.hostname() ?? 'Desktop';
    this.extraAbilities = new Set(opts.abilities ?? []);
    this.autoReconnect = opts.autoReconnect ?? true;
    this.callBusyIntervalMs = opts.callBusyIntervalMs ?? CALL_BUSY_INTERVAL_MS;
    this.silenceTimeoutMs = opts.silenceTimeoutMs ?? SILENCE_TIMEOUT_MS;
    this.networkProbeTimeoutMs = opts.networkProbeTimeoutMs ?? NETWORK_PROBE_TIMEOUT_MS;
    this.findTsnetBinary = opts.tailnet?.findBinary ?? findDesktopTsnetBinary;
    this.openTailnetTunnel = opts.tailnet?.openTunnel ?? openDesktopTailnetTunnel;
    this.logger = opts.logger ?? { info: () => undefined, warn: () => undefined, debug: () => undefined };

    const persisted = readJson<PersistedConnectionFile>(this.connFile);
    if (persisted?.version === 2 && persisted.config && Array.isArray(persisted.config.endpoints) && persisted.config.token) {
      this.connConfig = persisted.config;
      this.state = 'disconnected';
    }

    const cached = readJson<ClientConfigPush>(this.configCacheFile);
    this.cachedConfig = cached && cached.settings
      ? {
          ...defaultConfigPush(),
          ...cached,
          settings: mergeSettings(cached.settings),
          restrictions: { ...DEFAULT_APP_RESTRICTIONS, ...(cached.restrictions ?? {}) },
          app: { ...DEFAULT_APP_POLICY, ...(cached.app ?? {}) },
          managed: Array.isArray(cached.managed) ? cached.managed : [],
        }
      : defaultConfigPush();
  }

  registerAbility(ability: string, handler: LocalAbilityHandler): void {
    this.abilityHandlers.set(ability, handler);
  }

  abilities(): string[] {
    return [...new Set([...this.extraAbilities, ...this.abilityHandlers.keys()])];
  }

  isConnected(): boolean {
    return this.state === 'connected' && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  isPaired(): boolean {
    return this.connConfig !== undefined;
  }

  status(): ServerConnectionStatus {
    return {
      state: this.state,
      paired: this.connConfig !== undefined,
      ...(this.connConfig?.serverName ? { serverName: this.connConfig.serverName } : {}),
      endpoints: this.connConfig ? [...this.connConfig.endpoints] : [],
      ...(this.activeEndpoint ? { activeEndpoint: this.activeEndpoint } : {}),
      ...(this.connConfig?.deviceId ? { deviceId: this.connConfig.deviceId } : {}),
      ...(this.connectedAt ? { connectedAt: this.connectedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.tailnetAuthUrl ? { tailnetAuthUrl: this.tailnetAuthUrl } : {}),
      ...(this.tailnetPath ? { tailnetPath: this.tailnetPath } : {}),
      ...(this.cachedConfig.revision > 0 ? { policyRevision: this.cachedConfig.revision } : {}),
      ...(this.cachedConfig.managedBy ? { managedBy: this.cachedConfig.managedBy } : {}),
      ...(this.connConfig?.tlsFingerprint ? { tlsFingerprint: this.connConfig.tlsFingerprint } : {}),
      isAdmin: this.cachedConfig.isAdmin === true,
      ...(this.revoked ? { revoked: true } : {}),
    };
  }

  config(): ClientConfigPush {
    return this.cachedConfig;
  }

  settings(): AppSettings {
    return this.cachedConfig.settings;
  }

  onStatus(listener: (status: ServerConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  onConfigSync(listener: (push: ClientConfigPush) => void): () => void {
    this.configListeners.add(listener);
    return () => this.configListeners.delete(listener);
  }

  onServerEvent(listener: (channel: string, payload: unknown) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /** Pair with a server using the JSON invite printed by `rpchat-server --pair`. */
  async pair(qrOrJson: string): Promise<ServerConnectionStatus> {
    const parsed = parseServerPairPayload(qrOrJson);
    this.manualDisconnect = false;
    this.attempt++;
    this.connecting = undefined;
    this.clearReconnect();
    this.closeSocket();

    const deviceId = this.connConfig?.deviceId ?? `desktop-${randomUUID().slice(0, 12)}`;
    const draft: ServerConnectionConfig = {
      endpoints: [...parsed.endpoints],
      token: '',
      ...(parsed.tlsFingerprint ? { tlsFingerprint: parsed.tlsFingerprint } : {}),
      ...(parsed.tailnetControlUrl ? { tailnetControlUrl: parsed.tailnetControlUrl } : {}),
      serverName: parsed.name,
      deviceId,
      deviceName: this.defaultDeviceName,
    };

    this.setState('pairing');
    try {
      const issuedToken = await this.openSession(draft, parsed.code, parsed.tailnetAuthKey);
      if (!issuedToken) {
        throw new Error('Server did not issue a client bearer token during pairing');
      }
      draft.token = issuedToken;
      this.revoked = false;
      this.connConfig = draft;
      this.persistConnection();
      return this.status();
    } catch (err) {
      this.lastError = (err as Error).message;
      this.setState(this.connConfig ? 'error' : 'unpaired');
      throw RpError.from(err, 'CAPABILITY_FAILED');
    }
  }

  async connect(): Promise<ServerConnectionStatus> {
    if (!this.connConfig) {
      throw new RpError('INVALID_ARGUMENT', 'Desktop client is not paired with a server yet');
    }
    if (this.isConnected()) return this.status();
    if (this.connecting) return this.connecting;
    const config = this.connConfig;
    const attempt = ++this.attempt;
    this.manualDisconnect = false;
    this.clearReconnect();
    // Keep a running tailnet helper: `openSession` reuses it if it still reaches the server.
    this.closeSocket({ keepTunnel: true });
    this.setState('connecting');
    const run = (async (): Promise<ServerConnectionStatus> => {
      try {
        await this.openSession(config, undefined, undefined, attempt);
        return this.status();
      } catch (err) {
        if (attempt === this.attempt) {
          this.lastError = (err as Error).message;
          this.setState('error');
          if (this.autoReconnect && !this.manualDisconnect && !this.stopped) {
            this.scheduleReconnect();
          }
        }
        throw RpError.from(err, 'CAPABILITY_FAILED');
      }
    })();
    this.connecting = run;
    void run.catch(() => undefined).finally(() => {
      if (this.connecting === run) this.connecting = undefined;
    });
    return run;
  }

  async disconnect(): Promise<void> {
    this.manualDisconnect = true;
    this.attempt++;
    this.connecting = undefined;
    this.clearReconnect();
    try {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.send({ t: 'bye', reason: 'shutdown' });
      }
    } catch {
      /* ignore */
    }
    this.closeSocket();
    this.setState(this.connConfig ? 'disconnected' : 'unpaired');
  }

  async unpair(): Promise<void> {
    await this.disconnect();
    this.connConfig = undefined;
    this.activeEndpoint = undefined;
    this.connectedAt = undefined;
    this.lastError = undefined;
    this.tailnetAuthUrl = undefined;
    this.tailnetPath = undefined;
    this.revoked = false;
    this.cachedConfig = defaultConfigPush();
    try {
      fs.rmSync(this.connFile, { force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(this.configCacheFile, { force: true });
    } catch {
      /* ignore */
    }
    this.setState('unpaired');
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.disconnect();
  }

  async rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    if (!this.isConnected()) {
      throw new RpError('CAPABILITY_FAILED', `Not connected to rpchat server (cannot call ${method})`, {
        reason: 'server-offline',
        state: this.state,
      });
    }
    const id = `rpc-${randomUUID()}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new RpError('CAPABILITY_FAILED', `Server RPC ${method} timed out`));
      }, DEFAULT_RPC_TIMEOUT_MS);
      timer.unref?.();
      this.pendingRpcs.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        this.send({ t: 'rpc.request', id, method, args });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpcs.delete(id);
        reject(RpError.from(err, 'CAPABILITY_FAILED'));
      }
    });
  }

  sendHostEvent(name: string, data?: Record<string, unknown>, at = Date.now()): void {
    if (!this.isConnected()) return;
    try {
      this.send({
        t: 'event',
        id: `ev-${randomUUID()}`,
        name: 'host-event',
        data: data ? { eventName: name, data } : { eventName: name },
        at,
      });
    } catch (err) {
      this.logger.debug(`[server-client] failed to send host event ${name}: ${(err as Error).message}`);
    }
  }

  sendDesktopPresence(snapshot: Record<string, unknown>): void {
    this.sendHostEvent('presence-snapshot', snapshot);
  }

  /**
   * A blob from the server's `/blob` route over HTTPS, each piece handed to `onData` as it comes.
   * The connection is made and its certificate checked against the pin before the request (and
   * its token) is sent. A server without the route is remembered and not asked again.
   */
  private async httpBlob(blobId: string, onData: (chunk: Buffer) => void): Promise<{ ok: true; mime?: string } | { ok: false; why: HttpBlobMiss }> {
    const t = this.httpTarget;
    // The token as it is now (a first pairing has it only once the socket is up).
    const token = this.connConfig?.token;
    if (!t || !token || !this.isConnected()) return { ok: false, why: 'failed' };
    if (this.httpUnsupported.has(t.origin)) return { ok: false, why: 'unsupported' };
    const url = new URL(`/blob/${encodeURIComponent(blobId)}`, t.origin);
    const secure = url.protocol === 'https:';
    const port = Number(url.port || (secure ? 443 : 80));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let socket: net.Socket;
    try {
      socket = await new Promise<net.Socket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('connect timed out')), BLOB_IDLE_TIMEOUT_MS);
        if (!secure) {
          const s = net.connect({ host, port }, () => {
            clearTimeout(timer);
            resolve(s);
          });
          s.once('error', reject);
          return;
        }
        const s = tls.connect({ host, port, ...(net.isIP(host) ? {} : { servername: host }), rejectUnauthorized: !t.pin }, () => {
          clearTimeout(timer);
          if (t.pin) {
            const raw = s.getPeerCertificate(true)?.raw;
            const got = raw ? createHash('sha256').update(raw).digest('hex') : '';
            if (got !== t.pin) {
              s.destroy();
              reject(new Error('server TLS certificate fingerprint mismatch'));
              return;
            }
          }
          resolve(s);
        });
        s.once('error', reject);
      });
    } catch {
      return { ok: false, why: 'failed' };
    }
    const done = new Promise<{ ok: true; mime?: string } | { ok: false; why: HttpBlobMiss }>((resolve) => {
      const req = (secure ? https : http).request(
        url,
        // No agent: the request goes on the socket made (and checked) above, and closes with it.
        { method: 'GET', headers: { Authorization: `Bearer ${token}`, Connection: 'close' }, createConnection: () => socket },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 200) {
            const mime = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'] : undefined;
            res.on('data', (c: Buffer) => {
              try {
                onData(c);
              } catch {
                req.destroy();
              }
            });
            res.on('end', () => resolve(res.complete ? { ok: true, ...(mime ? { mime } : {}) } : { ok: false, why: 'failed' }));
            res.on('error', () => resolve({ ok: false, why: 'failed' }));
            return;
          }
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => {
            const body = Buffer.concat(parts).toString('utf8');
            if (status === 401 || (status === 404 && body.startsWith('rpchat server'))) {
              this.httpUnsupported.add(t.origin);
              resolve({ ok: false, why: 'unsupported' });
            } else resolve({ ok: false, why: status === 404 ? 'missing' : 'failed' });
          });
          res.on('error', () => resolve({ ok: false, why: 'failed' }));
        },
      );
      req.setTimeout(BLOB_IDLE_TIMEOUT_MS, () => req.destroy(new Error('stalled')));
      req.on('error', () => resolve({ ok: false, why: 'failed' }));
      req.end();
    });
    return done.finally(() => socket.destroy());
  }

  async fetchBlob(blobId: string): Promise<{ data: Uint8Array; mime?: string } | undefined> {
    if (!this.isConnected()) return undefined;
    // Over HTTPS first; the socket only for a server without the route (or when that broke).
    const parts: Buffer[] = [];
    const viaHttp = await this.httpBlob(blobId, (c) => parts.push(c));
    if (viaHttp.ok) return { data: new Uint8Array(Buffer.concat(parts)), ...(viaHttp.mime ? { mime: viaHttp.mime } : {}) };
    if (viaHttp.why === 'missing') return undefined;
    if (!this.isConnected()) return undefined;
    return new Promise<{ data: Uint8Array; mime?: string } | undefined>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBlobs.delete(blobId);
        reject(new RpError('CAPABILITY_FAILED', `Timed out fetching blob ${blobId}`));
      }, BLOB_TIMEOUT_MS);
      timer.unref?.();
      this.pendingBlobs.set(blobId, { chunks: [], resolve, reject, timer });
      try {
        this.send({ t: 'blob.request', id: blobId, offset: 0 });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBlobs.delete(blobId);
        reject(RpError.from(err, 'CAPABILITY_FAILED'));
      }
    });
  }

  /**
   * Stream a blob into `target`, writing each chunk as it arrives (so its size is not bounded by
   * memory). The file appears only once complete; until then it is `<target>.<pid>.part`. Resolves
   * undefined when the server does not have the blob, or the transfer stalls or is cut off.
   */
  async downloadBlobToFile(blobId: string, target: string): Promise<string | undefined> {
    if (!this.isConnected()) return undefined;
    const existing = this.downloads.get(target);
    if (existing) return existing;
    const tmp = `${target}.${process.pid}.part`;
    const run = (async (): Promise<string | undefined> => {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      const fd = fs.openSync(tmp, 'w', 0o600);
      let ok = false;
      try {
        // Over HTTPS first, written as it comes; the socket only for a server without the route (or when that broke).
        let at = 0;
        const viaHttp = await this.httpBlob(blobId, (c) => {
          fs.writeSync(fd, c, 0, c.length, at);
          at += c.length;
        });
        if (viaHttp.ok) {
          fs.closeSync(fd);
          fs.renameSync(tmp, target);
          ok = true;
          return target;
        }
        if (viaHttp.why === 'missing') return undefined;
        fs.ftruncateSync(fd, 0);
        const got = await new Promise<{ data: Uint8Array; mime?: string } | undefined>((resolve, reject) => {
          const pending: PendingBlob = {
            chunks: [],
            resolve,
            reject,
            timer: setTimeout(() => undefined, 0),
            sink: {
              fd,
              written: 0,
              touch: () => {
                clearTimeout(pending.timer);
                pending.timer = setTimeout(() => {
                  this.pendingBlobs.delete(blobId);
                  reject(new RpError('CAPABILITY_FAILED', `Download of ${blobId} stalled`));
                }, BLOB_IDLE_TIMEOUT_MS);
                pending.timer.unref?.();
              },
            },
          };
          pending.sink!.touch();
          this.pendingBlobs.set(blobId, pending);
          try {
            this.send({ t: 'blob.request', id: blobId, offset: 0 });
          } catch (err) {
            clearTimeout(pending.timer);
            this.pendingBlobs.delete(blobId);
            reject(RpError.from(err, 'CAPABILITY_FAILED'));
          }
        });
        if (!got) return undefined;
        fs.closeSync(fd);
        fs.renameSync(tmp, target);
        ok = true;
        return target;
      } finally {
        if (!ok) {
          try {
            fs.closeSync(fd);
          } catch {
            /* already closed */
          }
          fs.rmSync(tmp, { force: true });
        }
      }
    })().finally(() => this.downloads.delete(target));
    this.downloads.set(target, run);
    return run;
  }

  async ensureCachedPackAsset(packId: string, relPath: string): Promise<string | undefined> {
    const cleanRel = relPath.replace(/^\/+/, '');
    const target = path.resolve(this.assetCacheDir, packId, cleanRel);
    const root = path.resolve(this.assetCacheDir, packId);
    if (!target.startsWith(root + path.sep) && target !== root) return undefined;
    if (fs.existsSync(target)) return target;
    return this.downloadBlobToFile(`pack:${packId}/${cleanRel}`, target).catch((err: unknown) => {
      this.logger.warn(`[server-client] could not fetch ${packId}/${cleanRel}: ${(err as Error).message}`);
      return undefined;
    });
  }

  /** Fetch a character's server-owned home file (`home:<ref>/<relPath>`) into a local cache root. */
  async ensureCachedHomeAsset(characterRef: string, relPath: string, targetRoot: string): Promise<string | undefined> {
    const cleanRel = relPath.replace(/^\/+/, '');
    const root = path.resolve(targetRoot);
    const target = path.resolve(root, cleanRel);
    if (!target.startsWith(root + path.sep) && target !== root) return undefined;
    // Streamed to disk: a character's videos can be far bigger than a blob held in memory.
    return this.downloadBlobToFile(`home:${encodeURIComponent(characterRef)}/${cleanRel}`, target).catch(() => undefined);
  }

  async uploadFile(filePath: string, purpose: UploadPurpose, mime = 'application/octet-stream'): Promise<string> {
    if (!this.isConnected()) throw new RpError('CAPABILITY_FAILED', 'Not connected to rpchat server');
    const data = await fs.promises.readFile(filePath);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const uploadId = `up-${randomUUID().replace(/-/g, '').slice(0, 24)}`;

    const waitAck = async (): Promise<{ offset: number; complete: boolean }> => {
      const res = await new Promise<{ ok: true; offset: number; complete: boolean } | { ok: false; message: string }>((resolve) => {
        const timer = setTimeout(() => {
          this.pendingUploadAcks.delete(uploadId);
          resolve({ ok: false, message: 'Upload ack timed out' });
        }, BLOB_TIMEOUT_MS);
        timer.unref?.();
        this.pendingUploadAcks.set(uploadId, { resolve, timer });
      });
      if (!res.ok) throw new RpError('CAPABILITY_FAILED', res.message);
      return { offset: res.offset, complete: res.complete };
    };

    const startAckP = waitAck();
    this.send({
      t: 'upload.start',
      id: uploadId,
      mime,
      size: data.byteLength,
      sha256,
      purpose,
    });
    await startAckP;

    for (let offset = 0; offset < data.byteLength; offset += UPLOAD_CHUNK_BYTES) {
      const slice = data.subarray(offset, Math.min(data.byteLength, offset + UPLOAD_CHUNK_BYTES));
      const ackP = waitAck();
      this.send({
        t: 'upload.chunk',
        id: uploadId,
        offset,
        data: slice.toString('base64'),
      });
      await ackP;
    }

    const doneAckP = waitAck();
    this.send({ t: 'upload.done', id: uploadId });
    const doneAck = await doneAckP;
    if (!doneAck.complete) throw new RpError('CAPABILITY_FAILED', 'Server did not mark upload complete');
    return uploadId;
  }

  // ---- internal TLS WebSocket plumbing --------------------------------------

  private async openSession(
    config: ServerConnectionConfig,
    pairCode?: string,
    tailnetAuthKey?: string,
    attempt = this.attempt,
  ): Promise<string | undefined> {
    let lastErr: Error | undefined;
    const errors: string[] = [];
    // Tailnet endpoints are reached only through the app's own userspace node (`rp-tsnet dial`);
    // the app never relies on the machine's system Tailscale. `RP_TAILNET=0` is a developer
    // opt-out that dials tailnet endpoints directly instead (which needs system Tailscale).
    const directTailnet = tailnetDirectDialOptOut();

    for (const endpoint of config.endpoints) {
      if (attempt !== this.attempt) throw new Error('Connection attempt superseded');
      let host = '';
      try {
        host = new URL(endpoint).hostname;
      } catch {
        continue;
      }

      if (isTailnetHost(host) && !directTailnet) {
        if (!this.findTsnetBinary()) {
          errors.push(`${endpoint}: ${TAILNET_MISSING_BINARY_ERROR}`);
          this.logger.warn(`[server-client] ${endpoint}: rp-tsnet not found in this build; not dialing the tailnet address directly`);
          continue;
        }
        // A helper that is still running (and serves this endpoint) keeps its tailnet node warm:
        // its path to the server survives a socket drop. Try it first, briefly; only if that
        // fails start a fresh node.
        const running = this.tailnetTunnel;
        if (running && this.tailnetTunnelRemote === endpoint && (running.isAlive?.() ?? true)) {
          try {
            this.logger.info(`[server-client] reconnecting through the running tailnet helper (${this.pathForLog()})`);
            return await this.connectEndpoint(running.localUrl, config, pairCode, endpoint, attempt, REUSED_TUNNEL_OPEN_TIMEOUT_MS);
          } catch (err) {
            if (attempt !== this.attempt) throw err;
            this.logger.warn(
              `[server-client] running tailnet helper could not reach ${endpoint} (${(err as Error).message}; ${this.pathForLog()}); starting a fresh one`,
            );
          }
        }
        try {
          await this.closeTailnetTunnel();
          const controlUrl = config.tailnetControlUrl ?? process.env.TS_CONTROL_URL;
          const authKey = tailnetAuthKey ?? process.env.TS_AUTHKEY;
          const started = Date.now();
          let tunnel: TailnetTunnelHandle | undefined;
          this.tailnetPath = undefined;
          tunnel = await this.openTailnetTunnel({
            remoteUrl: endpoint,
            stateDir: path.join(this.userData, 'tsnet'),
            hostname: config.deviceName.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) || 'rpchat-desktop',
            ...(controlUrl ? { controlUrl } : {}),
            ...(authKey ? { authKey } : {}),
            onAuthUrl: (url) => {
              this.tailnetAuthUrl = url;
              this.emitStatus();
              this.logger.info(`[server-client] authorize desktop tailnet node: ${url}`);
            },
            onPath: (p) => this.onTailnetPath(p),
            onDialError: (message, p) => {
              if (p) this.onTailnetPath(p);
              this.logger.warn(`[server-client] tailnet helper could not reach the server: ${message} (${this.pathForLog()})`);
            },
            onLog: (line) => this.logger.info(`[rp-tsnet] ${line}`),
            onExit: (code, signal) => {
              this.logger.warn(`[server-client] tailnet helper exited (code=${String(code)}, signal=${String(signal)})`);
              if (tunnel && this.tailnetTunnel === tunnel) this.onTunnelLost('The app’s tailnet helper stopped');
            },
          });
          this.logger.info(`[server-client] tailnet helper for ${endpoint} ready in ${Date.now() - started}ms`);
          this.tailnetAuthUrl = undefined;
          this.tailnetTunnel = tunnel;
          this.tailnetTunnelRemote = endpoint;
          return await this.connectEndpoint(tunnel.localUrl, config, pairCode, endpoint, attempt);
        } catch (err) {
          await this.closeTailnetTunnel();
          lastErr = err instanceof Error ? err : new Error(String(err));
          errors.push(`${endpoint} (app tailnet): ${lastErr.message}${this.tailnetPathHint()}`);
          this.logger.warn(`[server-client] app tailnet connect to ${endpoint} failed: ${lastErr.message} (${this.pathForLog()})`);
        }
        continue;
      }

      // Direct TLS dial: LAN, loopback and public endpoints (and tailnet ones under RP_TAILNET=0).
      try {
        return await this.connectEndpoint(endpoint, config, pairCode, undefined, attempt);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        errors.push(`${endpoint}: ${lastErr.message}`);
        this.logger.warn(`[server-client] direct connect to ${endpoint} failed: ${lastErr.message}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(errors.join('; '));
    }
    throw lastErr ?? new Error('No server endpoints available');
  }

  private async closeTailnetTunnel(): Promise<void> {
    const t = this.tailnetTunnel;
    this.tailnetTunnel = undefined;
    this.tailnetTunnelRemote = undefined;
    if (t) await t.close().catch(() => undefined);
  }

  /** The tailnet helper reported its route to the server: keep it for the UI and log changes. */
  private onTailnetPath(p: TailnetPathStatus): void {
    const prev = this.tailnetPath;
    this.tailnetPath = p;
    const changed =
      !prev ||
      prev.kind !== p.kind ||
      prev.endpoint !== p.endpoint ||
      prev.derpRegion !== p.derpRegion ||
      (prev.health ?? []).join('\n') !== (p.health ?? []).join('\n');
    if (changed) {
      const line = `[server-client] tailnet path: ${formatTailnetPathForLog(p)}`;
      if (describeTailnetPath(p).ok) this.logger.info(line);
      else this.logger.warn(line);
    }
    this.emitStatus();
  }

  private pathForLog(): string {
    return this.tailnetPath ? `tailnet path: ${formatTailnetPathForLog(this.tailnetPath)}` : 'tailnet path: unknown';
  }

  /** Appended to a tailnet connect error when the helper's own path explains it. */
  private tailnetPathHint(): string {
    if (!this.tailnetPath) return '';
    const d = describeTailnetPath(this.tailnetPath);
    if (d.ok) return '';
    return ` (tailnet: ${d.label}${d.hint ? `. ${d.hint}` : ''})`;
  }

  /** The helper behind the current socket died: drop the socket now rather than wait for silence. */
  private onTunnelLost(reason: string): void {
    this.tailnetTunnel = undefined;
    this.tailnetTunnelRemote = undefined;
    const ws = this.ws;
    if (ws && this.state === 'connected') {
      this.discardSocket(ws);
      this.onSocketClosed(ws, CLOSE_CODES.normal, reason);
    }
  }

  /**
   * The machine's network changed (a VPN came up or down, Wi-Fi switched) or it woke from sleep.
   * Ask the tailnet helper to re-bind and re-probe its path, then check the socket with a ping: if
   * the server does not answer within a few seconds, drop it and reconnect now. If not connected,
   * retry now instead of waiting out the backoff.
   */
  onNetworkChange(description: string): void {
    if (!this.connConfig || this.stopped || this.manualDisconnect) return;
    this.logger.info(`[server-client] network changed (${description}); ${this.pathForLog()}`);
    this.tailnetTunnel?.command?.('rebind');
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    const ws = this.ws;
    if (ws && this.isConnected()) {
      if (this.probeTimer) clearTimeout(this.probeTimer);
      const sentAt = Date.now();
      try {
        this.send({ t: 'ping', time: sentAt });
        this.lastPingAt = sentAt;
      } catch {
        /* the close path takes over */
      }
      this.probeTimer = setTimeout(() => {
        this.probeTimer = undefined;
        if (this.ws !== ws || this.lastFrameAt >= sentAt) return;
        this.logger.warn(
          `[server-client] no answer from the server ${Math.round(this.networkProbeTimeoutMs / 1000)}s after the network changed (${this.pathForLog()}); reconnecting`,
        );
        this.discardSocket(ws);
        this.onSocketClosed(ws, CLOSE_CODES.normal, 'The network changed and the server stopped answering');
      }, this.networkProbeTimeoutMs);
      this.probeTimer.unref?.();
      return;
    }
    if (this.reconnectTimer && this.autoReconnect) {
      this.clearReconnect();
      void this.connect().catch(() => undefined);
    }
  }

  private async connectEndpoint(
    endpoint: string,
    config: ServerConnectionConfig,
    pairCode?: string,
    displayEndpoint?: string,
    attempt = this.attempt,
    openTimeoutMs = 10_000,
  ): Promise<string | undefined> {
    const pinnedFp = config.tlsFingerprint?.toLowerCase();
    const isTls = endpoint.startsWith('wss://');
    const wsOptions: WebSocket.ClientOptions = {
      ...(config.token ? { headers: { Authorization: `Bearer ${config.token}` } } : {}),
      ...(isTls && pinnedFp
        ? {
            // Self-signed server cert: skip CA chain and verify the exact SHA-256 fingerprint on open before sending auth.
            rejectUnauthorized: false,
          }
        : {}),
    };

    const ws = new WebSocket(endpoint, wsOptions);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`Connection timed out (${endpoint})`));
      }, openTimeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        if (isTls && pinnedFp) {
          const sock = (ws as unknown as { _socket?: tls.TLSSocket })._socket;
          const cert = sock?.getPeerCertificate?.(true);
          const got = cert?.raw ? createHash('sha256').update(cert.raw).digest('hex') : '';
          if (got !== pinnedFp) {
            ws.terminate();
            reject(new Error(`Server TLS certificate fingerprint mismatch (expected ${pinnedFp.slice(0, 16)}…, got ${got.slice(0, 16) || 'none'}…)`));
            return;
          }
        }
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    if (attempt !== this.attempt) {
      ws.terminate();
      throw new Error('Connection attempt superseded');
    }
    this.ws = ws;
    this.httpTarget = { origin: new URL(endpoint).origin.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:'), ...(isTls && pinnedFp ? { pin: pinnedFp } : {}) };
    this.seq = 1;
    this.lastFrameAt = Date.now();

    let resolveWelcome!: (w: WireMsg) => void;
    let rejectWelcome!: (e: Error) => void;
    const welcomeP = new Promise<WireMsg>((resolve, reject) => {
      resolveWelcome = resolve;
      rejectWelcome = reject;
    });

    let resolveInitialConfig!: () => void;
    const initialConfigP = new Promise<void>((resolve) => {
      resolveInitialConfig = resolve;
    });

    let gotWelcome = false;
    let gotConfig = false;

    ws.on('message', (raw) => {
      this.lastFrameAt = Date.now();
      const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : Buffer.from(raw as ArrayBuffer).toString('utf8');
      let frame: WireMsg;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof (parsed as { t?: unknown }).t !== 'string') return;
        frame = parsed as WireMsg;
      } catch (err) {
        this.logger.warn(`[server-client] malformed JSON from server: ${(err as Error).message}`);
        return;
      }

      if (frame.t === 'welcome' && !gotWelcome) {
        gotWelcome = true;
        resolveWelcome(frame);
        return;
      }
      if (frame.t === 'config.sync') {
        this.handleConfigSync(frame);
        if (!gotConfig) {
          gotConfig = true;
          resolveInitialConfig();
        }
        return;
      }
      if (frame.t === 'bye' && !established) {
        // Refused during the handshake: fail this attempt; `connect()` decides about retrying.
        if (frame.reason === 'revoked') {
          this.manualDisconnect = true;
          this.revoked = true;
        }
        rejectWelcome(new Error(`Server refused the connection (${String(frame.reason ?? 'bye')})`));
        return;
      }
      this.handleFrame(frame, ws);
    });

    let established = false;
    ws.on('close', (code, reason) => {
      const msg = reason.toString();
      if (!established) {
        // Still handshaking: `connect()` owns the retry, so this must not start a second one.
        rejectWelcome(new Error(`Server closed before welcome (${code}${msg ? `: ${msg}` : ''})`));
        if (this.ws === ws) this.ws = undefined;
        return;
      }
      this.onSocketClosed(ws, code, msg);
    });
    ws.on('error', (err) => {
      if (!gotWelcome) rejectWelcome(err);
      this.logger.debug(`[server-client] socket error: ${err.message}`);
    });

    this.send({
      t: 'hello',
      deviceId: config.deviceId,
      name: config.deviceName,
      platform: desktopPlatform(),
      clientKind: 'desktop',
      appVersion: this.appVersion,
      protocol: PROTOCOL_VERSION,
      abilities: this.abilities(),
      ...(config.token ? { token: config.token } : {}),
      ...(pairCode ? { pairCode } : {}),
    });

    let welcomeTimer: NodeJS.Timeout | undefined;
    let welcome: WireMsg;
    try {
      welcome = await Promise.race([
        welcomeP,
        new Promise<never>((_, reject) => {
          welcomeTimer = setTimeout(() => reject(new Error('Timed out waiting for server welcome')), 10_000);
        }),
      ]);
      await Promise.race([initialConfigP, new Promise<void>((r) => setTimeout(r, 1500))]);
      if (attempt !== this.attempt) throw new Error('Connection attempt superseded');
      if (ws.readyState !== WebSocket.OPEN) throw new Error('Server closed the connection during the handshake');
    } catch (err) {
      // Never leave a half-open socket behind: it would close later and confuse the next attempt.
      this.discardSocket(ws);
      if (this.ws === ws) this.ws = undefined;
      throw err;
    } finally {
      clearTimeout(welcomeTimer);
    }
    established = true;

    if (typeof welcome.name === 'string' && welcome.name.length > 0) {
      config.serverName = welcome.name;
    }
    this.activeEndpoint = displayEndpoint ?? endpoint;
    this.connectedAt = new Date().toISOString();
    this.lastError = undefined;
    this.tailnetAuthUrl = undefined;
    this.reconnectDelayMs = RECONNECT_MIN_MS;
    this.watchSilence(ws);
    this.setState('connected');
    this.logger.info(
      `[server-client] connected to "${config.serverName}" at ${displayEndpoint ? `${displayEndpoint} via ${endpoint}; ${this.pathForLog()}` : endpoint}`,
    );
    return typeof welcome.token === 'string' ? welcome.token : undefined;
  }

  private handleFrame(frame: WireMsg, ws: WebSocket): void {
    switch (frame.t) {
      case 'ping':
        this.send({ t: 'pong', time: typeof frame.time === 'number' ? frame.time : Date.now() });
        return;
      case 'pong':
      case 'ack':
        return;
      case 'bye': {
        // A `bye` on a socket we already moved on from is that socket's business alone.
        if (this.ws !== ws) {
          this.discardSocket(ws);
          return;
        }
        let reason = typeof frame.reason === 'string' ? frame.reason : 'bye';
        if (frame.reason === 'revoked') {
          this.manualDisconnect = true;
          this.revoked = true;
          this.lastError = 'This desktop client was revoked by the server';
          reason = '';
        } else if (frame.reason === 'replaced') {
          // Another process connected with this device's identity. Reconnecting would only knock it
          // off in turn, so stay off until asked (the Connect button takes the connection back).
          this.manualDisconnect = true;
          this.lastError = 'Another RPChat desktop using this device identity connected to the server';
          reason = '';
        } else if (frame.reason === 'shutdown') {
          reason = 'The server is restarting';
        }
        // Go through the normal close path, so the state leaves `connected` and a reconnect is scheduled.
        this.discardSocket(ws);
        this.onSocketClosed(ws, CLOSE_CODES.normal, reason);
        return;
      }
      case 'rpc.response':
        this.handleRpcResponse(frame);
        return;
      case 'server.event':
        for (const fn of [...this.eventListeners]) {
          try {
            fn(String(frame.channel ?? ''), frame.payload);
          } catch (err) {
            this.logger.warn(`[server-client] event listener for ${String(frame.channel)} threw`, err);
          }
        }
        return;
      case 'call':
        void this.handleAbilityCall(frame);
        return;
      case 'blob.chunk':
        this.handleBlobChunk(frame);
        return;
      case 'upload.ack': {
        const id = String(frame.id ?? '');
        const w = this.pendingUploadAcks.get(id);
        if (w) {
          this.pendingUploadAcks.delete(id);
          clearTimeout(w.timer);
          w.resolve({ ok: true, offset: Number(frame.offset ?? 0), complete: Boolean(frame.complete) });
        }
        return;
      }
      case 'upload.error': {
        const id = String(frame.id ?? '');
        const w = this.pendingUploadAcks.get(id);
        if (w) {
          this.pendingUploadAcks.delete(id);
          clearTimeout(w.timer);
          const err = frame.error as { message?: string } | undefined;
          w.resolve({ ok: false, message: err?.message ?? 'Upload failed' });
        }
        return;
      }
      default:
        return;
    }
  }

  private handleConfigSync(frame: WireMsg): void {
    const push: ClientConfigPush = {
      revision: typeof frame.revision === 'number' ? frame.revision : this.cachedConfig.revision + 1,
      settings: mergeSettings((frame.settings ?? {}) as Partial<AppSettings>),
      policy: (frame.policy as PolicyFile | undefined) ?? null,
      restrictions: { ...DEFAULT_APP_RESTRICTIONS, ...((frame.restrictions ?? {}) as Partial<AppRestrictions>) },
      app: { ...DEFAULT_APP_POLICY, ...((frame.app ?? {}) as Partial<AppPolicy>) },
      managed: Array.isArray(frame.managed) ? (frame.managed as string[]) : [],
      ...(typeof frame.managedBy === 'string' ? { managedBy: frame.managedBy } : {}),
      ...(frame.companionPolicy && typeof frame.companionPolicy === 'object'
        ? { companionPolicy: frame.companionPolicy as CompanionPolicy }
        : {}),
      isAdmin: frame.isAdmin === true,
    };
    this.cachedConfig = push;
    try {
      writeJsonAtomic(this.configCacheFile, push);
    } catch {
      /* cache write best effort */
    }
    this.emitStatus();
    for (const fn of [...this.configListeners]) {
      try {
        fn(push);
      } catch (err) {
        this.logger.warn('[server-client] config.sync listener threw', err);
      }
    }
  }

  private handleRpcResponse(frame: WireMsg): void {
    const id = String(frame.id ?? '');
    const pending = this.pendingRpcs.get(id);
    if (!pending) return;
    this.pendingRpcs.delete(id);
    clearTimeout(pending.timer);
    if (frame.ok === true) {
      pending.resolve(frame.value);
    } else {
      const err = frame.error as { code?: string; message?: string; details?: unknown } | undefined;
      const code = (err?.code as RpError['code']) ?? 'INTERNAL';
      pending.reject(new RpError(code, err?.message ?? 'Server RPC failed', err?.details));
    }
  }

  private async handleAbilityCall(frame: WireMsg): Promise<void> {
    const id = String(frame.id ?? '');
    const ability = String(frame.ability ?? '');
    const method = String(frame.method ?? '');
    const args = (frame.args && typeof frame.args === 'object' ? frame.args : {}) as Record<string, unknown>;
    const handler = this.abilityHandlers.get(ability);
    if (!handler) {
      this.send({
        t: 'result',
        id,
        ok: false,
        error: { code: 'CAPABILITY_UNKNOWN', message: `Desktop client does not implement ability "${ability}"` },
      });
      return;
    }
    // The server gives up on a call after 30s; a handler still fetching a big asset says it is busy.
    const busy = setInterval(() => {
      try {
        this.send({ t: 'call.busy', id });
      } catch {
        /* disconnected: the call is lost anyway */
      }
    }, this.callBusyIntervalMs);
    busy.unref?.();
    try {
      const value = await handler(method, args);
      this.send({
        t: 'result',
        id,
        ok: true,
        ...(value !== undefined ? { value } : {}),
      });
    } catch (err) {
      const rp = RpError.from(err, 'CAPABILITY_FAILED');
      this.send({
        t: 'result',
        id,
        ok: false,
        error: {
          code: rp.code,
          message: rp.message,
          ...(rp.details !== undefined ? { details: rp.details } : {}),
        },
      });
    } finally {
      clearInterval(busy);
    }
  }

  private handleBlobChunk(frame: WireMsg): void {
    const id = String(frame.id ?? '');
    const pending = this.pendingBlobs.get(id);
    if (!pending) return;
    if (frame.error) {
      this.pendingBlobs.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(undefined);
      return;
    }
    if (typeof frame.mime === 'string' && !pending.mime) pending.mime = frame.mime;
    if (pending.sink) {
      const sink = pending.sink;
      try {
        if (typeof frame.offset === 'number' && frame.offset !== sink.written) {
          throw new Error(`expected offset ${sink.written}, got ${frame.offset}`);
        }
        if (typeof frame.data === 'string' && frame.data.length > 0) {
          const bytes = Buffer.from(frame.data, 'base64');
          fs.writeSync(sink.fd, bytes);
          sink.written += bytes.byteLength;
        }
      } catch (err) {
        this.pendingBlobs.delete(id);
        clearTimeout(pending.timer);
        pending.reject(RpError.from(err, 'CAPABILITY_FAILED'));
        return;
      }
      if (frame.last === true) {
        this.pendingBlobs.delete(id);
        clearTimeout(pending.timer);
        if (typeof frame.total === 'number' && frame.total !== sink.written) {
          pending.reject(new RpError('CAPABILITY_FAILED', `blob ${id}: got ${sink.written} of ${frame.total} bytes`));
        } else {
          pending.resolve({ data: new Uint8Array(0), ...(pending.mime ? { mime: pending.mime } : {}) });
        }
      } else {
        sink.touch();
      }
      return;
    }
    if (typeof frame.data === 'string' && frame.data.length > 0) pending.chunks.push(Buffer.from(frame.data, 'base64'));
    if (frame.last === true) {
      this.pendingBlobs.delete(id);
      clearTimeout(pending.timer);
      const joined = Buffer.concat(pending.chunks);
      pending.resolve({
        data: new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength),
        ...(pending.mime ? { mime: pending.mime } : {}),
      });
    }
  }

  private send(body: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new RpError('CAPABILITY_FAILED', 'Not connected to rpchat server');
    }
    this.ws.send(JSON.stringify({ seq: this.seq++, ...body }));
  }

  private onSocketClosed(ws: WebSocket, code: number, reason: string): void {
    if (this.ws !== ws) return;
    this.ws = undefined;
    this.clearSilenceWatch();
    if (!this.manualDisconnect) {
      const via = this.tailnetTunnel ? `; ${this.pathForLog()}` : '';
      this.logger.warn(`[server-client] connection to the server closed (code ${code}${reason ? `: ${reason}` : ''})${via}`);
      // Get a fresh path report into the log while the reconnect runs.
      this.tailnetTunnel?.command?.('status');
    }
    for (const [id, p] of this.pendingRpcs) {
      clearTimeout(p.timer);
      p.reject(new RpError('CAPABILITY_FAILED', 'Disconnected from rpchat server'));
      this.pendingRpcs.delete(id);
    }
    for (const [id, p] of this.pendingBlobs) {
      clearTimeout(p.timer);
      p.resolve(undefined);
      this.pendingBlobs.delete(id);
    }
    for (const [id, p] of this.pendingUploadAcks) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, message: 'Disconnected from rpchat server' });
      this.pendingUploadAcks.delete(id);
    }

    if (code === CLOSE_CODES.revoked) {
      this.manualDisconnect = true;
      this.revoked = true;
      this.lastError = 'Client revoked by server';
    } else if (reason && !this.manualDisconnect) {
      this.lastError = reason;
    }

    if (this.state !== 'unpaired') {
      this.setState(this.manualDisconnect ? 'disconnected' : 'error');
    }

    if (this.autoReconnect && !this.manualDisconnect && !this.stopped && this.connConfig) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped || this.manualDisconnect || !this.connConfig) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(RECONNECT_MAX_MS, Math.round(this.reconnectDelayMs * 1.6));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.stopped || this.manualDisconnect || !this.connConfig) return;
      void this.connect().catch(() => {
        /* reconnect timer re-scheduled inside connect() */
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private closeSocket(opts: { keepTunnel?: boolean } = {}): void {
    const ws = this.ws;
    this.ws = undefined;
    this.clearSilenceWatch();
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.on('error', () => undefined);
        ws.close();
      } catch {
        /* ignore */
      }
    }
    if (!opts.keepTunnel) void this.closeTailnetTunnel();
  }

  /** Stop listening to `ws` and drop it now, without touching the tunnel or the current socket. */
  private discardSocket(ws: WebSocket): void {
    try {
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      ws.terminate();
    } catch {
      /* ignore */
    }
  }

  /**
   * Keep the socket provably alive: ping the server whenever it has been quiet for a quarter of the
   * silence timeout (its `pong` counts as hearing from it), and drop the socket once it has heard
   * nothing for the whole timeout; the close path then reconnects.
   */
  private watchSilence(ws: WebSocket): void {
    this.clearSilenceWatch();
    const every = Math.min(5_000, Math.max(50, Math.round(this.silenceTimeoutMs / 4)));
    const check = (): void => {
      if (this.ws !== ws) return;
      const now = Date.now();
      if (now - this.lastFrameAt > this.silenceTimeoutMs) {
        this.logger.warn(
          `[server-client] nothing from the server for ${Math.round(this.silenceTimeoutMs / 1000)}s; reconnecting (${this.pathForLog()})`,
        );
        this.discardSocket(ws);
        this.onSocketClosed(ws, CLOSE_CODES.normal, 'The server stopped responding');
        return;
      }
      if (now - this.lastFrameAt >= every && now - this.lastPingAt >= every) {
        try {
          this.send({ t: 'ping', time: now });
          this.lastPingAt = now;
        } catch {
          /* closing: the close path takes over */
        }
      }
      this.silenceTimer = setTimeout(check, every);
    };
    this.silenceTimer = setTimeout(check, every);
  }

  private clearSilenceWatch(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = undefined;
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = undefined;
    }
  }

  private persistConnection(): void {
    const data: PersistedConnectionFile = {
      version: 2,
      ...(this.connConfig ? { config: this.connConfig } : {}),
    };
    writeJsonAtomic(this.connFile, data);
  }

  private setState(next: ServerConnectionState): void {
    this.state = next;
    this.emitStatus();
  }

  private emitStatus(): void {
    const snap = this.status();
    for (const fn of [...this.statusListeners]) {
      try {
        fn(snap);
      } catch {
        /* ignore */
      }
    }
  }
}
