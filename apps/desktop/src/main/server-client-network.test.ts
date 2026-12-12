import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import type { TailnetPathStatus } from '@rp/shared';
import { DesktopServerClient, type DesktopServerClientLogger } from './server-client.js';
import type { openDesktopTailnetTunnel } from './tailnet-client.js';

type OpenTunnel = typeof openDesktopTailnetTunnel;
type TunnelOpts = Parameters<OpenTunnel>[0];

/**
 * A server that answers hello, and pings with pongs unless `stalled` is set: a stalled server keeps
 * the TCP socket open but nothing comes back, like a tailnet path that died under a VPN.
 */
async function fakeServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  const state = { stalled: false, hellos: 0, pings: 0 };
  const sockets: WebSocket[] = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (raw) => {
      if (state.stalled) return;
      const frame = JSON.parse(raw.toString()) as { t: string; time?: number };
      if (frame.t === 'ping') {
        state.pings++;
        ws.send(JSON.stringify({ t: 'pong', time: frame.time }));
        return;
      }
      if (frame.t !== 'hello') return;
      state.hellos++;
      ws.send(JSON.stringify({ t: 'welcome', name: 'Fake', serverTime: Date.now() }));
      ws.send(JSON.stringify({ t: 'config.sync', revision: 1, settings: {}, restrictions: {}, app: {}, managed: [] }));
    });
  });
  return {
    state,
    url: () => `ws://127.0.0.1:${(wss.address() as { port: number }).port}/ws`,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.terminate();
        wss.close(() => r());
      }),
  };
}

function pairedDir(endpoints: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-desktop-net-'));
  fs.writeFileSync(
    path.join(dir, 'server-connection.json'),
    JSON.stringify({ version: 2, config: { endpoints, token: 'tok', serverName: 'Fake', deviceId: 'desktop-test', deviceName: 'Test' } }),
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

const TAILNET_ENDPOINT = 'ws://homeserver.tail123456.ts.net:47841/ws';

function recordingLogger() {
  const lines: string[] = [];
  const logger: DesktopServerClientLogger = {
    info: (m) => void lines.push(`info ${m}`),
    warn: (m) => void lines.push(`warn ${m}`),
    debug: () => undefined,
  };
  return { lines, logger };
}

describe('DesktopServerClient keepalive and network changes', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(opts: { silenceTimeoutMs?: number; networkProbeTimeoutMs?: number; tunnel?: boolean } = {}) {
    const server = await fakeServer();
    const endpoints = opts.tunnel ? [TAILNET_ENDPOINT] : [server.url()];
    const dir = pairedDir(endpoints);
    const { lines, logger } = recordingLogger();
    const opened: TunnelOpts[] = [];
    const commands: string[] = [];
    let closed = 0;
    let alive = true;
    const client = new DesktopServerClient({
      userData: dir,
      appVersion: '0.0.0',
      logger,
      ...(opts.silenceTimeoutMs ? { silenceTimeoutMs: opts.silenceTimeoutMs } : {}),
      ...(opts.networkProbeTimeoutMs ? { networkProbeTimeoutMs: opts.networkProbeTimeoutMs } : {}),
      tailnet: {
        findBinary: () => '/fake/rp-tsnet',
        openTunnel: async (o) => {
          opened.push(o);
          alive = true;
          return {
            localUrl: server.url(),
            close: async () => {
              closed++;
              alive = false;
            },
            isAlive: () => alive,
            command: (c) => void commands.push(c),
          };
        },
      },
    });
    cleanups.push(async () => {
      await client.stop();
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return { server, client, lines, opened, commands, closedCount: () => closed, kill: () => (alive = false) };
  }

  it('keeps a quiet but healthy connection alive with its own pings', async () => {
    const { server, client } = await setup({ silenceTimeoutMs: 400 });
    await client.connect();
    // The fake server never pings on its own: only the client's pings keep it within the timeout.
    await new Promise((r) => setTimeout(r, 1500));
    expect(client.isConnected()).toBe(true);
    expect(server.state.pings).toBeGreaterThan(2);
    expect(server.state.hellos).toBe(1);
  });

  it('detects a stalled tunnel within the silence timeout and reconnects', async () => {
    const { server, client, lines } = await setup({ silenceTimeoutMs: 400 });
    await client.connect();
    server.state.stalled = true;
    const stalledAt = Date.now();
    await until(() => client.status().lastError === 'The server stopped responding', 3000);
    expect(Date.now() - stalledAt).toBeLessThan(1200);
    expect(lines.some((l) => l.includes('nothing from the server'))).toBe(true);
    server.state.stalled = false;
    await until(() => client.isConnected() && server.state.hellos === 2, 5000);
  });

  it('probes after a network change and drops a socket that no longer answers', async () => {
    const { server, client, commands } = await setup({ tunnel: true, networkProbeTimeoutMs: 200 });
    await client.connect();
    // Let frames already in flight (config.sync) land: any frame after the probe counts as an answer.
    await new Promise((r) => setTimeout(r, 100));
    server.state.stalled = true;
    client.onNetworkChange('+proton0/10.2.0.2');
    expect(commands).toContain('rebind');
    await until(() => client.status().lastError === 'The network changed and the server stopped answering', 2000);
    server.state.stalled = false;
    await until(() => client.isConnected() && server.state.hellos === 2, 5000);
  });

  it('keeps a connection that still answers after a network change', async () => {
    const { server, client } = await setup({ networkProbeTimeoutMs: 200 });
    await client.connect();
    client.onNetworkChange('-wlan0/192.168.1.5');
    await new Promise((r) => setTimeout(r, 500));
    expect(client.isConnected()).toBe(true);
    expect(server.state.hellos).toBe(1);
  });

  it('reconnects through the running tailnet helper instead of starting a new node', async () => {
    const { server, client, opened, closedCount } = await setup({ tunnel: true, silenceTimeoutMs: 400 });
    await client.connect();
    expect(opened).toHaveLength(1);
    server.state.stalled = true;
    await until(() => client.status().state !== 'connected', 3000);
    server.state.stalled = false;
    await until(() => client.isConnected() && server.state.hellos === 2, 5000);
    expect(opened).toHaveLength(1);
    expect(closedCount()).toBe(0);
  });

  it('starts a fresh helper when the running one has died', async () => {
    const { server, client, opened, kill } = await setup({ tunnel: true, silenceTimeoutMs: 400 });
    await client.connect();
    kill();
    server.state.stalled = true;
    await until(() => client.status().state !== 'connected', 3000);
    server.state.stalled = false;
    await until(() => client.isConnected() && server.state.hellos === 2, 5000);
    expect(opened).toHaveLength(2);
  });

  it('reports the helper path in the status and logs it', async () => {
    const { client, opened, lines } = await setup({ tunnel: true });
    await client.connect();
    const derp: TailnetPathStatus = { kind: 'derp', derpRegion: 'fra', derpRegionName: 'Frankfurt', at: new Date().toISOString() };
    opened[0]!.onPath!(derp);
    expect(client.status().tailnetPath).toEqual(derp);
    expect(lines).toContain('info [server-client] tailnet path: derp fra (Frankfurt)');
    opened[0]!.onPath!({ kind: 'connecting', health: ['not connected to home DERP region 1'], at: new Date().toISOString() });
    expect(lines.some((l) => l.startsWith('warn [server-client] tailnet path: connecting'))).toBe(true);
  });

  it('retries at once after a network change while waiting to reconnect', async () => {
    const { server, client } = await setup();
    await client.connect();
    // Push the backoff up, then knock the server off.
    server.state.stalled = true;
    (client as unknown as { reconnectDelayMs: number }).reconnectDelayMs = 60_000;
    (client as unknown as { ws: WebSocket }).ws.terminate();
    await until(() => client.status().state === 'error');
    server.state.stalled = false;
    const t = Date.now();
    client.onNetworkChange('+proton0/10.2.0.2');
    await until(() => client.isConnected(), 3000);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
