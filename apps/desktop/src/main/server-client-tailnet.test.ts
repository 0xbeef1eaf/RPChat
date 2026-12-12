import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { DesktopServerClient, TAILNET_MISSING_BINARY_ERROR, tailnetDirectDialOptOut } from './server-client.js';
import type { openDesktopTailnetTunnel } from './tailnet-client.js';

type OpenTunnel = typeof openDesktopTailnetTunnel;
type TunnelOpts = Parameters<OpenTunnel>[0];

/** A bare server that answers `hello` with `welcome` + `config.sync`. */
async function fakeServer() {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  let hellos = 0;
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString()) as { t: string };
      if (frame.t !== 'hello') return;
      hellos++;
      ws.send(JSON.stringify({ t: 'welcome', name: 'Fake', serverTime: Date.now() }));
      ws.send(JSON.stringify({ t: 'config.sync', revision: 1, settings: {}, restrictions: {}, app: {}, managed: [] }));
    });
  });
  return {
    url: () => `ws://127.0.0.1:${(wss.address() as { port: number }).port}/ws`,
    hellos: () => hellos,
    close: () =>
      new Promise<void>((r) => {
        for (const c of wss.clients) c.terminate();
        wss.close(() => r());
      }),
  };
}

function pairedDir(endpoints: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-desktop-tailnet-'));
  fs.writeFileSync(
    path.join(dir, 'server-connection.json'),
    JSON.stringify({ version: 2, config: { endpoints, token: 'tok', serverName: 'Fake', deviceId: 'desktop-test', deviceName: 'Test' } }),
  );
  return dir;
}

/** A tailnet address nothing listens on; a direct dial to it would only work through system Tailscale. */
const TAILNET_ENDPOINT = 'ws://100.101.102.103:47841/ws';

describe('DesktopServerClient tailnet endpoints', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const savedEnv = process.env.RP_TAILNET;
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
    if (savedEnv === undefined) delete process.env.RP_TAILNET;
    else process.env.RP_TAILNET = savedEnv;
  });

  function client(endpoints: string[], tailnet: { findBinary: () => string | undefined; openTunnel: OpenTunnel }) {
    const dir = pairedDir(endpoints);
    const c = new DesktopServerClient({ userData: dir, appVersion: '0.0.0', autoReconnect: false, tailnet });
    cleanups.push(async () => {
      await c.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    return c;
  }

  it('fails with a reinstall message, and does not dial directly, when rp-tsnet is missing', async () => {
    delete process.env.RP_TAILNET;
    const opened: TunnelOpts[] = [];
    const c = client([TAILNET_ENDPOINT], {
      findBinary: () => undefined,
      openTunnel: async (o) => {
        opened.push(o);
        throw new Error('should not be called');
      },
    });
    const started = Date.now();
    await expect(c.connect()).rejects.toThrow(TAILNET_MISSING_BINARY_ERROR);
    // A direct dial would have waited for the 10s connection timeout or added its own error.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(opened).toHaveLength(0);
    expect(c.status().state).toBe('error');
    expect(c.status().lastError).toBe(`${TAILNET_ENDPOINT}: ${TAILNET_MISSING_BINARY_ERROR}`);
  });

  it('reports a failed app tunnel without falling back to a direct dial', async () => {
    delete process.env.RP_TAILNET;
    const c = client([TAILNET_ENDPOINT], {
      findBinary: () => '/fake/rp-tsnet',
      openTunnel: async () => {
        throw new Error('rp-tsnet error: login timed out');
      },
    });
    const started = Date.now();
    await expect(c.connect()).rejects.toThrow('rp-tsnet error: login timed out');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(c.status().lastError).toBe(`${TAILNET_ENDPOINT} (app tailnet): rp-tsnet error: login timed out`);
  });

  it('connects to a tailnet endpoint through the app tunnel', async () => {
    delete process.env.RP_TAILNET;
    const server = await fakeServer();
    cleanups.push(() => server.close());
    const opened: TunnelOpts[] = [];
    let closed = 0;
    const c = client([TAILNET_ENDPOINT], {
      findBinary: () => '/fake/rp-tsnet',
      openTunnel: async (o) => {
        opened.push(o);
        return { localUrl: server.url(), close: async () => void closed++ };
      },
    });
    await c.connect();
    expect(c.isConnected()).toBe(true);
    expect(server.hellos()).toBe(1);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.remoteUrl).toBe(TAILNET_ENDPOINT);
    await c.disconnect();
    expect(closed).toBeGreaterThanOrEqual(1);
  });

  it('dials LAN and loopback endpoints directly, without rp-tsnet', async () => {
    delete process.env.RP_TAILNET;
    const server = await fakeServer();
    cleanups.push(() => server.close());
    let opened = 0;
    let looked = 0;
    const c = client([server.url()], {
      findBinary: () => {
        looked++;
        return undefined;
      },
      openTunnel: async () => {
        opened++;
        throw new Error('should not be called');
      },
    });
    await c.connect();
    expect(c.isConnected()).toBe(true);
    expect(opened).toBe(0);
    expect(looked).toBe(0);
  });

  it('moves on to the next endpoint when the tailnet one cannot be reached', async () => {
    delete process.env.RP_TAILNET;
    const server = await fakeServer();
    cleanups.push(() => server.close());
    const c = client([TAILNET_ENDPOINT, server.url()], {
      findBinary: () => undefined,
      openTunnel: async () => {
        throw new Error('should not be called');
      },
    });
    await c.connect();
    expect(c.isConnected()).toBe(true);
  });

  it('only RP_TAILNET=0 or false opts out of the app tailnet', () => {
    expect(tailnetDirectDialOptOut({})).toBe(false);
    expect(tailnetDirectDialOptOut({ RP_TAILNET: '1' })).toBe(false);
    expect(tailnetDirectDialOptOut({ RP_TAILNET: '0' })).toBe(true);
    expect(tailnetDirectDialOptOut({ RP_TAILNET: 'false' })).toBe(true);
  });
});
