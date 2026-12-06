/**
 * The built-in toy connection: rpchat runs the bundled Intiface Engine (the headless Buttplug
 * server, BSD-3, from github.com/buttplugio/buttplug) itself, so pairing a Bluetooth toy needs no
 * other app. `sdk.toys` then talks to it with the same Buttplug client it uses for an external
 * Intiface server (`buttplug.ts`).
 *
 * - The engine listens on `127.0.0.1:<free port>` only (`--websocket-listen-address`), never on
 *   every interface, and only with the device managers a desktop needs: Bluetooth LE, USB serial
 *   and the Lovense USB dongle (HID and serial). No mDNS, no repeater, no REST API, no device
 *   websocket server.
 * - It runs while the module is on with the built-in connection; `stop()` ends it (switched off,
 *   switched to an external server, app quit). A crash surfaces as the client's socket closing, and
 *   the handler's reconnect (with backoff) starts it again through `ensureRunning()`.
 * - Its pid is written to `<stateDir>/engine.pid`, so an engine left behind by a crashed app (which
 *   would still hold the Bluetooth connection to the toy) is ended on the next start.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ToyEngineState } from '@rp/shared';

/** Upstream release the build fetches (scripts/build-native.mjs pins the same version). */
export const TOY_ENGINE_VERSION = '5.0.4';
export const TOY_ENGINE_BINARY = process.platform === 'win32' ? 'intiface-engine.exe' : 'intiface-engine';
/** How long a fresh engine may take to accept connections. */
export const TOY_ENGINE_START_TIMEOUT_MS = 10_000;
/** After SIGTERM, how long before SIGKILL. */
export const TOY_ENGINE_STOP_GRACE_MS = 3000;
const OUTPUT_TAIL_LINES = 30;

/** The part of a child process the manager uses (a fake in tests). */
export interface EngineProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  stdout?: NodeJS.ReadableStream | null;
  stderr?: NodeJS.ReadableStream | null;
}

export interface ToyEngineDeps {
  /** The engine binary, or null when this build does not carry one. */
  findBinary(): string | null;
  /** Where the pid file lives (userData/toys). */
  stateDir: string;
  spawn?: (command: string, args: string[], opts: { cwd: string }) => EngineProcess;
  /** A free loopback port. */
  freePort?: () => Promise<number>;
  /** Resolves once something accepts TCP connections on 127.0.0.1:port. */
  waitForPort?: (port: number, timeoutMs: number, exited: () => boolean) => Promise<void>;
  /** Is `pid` an engine we started (pid-file cleanup)? Reads /proc on Linux by default. */
  isEngine?: (pid: number) => boolean;
  killPid?: (pid: number) => void;
  logger?: { info(msg: string): void; warn(msg: string, err?: unknown): void };
  startTimeoutMs?: number;
  stopGraceMs?: number;
}

/** Thrown when the engine cannot run; `message` is already plain words for the user. */
export class ToyEngineError extends Error {
  constructor(
    message: string,
    readonly reason: 'missing' | 'failed',
  ) {
    super(message);
    this.name = 'ToyEngineError';
  }
}

/** The command line: loopback only, and only the hardware managers a desktop needs. Pure. */
export function engineArgs(port: number): string[] {
  return [
    '--websocket-listen-address',
    `127.0.0.1:${port}`,
    '--server-name',
    'RPChat',
    '--log',
    'info',
    '--use-bluetooth-le',
    '--use-serial',
    '--use-lovense-dongle-hid',
    '--use-lovense-dongle-serial',
  ];
}

function defaultSpawn(command: string, args: string[], opts: { cwd: string }): EngineProcess {
  return nodeSpawn(command, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }) as ChildProcess;
}

function defaultFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('no free port'))));
    });
  });
}

async function defaultWaitForPort(port: number, timeoutMs: number, exited: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (exited()) throw new Error('exited');
    const ok = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 150));
  }
}

function defaultIsEngine(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0]!.endsWith('intiface-engine');
  } catch {
    return false;
  }
}

/** Find the bundled binary: `RP_INTIFACE_ENGINE`, then `<resources>/bin/`. */
export function findToyEngineBinary(opts: { env: NodeJS.ProcessEnv; resourcesDirs: string[]; exists: (file: string) => boolean }): string | null {
  const override = opts.env['RP_INTIFACE_ENGINE'];
  if (override && opts.exists(override)) return override;
  for (const dir of opts.resourcesDirs) {
    const file = path.join(dir, 'bin', TOY_ENGINE_BINARY);
    if (opts.exists(file)) return file;
  }
  return null;
}

export class ToyEngine {
  private child: EngineProcess | undefined;
  private port = 0;
  private starting: Promise<string> | undefined;
  private stopping: Promise<void> | undefined;
  private state: ToyEngineState = 'stopped';
  private error: string | undefined;
  private tail: string[] = [];
  private staleChecked = false;

  constructor(private readonly deps: ToyEngineDeps) {}

  /** For Settings → Toys. */
  info(): { state: ToyEngineState; error?: string } {
    return { state: this.state, ...(this.error ? { error: this.error } : {}) };
  }

  /** The engine's WebSocket address while it runs. */
  get url(): string | null {
    return this.state === 'running' && this.port > 0 ? `ws://127.0.0.1:${this.port}` : null;
  }

  /** Start the engine unless it runs; resolves to its WebSocket address. Throws `ToyEngineError`. */
  async ensureRunning(): Promise<string> {
    if (this.stopping) await this.stopping;
    const url = this.url;
    if (url && this.child && this.child.exitCode === null) return url;
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** End the engine (SIGTERM, SIGKILL after the grace period). Never throws. */
  stop(): Promise<void> {
    const child = this.child;
    if (!child) {
      this.state = this.state === 'missing' ? 'missing' : 'stopped';
      return Promise.resolve();
    }
    this.stopping ??= new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.on('exit', finish);
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
        // Do not wait forever for an exit event that may never come.
        setTimeout(finish, 500);
      }, this.deps.stopGraceMs ?? TOY_ENGINE_STOP_GRACE_MS);
      if (child.exitCode !== null) finish();
      else {
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
        }
      }
    }).finally(() => {
      this.stopping = undefined;
      if (this.child === child) this.child = undefined;
      this.state = 'stopped';
      this.error = undefined;
      this.removePidFile();
      this.deps.logger?.info('[toys] built-in engine stopped');
    });
    return this.stopping;
  }

  /** Synchronous last resort for process exit: no waiting, just the signal. */
  killNow(): void {
    try {
      this.child?.kill('SIGKILL');
    } catch {
      // gone
    }
    this.removePidFile();
  }

  private async start(): Promise<string> {
    const binary = this.deps.findBinary();
    if (!binary) {
      this.state = 'missing';
      this.error = 'This build of RPChat does not include the toy engine (intiface-engine). Use an external Intiface server under Advanced, or install a release build.';
      throw new ToyEngineError(this.error, 'missing');
    }
    this.endStale();
    this.state = 'starting';
    this.error = undefined;
    this.tail = [];
    let port: number;
    try {
      port = await (this.deps.freePort ?? defaultFreePort)();
    } catch (err) {
      return this.fail(`Could not find a free local port for the toy engine: ${err instanceof Error ? err.message : String(err)}`);
    }
    const args = engineArgs(port);
    fs.mkdirSync(this.deps.stateDir, { recursive: true });
    let child: EngineProcess;
    try {
      child = (this.deps.spawn ?? defaultSpawn)(binary, args, { cwd: this.deps.stateDir });
    } catch (err) {
      return this.fail(`Could not start the toy engine: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.child = child;
    this.port = port;
    let exited = false;
    let spawnError: string | undefined;
    child.on('error', (err) => {
      spawnError = err.message;
      exited = true;
    });
    child.on('exit', (code, signal) => {
      exited = true;
      if (this.child !== child) return;
      this.child = undefined;
      this.removePidFile();
      if (this.stopping) return;
      // Ended on its own: the client notices its socket closing and reconnects, which starts it again.
      this.state = 'failed';
      this.error = `The toy engine stopped unexpectedly (${signal ?? `exit code ${code}`})${this.tailHint()}`;
      this.deps.logger?.warn(`[toys] ${this.error}`);
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk: Buffer | string) => this.record(chunk.toString()));
    }
    if (child.pid !== undefined) this.writePidFile(child.pid);
    try {
      await (this.deps.waitForPort ?? defaultWaitForPort)(port, this.deps.startTimeoutMs ?? TOY_ENGINE_START_TIMEOUT_MS, () => exited || child.exitCode !== null);
    } catch {
      if (spawnError) return this.fail(`Could not start the toy engine: ${spawnError}`);
      if (exited || child.exitCode !== null) return this.fail(`The toy engine quit while starting${this.tailHint()}`);
      try {
        child.kill('SIGKILL');
      } catch {
        // gone
      }
      return this.fail(`The toy engine did not start within ${Math.round((this.deps.startTimeoutMs ?? TOY_ENGINE_START_TIMEOUT_MS) / 1000)} seconds${this.tailHint()}`);
    }
    if (this.child !== child) return this.fail('The toy engine was stopped while starting');
    this.state = 'running';
    this.deps.logger?.info(`[toys] built-in engine ${TOY_ENGINE_VERSION} listening on 127.0.0.1:${port} (pid ${child.pid ?? '?'})`);
    return `ws://127.0.0.1:${port}`;
  }

  private fail(message: string): never {
    this.state = 'failed';
    this.error = message;
    this.deps.logger?.warn(`[toys] ${message}`);
    throw new ToyEngineError(message, 'failed');
  }

  private record(text: string): void {
    // Strip ANSI colour codes; keep the last few lines for error messages.
    // eslint-disable-next-line no-control-regex
    for (const line of text.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.tail.push(line.trim());
      if (/\b(ERROR|WARN)\b/.test(line)) this.deps.logger?.info(`[toys] engine: ${line.trim()}`);
    }
    if (this.tail.length > OUTPUT_TAIL_LINES) this.tail.splice(0, this.tail.length - OUTPUT_TAIL_LINES);
  }

  private tailHint(): string {
    const last = [...this.tail].reverse().find((l) => /error/i.test(l)) ?? this.tail[this.tail.length - 1];
    return last ? `: ${last}` : '';
  }

  private get pidFile(): string {
    return path.join(this.deps.stateDir, 'engine.pid');
  }

  private writePidFile(pid: number): void {
    try {
      fs.writeFileSync(this.pidFile, String(pid));
    } catch (err) {
      this.deps.logger?.warn('[toys] could not write the engine pid file', err);
    }
  }

  private removePidFile(): void {
    try {
      fs.rmSync(this.pidFile, { force: true });
    } catch {
      // nothing to do
    }
  }

  /** An engine a crashed app left running still holds the toy's Bluetooth link: end it. */
  private endStale(): void {
    if (this.staleChecked) return;
    this.staleChecked = true;
    let pid: number;
    try {
      pid = Number(fs.readFileSync(this.pidFile, 'utf8').trim());
    } catch {
      return;
    }
    this.removePidFile();
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
    if (!(this.deps.isEngine ?? defaultIsEngine)(pid)) return;
    try {
      (this.deps.killPid ?? ((p: number) => process.kill(p, 'SIGKILL')))(pid);
      this.deps.logger?.info(`[toys] ended a toy engine left over from an earlier run (pid ${pid})`);
    } catch {
      // already gone
    }
  }
}
