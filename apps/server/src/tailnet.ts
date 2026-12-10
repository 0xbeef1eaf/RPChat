/**
 * App-local userspace Tailnet (`tsnet`) listener manager for `@rp/server`.
 *
 * Runs the `rp-tsnet listen` Go sidecar so the server joins a Tailscale (or Headscale) tailnet
 * completely in userspace (no root, no host `tailscaled` needed). Peers on the same LAN get
 * direct peer-to-peer WireGuard connections; remote peers automatically coordinate via Tailscale.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from '@rp/core';

export interface TailnetStatus {
  enabled: boolean;
  state: 'off' | 'starting' | 'needs-auth' | 'ready' | 'error';
  hostname: string;
  dnsName?: string;
  ips: string[];
  port?: number;
  endpoints: string[];
  authUrl?: string;
  error?: string;
}

/** Concise step-by-step Tailscale setup guide for the headless server + app-local clients. */
export function formatTailscaleSetupGuide(opts: { authUrl?: string; dataDir?: string } = {}): string {
  const dataFlag = opts.dataDir ? ` --data ${opts.dataDir}` : '';
  const lines = [
    'Tailscale network setup (app-local userspace tailnet — default transport):',
    '  1. Create or sign in to a free Tailscale account at https://login.tailscale.com',
    '     (or run a self-hosted Headscale server and set TS_CONTROL_URL).',
    '  2. In the Tailscale Admin Console (https://login.tailscale.com/admin):',
    '     - Open DNS and enable MagicDNS so nodes receive *.ts.net hostnames.',
    '  3. RECOMMENDED — Server-managed zero-login & auto-approval via Tailnet API:',
    '     Option A (Tailscale Cloud OAuth client — non-expiring):',
    '       - In Admin Console -> Access Controls, add tagOwners:',
    '           "tagOwners": { "tag:rpchat-server": ["autogroup:admin"], "tag:rpchat-client": ["autogroup:admin"] }',
    '       - In Admin Console -> Settings -> OAuth clients -> Generate OAuth client',
    '         with scopes: `auth_keys` (write) and `devices:core` (write), tagged with both tags.',
    '       - Add to /etc/rpchat-server/env (or ~/.config/rpchat-server/env):',
    '           TS_OAUTH_CLIENT_ID=k...',
    '           TS_OAUTH_CLIENT_SECRET=tskey-client-...',
    '     Option B (Tailscale API key): set TS_API_KEY=tskey-api-...',
    '     Option C (Self-hosted Headscale): set TS_CONTROL_URL=https://... and HEADSCALE_API_KEY=...',
    '     Once configured, the server auto-enrolls itself, embeds single-use pre-authorized keys',
    '     inside `rpchat-server pair` QR codes (no phone/desktop Tailscale login needed), and lets',
    '     you list/approve/delete nodes with `rpchat-server tailscale devices|approve|delete`.',
    '  4. Manual fallback (without API credentials):',
    opts.authUrl
      ? `     Open this login link in any browser: ${opts.authUrl}`
      : `     Start the server and open the login URL printed on startup (or run \`rpchat-server status${dataFlag}\`).`,
    `  5. Run \`rpchat-server pair${dataFlag}\` to show the QR code / JSON invite for desktop and phone.`,
    '     No root access, host `tailscaled`, or separate mobile Tailscale VPN app is required.',
  ];
  return lines.join('\n');
}

export interface ServerTailnetOptions {
  stateDir: string;
  hostname: string;
  targetHost: string;
  targetPort: number;
  /** Port exposed inside the tailnet (defaults to targetPort). */
  tailnetPort?: number;
  /** Whether the server speaks TLS (`wss://` vs `ws://`). Default `true`. */
  tls?: boolean;
  /** WebSocket path (default `/ws`). */
  wsPath?: string;
  controlUrl?: string;
  authKey?: string;
  binaryPath?: string;
  logger?: Logger;
  onAuthUrl?: (url: string) => void;
  onReady?: (status: TailnetStatus) => void;
  onChange?: (status: TailnetStatus) => void;
}

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Locate the compiled `rp-tsnet` sidecar binary. */
export function findTsnetBinary(explicit?: string): string | undefined {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (process.env.RP_TSNET_BIN) candidates.push(process.env.RP_TSNET_BIN);
  candidates.push(
    path.resolve(HERE, '..', 'bin', 'rp-tsnet'),
    path.resolve(HERE, '..', '..', '..', 'native', 'rp-tsnet', 'rp-tsnet'),
    '/usr/local/bin/rp-tsnet',
    '/usr/bin/rp-tsnet',
  );
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* continue */
    }
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, process.platform === 'win32' ? 'rp-tsnet.exe' : 'rp-tsnet');
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      /* continue */
    }
  }
  return undefined;
}

export class ServerTailnet {
  private proc: ChildProcess | undefined;
  private current: TailnetStatus;
  private stopped = false;

  constructor(private readonly opts: ServerTailnetOptions) {
    this.current = {
      enabled: true,
      state: 'starting',
      hostname: opts.hostname,
      ips: [],
      endpoints: [],
    };
  }

  status(): TailnetStatus {
    return {
      ...this.current,
      ips: [...this.current.ips],
      endpoints: [...this.current.endpoints],
    };
  }

  async start(): Promise<void> {
    const bin = findTsnetBinary(this.opts.binaryPath);
    if (!bin) {
      const msg = 'rp-tsnet binary not found. Build it with `pnpm build:tsnet` or set RP_TSNET_BIN.';
      this.update({ state: 'error', error: msg });
      throw new Error(msg);
    }

    fs.mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    const tailnetPort = this.opts.tailnetPort ?? this.opts.targetPort;
    const args = [
      'listen',
      '--state',
      this.opts.stateDir,
      '--hostname',
      this.opts.hostname,
      '--target',
      `${this.opts.targetHost}:${this.opts.targetPort}`,
      '--port',
      String(tailnetPort),
    ];
    if (this.opts.controlUrl) args.push('--control-url', this.opts.controlUrl);
    if (this.opts.authKey) args.push('--auth-key', this.opts.authKey);

    this.opts.logger?.info(`[tailnet] starting userspace tsnet node "${this.opts.hostname}" (${bin})`);
    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.proc = proc;

    let buf = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.handleEventLine(line);
        nl = buf.indexOf('\n');
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      const text = chunk.trim();
      if (text) this.opts.logger?.debug(`[tailnet] ${text}`);
    });

    proc.on('exit', (code, signal) => {
      if (this.stopped) return;
      const err = `rp-tsnet exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;
      this.opts.logger?.warn(`[tailnet] ${err}`);
      this.update({ state: 'error', error: err });
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const proc = this.proc;
    this.proc = undefined;
    if (!proc || proc.killed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve();
      }, 3_000);
      timer.unref?.();
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    this.update({ state: 'off', endpoints: [] });
  }

  private handleEventLine(line: string): void {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (ev.ev === 'auth-url' && typeof ev.url === 'string') {
      this.update({ state: 'needs-auth', authUrl: ev.url });
      this.opts.onAuthUrl?.(ev.url);
      return;
    }

    if (ev.ev === 'ready') {
      const dnsName = typeof ev.dnsName === 'string' && ev.dnsName.length > 0 ? ev.dnsName : undefined;
      const ips = Array.isArray(ev.ips) ? ev.ips.filter((x): x is string => typeof x === 'string') : [];
      const port = typeof ev.port === 'number' ? ev.port : (this.opts.tailnetPort ?? this.opts.targetPort);
      const scheme = this.opts.tls !== false ? 'wss' : 'ws';
      const wsPath = this.opts.wsPath ?? '/ws';
      const endpoints: string[] = [];
      if (dnsName) endpoints.push(`${scheme}://${dnsName}:${port}${wsPath}`);
      for (const ip of ips) {
        const hostPart = ip.includes(':') ? `[${ip}]` : ip;
        const url = `${scheme}://${hostPart}:${port}${wsPath}`;
        if (!endpoints.includes(url)) endpoints.push(url);
      }
      const next: TailnetStatus = {
        enabled: true,
        state: 'ready',
        hostname: this.opts.hostname,
        ...(dnsName ? { dnsName } : {}),
        ips,
        port,
        endpoints,
      };
      this.current = next;
      this.opts.logger?.info(`[tailnet] ready: ${endpoints.join(', ')}`);
      this.opts.onReady?.(this.status());
      this.opts.onChange?.(this.status());
      return;
    }

    if (ev.ev === 'error' && typeof ev.message === 'string') {
      this.opts.logger?.warn(`[tailnet] error: ${ev.message}`);
      this.update({ state: 'error', error: ev.message });
    }
  }

  private update(patch: Partial<TailnetStatus>): void {
    this.current = { ...this.current, ...patch };
    this.opts.onChange?.(this.status());
  }
}
