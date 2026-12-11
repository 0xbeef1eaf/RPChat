import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { ServerConnectionStatus } from '@rp/shared';
import { DesktopServerClient } from './server-client.js';

/** A bare server speaking just enough of the protocol: welcome + config.sync on hello. */
async function fakeServer(opts: { silent?: boolean } = {}) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const sockets: WebSocket[] = [];
  let hellos = 0;
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { t: string };
      if (frame.t !== 'hello') return;
      hellos++;
      ws.send(JSON.stringify({ t: 'welcome', name: 'Fake', serverTime: Date.now() }));
      if (!opts.silent) ws.send(JSON.stringify({ t: 'config.sync', revision: 1, settings: {}, restrictions: {}, app: {}, managed: [] }));
    });
  });
  const port = (): number => (wss.address() as { port: number }).port;
  return {
    wss,
    url: () => `ws://127.0.0.1:${port()}/ws`,
    hellos: () => hellos,
    live: () => sockets.filter((s) => s.readyState === WebSocket.OPEN),
    close: () => new Promise<void>((r) => {
      for (const s of sockets) s.terminate();
      wss.close(() => r());
    }),
  };
}

function pairedClientDir(url: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-desktop-reconnect-'));
  fs.writeFileSync(
    path.join(dir, 'server-connection.json'),
    JSON.stringify({ version: 2, config: { endpoints: [url], token: 'tok', serverName: 'Fake', deviceId: 'desktop-test', deviceName: 'Test' } }),
  );
  return dir;
}

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('DesktopServerClient reconnects', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(opts: { silent?: boolean } = {}) {
    const server = await fakeServer(opts);
    const dir = pairedClientDir(server.url());
    const client = new DesktopServerClient({ userData: dir, appVersion: '0.0.0', ...(opts.silent ? { silenceTimeoutMs: 600 } : {}) });
    const states: ServerConnectionStatus['state'][] = [];
    client.onStatus((s) => states.push(s.state));
    cleanups.push(async () => {
      await client.stop();
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { server, client, states };
  }

  it('leaves `connected` and reconnects after the server says bye on shutdown', async () => {
    const { server, client } = await setup();
    await client.connect();
    expect(server.hellos()).toBe(1);

    server.live()[0]!.send(JSON.stringify({ t: 'bye', reason: 'shutdown' }));
    await until(() => client.status().state !== 'connected');
    expect(client.status().lastError).toBe('The server is restarting');

    await until(() => client.isConnected());
    expect(server.hellos()).toBe(2);
  });

  it('does not fight another process that replaced its connection', async () => {
    const { server, client } = await setup();
    await client.connect();
    server.live()[0]!.send(JSON.stringify({ t: 'bye', reason: 'replaced' }));
    await until(() => client.status().state === 'disconnected');
    await new Promise((r) => setTimeout(r, 2000));
    expect(server.hellos()).toBe(1);
    // The Connect button takes it back.
    await client.connect();
    expect(client.isConnected()).toBe(true);
  });

  it('joins a connect already in flight instead of dialing twice', async () => {
    const { server, client } = await setup();
    const [a, b] = await Promise.all([client.connect(), client.connect()]);
    expect(a.state).toBe('connected');
    expect(b.state).toBe('connected');
    expect(server.hellos()).toBe(1);
    expect(server.live()).toHaveLength(1);
  });

  it('drops a connection that has gone silent and dials again', async () => {
    const { server, client } = await setup({ silent: true });
    await client.connect();
    expect(server.hellos()).toBe(1);
    await until(() => client.status().lastError === 'The server stopped responding');
    await until(() => server.hellos() >= 2);
  });
});
