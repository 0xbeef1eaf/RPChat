/**
 * Opt-in: the real bundled engine (`RP_TOY_ENGINE_IT=1` after `pnpm build:native` fetched it).
 * Starts it, checks it listens on loopback only, connects `sdk.toys` to it, and stops it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { DEFAULT_TOYS_SETTINGS } from '@rp/shared';
import { ToyEngine, findToyEngineBinary } from './toy-engine.js';
import { ToysHandler } from './toys.js';

const binary = findToyEngineBinary({ env: process.env, resourcesDirs: [path.resolve(__dirname, '../../../resources')], exists: (f) => fs.existsSync(f) });
const run = process.env['RP_TOY_ENGINE_IT'] === '1' && binary !== null;

function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
  });
}

describe.skipIf(!run)('the real intiface-engine', () => {
  it('starts on loopback, answers sdk.toys, and stops', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toy-engine-it-'));
    const engine = new ToyEngine({ findBinary: () => binary, stateDir });
    const handler = new ToysHandler({ settings: async () => ({ ...DEFAULT_TOYS_SETTINGS, enabled: true }), engine });
    try {
      // Loopback only: the port answers on 127.0.0.1 and refuses this machine's LAN address. (Checked
      // before connecting: the engine takes one client and stops listening while it has it.)
      const port = Number(new URL(await engine.ensureRunning()).port);
      expect(await reachable('127.0.0.1', port)).toBe(true);
      const lan = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal);
      if (lan) expect(await reachable(lan.address, port)).toBe(false);
      const status = await handler.connect();
      expect(status).toMatchObject({ connected: true, serverName: 'RPChat', connection: 'builtin', engine: { state: 'running' } });
      expect((await handler.scan()).scanning).toBe(true);
      expect(await handler.stopAll()).toMatchObject({ sent: true });
    } finally {
      await handler.dispose();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
    expect(engine.info().state).toBe('stopped');
  }, 20_000);
});
