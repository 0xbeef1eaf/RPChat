/**
 * cloudflared for the companion (docs/spec/companion.md §2.1): how to tell it is authorised, the
 * command lines of a named tunnel (pasted token, or a logged-in cloudflared the app sets up itself),
 * reading its log, and a supervisor that restarts it with backoff.
 *
 * Everything that decides *what* to run is pure, so it is tested without cloudflared.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import * as path from 'node:path';
import type { TunnelProcess } from '../capabilities/web-callbacks.js';

/** The tunnel the app creates with a logged-in cloudflared. */
export const COMPANION_TUNNEL_NAME = 'rpchat-companion';
/** Secret store owner/name of the pasted tunnel token. */
export const TOKEN_OWNER = 'rpchat:companion';
export const TOKEN_NAME = 'cloudflare-token';
/** cloudflared's restart delays: 1 s, doubling, at most a minute. */
export const RESTART_BASE_MS = 1000;
export const RESTART_MAX_MS = 60_000;

// ---- authorisation -----------------------------------------------------------------------

/** cloudflared's default config directories, in its own search order. */
export function defaultCertDirs(home: string, platform: NodeJS.Platform = process.platform): string[] {
  const dirs = [path.join(home, '.cloudflared'), path.join(home, '.cloudflare-warp'), path.join(home, 'cloudflare-warp')];
  if (platform !== 'win32') dirs.push('/etc/cloudflared', '/usr/local/etc/cloudflared');
  return dirs;
}

export interface CertLookup {
  env: NodeJS.ProcessEnv;
  home: string;
  /** Whether a file exists (injectable for tests). */
  exists(file: string): boolean;
  platform?: NodeJS.Platform;
}

/**
 * The origin certificate `cloudflared tunnel login` wrote, or null: `TUNNEL_ORIGIN_CERT` first,
 * then `cert.pem` in each default directory. Its presence means cloudflared is logged in.
 */
export function findOriginCert(o: CertLookup): string | null {
  const fromEnv = o.env['TUNNEL_ORIGIN_CERT']?.trim();
  if (fromEnv) {
    const file = fromEnv.startsWith('~') ? path.join(o.home, fromEnv.slice(1)) : fromEnv;
    if (o.exists(file)) return file;
  }
  for (const dir of defaultCertDirs(o.home, o.platform)) {
    const file = path.join(dir, 'cert.pem');
    if (o.exists(file)) return file;
  }
  return null;
}

export interface OriginCert {
  zoneId: string;
  accountId: string;
  apiToken: string;
  endpoint?: string;
}

/** Pure: the `ARGO TUNNEL TOKEN` block of a cert.pem (base64 JSON), or null. */
export function parseOriginCert(pem: string): OriginCert | null {
  const m = /-----BEGIN ARGO TUNNEL TOKEN-----([\s\S]*?)-----END ARGO TUNNEL TOKEN-----/.exec(pem);
  if (!m) return null;
  try {
    const json = JSON.parse(Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64').toString('utf8')) as Record<string, unknown>;
    const zoneId = json['zoneID'];
    const accountId = json['accountID'];
    const apiToken = json['apiToken'];
    if (typeof zoneId !== 'string' || typeof accountId !== 'string' || typeof apiToken !== 'string') return null;
    return { zoneId, accountId, apiToken, ...(typeof json['endpoint'] === 'string' ? { endpoint: json['endpoint'] } : {}) };
  } catch {
    return null;
  }
}

/**
 * The zone picked at login, by name: `GET /zones/<zoneId>` with the cert's own token. Null when the
 * token may not read the zone, or anything else goes wrong (Settings then asks for the domain once).
 */
export async function lookupZoneName(cert: OriginCert, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (!/^[0-9a-f]{32}$/i.test(cert.zoneId)) return null;
  try {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/zones/${cert.zoneId}`, {
      headers: { authorization: `Bearer ${cert.apiToken}`, accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { success?: boolean; result?: { name?: unknown } };
    const name = body?.result?.name;
    return body?.success !== false && typeof name === 'string' && isHostname(name) ? name.toLowerCase() : null;
  } catch {
    return null;
  }
}

// ---- old addresses in Cloudflare DNS -----------------------------------------------------

const CF_API = 'https://api.cloudflare.com/client/v4';
/** At most this many pages of 100 records are read (a zone with more is not ours to sweep). */
const MAX_DNS_PAGES = 50;

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
}

/**
 * Pure: the records that are the app's own old addresses for this tunnel and may be deleted. A
 * record qualifies only when it is a CNAME to exactly `<tunnelId>.cfargotunnel.com`, its name is
 * `rp-<12 base32>.<zone>` (the app's label format) and it is not the current hostname.
 */
export function staleTunnelRecords(records: readonly DnsRecord[], o: { tunnelId: string; zone: string; current: string }): DnsRecord[] {
  if (!UUID.test(o.tunnelId) || !isHostname(o.zone)) return [];
  const target = `${o.tunnelId.toLowerCase()}.cfargotunnel.com`;
  const zone = o.zone.toLowerCase();
  const ours = new RegExp(`^rp-[a-z2-7]{12}\\.${zone.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')}$`);
  const current = o.current.toLowerCase();
  return records.filter((r) => {
    if (r.type !== 'CNAME' || typeof r.id !== 'string' || !r.id) return false;
    if (typeof r.content !== 'string' || r.content.toLowerCase() !== target) return false;
    const name = typeof r.name === 'string' ? r.name.toLowerCase() : '';
    return ours.test(name) && name !== current;
  });
}

/** An error from the DNS API whose message is safe to log and show (never the token). */
export class CloudflareApiError extends Error {
  constructor(message: string, readonly status?: number, readonly codes: readonly number[] = []) {
    super(message);
  }
}

function cfHeaders(cert: OriginCert): Record<string, string> {
  return { authorization: `Bearer ${cert.apiToken}`, accept: 'application/json' };
}

/** The message of a failed call, with the token scrubbed out of it in case anything echoed it. */
function cfFailure(cert: OriginCert, what: string, err: unknown): CloudflareApiError {
  const api = err instanceof CloudflareApiError ? err : undefined;
  const raw = api ? api.message : `${what}: ${(err as Error)?.message ?? String(err)}`;
  const scrubbed = cert.apiToken ? raw.split(cert.apiToken).join('…') : raw;
  return new CloudflareApiError(clip(scrubbed, 300), api?.status, api?.codes);
}

async function cfCall(cert: OriginCert, what: string, url: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, headers: cfHeaders(cert), signal: AbortSignal.timeout(15_000) });
  } catch (err) {
    throw cfFailure(cert, what, err);
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || !body || body['success'] === false) {
    const errors = Array.isArray(body?.['errors']) ? (body!['errors'] as Array<{ message?: unknown; code?: unknown }>) : [];
    const codes = errors.map((e) => e?.code).filter((c): c is number => typeof c === 'number');
    const said = errors.map((e) => (typeof e?.message === 'string' ? e.message : '')).filter(Boolean).join('; ');
    const hint = res.status === 403 || res.status === 401 ? " (cloudflared's token may not edit DNS)" : '';
    throw cfFailure(cert, what, new CloudflareApiError(`${what}: HTTP ${res.status}${said ? ` ${said}` : ''}${hint}`, res.status, codes));
  }
  return body;
}

/** Every CNAME in the cert's zone that points at this tunnel, all pages. Throws `CloudflareApiError`. */
export async function listTunnelRecords(cert: OriginCert, tunnelId: string, fetchImpl: typeof fetch = fetch): Promise<DnsRecord[]> {
  if (!/^[0-9a-f]{32}$/i.test(cert.zoneId)) throw new CloudflareApiError('cert.pem names no valid zone');
  if (!UUID.test(tunnelId)) throw new CloudflareApiError('no valid tunnel id');
  const out: DnsRecord[] = [];
  const content = encodeURIComponent(`${tunnelId}.cfargotunnel.com`);
  for (let page = 1; page <= MAX_DNS_PAGES; page++) {
    const url = `${CF_API}/zones/${cert.zoneId}/dns_records?type=CNAME&content=${content}&per_page=100&page=${page}`;
    const body = await cfCall(cert, 'listing DNS records failed', url, { method: 'GET' }, fetchImpl);
    const result = Array.isArray(body['result']) ? (body['result'] as DnsRecord[]) : [];
    out.push(...result);
    const info = body['result_info'] as { total_pages?: unknown } | undefined;
    const total = typeof info?.total_pages === 'number' ? info.total_pages : page;
    if (!result.length || page >= total) break;
  }
  return out;
}

/** Cloudflare's "Record does not exist". */
const RECORD_GONE = 81044;

/**
 * Delete one record: `deleted`, or `gone` when it no longer exists (404 / code 81044, e.g. removed
 * between the list and the delete), which is not a failure. Throws `CloudflareApiError` otherwise.
 */
export async function deleteDnsRecord(cert: OriginCert, recordId: string, fetchImpl: typeof fetch = fetch): Promise<'deleted' | 'gone'> {
  if (!/^[0-9a-z_-]{1,64}$/i.test(recordId)) throw new CloudflareApiError('bad DNS record id');
  try {
    await cfCall(cert, 'deleting the DNS record failed', `${CF_API}/zones/${cert.zoneId}/dns_records/${recordId}`, { method: 'DELETE' }, fetchImpl);
    return 'deleted';
  } catch (err) {
    if (err instanceof CloudflareApiError && (err.status === 404 || err.codes.includes(RECORD_GONE))) return 'gone';
    throw err;
  }
}

export interface StaleCleanupResult {
  removed: string[];
  /** What Settings shows when something could not be removed (undefined when all went well). */
  warning?: string;
}

/**
 * Delete the app's old addresses for this tunnel from Cloudflare DNS (see `staleTunnelRecords`).
 * Never throws: a failure comes back as a warning that names the record to delete by hand.
 * `previous` (the address just replaced) is named in the warning when the records cannot be listed.
 */
export async function removeStaleAddresses(o: {
  cert: OriginCert | null;
  tunnelId: string;
  zone: string;
  current: string;
  previous?: string;
  fetchImpl?: typeof fetch;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
}): Promise<StaleCleanupResult> {
  const fetchImpl = o.fetchImpl ?? fetch;
  const handDelete = (names: string[], why: string): string =>
    names.length
      ? `Could not remove the old address ${names.join(', ')} (${why}); delete it in the Cloudflare DNS tab`
      : `Could not check Cloudflare DNS for old addresses (${why}); delete any old rp-… records of this tunnel in the Cloudflare DNS tab`;
  const previous = o.previous && o.previous.toLowerCase() !== o.current.toLowerCase() ? [o.previous] : [];
  if (!o.cert?.apiToken) {
    const warning = handDelete(previous, 'cert.pem has no API token');
    o.logger.warn(`[companion] ${warning}`);
    return { removed: [], warning };
  }
  let stale: DnsRecord[];
  try {
    stale = staleTunnelRecords(await listTunnelRecords(o.cert, o.tunnelId, fetchImpl), o);
  } catch (err) {
    const warning = handDelete(previous, cfFailure(o.cert, 'listing DNS records failed', err).message);
    o.logger.warn(`[companion] ${warning}`);
    return { removed: [], warning };
  }
  const removed: string[] = [];
  const failed: string[] = [];
  let why = '';
  for (const r of stale) {
    try {
      // Already gone is as good as removed, and not worth a log line.
      if ((await deleteDnsRecord(o.cert, r.id, fetchImpl)) === 'deleted') {
        removed.push(r.name);
        o.logger.info(`[companion] removed old address ${r.name} from Cloudflare DNS`);
      }
    } catch (err) {
      failed.push(r.name);
      why = cfFailure(o.cert, 'deleting the DNS record failed', err).message;
    }
  }
  if (!failed.length) return { removed };
  const warning = handDelete(failed, why);
  o.logger.warn(`[companion] ${warning}`);
  return { removed, warning };
}

// ---- names -------------------------------------------------------------------------------

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function isHostname(s: string): boolean {
  return HOSTNAME.test(s);
}

/** Pure: what the user typed as a hostname or domain (`https://x.example.com/` → `x.example.com`), or null. */
export function normaliseHostname(raw: string): string | null {
  let s = raw.trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/\.$/, '');
  return isHostname(s) ? s : null;
}

/**
 * Pure: the tunnel token in what the user pasted: the token itself, or the dashboard's whole
 * `cloudflared service install eyJ…` / `tunnel run --token eyJ…` command. Null when there is none.
 */
export function extractTunnelToken(text: string): string | null {
  const found = text.match(/eyJ[A-Za-z0-9_\-+/=]{40,4000}/g);
  return found ? found[found.length - 1]! : null;
}

// ---- command lines -----------------------------------------------------------------------

export interface RunPlan {
  args: string[];
  /** Extra environment (the token goes here, never into argv where `ps` shows it). */
  env: Record<string, string>;
  /** Same key, same process: a refresh with nothing changed leaves it running. */
  key: string;
}

/** Pasted token: `cloudflared tunnel --no-autoupdate run`, token in `TUNNEL_TOKEN`. */
export function tokenRunPlan(token: string): RunPlan {
  return { args: ['tunnel', '--no-autoupdate', 'run'], env: { TUNNEL_TOKEN: token }, key: `token:${hashKey(token)}` };
}

/** Logged-in cloudflared: run the app's tunnel straight to the gateway's port with its credentials file. */
export function loginRunPlan(o: { tunnelId: string; credentialsFile: string; port: number }): RunPlan {
  return {
    args: ['tunnel', '--no-autoupdate', 'run', '--url', `http://127.0.0.1:${o.port}`, '--credentials-file', o.credentialsFile, o.tunnelId],
    env: {},
    key: `login:${o.tunnelId}:${o.port}:${o.credentialsFile}`,
  };
}

/** Where `tunnel create` writes a tunnel's credentials: next to the origin certificate. */
export function credentialsFileFor(originCert: string, tunnelId: string): string {
  return path.join(path.dirname(originCert), `${tunnelId}.json`);
}

export const setupArgs = {
  list: (cert: string): string[] => ['tunnel', '--origincert', cert, 'list', '--output', 'json', '--name', COMPANION_TUNNEL_NAME],
  create: (cert: string): string[] => ['tunnel', '--origincert', cert, 'create', '--output', 'json', COMPANION_TUNNEL_NAME],
  /** Writes a missing credentials file for a tunnel that already exists. */
  credentials: (cert: string, tunnelId: string, file: string): string[] => ['tunnel', '--origincert', cert, 'token', '--cred-file', file, tunnelId],
  route: (cert: string, tunnelId: string, hostname: string): string[] => ['tunnel', '--origincert', cert, 'route', 'dns', tunnelId, hostname],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Pure: the id of the live `rpchat-companion` tunnel in `tunnel list --output json`, or null. */
export function parseTunnelList(json: string): string | null {
  try {
    const list = JSON.parse(json) as unknown;
    if (!Array.isArray(list)) return null;
    for (const t of list as Array<Record<string, unknown>>) {
      const deleted = t['deleted_at'];
      const live = !deleted || (typeof deleted === 'string' && deleted.startsWith('0001-'));
      if (t['name'] === COMPANION_TUNNEL_NAME && live && typeof t['id'] === 'string' && UUID.test(t['id'])) return t['id'];
    }
  } catch {
    /* not JSON */
  }
  return null;
}

/** Pure: the id in `tunnel create --output json`, or null. */
export function parseCreatedTunnel(json: string): string | null {
  try {
    const t = JSON.parse(json) as Record<string, unknown>;
    return typeof t['id'] === 'string' && UUID.test(t['id']) ? t['id'] : null;
  } catch {
    return null;
  }
}

// ---- the log -----------------------------------------------------------------------------

export type CloudflaredLine = { kind: 'connected' } | { kind: 'disconnected' } | { kind: 'error'; message: string };

/**
 * Pure: what one cloudflared log line says. cloudflared logs `<time> INF Registered tunnel
 * connection connIndex=0 …` once per edge connection, `Unregistered tunnel connection` when one
 * goes, and `<time> ERR <message>` for errors.
 */
export function parseCloudflaredLine(line: string): CloudflaredLine | undefined {
  const text = line.trim();
  if (!text) return undefined;
  if (/\bUnregistered tunnel connection\b/i.test(text)) return { kind: 'disconnected' };
  if (/\bRegistered tunnel connection\b/i.test(text)) return { kind: 'connected' };
  const err = /^(?:\S+\s+)?(?:ERR|FTL)\s+(.*)$/.exec(text);
  if (err) return { kind: 'error', message: clip(err[1]!.trim(), 300) };
  if (/^(error|failed|Provided Tunnel token is not valid)/i.test(text)) return { kind: 'error', message: clip(text, 300) };
  return undefined;
}

/** Pure: a cloudflared message as Settings shows it (timestamp and level dropped). */
export function cleanLogLine(line: string): string {
  return clip(line.trim().replace(/^\d{4}-\d{2}-\d{2}T\S+\s+/, '').replace(/^(INF|WRN|ERR|FTL|DBG)\s+/, ''), 300);
}

/** Pure: the delay before restart number `attempt` (0-based). */
export function restartDelayMs(attempt: number): number {
  return Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, Math.min(attempt, 16)));
}

// ---- the supervisor ----------------------------------------------------------------------

export type SpawnWithEnv = (command: string, args: string[], env: NodeJS.ProcessEnv) => TunnelProcess;

export interface RunnerTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface CloudflaredRunnerDeps {
  /** The binary to run, or undefined when cloudflared is not installed. */
  command(): string | undefined;
  spawn?: SpawnWithEnv;
  env?: NodeJS.ProcessEnv;
  timers?: RunnerTimers;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  onChange?(): void;
}

const defaultSpawn: SpawnWithEnv = (cmd, args, env) => nodeSpawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true }) as unknown as TunnelProcess;
const defaultTimers: RunnerTimers = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clear: (h) => clearTimeout(h as NodeJS.Timeout),
};

/** Keeps one named-tunnel cloudflared running: restarts it with backoff, reports its state. */
export class CloudflaredRunner {
  state: 'off' | 'starting' | 'connected' | 'error' = 'off';
  error: string | undefined;
  private plan: RunPlan | undefined;
  private child: TunnelProcess | undefined;
  private timer: unknown;
  private attempt = 0;
  private connections = 0;
  private readonly waiters = new Set<() => void>();

  constructor(private readonly deps: CloudflaredRunnerDeps) {}

  /** Run `plan` (no-op when the same plan is already starting or connected). */
  start(plan: RunPlan): void {
    if (this.plan?.key === plan.key && (this.state === 'starting' || this.state === 'connected')) return;
    this.halt();
    this.plan = plan;
    this.attempt = 0;
    this.launch();
  }

  stop(): void {
    const was = this.state;
    this.halt();
    this.plan = undefined;
    this.state = 'off';
    this.error = undefined;
    if (was !== 'off') this.changed();
  }

  /**
   * Wait until the tunnel registers an edge connection (resolves immediately when already
   * connected). Resolves with `true` once connected, or `false` if it stops, errors, or times out.
   */
  waitConnected(timeoutMs = 15_000): Promise<boolean> {
    if (this.state === 'connected') return Promise.resolve(true);
    if (this.state !== 'starting') return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const done = (ok: boolean): void => {
        this.waiters.delete(check);
        (this.deps.timers ?? defaultTimers).clear(timer);
        resolve(ok);
      };
      const check = (): void => {
        if (this.state === 'connected') done(true);
        else if (this.state !== 'starting') done(false);
      };
      const timer = (this.deps.timers ?? defaultTimers).set(() => done(false), timeoutMs);
      this.waiters.add(check);
    });
  }

  get restarts(): number {
    return this.attempt;
  }

  private halt(): void {
    if (this.timer !== undefined) (this.deps.timers ?? defaultTimers).clear(this.timer);
    this.timer = undefined;
    const child = this.child;
    this.child = undefined;
    child?.kill('SIGTERM');
  }

  private changed(): void {
    for (const w of [...this.waiters]) w();
    this.deps.onChange?.();
  }

  private launch(): void {
    const plan = this.plan;
    if (!plan) return;
    const command = this.deps.command();
    if (!command) {
      this.fail('cloudflared is not installed: Settings → Companion → Install cloudflared');
      return;
    }
    this.state = 'starting';
    this.connections = 0;
    this.changed();
    const child = (this.deps.spawn ?? defaultSpawn)(command, plan.args, { ...(this.deps.env ?? process.env), ...plan.env });
    this.child = child;
    let buffer = '';
    let lastLine = '';
    const onData = (chunk: Buffer | string): void => {
      if (this.child !== child) return;
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      if (buffer.length > 8192) buffer = buffer.slice(-8192);
      for (const line of lines) {
        if (line.trim()) lastLine = line;
        const said = parseCloudflaredLine(line);
        if (!said) continue;
        if (said.kind === 'connected') {
          this.connections += 1;
          this.attempt = 0;
          if (this.state !== 'connected') {
            this.state = 'connected';
            this.error = undefined;
            this.deps.logger.info('[companion] cloudflared tunnel connected');
            this.changed();
          }
        } else if (said.kind === 'disconnected') {
          this.connections = Math.max(0, this.connections - 1);
          if (this.connections === 0 && this.state === 'connected') {
            this.state = 'starting';
            this.changed();
          }
        } else {
          this.error = said.message;
          if (this.state !== 'connected') this.changed();
        }
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (err) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.fail(`cloudflared could not be started: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      const tail = buffer.trim() || lastLine;
      this.fail(this.error ?? (tail ? cleanLogLine(tail) : `cloudflared exited (${signal ?? `code ${code}`})`));
    });
  }

  private fail(message: string): void {
    this.state = 'error';
    this.error = message;
    const delay = restartDelayMs(this.attempt);
    this.attempt += 1;
    this.deps.logger.warn(`[companion] cloudflared: ${message}; restarting in ${Math.round(delay / 1000)} s`);
    this.changed();
    this.timer = (this.deps.timers ?? defaultTimers).set(() => {
      this.timer = undefined;
      this.launch();
    }, delay);
  }
}

function hashKey(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36) + s.length;
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
