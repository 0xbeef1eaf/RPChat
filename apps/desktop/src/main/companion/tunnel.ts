/**
 * The companion's connection (docs/spec/companion.md §2.1, §4): which one a setting resolves to,
 * and the cloudflared processes behind it — a named tunnel (pasted token, or a logged-in cloudflared
 * the app sets up with a random, stable name) or a quick tunnel.
 *
 * The gateway asks `resolve()` before it binds (tunnels need 127.0.0.1), then `apply()` after.
 */
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import type { CompanionActiveConnection, CompanionConnection, CompanionSettings, CompanionTunnelStatus, CloudflaredInfo } from '@rp/shared';
import { RpError, TUNNEL_LABEL_PATTERN, tunnelLabelFrom } from '@rp/shared';
import type { CommandResult } from '../commands.js';
import { QuickTunnel, type SharedTunnel, type SharedTunnelState } from '../capabilities/web-callbacks.js';
import {
  CloudflaredRunner,
  TOKEN_NAME,
  TOKEN_OWNER,
  cleanLogLine,
  credentialsFileFor,
  extractTunnelToken,
  findOriginCert,
  loginRunPlan,
  lookupZoneName,
  normaliseHostname,
  parseCreatedTunnel,
  parseOriginCert,
  parseTunnelList,
  removeStaleAddresses,
  restartDelayMs,
  setupArgs,
  tokenRunPlan,
  type RunnerTimers,
  type SpawnWithEnv,
} from './cloudflared.js';

/** Same as the gateway's `COMPANION_PATH` (kept here so this module does not load the gateway). */
const COMPANION_PATH = '/companion';

export interface ResolvedConnection {
  active: CompanionActiveConnection;
  reason: string;
  /** The named tunnel's flavour when Cloudflare is active and authorised. */
  flavour: 'token' | 'login' | null;
  /** The named tunnel's hostname (null until it is set up). */
  hostname: string | null;
  originCert: string | null;
  tokenSet: boolean;
}

/** Pure: what a Connection setting means, given how cloudflared is authorised. */
export function resolveConnection(mode: CompanionConnection, auth: { token: boolean; cert: boolean }): { active: CompanionActiveConnection; reason: string } {
  if (mode === 'auto' || !mode) {
    if (auth.token) return { active: 'cloudflare', reason: 'a Cloudflare tunnel token is stored' };
    if (auth.cert) return { active: 'cloudflare', reason: 'cloudflared is logged in' };
    return { active: 'tailscale', reason: 'cloudflared not set up' };
  }
  return { active: mode, reason: 'chosen in Settings' };
}

/** Pure: the hostname of the named tunnel, by flavour. */
export function namedHostname(c: CompanionSettings, flavour: 'token' | 'login' | null): string | null {
  if (flavour === 'token') return normaliseHostname(c.cloudflareHostname ?? '');
  if (flavour === 'login') {
    if (!c.cloudflareTunnelId || !TUNNEL_LABEL_PATTERN.test(c.cloudflareLabel ?? '') || !c.cloudflareZone) return null;
    return normaliseHostname(`${c.cloudflareLabel}.${c.cloudflareZone}`);
  }
  return null;
}

export function namedEndpoint(hostname: string | null): string | undefined {
  return hostname ? `wss://${hostname}${COMPANION_PATH}` : undefined;
}

export interface SecretsLike {
  get(owner: string, name: string): Promise<string | undefined>;
  set(owner: string, name: string, value: string): Promise<void>;
  delete(owner: string, name: string): Promise<boolean>;
}

export interface InstallerLike {
  command(): string | undefined;
  info(): Promise<CloudflaredInfo>;
  ensure(): Promise<string>;
}

export interface QuickLike {
  start(port: number): Promise<string>;
  stop(): void;
  readonly url: string | undefined;
}

export interface CompanionTunnelDeps {
  secrets: SecretsLike;
  installer: InstallerLike;
  settings(): Promise<CompanionSettings>;
  saveSettings(patch: Partial<CompanionSettings>): Promise<void>;
  /** Run a cloudflared command to completion (setup: list, create, route). */
  run(command: string, args: string[], opts: { timeoutMs: number }): Promise<CommandResult>;
  /** cert.pem lookup; default: `findOriginCert` over the real filesystem. */
  findCert?(): string | null;
  readFile?(file: string): Promise<string>;
  fileExists?(file: string): boolean;
  fetchImpl?: typeof fetch;
  randomBytes?(n: number): Uint8Array;
  spawn?: SpawnWithEnv;
  timers?: RunnerTimers;
  /** Tests: the quick tunnel. */
  quick?: QuickLike;
  /** How long `acquireForCallbacks` waits for a freshly-started named tunnel to connect. */
  connectTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  onChange?(): void;
}

export class CompanionTunnel implements SharedTunnel {
  private readonly runner: CloudflaredRunner;
  private readonly quick: QuickLike;
  private resolved: ResolvedConnection | undefined;
  private companionApplied: { r: ResolvedConnection; port: number; c: CompanionSettings } | null = null;
  /** Callback server port when the logged-in named tunnel forwards directly to it (companion does not own it). */
  private callbackPort: number | null = null;
  private quickPort: number | undefined;
  private quickStarting: Promise<string> | undefined;
  private quickError: string | undefined;
  private quickAttempt = 0;
  private quickTimer: unknown;
  private planError: string | undefined;
  private refreshGateway: (() => Promise<void>) | undefined;
  /** The last DNS cleanup's warning (an old address that could not be removed). */
  private dnsWarning: string | undefined;
  private dnsCleanup: Promise<void> | undefined;
  /** `<tunnelId> <hostname>` pairs already swept this session, so a restart of cloudflared does not repeat it. */
  private readonly swept = new Set<string>();

  constructor(private readonly deps: CompanionTunnelDeps) {
    this.runner = new CloudflaredRunner({
      command: () => deps.installer.command(),
      logger: deps.logger,
      ...(deps.spawn ? { spawn: deps.spawn } : {}),
      ...(deps.timers ? { timers: deps.timers } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      onChange: () => deps.onChange?.(),
    });
    this.quick =
      deps.quick ??
      new QuickTunnel({
        command: () => deps.installer.command(),
        label: '[companion]',
        logger: deps.logger,
        onExit: () => this.scheduleQuickRestart(),
      });
  }

  /** The gateway's refresh, run after setup changed the settings. */
  setRefresh(fn: () => Promise<void>): void {
    this.refreshGateway = fn;
  }

  private timers(): RunnerTimers {
    return (
      this.deps.timers ?? {
        set: (fn, ms) => {
          const t = setTimeout(fn, ms);
          t.unref?.();
          return t;
        },
        clear: (h) => clearTimeout(h as NodeJS.Timeout),
      }
    );
  }

  originCert(): string | null {
    if (this.deps.findCert) return this.deps.findCert();
    return findOriginCert({ env: this.deps.env ?? process.env, home: os.homedir(), exists: (f) => this.exists(f) });
  }

  private exists(file: string): boolean {
    if (this.deps.fileExists) return this.deps.fileExists(file);
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }

  private async token(): Promise<string | undefined> {
    return (await this.deps.secrets.get(TOKEN_OWNER, TOKEN_NAME).catch(() => undefined)) || undefined;
  }

  /** What the setting means right now (reads the token's presence and looks for cert.pem). */
  async resolve(c: CompanionSettings): Promise<ResolvedConnection> {
    const r = await this.compute(c);
    this.resolved = r;
    return r;
  }

  private async compute(c: CompanionSettings): Promise<ResolvedConnection> {
    const tokenSet = Boolean(await this.token());
    const originCert = this.originCert();
    const { active, reason } = resolveConnection(c.connection ?? 'auto', { token: tokenSet, cert: originCert !== null });
    const flavour = active !== 'cloudflare' ? null : tokenSet ? 'token' : originCert ? 'login' : null;
    return { active, reason, flavour, hostname: namedHostname(c, flavour), originCert, tokenSet };
  }

  /** Start, keep or stop cloudflared to match. Never waits for a tunnel to come up. */
  async apply(r: ResolvedConnection | null, port: number | null, c: CompanionSettings): Promise<void> {
    this.planError = undefined;
    if (!r || port === null) {
      this.companionApplied = null;
      this.stopQuick();
      await this.reconcileRunner(c);
      return;
    }
    this.companionApplied = { r, port, c };
    await this.reconcileRunner(c);
    // The quick tunnel.
    if (r.active === 'quick-tunnel') this.startQuick(port);
    else this.stopQuick();
  }

  private async reconcileRunner(c: CompanionSettings): Promise<void> {
    const comp = this.companionApplied;
    if (comp && comp.r.active === 'cloudflare') {
      const plan = await this.namedPlan(comp.r, comp.port, c);
      if (plan) this.runner.start(plan);
      else this.runner.stop();
      return;
    }
    if (this.callbackPort !== null) {
      const plan = await this.callbackLoginPlan(c, this.callbackPort);
      if (plan) {
        this.runner.start(plan);
        return;
      }
    }
    this.runner.stop();
  }

  /** Logged-in named tunnel pointed directly at the callback server when the companion does not own it. */
  private async callbackLoginPlan(c: CompanionSettings, port: number) {
    if (!this.deps.installer.command()) return undefined;
    if (await this.token()) return undefined;
    const cert = this.originCert();
    if (!cert) return undefined;
    const hostname = namedHostname(c, 'login');
    if (!hostname) return undefined;
    const creds = credentialsFileFor(cert, c.cloudflareTunnelId);
    if (!this.exists(creds)) return undefined;
    if (!this.swept.has(`${c.cloudflareTunnelId} ${hostname}`)) this.cleanupOldAddresses(cert, c.cloudflareTunnelId, c.cloudflareZone, hostname);
    return loginRunPlan({ tunnelId: c.cloudflareTunnelId, credentialsFile: creds, port });
  }

  private async namedPlan(r: ResolvedConnection, port: number, c: CompanionSettings) {
    if (r.flavour === 'token') {
      const token = await this.token();
      if (!token) return undefined;
      if (!r.hostname) this.planError = "Type the tunnel's public hostname (the one you set in the Cloudflare dashboard)";
      return tokenRunPlan(token);
    }
    if (r.flavour === 'login' && r.originCert) {
      if (!r.hostname) {
        this.planError = 'cloudflared is logged in: press "Set up tunnel" to create it';
        return undefined;
      }
      const creds = credentialsFileFor(r.originCert, c.cloudflareTunnelId);
      if (!this.exists(creds)) {
        this.planError = `The tunnel's credentials file is missing (${creds}): press "Set up tunnel" again`;
        return undefined;
      }
      // Reusing the tunnel: sweep old addresses once per session (e.g. one left by an older version).
      if (!this.swept.has(`${c.cloudflareTunnelId} ${r.hostname}`)) this.cleanupOldAddresses(r.originCert, c.cloudflareTunnelId, c.cloudflareZone, r.hostname);
      return loginRunPlan({ tunnelId: c.cloudflareTunnelId, credentialsFile: creds, port });
    }
    this.planError = 'Cloudflare is not authorised: paste a tunnel token, or run "cloudflared tunnel login"';
    return undefined;
  }

  private startQuick(port: number): void {
    if (this.quickPort === port && (this.quickStarting || this.quick.url)) return;
    this.stopQuick();
    this.quickPort = port;
    const run = this.quick.start(port);
    this.quickStarting = run;
    run.then(
      () => {
        if (this.quickStarting !== run) return;
        this.quickStarting = undefined;
        this.quickError = undefined;
        this.quickAttempt = 0;
        this.deps.onChange?.();
      },
      (err: unknown) => {
        if (this.quickStarting !== run) return;
        this.quickStarting = undefined;
        this.quickError = (err as Error).message;
        this.deps.onChange?.();
        this.scheduleQuickRestart();
      },
    );
  }

  private scheduleQuickRestart(): void {
    const port = this.quickPort;
    if (port === undefined || this.quickTimer !== undefined) return;
    const delay = restartDelayMs(this.quickAttempt++);
    this.deps.onChange?.();
    this.quickTimer = this.timers().set(() => {
      this.quickTimer = undefined;
      if (this.quickPort !== port) return;
      this.quickPort = undefined;
      this.startQuick(port);
    }, delay);
  }

  private stopQuick(): void {
    if (this.quickTimer !== undefined) this.timers().clear(this.quickTimer);
    this.quickTimer = undefined;
    this.quickPort = undefined;
    this.quickStarting = undefined;
    this.quickError = undefined;
    this.quickAttempt = 0;
    this.quick.stop();
  }

  /** Waits for a quick tunnel that is starting (a QR code needs its URL). */
  async settled(): Promise<void> {
    await this.quickStarting?.catch(() => undefined);
  }

  /** The tunnel endpoints the QR code can list. */
  endpoints(): { named?: string; quick?: string } {
    const r = this.resolved;
    const out: { named?: string; quick?: string } = {};
    const named = r?.active === 'cloudflare' ? namedEndpoint(r.hostname) : undefined;
    if (named) out.named = named;
    if (r?.active === 'quick-tunnel' && this.quick.url) out.quick = `wss://${new URL(this.quick.url).host}${COMPANION_PATH}`;
    return out;
  }

  stop(): void {
    this.companionApplied = null;
    this.callbackPort = null;
    this.runner.stop();
    this.stopQuick();
  }

  // ---- web callbacks sharing ---------------------------------------------------------------

  /** How this tunnel can carry `/cb/<token>` right now, without starting anything. */
  async callbackTunnel(): Promise<SharedTunnelState | null> {
    if (!this.deps.installer.command()) return null;
    const comp = this.companionApplied;
    if (comp) {
      if (comp.r.active === 'cloudflare') {
        if (!comp.r.hostname) return null;
        if (comp.r.flavour === 'login') {
          if (!comp.r.originCert) return null;
          if (!this.exists(credentialsFileFor(comp.r.originCert, comp.c.cloudflareTunnelId))) return null;
        } else if (comp.r.flavour !== 'token' || !comp.r.tokenSet) {
          return null;
        }
        const error = this.runner.error ?? this.planError;
        return { mode: 'companion', kind: 'named', url: `https://${comp.r.hostname}`, ...(error ? { error } : {}) };
      }
      if (comp.r.active === 'quick-tunnel') {
        return { mode: 'companion', kind: 'quick', url: this.quick.url ?? null, ...(this.quickError ? { error: this.quickError } : {}) };
      }
    }
    // Companion is not using Cloudflare: a logged-in named tunnel can forward straight to CallbackServer.
    if (await this.token()) return null;
    const cert = this.originCert();
    if (!cert) return null;
    const c = await this.deps.settings();
    const hostname = namedHostname(c, 'login');
    if (!hostname) return null;
    if (!this.exists(credentialsFileFor(cert, c.cloudflareTunnelId))) return null;
    const error = this.callbackPort !== null ? this.runner.error : undefined;
    return { mode: 'callback-port', kind: 'named', url: `https://${hostname}`, ...(error ? { error } : {}) };
  }

  /**
   * Make sure this tunnel is serving callbacks (waits for a starting companion tunnel, or starts
   * the logged-in named tunnel pointed at `port`). Returns the public base URL, or null when no
   * shared Cloudflare tunnel applies.
   */
  async acquireForCallbacks(port: number | null, opts?: { wait?: boolean }): Promise<{ url: string; kind: 'named' | 'quick' } | null> {
    const wait = opts?.wait !== false;
    const state = await this.callbackTunnel();
    if (!state) return null;
    if (state.mode === 'companion') {
      this.callbackPort = null;
      if (state.kind === 'named') {
        if (wait && this.runner.state === 'starting') await this.runner.waitConnected(this.deps.connectTimeoutMs);
        if (wait && this.runner.state === 'error') throw new RpError('CAPABILITY_FAILED', this.runner.error ?? 'The Cloudflare tunnel is not connected');
        return state.url ? { url: state.url, kind: 'named' } : null;
      }
      if (wait) {
        if (!this.quick.url) {
          if (!this.quickStarting && this.companionApplied) this.startQuick(this.companionApplied.port);
          await this.settled();
        }
        if (!this.quick.url) throw new RpError('CAPABILITY_FAILED', this.quickError ?? 'The companion quick tunnel could not start');
      }
      return this.quick.url ? { url: this.quick.url, kind: 'quick' } : null;
    }
    if (port === null) return null;
    this.callbackPort = port;
    await this.reconcileRunner(await this.deps.settings());
    if (wait && this.runner.state === 'starting') await this.runner.waitConnected(this.deps.connectTimeoutMs);
    if (wait && this.runner.state === 'error') throw new RpError('CAPABILITY_FAILED', this.runner.error ?? 'The Cloudflare tunnel could not start');
    return state.url ? { url: state.url, kind: 'named' } : null;
  }

  /** Stop forwarding the logged-in named tunnel to `CallbackServer` (no-op while companion owns it). */
  async releaseForCallbacks(): Promise<void> {
    if (this.callbackPort === null) return;
    this.callbackPort = null;
    await this.reconcileRunner(await this.deps.settings());
  }

  async status(c: CompanionSettings): Promise<CompanionTunnelStatus> {
    // Settings polls this: a `cloudflared tunnel login` done meanwhile switches `auto` over here.
    const fresh = await this.compute(c);
    const applied = this.resolved;
    if (c.enabled && applied && (fresh.active !== applied.active || fresh.flavour !== applied.flavour || fresh.hostname !== applied.hostname)) void this.refreshGateway?.();
    const r = applied ?? fresh;
    const cloudflared = await this.deps.installer.info();
    let state: CompanionTunnelStatus['state'] = 'off';
    let error: string | undefined = this.planError;
    if (r.active === 'cloudflare') {
      state = this.runner.state;
      error = this.runner.error ?? error;
    } else if (r.active === 'quick-tunnel' && c.enabled) {
      state = this.quick.url ? 'connected' : this.quickError && !this.quickStarting ? 'error' : 'starting';
      error = this.quickError;
    }
    const zone = r.flavour === 'login' ? c.cloudflareZone || null : null;
    return {
      active: r.active,
      reason: r.reason,
      tokenSet: r.tokenSet,
      originCert: r.originCert,
      hostname: r.hostname,
      zone,
      state: c.enabled ? state : 'off',
      ...(error && c.enabled ? { error } : {}),
      ...(this.quick.url && r.active === 'quick-tunnel' ? { quickUrl: this.quick.url } : {}),
      ...(this.dnsWarning && r.flavour === 'login' ? { dnsWarning: this.dnsWarning } : {}),
      cloudflared,
    };
  }

  // ---- Settings actions ---------------------------------------------------------------------

  /** Store or delete the pasted token. Accepts the dashboard's whole install command too. */
  async setToken(text: string | null): Promise<void> {
    if (text === null || !text.trim()) {
      await this.deps.secrets.delete(TOKEN_OWNER, TOKEN_NAME);
    } else {
      const token = extractTunnelToken(text);
      if (!token) throw new RpError('INVALID_ARGUMENT', 'That is not a tunnel token: copy the token (it starts with "eyJ") from the Cloudflare dashboard');
      await this.deps.secrets.set(TOKEN_OWNER, TOKEN_NAME, token);
    }
    this.resolved = undefined;
    await this.refreshGateway?.();
  }

  async install(): Promise<void> {
    await this.deps.installer.ensure();
    this.deps.onChange?.();
    await this.refreshGateway?.();
  }

  private label(): string {
    return tunnelLabelFrom((this.deps.randomBytes ?? ((n: number) => new Uint8Array(nodeRandomBytes(n))))(8));
  }

  /**
   * Logged-in cloudflared: create or reuse `rpchat-companion`, keep (or mint once) the random label,
   * route `<label>.<zone>` to it, and save the lot. Re-running never changes a stored name.
   */
  async setup(domain?: string): Promise<void> {
    await this.route(domain, false);
  }

  /** A fresh random name for the tunnel. Paired phones must pair again. */
  async newAddress(): Promise<void> {
    await this.route(undefined, true);
  }

  private async route(domain: string | undefined, fresh: boolean): Promise<void> {
    const cert = this.originCert();
    if (!cert) throw new RpError('CAPABILITY_FAILED', 'cloudflared is not logged in: run "cloudflared tunnel login" in a terminal first');
    const command = this.deps.installer.command();
    if (!command) throw new RpError('CAPABILITY_FAILED', 'Install cloudflared first');
    const c = await this.deps.settings();
    if (fresh && !c.cloudflareTunnelId) throw new RpError('CAPABILITY_FAILED', 'Set the tunnel up first');

    // The zone: kept once known, else looked up with the cert's token, else what the user typed.
    let zone = c.cloudflareZone;
    if (!zone) {
      const typed = domain ? normaliseHostname(domain) : null;
      if (domain && !typed) throw new RpError('INVALID_ARGUMENT', `"${domain}" is not a domain name`);
      zone = typed ?? (await this.zoneFromCert(cert)) ?? '';
      if (!zone) throw new RpError('INVALID_ARGUMENT', 'The domain cloudflared is logged in to could not be looked up: type it (for example example.com) and press "Set up tunnel" again', { needDomain: true });
    }

    // The label: generated once and kept, unless the user asked for a new address.
    let label = c.cloudflareLabel;
    const previous = c.cloudflareZone && TUNNEL_LABEL_PATTERN.test(label ?? '') ? `${label}.${c.cloudflareZone}` : undefined;
    if (fresh || !TUNNEL_LABEL_PATTERN.test(label ?? '')) {
      label = this.label();
      await this.deps.saveSettings({ cloudflareLabel: label });
    }

    const run = async (args: string[]): Promise<CommandResult> => {
      const r = await this.deps.run(command, args, { timeoutMs: 60_000 });
      if (r.code !== 0) throw new RpError('CAPABILITY_FAILED', cloudflaredFailure(r));
      return r;
    };
    let tunnelId = parseTunnelList((await run(setupArgs.list(cert))).stdout);
    if (!tunnelId) {
      tunnelId = parseCreatedTunnel((await run(setupArgs.create(cert))).stdout);
      if (!tunnelId) throw new RpError('CAPABILITY_FAILED', 'cloudflared created the tunnel but did not say its id');
      this.deps.logger.info(`[companion] created the Cloudflare tunnel ${tunnelId}`);
    }
    const creds = credentialsFileFor(cert, tunnelId);
    if (!this.exists(creds)) await run(setupArgs.credentials(cert, tunnelId, creds));
    const hostname = `${label}.${zone}`;
    await run(setupArgs.route(cert, tunnelId, hostname));
    await this.deps.saveSettings({ cloudflareTunnelId: tunnelId, cloudflareLabel: label, cloudflareZone: zone });
    this.deps.logger.info(`[companion] ${hostname} routes to the tunnel ${tunnelId}`);
    this.cleanupOldAddresses(cert, tunnelId, zone, hostname, fresh ? previous : undefined);
    this.resolved = undefined;
    await this.refreshGateway?.();
  }

  private async readCert(certFile: string) {
    const pem = await (this.deps.readFile ?? ((f: string) => fs.promises.readFile(f, 'utf8')))(certFile).catch(() => '');
    return parseOriginCert(pem);
  }

  private async zoneFromCert(certFile: string): Promise<string | null> {
    const cert = await this.readCert(certFile);
    return cert ? lookupZoneName(cert, this.deps.fetchImpl ?? fetch) : null;
  }

  /**
   * In the background, delete this tunnel's old `rp-…` addresses from Cloudflare DNS (cloudflared's
   * CLI cannot), using the API token in cert.pem. Never fails the tunnel: a problem becomes a warning
   * in the status. Runs after the cleanup before it, so two never race.
   */
  private cleanupOldAddresses(certFile: string, tunnelId: string, zone: string, hostname: string, previous?: string): void {
    this.swept.add(`${tunnelId} ${hostname}`);
    const before = this.dnsCleanup ?? Promise.resolve();
    const run = before.then(async () => {
      const result = await removeStaleAddresses({
        cert: await this.readCert(certFile),
        tunnelId,
        zone,
        current: hostname,
        ...(previous ? { previous } : {}),
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        logger: this.deps.logger,
      });
      this.dnsWarning = result.warning;
      this.deps.onChange?.();
    });
    const settled = run.catch((err: unknown) => {
      this.deps.logger.warn(`[companion] Cloudflare DNS cleanup failed: ${(err as Error).message}`);
    });
    this.dnsCleanup = settled;
    void settled.finally(() => {
      if (this.dnsCleanup === settled) this.dnsCleanup = undefined;
    });
  }

  /** Waits for a DNS cleanup that is running (tests). */
  async dnsSettled(): Promise<void> {
    while (this.dnsCleanup) await this.dnsCleanup;
  }
}

/** Pure: cloudflared's own words for a failed command (its last error lines). */
export function cloudflaredFailure(r: CommandResult): string {
  const lines = `${r.stderr}\n${r.stdout}`
    .split('\n')
    .map((l) => cleanLogLine(l))
    .filter(Boolean);
  const errs = lines.filter((l) => /error|fail|denied|exists|invalid|not /i.test(l));
  const pick = (errs.length ? errs : lines).slice(-2).join(' · ');
  return pick ? `cloudflared: ${pick}` : `cloudflared failed (exit ${r.code})`;
}
