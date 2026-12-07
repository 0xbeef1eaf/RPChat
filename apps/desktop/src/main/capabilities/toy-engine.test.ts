import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToyEngine, ToyEngineError, engineArgs, findToyEngineBinary } from './toy-engine.js';
import type { EngineProcess, ToyEngineDeps } from './toy-engine.js';

/** A child process stand-in: records signals, exits when told to (or on SIGTERM unless stubborn). */
class FakeProcess extends EventEmitter implements EngineProcess {
  exitCode: number | null = null;
  readonly signals: string[] = [];
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  constructor(
    readonly pid: number,
    private readonly stubborn = false,
  ) {
    super();
  }
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (signal === 'SIGKILL' || !this.stubborn) queueMicrotask(() => this.exit(null, signal));
    return true;
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code ?? 1;
    this.emit('exit', code, signal);
  }
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'toy-engine-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function setup(over: Partial<ToyEngineDeps> & { stubborn?: boolean; failStart?: 'exit' | 'timeout' } = {}) {
  const spawned: Array<{ command: string; args: string[]; cwd: string; proc: FakeProcess }> = [];
  let nextPort = 50_000;
  let nextPid = 1000;
  const engine = new ToyEngine({
    findBinary: () => '/opt/rpchat/resources/bin/intiface-engine',
    stateDir: dir,
    spawn: (command, args, opts) => {
      const proc = new FakeProcess(++nextPid, over.stubborn);
      spawned.push({ command, args, cwd: opts.cwd, proc });
      return proc;
    },
    freePort: async () => ++nextPort,
    waitForPort: async (_port, _timeout, exited) => {
      const last = spawned.at(-1)!.proc;
      if (over.failStart === 'exit') {
        last.stderr.write('\u001b[31mERROR\u001b[0m bluetooth: no adapter\n');
        await new Promise((r) => setImmediate(r));
        last.exit(101);
      }
      if (over.failStart) throw new Error(exited() ? 'exited' : 'timeout');
    },
    stopGraceMs: 20,
    ...over,
  });
  return { engine, spawned };
}

describe('engineArgs', () => {
  it('listens on loopback only, with only the desktop hardware managers', () => {
    const args = engineArgs(41234);
    expect(args.slice(0, 2)).toEqual(['--websocket-listen-address', '127.0.0.1:41234']);
    expect(args).not.toContain('--websocket-use-all-interfaces');
    expect(args).not.toContain('--websocket-port');
    expect(args).toEqual(expect.arrayContaining(['--use-bluetooth-le', '--use-serial', '--use-lovense-dongle-hid', '--use-lovense-dongle-serial']));
    for (const off of ['--broadcast-server-mdns', '--repeater', '--rest-api-port', '--use-device-websocket-server', '--use-lovense-connect', '--frontend-websocket-port']) expect(args).not.toContain(off);
  });
});

describe('findToyEngineBinary', () => {
  it('prefers RP_INTIFACE_ENGINE, then resources/bin', () => {
    const exists = (f: string) => f === '/env/engine' || f === path.join('/res', 'bin', 'intiface-engine');
    expect(findToyEngineBinary({ env: { RP_INTIFACE_ENGINE: '/env/engine' }, resourcesDirs: ['/res'], exists })).toBe('/env/engine');
    expect(findToyEngineBinary({ env: {}, resourcesDirs: ['/nope', '/res'], exists })).toBe(path.join('/res', 'bin', 'intiface-engine'));
    expect(findToyEngineBinary({ env: {}, resourcesDirs: ['/nope'], exists })).toBeNull();
  });
});

describe('ToyEngine', () => {
  it('spawns the binary with loopback-only args in its state dir and reports the address', async () => {
    const { engine, spawned } = setup();
    expect(engine.info()).toEqual({ state: 'stopped' });
    const url = await engine.ensureRunning();
    expect(url).toBe('ws://127.0.0.1:50001');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ command: '/opt/rpchat/resources/bin/intiface-engine', cwd: dir, args: engineArgs(50001) });
    expect(engine.info()).toEqual({ state: 'running' });
    expect(fs.readFileSync(path.join(dir, 'engine.pid'), 'utf8')).toBe('1001');
    // Running: no second process, also when asked twice at once.
    await Promise.all([engine.ensureRunning(), engine.ensureRunning()]);
    expect(spawned).toHaveLength(1);
  });

  it('a missing binary is a clear error, not a spawn failure', async () => {
    const { engine, spawned } = setup({ findBinary: () => null });
    const err = await engine.ensureRunning().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToyEngineError);
    expect(err).toMatchObject({ reason: 'missing', message: expect.stringMatching(/does not include the toy engine/) });
    expect(spawned).toHaveLength(0);
    expect(engine.info()).toMatchObject({ state: 'missing' });
  });

  it('an engine that quits while starting fails with its last error line', async () => {
    const { engine } = setup({ failStart: 'exit' });
    await expect(engine.ensureRunning()).rejects.toMatchObject({ reason: 'failed', message: expect.stringMatching(/quit while starting: ERROR bluetooth: no adapter/) });
    expect(engine.info().state).toBe('failed');
  });

  it('an engine that never listens is killed and reported', async () => {
    const { engine, spawned } = setup({ failStart: 'timeout', startTimeoutMs: 5 });
    await expect(engine.ensureRunning()).rejects.toThrow(/did not start within/);
    expect(spawned[0]!.proc.signals).toContain('SIGKILL');
  });

  it('restarts after a crash on a new port', async () => {
    const { engine, spawned } = setup();
    await engine.ensureRunning();
    spawned[0]!.proc.exit(139, 'SIGSEGV');
    expect(engine.info()).toMatchObject({ state: 'failed', error: expect.stringMatching(/stopped unexpectedly \(SIGSEGV\)/) });
    expect(engine.url).toBeNull();
    expect(await engine.ensureRunning()).toBe('ws://127.0.0.1:50002');
    expect(spawned).toHaveLength(2);
  });

  it('stop sends SIGTERM, removes the pid file, and a stubborn engine gets SIGKILL', async () => {
    const { engine, spawned } = setup();
    await engine.ensureRunning();
    await engine.stop();
    expect(spawned[0]!.proc.signals).toEqual(['SIGTERM']);
    expect(engine.info()).toEqual({ state: 'stopped' });
    expect(fs.existsSync(path.join(dir, 'engine.pid'))).toBe(false);

    const stubborn = setup({ stubborn: true });
    await stubborn.engine.ensureRunning();
    await stubborn.engine.stop();
    expect(stubborn.spawned[0]!.proc.signals).toEqual(['SIGTERM', 'SIGKILL']);
    // Stopping a stopped engine is a no-op.
    await stubborn.engine.stop();
  });

  it('ends an engine left over from a crashed run before starting, but only if it is one', async () => {
    fs.writeFileSync(path.join(dir, 'engine.pid'), '4242');
    const killed: number[] = [];
    const { engine } = setup({ isEngine: (pid) => pid === 4242, killPid: (pid) => killed.push(pid) });
    await engine.ensureRunning();
    expect(killed).toEqual([4242]);

    fs.writeFileSync(path.join(dir, 'engine.pid'), '777');
    const other: number[] = [];
    const second = setup({ isEngine: () => false, killPid: (pid) => other.push(pid) });
    await second.engine.ensureRunning();
    expect(other).toEqual([]);
  });
});
