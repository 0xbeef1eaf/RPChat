/**
 * Local Unix-domain control socket (`<dataDir>/control.sock`, mode `0600`) for headless CLI
 * administration of a running `@rp/server` (e.g. running under `systemd`):
 *
 * - `rpchat-server pair`   -> asks running server for a fresh single-use pairing code & renders QR
 * - `rpchat-server status` -> shows running server URL, tailnet state, TLS fingerprint, clients
 * - `rpchat-server revoke <deviceId>` -> revokes a client from the running server
 */
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

export const CONTROL_SOCKET_NAME = 'control.sock';

export interface ControlRequest {
  cmd: string;
  args?: Record<string, unknown>;
}

export interface ControlResponse {
  ok: boolean;
  result?: unknown;
  error?: string;
}

export function controlSocketPath(dataDir: string): string {
  return path.join(dataDir, CONTROL_SOCKET_NAME);
}

export class ControlServer {
  private server: net.Server | undefined;

  constructor(
    private readonly socketPath: string,
    private readonly handler: (req: ControlRequest) => Promise<unknown>,
  ) {}

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.rmSync(this.socketPath, { force: true });
    } catch {
      /* ignore */
    }

    const server = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        void this.handleLine(socket, line);
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });

    try {
      fs.chmodSync(this.socketPath, 0o600);
    } catch {
      /* best effort */
    }
    this.server = server;
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = undefined;
    }
    try {
      fs.rmSync(this.socketPath, { force: true });
    } catch {
      /* ignore */
    }
  }

  private async handleLine(socket: net.Socket, line: string): Promise<void> {
    let resp: ControlResponse;
    try {
      const req = JSON.parse(line) as ControlRequest;
      if (!req || typeof req.cmd !== 'string') throw new Error('Invalid control request');
      const result = await this.handler(req);
      resp = { ok: true, result };
    } catch (err) {
      resp = { ok: false, error: (err as Error).message };
    }
    try {
      socket.end(`${JSON.stringify(resp)}\n`);
    } catch {
      /* client closed */
    }
  }
}

/** Send one command to a running `@rp/server` over its local Unix control socket. */
export async function sendControlRequest<T = unknown>(
  dataDir: string,
  req: ControlRequest,
  timeoutMs = 5_000,
): Promise<T> {
  const sockPath = controlSocketPath(dataDir);
  return new Promise<T>((resolve, reject) => {
    const socket = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out talking to server at ${sockPath}`));
    }, timeoutMs);
    timer.unref?.();

    let buf = '';
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      const line = buf.slice(0, nl).trim();
      socket.end();
      try {
        const parsed = JSON.parse(line) as ControlResponse;
        if (parsed.ok) resolve(parsed.result as T);
        else reject(new Error(parsed.error ?? 'Control request failed'));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`Could not connect to running rpchat-server (${sockPath}): ${err.message}`));
    });
  });
}
