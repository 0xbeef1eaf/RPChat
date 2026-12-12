/**
 * App-local userspace Tailnet (`tsnet`) dialer for `@rp/desktop`.
 *
 * The desktop reaches tailnet endpoints (`*.ts.net` or `100.64.0.0/10`) only through this, never
 * through the machine's system Tailscale: it spawns `rp-tsnet dial` to create a local loopback TCP
 * tunnel into the app's own isolated userspace tailnet node. TLS (`wss://`) + SHA-256 certificate
 * fingerprint pinning still runs end-to-end inside the WireGuard tunnel.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTailnetPathEvent, type TailnetPathStatus } from '@rp/shared';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IPV4_TAILNET = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Returns true if `hostname` is a Tailscale MagicDNS name (`*.ts.net`) or CGNAT IP (`100.64.0.0/10`). */
export function isTailnetHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h.endsWith('.ts.net')) return true;
  const m = IPV4_TAILNET.exec(h);
  if (m) {
    const b = Number(m[1]);
    return b >= 64 && b <= 127;
  }
  return false;
}

/** Locate the `rp-tsnet` binary from env, workspace, packaged resources, or PATH. */
export function findDesktopTsnetBinary(): string | undefined {
  const candidates: string[] = [];
  if (process.env.RP_TSNET_BIN) candidates.push(process.env.RP_TSNET_BIN);
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'bin', 'rp-tsnet'));
  candidates.push(
    path.resolve(HERE, '..', '..', '..', 'server', 'bin', 'rp-tsnet'),
    path.resolve(HERE, '..', '..', '..', '..', 'native', 'rp-tsnet', 'rp-tsnet'),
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
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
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

export interface TailnetTunnelHandle {
  /** Local loopback WebSocket URL forwarding through the app-local tailnet (`wss://127.0.0.1:<port>/ws`). */
  localUrl: string;
  close(): Promise<void>;
  /** Whether the helper process is still running (absent: assume it is). */
  isAlive?(): boolean;
  /** Ask the helper to report its path now (`status`) or re-bind after a network change (`rebind`). */
  command?(cmd: 'status' | 'rebind'): void;
}

/** One stdout line from `rp-tsnet`, parsed. */
export type TsnetHelperEvent =
  | { ev: 'auth-url'; url: string }
  | { ev: 'ready'; localAddr: string }
  | { ev: 'error'; message: string }
  | { ev: 'path'; path: TailnetPathStatus }
  | { ev: 'dial-error'; message: string; path?: TailnetPathStatus };

/** Parse one `rp-tsnet` stdout line; undefined for anything that is not a known event. */
export function parseTsnetHelperLine(line: string, at: Date = new Date()): TsnetHelperEvent | undefined {
  let ev: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    ev = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  switch (ev.ev) {
    case 'auth-url':
      return typeof ev.url === 'string' ? { ev: 'auth-url', url: ev.url } : undefined;
    case 'ready':
      return typeof ev.localAddr === 'string' ? { ev: 'ready', localAddr: ev.localAddr } : undefined;
    case 'error':
      return typeof ev.message === 'string' ? { ev: 'error', message: ev.message } : undefined;
    case 'path': {
      const path = parseTailnetPathEvent(ev, at);
      return path ? { ev: 'path', path } : undefined;
    }
    case 'dial-error': {
      if (typeof ev.message !== 'string') return undefined;
      const path = parseTailnetPathEvent(ev.path, at);
      return { ev: 'dial-error', message: ev.message, ...(path ? { path } : {}) };
    }
    default:
      return undefined;
  }
}

/** Passes at most `burst` calls per `windowMs`; reports how many it dropped with the next one passed. */
export function rateLimiter(burst: number, windowMs: number, now: () => number = Date.now) {
  let from = 0;
  let count = 0;
  let dropped = 0;
  return (): { ok: boolean; dropped: number } => {
    const t = now();
    if (t - from >= windowMs) {
      from = t;
      count = 0;
    }
    if (count >= burst) {
      dropped++;
      return { ok: false, dropped: 0 };
    }
    count++;
    const d = dropped;
    dropped = 0;
    return { ok: true, dropped: d };
  };
}

/**
 * Open an app-local userspace tailnet TCP forwarder for `remoteUrl` (e.g. `wss://rpchat-server.tail.ts.net:47841/ws`).
 * Resolves once `rp-tsnet dial` is ready and returns the loopback URL to connect to. The helper keeps
 * running (and reporting through `onPath`, `onDialError`, `onLog` and `onExit`) until `close()`.
 */
export async function openDesktopTailnetTunnel(opts: {
  remoteUrl: string;
  stateDir: string;
  hostname: string;
  controlUrl?: string;
  authKey?: string;
  onAuthUrl?: (url: string) => void;
  /** The helper's route to the server changed (or was asked for). */
  onPath?: (path: TailnetPathStatus) => void;
  /** A connection through the tunnel could not reach the server. */
  onDialError?: (message: string, path?: TailnetPathStatus) => void;
  /** A tsnet log line worth keeping (already filtered and rate-limited by the helper; limited again here). */
  onLog?: (line: string) => void;
  /** The helper exited (after it was ready, and not through `close()`). */
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  timeoutMs?: number;
}): Promise<TailnetTunnelHandle> {
  const bin = findDesktopTsnetBinary();
  if (!bin) {
    throw new Error('This build has no rp-tsnet; reinstall RPChat (developers: build it with `pnpm build:tsnet`)');
  }

  const parsed = new URL(opts.remoteUrl);
  const port = parsed.port || (parsed.protocol === 'wss:' ? '443' : '80');
  const remoteHostPort = `${parsed.hostname}:${port}`;

  fs.mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  const args = [
    'dial',
    '--state',
    opts.stateDir,
    '--hostname',
    opts.hostname,
    '--remote',
    remoteHostPort,
    '--listen',
    '127.0.0.1:0',
  ];
  if (opts.controlUrl) args.push('--control-url', opts.controlUrl);
  if (opts.authKey) args.push('--auth-key', opts.authKey);

  const proc: ChildProcess = spawn(bin, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  });
  proc.stdin?.on('error', () => undefined);

  let exited = false;
  let closing = false;
  proc.once('exit', (code, signal) => {
    exited = true;
    if (ready && !closing) opts.onExit?.(code, signal);
  });

  const killProc = async (): Promise<void> => {
    closing = true;
    if (exited || proc.killed) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* ignore */
        }
        resolve();
      }, 2000);
      t.unref?.();
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(t);
        resolve();
      }
    });
  };

  const logLimit = rateLimiter(30, 60_000);
  let errBuf = '';
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    errBuf += chunk;
    let nl = errBuf.indexOf('\n');
    while (nl !== -1) {
      const line = errBuf.slice(0, nl).trim();
      errBuf = errBuf.slice(nl + 1);
      nl = errBuf.indexOf('\n');
      if (!line || !opts.onLog) continue;
      const { ok, dropped } = logLimit();
      if (!ok) continue;
      if (dropped > 0) opts.onLog(`(${dropped} rp-tsnet log lines dropped)`);
      opts.onLog(line);
    }
    if (errBuf.length > 64 * 1024) errBuf = '';
  });

  let ready = false;
  let onReady: ((addr: string) => void) | undefined;
  let onFail: ((err: Error) => void) | undefined;
  const handleEvent = (ev: TsnetHelperEvent): void => {
    switch (ev.ev) {
      case 'auth-url':
        opts.onAuthUrl?.(ev.url);
        return;
      case 'ready':
        onReady?.(ev.localAddr);
        return;
      case 'error':
        if (!ready) onFail?.(new Error(`rp-tsnet error: ${ev.message}`));
        else opts.onLog?.(`error: ${ev.message}`);
        return;
      case 'path':
        opts.onPath?.(ev.path);
        return;
      case 'dial-error':
        opts.onDialError?.(ev.message, ev.path);
        return;
    }
  };

  let outBuf = '';
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (chunk: string) => {
    outBuf += chunk;
    let nl = outBuf.indexOf('\n');
    while (nl !== -1) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      nl = outBuf.indexOf('\n');
      if (!line) continue;
      const ev = parseTsnetHelperLine(line);
      if (ev) handleEvent(ev);
    }
    if (outBuf.length > 64 * 1024) outBuf = '';
  });

  const localAddr = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      void killProc();
      reject(new Error('Timed out waiting for embedded tailnet (rp-tsnet) to come up'));
    }, opts.timeoutMs ?? 60_000);
    timer.unref?.();
    onReady = (addr) => {
      clearTimeout(timer);
      ready = true;
      resolve(addr);
    };
    onFail = (err) => {
      clearTimeout(timer);
      void killProc();
      reject(err);
    };
    proc.once('exit', (code) => {
      clearTimeout(timer);
      if (!ready) reject(new Error(`rp-tsnet exited before ready (code=${String(code)})`));
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      if (!ready) reject(err);
    });
  });

  const localUrl = `${parsed.protocol}//${localAddr}${parsed.pathname}${parsed.search}`;
  return {
    localUrl,
    close: killProc,
    isAlive: () => !exited && !closing,
    command: (cmd) => {
      if (exited || closing || !proc.stdin || proc.stdin.destroyed) return;
      try {
        proc.stdin.write(`${cmd}\n`);
      } catch {
        /* the helper is going away */
      }
    },
  };
}
