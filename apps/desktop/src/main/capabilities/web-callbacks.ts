/**
 * `sdk.web.callbackUrl`: public URLs that reach one character. rpchat has no hosted relay, so the
 * URL comes from a tunnel on the user's machine:
 *
 * - A separate HTTP server on 127.0.0.1 (`settings.web.callbackPort`) that serves only
 *   `/cb/<token>[/<path>]`. It is not the loopback server (loopback.ts), whose asset and bridge
 *   routes must never be reachable from the internet. When the companion's Cloudflare tunnel is
 *   running, `CompanionGateway` forwards `/cb/<token>` requests straight into this handler.
 * - The public base URL, in order: the user's own tunnel (`settings.web.callbackBaseUrl`), the
 *   app's Cloudflare tunnel from Settings → Companion (named tunnel or companion quick tunnel), or
 *   a standalone Cloudflare quick tunnel started on demand when `cloudflared` is installed.
 *
 * Each token is 192 random bits, tied to (characterRef, id), persisted in userData and revocable. A
 * request to it becomes a `web-callback` host event scoped to that character.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import type { ActionContext, HostEvent, Json, WebCallbackInfo, WebCallbackMethod, WebCallbackStatus } from '@rp/shared';
import { RpError, WEB_CALLBACK_ID_PATTERN, WEB_CALLBACK_MAX_BODY_BYTES, WEB_CALLBACK_METHODS, WEB_CALLBACK_RATE_PER_MINUTE, WEB_CALLBACKS_PER_CHARACTER } from '@rp/shared';
import type { Logger } from '@rp/core';

/** Tokens are base64url of this many random bytes (192 bits). */
export const CALLBACK_TOKEN_BYTES = 24;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
/** Reply bodies a pack may set for its callback. */
export const CALLBACK_REPLY_MAX_CHARS = 4096;
const REPLY_TYPES = ['text/plain', 'application/json'] as const;
type ReplyType = (typeof REPLY_TYPES)[number];
const DEFAULT_REPLY = 'ok\n';
const QUICK_TUNNEL_TIMEOUT_MS = 30_000;
/** After the URL shows up, wait this long at most for cloudflared to register a connection. */
const QUICK_TUNNEL_REGISTER_MS = 15_000;
/** How often call counters are written out (they change with every request). */
const TOUCH_FLUSH_MS = 5_000;

export function newCallbackToken(): string {
  return randomBytes(CALLBACK_TOKEN_BYTES).toString('base64url');
}

/** Pure: the quick tunnel URL in a chunk of `cloudflared tunnel --url` output, if it is there. */
export function parseQuickTunnelUrl(text: string): string | undefined {
  for (const m of text.matchAll(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com\b/gi)) {
    if (m[1]!.toLowerCase() !== 'api') return m[0].toLowerCase();
  }
  return undefined;
}

/** Pure: a user-configured base URL, normalised (no trailing slash), or an error message. */
export function normaliseBaseUrl(raw: string): { url: string } | { error: string } {
  const text = raw.trim();
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { error: `The callback base URL "${text}" is not a valid URL` };
  }
  if (u.protocol !== 'https:') return { error: 'The callback base URL must start with https://' };
  if (u.search || u.hash) return { error: 'The callback base URL must not have a ?query or #fragment' };
  return { url: `${u.origin}${u.pathname.replace(/\/+$/, '')}` };
}

/** Fixed-window-free limiter: at most `limit` hits per key in any `windowMs`. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Count a hit; false when the key is over its limit (the hit is not counted then). */
  take(key: string): boolean {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((at) => t - at < this.windowMs);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.set(key, list);
    return true;
  }

  /** Seconds until the key may hit again (for Retry-After). */
  retryAfterSeconds(key: string): number {
    const list = this.hits.get(key) ?? [];
    if (list.length < this.limit) return 0;
    return Math.max(1, Math.ceil((list[0]! + this.windowMs - this.now()) / 1000));
  }

  forget(key: string): void {
    this.hits.delete(key);
  }
}

export interface CallbackReply {
  body: string;
  contentType: ReplyType;
}

interface StoredCallback {
  token: string;
  createdAt: string;
  reply?: CallbackReply;
  lastCalledAt?: string;
  calls: number;
}

interface StoredOwner {
  /** The user agreed to public URLs for this character. */
  approved?: boolean;
  callbacks: Record<string, StoredCallback>;
}

interface StoreFile {
  version: 1;
  owners: Record<string, StoredOwner>;
}

export interface CallbackStoreOptions {
  file: string;
  logger?: Pick<Logger, 'warn'>;
  now?: () => Date;
}

/** The persisted tokens (`userData/web-callbacks.json`, 0600). Reads are cached; writes are serialised. */
export class CallbackStore {
  private cache: StoreFile | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private touchTimer: NodeJS.Timeout | undefined;

  constructor(private readonly o: CallbackStoreOptions) {}

  private now(): Date {
    return (this.o.now ?? (() => new Date()))();
  }

  async lookup(token: string): Promise<{ owner: string; id: string; reply?: CallbackReply } | undefined> {
    const file = await this.load();
    for (const [owner, entry] of Object.entries(file.owners)) {
      for (const [id, cb] of Object.entries(entry.callbacks)) {
        if (cb.token === token) return { owner, id, ...(cb.reply ? { reply: cb.reply } : {}) };
      }
    }
    return undefined;
  }

  async get(owner: string, id: string): Promise<StoredCallback | undefined> {
    return (await this.load()).owners[owner]?.callbacks[id];
  }

  async approved(owner: string): Promise<boolean> {
    return (await this.load()).owners[owner]?.approved === true;
  }

  setApproved(owner: string, approved: boolean): Promise<boolean> {
    return this.mutate((file) => {
      const entry = file.owners[owner];
      if (approved) {
        if (entry?.approved) return false;
        (file.owners[owner] ??= { callbacks: {} }).approved = true;
        return true;
      }
      if (!entry?.approved) return false;
      delete entry.approved;
      if (Object.keys(entry.callbacks).length === 0) delete file.owners[owner];
      return true;
    });
  }

  /** The callback's token: the existing one unless `rotate`, else a new one. Throws past the cap. */
  put(owner: string, id: string, opts: { rotate?: boolean; reply?: CallbackReply | null }): Promise<StoredCallback> {
    return this.mutate((file) => {
      const entry = (file.owners[owner] ??= { callbacks: {} });
      const existing = entry.callbacks[id];
      if (!existing && Object.keys(entry.callbacks).length >= WEB_CALLBACKS_PER_CHARACTER) {
        throw new RpError('INVALID_ARGUMENT', `This character already holds ${WEB_CALLBACKS_PER_CHARACTER} callback URLs; revoke one first with sdk.web.revokeCallback(id)`, { limit: WEB_CALLBACKS_PER_CHARACTER });
      }
      const next: StoredCallback = existing && !opts.rotate ? { ...existing } : { token: newCallbackToken(), createdAt: this.now().toISOString(), calls: 0 };
      if (opts.reply === null) delete next.reply;
      else if (opts.reply) next.reply = opts.reply;
      entry.callbacks[id] = next;
      return next;
    });
  }

  delete(owner: string, id: string): Promise<boolean> {
    return this.mutate((file) => {
      const entry = file.owners[owner];
      if (!entry || !entry.callbacks[id]) return false;
      delete entry.callbacks[id];
      if (Object.keys(entry.callbacks).length === 0 && !entry.approved) delete file.owners[owner];
      return true;
    });
  }

  /** Everything one character holds, approval included (a reset). Returns how many callbacks went. */
  async clearOwner(owner: string): Promise<number> {
    const removed = await this.mutate((file) => {
      const entry = file.owners[owner];
      if (!entry) return false;
      delete file.owners[owner];
      return { count: Object.keys(entry.callbacks).length };
    });
    return removed ? removed.count : 0;
  }

  /** Everything every character of a pack holds (an uninstall). */
  async clearPack(packId: string): Promise<number> {
    const removed = await this.mutate((file) => {
      const owners = Object.keys(file.owners).filter((o) => o.startsWith(`${packId}/`));
      if (owners.length === 0) return false;
      let count = 0;
      for (const owner of owners) {
        count += Object.keys(file.owners[owner]!.callbacks).length;
        delete file.owners[owner];
      }
      return { count };
    });
    return removed ? removed.count : 0;
  }

  async all(): Promise<Array<{ owner: string; id: string; callback: StoredCallback }>> {
    const out: Array<{ owner: string; id: string; callback: StoredCallback }> = [];
    for (const [owner, entry] of Object.entries((await this.load()).owners)) {
      for (const [id, callback] of Object.entries(entry.callbacks)) out.push({ owner, id, callback });
    }
    return out.sort((a, b) => a.owner.localeCompare(b.owner) || a.id.localeCompare(b.id));
  }

  /** Count a request. Kept in memory and written out a few seconds later. */
  async touch(owner: string, id: string): Promise<void> {
    const cb = (await this.load()).owners[owner]?.callbacks[id];
    if (!cb) return;
    cb.calls += 1;
    cb.lastCalledAt = this.now().toISOString();
    if (!this.touchTimer) {
      this.touchTimer = setTimeout(() => {
        this.touchTimer = undefined;
        void this.flush();
      }, TOUCH_FLUSH_MS);
      this.touchTimer.unref?.();
    }
  }

  /** Write pending counters now. */
  async flush(): Promise<void> {
    if (this.touchTimer) clearTimeout(this.touchTimer);
    this.touchTimer = undefined;
    if (this.cache) await this.mutate(() => true).catch((err) => this.o.logger?.warn('[web-callbacks] writing the store failed', err));
  }

  private async load(): Promise<StoreFile> {
    if (this.cache) return this.cache;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(this.o.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.o.logger?.warn('[web-callbacks] the callback store could not be read; starting empty', err);
    }
    const owners: Record<string, StoredOwner> = {};
    const raw = parsed && typeof parsed === 'object' ? (parsed as Partial<StoreFile>).owners : undefined;
    if (raw && typeof raw === 'object') {
      for (const [owner, entry] of Object.entries(raw)) {
        if (!entry || typeof entry !== 'object') continue;
        const callbacks: Record<string, StoredCallback> = {};
        for (const [id, cb] of Object.entries(entry.callbacks ?? {})) {
          if (cb && typeof cb.token === 'string' && TOKEN_RE.test(cb.token)) callbacks[id] = { ...cb, calls: typeof cb.calls === 'number' ? cb.calls : 0 };
        }
        owners[owner] = { ...(entry.approved === true ? { approved: true } : {}), callbacks };
      }
    }
    this.cache = { version: 1, owners };
    return this.cache;
  }

  /** Apply `change` and write the file out when it says something changed. */
  private mutate<T>(change: (file: StoreFile) => T): Promise<T> {
    const run = this.chain.then(async () => {
      const file = await this.load();
      const result = change(file);
      if (result !== false && result !== 0) await this.write(file);
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async write(file: StoreFile): Promise<void> {
    await fs.mkdir(path.dirname(this.o.file), { recursive: true });
    const tmp = `${this.o.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(file), { mode: 0o600 });
    await fs.rename(tmp, this.o.file);
  }
}

/** What a request to `/cb/<token>` turned into. */
export interface CallbackRequest {
  owner: string;
  id: string;
  method: WebCallbackMethod;
  /** What followed the token (`/cb/<token>/a/b` → `/a/b`), `/` when nothing did. */
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
}

export interface CallbackServerOptions {
  lookup(token: string): Promise<{ owner: string; id: string; reply?: CallbackReply } | undefined>;
  onRequest(request: CallbackRequest): void;
  maxBodyBytes?: number;
  limiter?: RateLimiter;
  logger?: Pick<Logger, 'warn' | 'info'>;
  /**
   * A WebSocket upgrade (the phone companion's `/companion`, reached through the same tunnel).
   * True when taken; anything else is refused.
   */
  onUpgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean;
}

/** The inbound server: 127.0.0.1 only, `/cb/<token>` only (and `/companion` upgrades for the gateway). */
export class CallbackServer {
  private server: http.Server | undefined;
  readonly limiter: RateLimiter;

  constructor(private readonly o: CallbackServerOptions) {
    this.limiter = o.limiter ?? new RateLimiter(WEB_CALLBACK_RATE_PER_MINUTE, 60_000);
  }

  get port(): number | null {
    const addr = this.server?.address();
    return addr && typeof addr === 'object' ? (addr as AddressInfo).port : null;
  }

  async listen(port: number): Promise<number> {
    if (this.server) {
      if (port === 0 || this.port === port) return this.port!;
      await this.close();
    }
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => {
        this.o.logger?.warn('[web-callbacks] request failed', err);
        if (!res.headersSent) send(res, 500, 'error\n');
      });
    });
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.maxHeadersCount = 100;
    server.on('upgrade', (req, socket, head) => {
      if (!this.o.onUpgrade?.(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    return this.port!;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /**
   * Handle a `/cb/<token>[/<path>]` request arriving on another HTTP server (the companion
   * gateway, when its Cloudflare tunnel carries callbacks too). Returns true when the path is
   * under `/cb/` and this server took the response; false otherwise.
   */
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      return false;
    }
    if (!pathname.startsWith('/cb/')) return false;
    void this.handle(req, res).catch((err: unknown) => {
      this.o.logger?.warn('[web-callbacks] request failed', err);
      if (!res.headersSent) send(res, 500, 'error\n');
    });
    return true;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const m = /^\/cb\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const token = m?.[1];
    const target = token && TOKEN_RE.test(token) ? await this.o.lookup(token) : undefined;
    if (!token || !target) return send(res, 404, 'not found\n');
    const method = (req.method ?? 'GET').toUpperCase();
    if (!(WEB_CALLBACK_METHODS as readonly string[]).includes(method)) {
      res.setHeader('allow', WEB_CALLBACK_METHODS.join(', '));
      return send(res, 405, 'method not allowed\n');
    }
    if (!this.limiter.take(token)) {
      res.setHeader('retry-after', String(this.limiter.retryAfterSeconds(token)));
      return send(res, 429, 'too many requests\n');
    }
    const max = this.o.maxBodyBytes ?? WEB_CALLBACK_MAX_BODY_BYTES;
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      res.setHeader('connection', 'close');
      send(res, 413, 'payload too large\n');
      req.destroy();
      return;
    }
    const body = await readBody(req, max);
    if (body === null) {
      res.setHeader('connection', 'close');
      send(res, 413, 'payload too large\n');
      req.destroy();
      return;
    }
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams) if (!(k in query)) query[k] = v;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
    }
    this.o.onRequest({ owner: target.owner, id: target.id, method: method as WebCallbackMethod, path: m[2] ?? '/', query, headers, body });
    if (target.reply) {
      res.setHeader('content-type', `${target.reply.contentType}; charset=utf-8`);
      res.writeHead(200);
      res.end(target.reply.body);
      return;
    }
    send(res, 200, DEFAULT_REPLY);
  }
}

function send(res: http.ServerResponse, status: number, text: string): void {
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.writeHead(status);
  res.end(text);
}

/** The body as UTF-8, or null once it passes `max` bytes. */
function readBody(req: http.IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on('data', (chunk: Buffer) => {
      if (over) return;
      total += chunk.byteLength;
      if (total > max) {
        over = true;
        chunks.length = 0;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!over) reject(err);
    });
  });
}

/** The bits of a child process the tunnel uses (injectable for tests). */
export interface TunnelProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface QuickTunnelOptions {
  /** The cloudflared binary, or a function giving it at each start (the app's own copy first). */
  command?: string | (() => string | undefined);
  /** Log prefix, `[web-callbacks]` by default. */
  label?: string;
  /** A tunnel that was up stopped on its own (its URL is gone). */
  onExit?(): void;
  spawn?: (command: string, args: string[]) => TunnelProcess;
  timeoutMs?: number;
  registerMs?: number;
  logger?: Pick<Logger, 'warn' | 'info'>;
}

/** Pure: the arguments of a quick tunnel to a local port. */
export function quickTunnelArgs(port: number): string[] {
  return ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`];
}

/**
 * `cloudflared tunnel --url http://127.0.0.1:<port>`: a Cloudflare quick tunnel. No account, but the
 * trycloudflare.com URL changes every time it starts.
 */
export class QuickTunnel {
  private child: TunnelProcess | undefined;
  private starting: Promise<string> | undefined;
  private port: number | undefined;
  private current: string | undefined;

  constructor(private readonly o: QuickTunnelOptions = {}) {}

  get url(): string | undefined {
    return this.current;
  }

  start(port: number): Promise<string> {
    if (this.starting && this.port === port) return this.starting;
    if (this.child) this.stop();
    this.port = port;
    const run = this.spawnTunnel(port);
    this.starting = run;
    run.catch(() => {
      if (this.starting === run) this.starting = undefined;
    });
    return run;
  }

  stop(): void {
    const child = this.child;
    this.child = undefined;
    this.starting = undefined;
    this.current = undefined;
    child?.kill('SIGTERM');
  }

  private spawnTunnel(port: number): Promise<string> {
    const spawn = this.o.spawn ?? ((cmd: string, args: string[]) => nodeSpawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }) as unknown as TunnelProcess);
    const command = (typeof this.o.command === 'function' ? this.o.command() : this.o.command) ?? 'cloudflared';
    const child = spawn(command, quickTunnelArgs(port));
    this.child = child;
    return new Promise<string>((resolve, reject) => {
      let output = '';
      let found: string | undefined;
      let settled = false;
      const finish = (err: Error | null, url?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (registerTimer) clearTimeout(registerTimer);
        if (err) {
          if (this.child === child) this.stop();
          reject(err);
        } else {
          this.current = url;
          this.o.logger?.info(`${this.o.label ?? '[web-callbacks]'} quick tunnel up at ${url}`);
          resolve(url!);
        }
      };
      let registerTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        // finish() stops (kills) the child.
        finish(new RpError('CAPABILITY_FAILED', `cloudflared did not print a tunnel URL within ${Math.round((this.o.timeoutMs ?? QUICK_TUNNEL_TIMEOUT_MS) / 1000)} s`));
      }, this.o.timeoutMs ?? QUICK_TUNNEL_TIMEOUT_MS);
      const onData = (chunk: Buffer | string): void => {
        output = (output + chunk.toString()).slice(-8192);
        if (!found) {
          found = parseQuickTunnelUrl(output);
          if (found) registerTimer = setTimeout(() => finish(null, found), this.o.registerMs ?? QUICK_TUNNEL_REGISTER_MS);
        }
        if (found && /Registered tunnel connection/i.test(output)) finish(null, found);
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => finish(new RpError('CAPABILITY_FAILED', `cloudflared could not be started: ${err.message}`)));
      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = undefined;
          this.starting = undefined;
          this.current = undefined;
          if (settled) {
            this.o.logger?.warn(`${this.o.label ?? '[web-callbacks]'} the quick tunnel stopped (${signal ?? `exit ${code}`}); it gets a new URL when it starts again`);
            this.o.onExit?.();
          }
        }
        const tail = output.trim().split('\n').slice(-3).join(' | ');
        finish(new RpError('CAPABILITY_FAILED', `cloudflared exited (${signal ?? `code ${code}`}) before the tunnel was up${tail ? `: ${tail}` : ''}`));
      });
    });
  }
}

/**
 * How the app's Cloudflare tunnel (Settings → Companion) can carry `/cb/<token>` right now:
 * - `companion`: the companion gateway is running behind the tunnel and forwards `/cb/*` here.
 * - `callback-port`: the companion does not own the named tunnel, so it can forward straight to
 *   `CallbackServer`'s port.
 */
export interface SharedTunnelState {
  mode: 'companion' | 'callback-port';
  kind: 'named' | 'quick';
  /** The public https base URL (no trailing slash), or null while a companion quick tunnel is starting. */
  url: string | null;
  error?: string;
}

/** What `WebCallbacks` needs from `CompanionTunnel` to share the app's Cloudflare tunnel. */
export interface SharedTunnel {
  callbackTunnel(): Promise<SharedTunnelState | null>;
  acquireForCallbacks(port: number | null, opts?: { wait?: boolean }): Promise<{ url: string; kind: 'named' | 'quick' } | null>;
  releaseForCallbacks(): Promise<void>;
}

export interface WebCallbacksDeps {
  store: CallbackStore;
  settings(): Promise<{ callbackBaseUrl: string; callbackPort: number }>;
  /** `engine.hostEvents.emit`. */
  emit(event: HostEvent): void;
  /** Ask the user once per character before a first public URL. */
  confirm(owner: string, context: ActionContext): Promise<boolean>;
  cloudflaredAvailable(): boolean;
  /** The app's Cloudflare tunnel (Settings → Companion), shared with callbacks when configured/running. */
  sharedTunnel?: SharedTunnel;
  tunnel?: Pick<QuickTunnel, 'start' | 'stop' | 'url'>;
  /** The cloudflared binary at each start (the app's own copy first); `cloudflared` on PATH without it. */
  cloudflaredCommand?: () => string | undefined;
  limiter?: RateLimiter;
  logger?: Pick<Logger, 'warn' | 'info'>;
  now?: () => Date;
}

const NO_TUNNEL_MESSAGE =
  'No public URL is available. Either set a callback base URL under Settings → Integrations → Web access (your own Tailscale Funnel, ngrok or Cloudflare tunnel forwarding to the callback port shown there), set up a Cloudflare tunnel under Settings → Companion, or install cloudflared so the app can start a Cloudflare quick tunnel.';

function idArg(v: unknown): string {
  if (typeof v !== 'string' || !WEB_CALLBACK_ID_PATTERN.test(v)) throw new RpError('INVALID_ARGUMENT', 'id must match [a-zA-Z0-9_.-]{1,64}');
  return v;
}

/** Pure: validate `callbackUrl` options. `reply: null` clears a reply set before. */
export function parseCallbackOptions(raw: unknown): { rotate: boolean; reply?: CallbackReply | null } {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: { rotate: boolean; reply?: CallbackReply | null } = { rotate: o['rotate'] === true };
  const reply = o['reply'];
  if (reply === null) out.reply = null;
  else if (reply !== undefined) {
    const r = typeof reply === 'string' ? { body: reply } : reply && typeof reply === 'object' && !Array.isArray(reply) ? (reply as Record<string, unknown>) : undefined;
    if (!r || typeof r['body'] !== 'string') throw new RpError('INVALID_ARGUMENT', 'reply must be a string or { body, contentType? }');
    if (r['body'].length > CALLBACK_REPLY_MAX_CHARS) throw new RpError('INVALID_ARGUMENT', `reply body must be at most ${CALLBACK_REPLY_MAX_CHARS} characters`);
    const type = r['contentType'] ?? 'text/plain';
    if (!(REPLY_TYPES as readonly unknown[]).includes(type)) throw new RpError('INVALID_ARGUMENT', `reply contentType must be one of ${REPLY_TYPES.join(', ')}`);
    out.reply = { body: r['body'], contentType: type as ReplyType };
  }
  return out;
}

/** Ties the store, the server and the tunnel together for the web handler and Settings. */
export class WebCallbacks {
  private readonly server: CallbackServer;
  private readonly tunnel: Pick<QuickTunnel, 'start' | 'stop' | 'url'>;
  private lastError: string | undefined;
  private upgrade: CallbackServerOptions['onUpgrade'];
  /** The companion gateway uses this server's tunnel: keep listening with no callbacks stored. */
  private held = false;

  constructor(private readonly deps: WebCallbacksDeps) {
    this.tunnel = deps.tunnel ?? new QuickTunnel({ ...(deps.logger ? { logger: deps.logger } : {}), ...(deps.cloudflaredCommand ? { command: deps.cloudflaredCommand } : {}) });
    this.server = new CallbackServer({
      lookup: (token) => deps.store.lookup(token),
      onRequest: (r) => this.deliver(r),
      ...(deps.limiter ? { limiter: deps.limiter } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
      onUpgrade: (req, socket, head) => this.upgrade?.(req, socket, head) ?? false,
    });
  }

  /** Who takes WebSocket upgrades on this server (the companion gateway's `/companion`). */
  setUpgradeHandler(handler: CallbackServerOptions['onUpgrade']): void {
    this.upgrade = handler;
  }

  /**
   * Handle a `/cb/<token>[/<path>]` request arriving on the companion gateway's HTTP server (when
   * the companion's Cloudflare tunnel carries callbacks too).
   */
  handleRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    return this.server.handleRequest(req, res);
  }

  /**
   * Keep the server listening for the companion gateway (its endpoint is `<base>/companion`
   * through this tunnel), or let it stop again once no callback needs it.
   */
  async holdOpen(on: boolean): Promise<void> {
    this.held = on;
    if (on) await this.ensureServer().catch((err: unknown) => this.deps.logger?.warn('[web-callbacks] the callback server could not start for the companion', err));
    else await this.stopWhenIdle();
  }

  get port(): number | null {
    return this.server.port;
  }

  /** At app start: restore listening / shared tunnel when callbacks are stored, so stable URLs keep working. */
  async restore(): Promise<void> {
    await this.refresh();
  }

  /** Reconcile the local server and tunnels with current settings, stored callbacks and the companion tunnel. */
  async refresh(): Promise<void> {
    const { callbackBaseUrl } = await this.deps.settings();
    const hasCallbacks = (await this.deps.store.all()).length > 0;

    if (callbackBaseUrl.trim()) {
      this.tunnel.stop();
      await this.deps.sharedTunnel?.releaseForCallbacks();
      if (hasCallbacks || this.held) {
        await this.ensureServer().catch((err: unknown) => this.deps.logger?.warn('[web-callbacks] the callback server could not start', err));
      } else {
        await this.server.close();
      }
      return;
    }

    const shared = (await this.deps.sharedTunnel?.callbackTunnel()) ?? null;
    if (shared?.mode === 'companion') {
      this.tunnel.stop();
      await this.deps.sharedTunnel?.releaseForCallbacks();
      this.lastError = undefined;
      if (!this.held) await this.server.close();
      return;
    }

    if (shared?.mode === 'callback-port') {
      this.tunnel.stop();
      if (hasCallbacks) {
        try {
          const port = await this.ensureServer();
          await this.deps.sharedTunnel?.acquireForCallbacks(port, { wait: false });
        } catch (err) {
          this.deps.logger?.warn('[web-callbacks] the callback server could not start', err);
        }
      } else {
        await this.deps.sharedTunnel?.releaseForCallbacks();
        if (!this.held) await this.server.close();
      }
      return;
    }

    await this.deps.sharedTunnel?.releaseForCallbacks();
    if (hasCallbacks || this.held) {
      await this.ensureServer().catch((err: unknown) => this.deps.logger?.warn('[web-callbacks] the callback server could not start', err));
    } else {
      this.tunnel.stop();
      await this.server.close();
    }
  }

  async invoke(method: string, args: Json[], owner: string, context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'callbackUrl':
        return this.callbackUrl(owner, idArg(args[0]), parseCallbackOptions(args[1]), context);
      case 'revokeCallback':
        return this.revoke(owner, idArg(args[0]));
      case 'listCallbacks':
        return (await this.list(owner)) as unknown as Json;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.web.${method}`);
    }
  }

  async callbackUrl(owner: string, id: string, opts: { rotate: boolean; reply?: CallbackReply | null }, context: ActionContext): Promise<string> {
    const { callbackBaseUrl } = await this.deps.settings();
    const shared = callbackBaseUrl.trim() ? null : ((await this.deps.sharedTunnel?.callbackTunnel()) ?? null);
    if (!callbackBaseUrl.trim() && !shared && !this.deps.cloudflaredAvailable()) throw new RpError('CAPABILITY_FAILED', NO_TUNNEL_MESSAGE);
    if (!(await this.deps.store.approved(owner))) {
      if (!(await this.deps.confirm(owner, context))) throw new RpError('PERMISSION_DENIED', 'The user did not allow a public callback URL for this character');
      await this.deps.store.setApproved(owner, true);
    }
    const base = await this.acquirePublicBase();
    if (!base) throw new RpError('CAPABILITY_FAILED', NO_TUNNEL_MESSAGE);
    const stored = await this.deps.store.put(owner, id, opts);
    if (opts.rotate) this.server.limiter.forget(stored.token);
    return `${base}/cb/${stored.token}`;
  }

  async revoke(owner: string, id: string): Promise<boolean> {
    const cb = await this.deps.store.get(owner, id);
    if (cb) this.server.limiter.forget(cb.token);
    const removed = await this.deps.store.delete(owner, id);
    await this.stopWhenIdle();
    return removed;
  }

  /** Settings → Revoke: the user took it back, so the next URL asks them again. */
  async revokeByUser(owner: string, id: string): Promise<boolean> {
    const removed = await this.revoke(owner, id);
    await this.deps.store.setApproved(owner, false);
    return removed;
  }

  async list(owner: string): Promise<Array<Omit<WebCallbackInfo, 'characterRef'>>> {
    const { base } = await this.currentBase();
    return (await this.deps.store.all())
      .filter((e) => e.owner === owner)
      .map((e) => ({
        id: e.id,
        url: base ? `${base}/cb/${e.callback.token}` : null,
        createdAt: e.callback.createdAt,
        ...(e.callback.lastCalledAt ? { lastCalledAt: e.callback.lastCalledAt } : {}),
        calls: e.callback.calls,
      }));
  }

  async status(): Promise<WebCallbackStatus> {
    const settings = await this.deps.settings();
    const { base, source, error } = await this.currentBase();
    const callbacks = (await this.deps.store.all()).map((e) => ({
      characterRef: e.owner,
      id: e.id,
      url: base ? `${base}/cb/${e.callback.token}` : null,
      createdAt: e.callback.createdAt,
      ...(e.callback.lastCalledAt ? { lastCalledAt: e.callback.lastCalledAt } : {}),
      calls: e.callback.calls,
    }));
    const err = this.lastError ?? error;
    return {
      port: this.server.port,
      configuredPort: settings.callbackPort,
      source,
      baseUrl: base,
      cloudflaredAvailable: this.deps.cloudflaredAvailable(),
      ...(err ? { error: err } : {}),
      callbacks,
    };
  }

  /** A reset or an uninstall: drop the character's (or pack's) callbacks. */
  async clearOwner(owner: string): Promise<number> {
    const n = await this.deps.store.clearOwner(owner);
    await this.stopWhenIdle();
    return n;
  }

  async clearPack(packId: string): Promise<number> {
    const n = await this.deps.store.clearPack(packId);
    await this.stopWhenIdle();
    return n;
  }

  async dispose(): Promise<void> {
    this.tunnel.stop();
    await this.deps.sharedTunnel?.releaseForCallbacks();
    await this.server.close();
    await this.deps.store.flush();
  }

  private deliver(r: CallbackRequest): void {
    void this.deps.store.touch(r.owner, r.id);
    this.deps.emit({
      name: 'web-callback',
      data: { characterRef: r.owner, id: r.id, method: r.method, path: r.path, query: r.query, headers: r.headers, body: r.body },
      at: (this.deps.now ?? (() => new Date()))().toISOString(),
    });
  }

  private async ensureServer(): Promise<number> {
    const { callbackPort } = await this.deps.settings();
    const wanted = Number.isInteger(callbackPort) && callbackPort >= 0 && callbackPort <= 65535 ? callbackPort : 0;
    const before = this.server.port;
    try {
      const port = await this.server.listen(wanted);
      // A quick tunnel forwards to the old port; the next URL starts a new one.
      if (before !== null && before !== port) this.tunnel.stop();
      this.lastError = undefined;
      return port;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      this.lastError = code === 'EADDRINUSE' ? `Port ${wanted} is in use; pick another callback port in Settings` : `The callback server could not start: ${(err as Error).message}`;
      throw new RpError('CAPABILITY_FAILED', this.lastError);
    }
  }

  /** Read the current public base URL without starting a server or tunnel. */
  private async currentBase(): Promise<{ base: string | null; source: WebCallbackStatus['source']; error?: string }> {
    const { callbackBaseUrl } = await this.deps.settings();
    if (callbackBaseUrl.trim()) {
      const parsed = normaliseBaseUrl(callbackBaseUrl);
      if ('error' in parsed) {
        this.lastError = parsed.error;
        return { base: null, source: 'settings' };
      }
      return { base: parsed.url, source: 'settings' };
    }
    const shared = (await this.deps.sharedTunnel?.callbackTunnel()) ?? null;
    if (shared) {
      const source: WebCallbackStatus['source'] = shared.kind === 'named' ? 'cloudflare' : shared.url ? 'cloudflared' : 'none';
      return { base: shared.url, source, ...(shared.error ? { error: shared.error } : {}) };
    }
    if (this.tunnel.url) return { base: this.tunnel.url, source: 'cloudflared' };
    return { base: null, source: 'none' };
  }

  /** Make sure a server and public base URL are up for `callbackUrl()`. */
  private async acquirePublicBase(): Promise<string | null> {
    const { callbackBaseUrl } = await this.deps.settings();
    if (callbackBaseUrl.trim()) {
      const parsed = normaliseBaseUrl(callbackBaseUrl);
      if ('error' in parsed) throw new RpError('CAPABILITY_FAILED', `${parsed.error} (Settings → Integrations → Web access)`);
      this.tunnel.stop();
      await this.deps.sharedTunnel?.releaseForCallbacks();
      await this.ensureServer();
      return parsed.url;
    }
    const shared = (await this.deps.sharedTunnel?.callbackTunnel()) ?? null;
    if (shared) {
      this.tunnel.stop();
      try {
        if (shared.mode === 'companion') {
          const got = await this.deps.sharedTunnel!.acquireForCallbacks(null, { wait: true });
          if (got) {
            this.lastError = undefined;
            return got.url;
          }
        } else {
          const port = await this.ensureServer();
          const got = await this.deps.sharedTunnel!.acquireForCallbacks(port, { wait: true });
          if (got) {
            this.lastError = undefined;
            return got.url;
          }
        }
      } catch (err) {
        this.lastError = (err as Error).message;
        throw err instanceof RpError ? err : new RpError('CAPABILITY_FAILED', this.lastError);
      }
    }
    const port = await this.ensureServer();
    if (this.tunnel.url) return this.tunnel.url;
    if (!this.deps.cloudflaredAvailable()) return null;
    try {
      return await this.tunnel.start(port);
    } catch (err) {
      this.lastError = (err as Error).message;
      throw err instanceof RpError ? err : new RpError('CAPABILITY_FAILED', this.lastError);
    }
  }

  /** No callbacks left: stop listening and stop the tunnel. */
  private async stopWhenIdle(): Promise<void> {
    if (this.held || (await this.deps.store.all()).length > 0) return;
    this.tunnel.stop();
    await this.deps.sharedTunnel?.releaseForCallbacks();
    await this.server.close();
  }
}
