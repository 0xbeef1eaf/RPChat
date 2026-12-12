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
}

/**
 * Open an app-local userspace tailnet TCP forwarder for `remoteUrl` (e.g. `wss://rpchat-server.tail.ts.net:47841/ws`).
 * Resolves once `rp-tsnet dial` is ready and returns the loopback URL to connect to.
 */
export async function openDesktopTailnetTunnel(opts: {
  remoteUrl: string;
  stateDir: string;
  hostname: string;
  controlUrl?: string;
  authKey?: string;
  onAuthUrl?: (url: string) => void;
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
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  });

  const killProc = async (): Promise<void> => {
    if (proc.killed) return;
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

  const localAddr = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      void killProc();
      reject(new Error('Timed out waiting for embedded tailnet (rp-tsnet) to come up'));
    }, opts.timeoutMs ?? 60_000);
    timer.unref?.();

    let buf = '';
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const ev = JSON.parse(line) as Record<string, unknown>;
            if (ev.ev === 'auth-url' && typeof ev.url === 'string') {
              opts.onAuthUrl?.(ev.url);
            } else if (ev.ev === 'ready' && typeof ev.localAddr === 'string') {
              clearTimeout(timer);
              resolve(ev.localAddr);
              return;
            } else if (ev.ev === 'error' && typeof ev.message === 'string') {
              clearTimeout(timer);
              void killProc();
              reject(new Error(`rp-tsnet error: ${ev.message}`));
              return;
            }
          } catch {
            /* ignore non-JSON line */
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`rp-tsnet exited before ready (code=${String(code)})`));
    });
  });

  const localUrl = `${parsed.protocol}//${localAddr}${parsed.pathname}${parsed.search}`;
  return {
    localUrl,
    close: killProc,
  };
}
