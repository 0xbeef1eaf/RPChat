/**
 * The server's own speech: speech to text (Parakeet TDT) and text to speech (Chatterbox Turbo),
 * run by the `rp-speech` binary (native/speech) over JSON lines on stdin/stdout. The process starts
 * on the first request, loads each model when it is first needed (downloading it into
 * `<dataDir>/speech/models` the first time), and is stopped after a while idle to give its
 * memory back. A crash fails the requests in flight; the next request starts it again.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { RpError } from '@rp/shared';

/** What `rp-speech` speaks; a binary answering another version is not used. */
export const SPEECH_PROTOCOL_VERSION = 2;
/** Free the models after this long without a request. */
const DEFAULT_IDLE_MS = 10 * 60_000;
/** Generous: the first request may download a model (about 1 GB) before it runs. */
const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 60_000;
const READY_TIMEOUT_MS = 30_000;

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Locates the `rp-speech` binary: explicit, `RP_SPEECH_BIN`, next to the server, the cargo build, then PATH. */
export function findSpeechBinary(explicit?: string): string | undefined {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (process.env.RP_SPEECH_BIN) candidates.push(process.env.RP_SPEECH_BIN);
  candidates.push(
    path.resolve(HERE, '..', 'bin', 'rp-speech'),
    path.resolve(HERE, '..', '..', '..', 'native', 'speech', 'target', 'release', 'rp-speech'),
    '/usr/local/bin/rp-speech',
    '/usr/bin/rp-speech',
  );
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) if (dir) candidates.push(path.join(dir, 'rp-speech'));
  return candidates.find((c) => {
    try {
      return fs.statSync(c).isFile();
    } catch {
      return false;
    }
  });
}

export interface Transcript {
  text: string;
  /** The language the model heard, when it says. */
  language: string | null;
  durationMs: number;
}

/** A stretch of a line and the clip it is said with (the voice, in one mood). */
export interface SpeakPart {
  text: string;
  /** A few seconds of clean speech (wav, flac, mp3, m4a, ogg). */
  reference: string;
}

export interface SpeakOptions {
  /** Same seed, same delivery of a line. */
  seed?: number;
  /** 0 is greedy; upstream's default is 0.8. */
  temperature?: number;
}

export interface Spoken {
  file: string;
  durationMs: number;
  sampleRate: number;
}

export interface SpeechServiceOptions {
  /** Where the models live (`<dataDir>/speech/models`). */
  modelsDir: string;
  /** The binary; found with `findSpeechBinary` when omitted. */
  binary?: string;
  /** Runs this instead of the binary (tests): `[command, ...args]`. */
  command?: string[];
  /** ONNX Runtime threads (default: all cores). */
  threads?: number;
  idleMs?: number;
  requestTimeoutMs?: number;
  /** Extra environment for the binary (`RP_TTS_PRECISION`, `HF_TOKEN`, `RP_SPEECH_OFFLINE`). */
  env?: Record<string, string>;
  logger?: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
}

interface Pending {
  child: ChildProcessWithoutNullStreams;
  resolve(v: Record<string, unknown>): void;
  reject(e: Error): void;
  timer: NodeJS.Timeout;
}

export class SpeechService {
  private child: ChildProcessWithoutNullStreams | undefined;
  private starting: Promise<ChildProcessWithoutNullStreams> | undefined;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly command: string[] | undefined;

  constructor(private readonly opts: SpeechServiceOptions) {
    const bin = opts.command ? undefined : findSpeechBinary(opts.binary);
    this.command = opts.command ?? (bin ? [bin] : undefined);
  }

  /** Whether there is a binary to run. */
  get available(): boolean {
    return this.command !== undefined;
  }

  /** Speech to text of an audio file on this machine. */
  async transcribe(file: string, opts: { language?: string } = {}): Promise<Transcript> {
    const r = await this.request({ op: 'transcribe', file, ...(opts.language ? { language: opts.language } : {}) });
    return {
      text: typeof r.text === 'string' ? r.text : '',
      language: typeof r.language === 'string' ? r.language : null,
      durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0,
    };
  }

  /** Text to speech into one wav file at `out`, each part in the voice of its own clip. */
  async speak(parts: SpeakPart[], out: string, opts: SpeakOptions = {}): Promise<Spoken> {
    const r = await this.request({
      op: 'speak',
      parts: parts.map((p) => ({ text: p.text, reference: p.reference })),
      out,
      ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    });
    return { file: out, durationMs: typeof r.durationMs === 'number' ? r.durationMs : 0, sampleRate: typeof r.sampleRate === 'number' ? r.sampleRate : 0 };
  }

  /** Downloads the models now rather than on first use. */
  async prepare(models: Array<'stt' | 'tts'> = ['stt', 'tts']): Promise<void> {
    await this.request({ op: 'prepare', models });
  }

  async stop(): Promise<void> {
    clearTimeout(this.idleTimer);
    const child = this.child ?? (await this.starting?.catch(() => undefined));
    this.child = undefined;
    this.starting = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 3000);
      child.once('exit', () => {
        clearTimeout(kill);
        resolve();
      });
      child.stdin.end();
      child.kill('SIGTERM');
    });
  }

  private async request(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.command) throw new RpError('CAPABILITY_FAILED', 'the server has no speech engine: build it with `pnpm build:speech` or set RP_SPEECH_BIN');
    const child = await this.process();
    clearTimeout(this.idleTimer);
    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpError('CAPABILITY_FAILED', `speech ${String(body.op)} timed out`));
        // A stuck model: start over next time.
        if (this.child === child) this.child = undefined;
        child.kill('SIGKILL');
      }, this.opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
      this.pending.set(id, { child, resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    }).finally(() => this.armIdle());
  }

  private armIdle(): void {
    clearTimeout(this.idleTimer);
    if (this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => void this.stop(), this.opts.idleMs ?? DEFAULT_IDLE_MS);
    this.idleTimer.unref();
  }

  private process(): Promise<ChildProcessWithoutNullStreams> {
    if (this.child && this.child.exitCode === null) return Promise.resolve(this.child);
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private start(): Promise<ChildProcessWithoutNullStreams> {
    const [cmd, ...args] = this.command!;
    fs.mkdirSync(this.opts.modelsDir, { recursive: true });
    const child = spawn(cmd!, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        RP_SPEECH_MODELS: this.opts.modelsDir,
        ...(this.opts.threads ? { RP_SPEECH_THREADS: String(this.opts.threads) } : {}),
        ...this.opts.env,
      },
    });
    const log = this.opts.logger;
    createInterface({ input: child.stderr }).on('line', (line) => log?.info(line.startsWith('[speech]') ? line : `[speech] ${line}`));
    return new Promise((resolve, reject) => {
      let ready = false;
      const fail = (err: Error) => {
        for (const [id, p] of this.pending) {
          if (p.child !== child) continue;
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(err);
        }
        if (this.child === child) this.child = undefined;
        if (!ready) reject(err);
      };
      const readyTimer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new RpError('CAPABILITY_FAILED', 'the speech engine did not start'));
      }, READY_TIMEOUT_MS);
      child.on('error', (err) => {
        clearTimeout(readyTimer);
        fail(new RpError('CAPABILITY_FAILED', `the speech engine could not run: ${err.message}`));
      });
      child.on('exit', (code, signal) => {
        clearTimeout(readyTimer);
        if (code !== 0 && signal !== 'SIGTERM') log?.warn(`[speech] the engine exited (${signal ?? code})`);
        fail(new RpError('CAPABILITY_FAILED', 'the speech engine stopped'));
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          log?.warn(`[speech] unreadable line: ${line.slice(0, 200)}`);
          return;
        }
        if (!ready) {
          clearTimeout(readyTimer);
          if (msg.ready !== true || msg.version !== SPEECH_PROTOCOL_VERSION) {
            child.kill('SIGKILL');
            fail(new RpError('CAPABILITY_FAILED', `the speech engine speaks protocol ${String(msg.version)}, the server ${SPEECH_PROTOCOL_VERSION}: rebuild it`));
            return;
          }
          ready = true;
          this.child = child;
          resolve(child);
          return;
        }
        const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
        if (!p) return;
        this.pending.delete(msg.id as number);
        clearTimeout(p.timer);
        if (msg.ok === true) p.resolve(msg);
        else p.reject(new RpError('CAPABILITY_FAILED', typeof msg.error === 'string' ? msg.error : 'speech failed'));
      });
    });
  }
}
