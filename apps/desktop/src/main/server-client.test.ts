import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { packDirectory } from '@rp/pack';
import { createServer, type RpServer } from '../../../server/dist/index.js';
import { DesktopServerClient } from './server-client.js';

function createTempPack(dir: string): string {
  const packDir = path.join(dir, 'client-pack');
  fs.mkdirSync(path.join(packDir, 'characters', 'nova'), { recursive: true });
  fs.mkdirSync(path.join(packDir, 'assets'), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'pack.json'),
    JSON.stringify({
      formatVersion: 1,
      id: 'com.test.nova',
      name: 'Nova Pack',
      version: '1.0.0',
      author: { name: 'test' },
      characters: ['characters/nova'],
    }),
  );
  fs.writeFileSync(
    path.join(packDir, 'characters', 'nova', 'character.json'),
    JSON.stringify({
      id: 'nova',
      name: 'Nova',
      persona: 'persona.md',
      greeting: 'Hi from Nova on the server!',
    }),
  );
  fs.writeFileSync(path.join(packDir, 'characters', 'nova', 'persona.md'), 'You are Nova.');
  fs.writeFileSync(path.join(packDir, 'assets', 'note.txt'), 'server-hosted-asset-bytes');
  return packDir;
}

describe('DesktopServerClient end-to-end with @rp/server', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function setup(): Promise<{ server: RpServer; tmpDir: string; clientDir: string }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-desktop-client-test-'));
    const server = await createServer({
      dataDir: path.join(tmpDir, 'server'),
      host: '127.0.0.1',
      port: 0,
      serverName: 'RP-Home-Server',
      updates: false,
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    const clientDir = path.join(tmpDir, 'desktop-user-data');
    fs.mkdirSync(clientDir, { recursive: true });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { server, tmpDir, clientDir };
  }

  it('pairs, applies server settings & policy, uploads a pack, caches blobs, and runs local abilities', async () => {
    const { server, tmpDir, clientDir } = await setup();

    const client = new DesktopServerClient({
      userData: clientDir,
      appVersion: '0.1.0',
      deviceName: 'MyDesktop',
      autoReconnect: false,
    });
    cleanups.push(() => client.stop());

    // Register a local desktop capability handler
    client.registerAbility('display', async (method) => {
      if (method === 'monitors') return [{ id: 'HDMI-1', width: 1920, height: 1080, primary: true }];
      return null;
    });

    // 1. Pair with server (admin invite so desktop can install packs & mutate settings)
    const pairing = server.pair({ grantAdmin: true });
    const status = await client.pair(pairing.qr);
    expect(status.state).toBe('connected');
    expect(status.paired).toBe(true);
    expect(status.isAdmin).toBe(true);
    expect(status.serverName).toBe('RP-Home-Server');
    expect(status.activeEndpoint?.startsWith('wss://')).toBe(true);
    expect(status.tlsFingerprint).toBe(server.tlsFingerprint);

    // 2. Upload a local .rppack archive and install it on the server
    const packDir = createTempPack(tmpDir);
    const archivePath = path.join(tmpDir, 'nova.rppack');
    await packDirectory(packDir, archivePath);
    const uploadId = await client.uploadFile(archivePath, 'pack', 'application/zip');
    await client.rpc('packs:installUpload', uploadId);

    const packs = await client.rpc<Array<{ packId: string }>>('packs:list');
    expect(packs.some((p) => p.packId === 'com.test.nova')).toBe(true);

    // 3. Lazy-fetch a server pack asset into the desktop asset cache
    const cachedFile = await client.ensureCachedPackAsset('com.test.nova', 'assets/note.txt');
    expect(cachedFile).toBeDefined();
    expect(fs.readFileSync(cachedFile!, 'utf8')).toBe('server-hosted-asset-bytes');

    // 4. Server sandbox calls `sdk.display.monitors()` -> executed on this DesktopServerClient!
    const session = await client.rpc<{ id: string }>('sessions:create', { characterRef: 'com.test.nova/nova' });
    const run = await client.rpc<{ result: { ok: boolean; returnValue?: unknown } }>('sandbox:run', {
      packId: 'com.test.nova',
      characterId: 'nova',
      sessionId: session.id,
      code: 'return await sdk.display.monitors();',
    });
    expect(run.result.ok).toBe(true);
    expect(run.result.returnValue).toEqual([{ id: 'HDMI-1', width: 1920, height: 1080, primary: true }]);

    // 5. Server settings + policy updates push `config.sync` live to DesktopServerClient
    await client.rpc('settings:update', { theme: 'light' });
    const nextConfigP = new Promise<void>((resolve) => {
      const off = client.onConfigSync((push) => {
        if (push.managedBy === 'Org Policy') {
          off();
          resolve();
        }
      });
    });
    await client.rpc(
      'server:setPolicy',
      JSON.stringify({
        version: 1,
        managedBy: 'Org Policy',
        settings: { closeToTray: true },
        app: { allowQuit: false, allowPackRemove: false },
      }),
    );
    await nextConfigP;

    expect(client.config().managedBy).toBe('Org Policy');
    expect(client.config().app.allowQuit).toBe(false);
    expect(client.config().restrictions.allowPackRemove).toBe(false);
    expect(client.settings().closeToTray).toBe(true);
    expect(client.settings().theme).toBe('light');

    // 6. Restart client -> reads cached config offline & reconnects automatically without pairing again
    await client.stop();
    const restarted = new DesktopServerClient({
      userData: clientDir,
      appVersion: '0.1.0',
      deviceName: 'MyDesktop',
      autoReconnect: false,
    });
    cleanups.push(() => restarted.stop());
    expect(restarted.isPaired()).toBe(true);
    expect(restarted.config().managedBy).toBe('Org Policy');
    expect(restarted.config().app.allowQuit).toBe(false);

    const reconnected = await restarted.connect();
    expect(reconnected.state).toBe('connected');
    expect(reconnected.serverName).toBe('RP-Home-Server');
  });

  it('streams pack files past the in-memory blob cap, serves pack views, keeps busy calls alive and replays tray menus', async () => {
    const { server, tmpDir, clientDir } = await setup();

    // A pack whose file is bigger than any blob the server would hold in memory (64 MiB).
    const packDir = createTempPack(tmpDir);
    const big = path.join(packDir, 'assets', 'big.dat');
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < block.length; i++) block[i] = (i * 31 + 7) & 0xff;
    const fd = fs.openSync(big, 'w');
    const hash = createHash('sha256');
    for (let i = 0; i < 65; i++) {
      fs.writeSync(fd, block);
      hash.update(block);
    }
    const tail = Buffer.from('the-last-bytes');
    fs.writeSync(fd, tail);
    hash.update(tail);
    fs.closeSync(fd);
    await server.engine.packs.install(packDir);

    // An admin desktop without a tray sets a character's menu: kept on the server for later.
    const admin = new DesktopServerClient({ userData: path.join(clientDir, 'admin'), appVersion: '0.1.0', deviceName: 'Admin', autoReconnect: false });
    cleanups.push(() => admin.stop());
    await admin.pair(server.pair({ grantAdmin: true }).qr);
    const session = await admin.rpc<{ id: string }>('sessions:create', { characterRef: 'com.test.nova/nova' });
    const run = await admin.rpc<{ result: { ok: boolean; returnValue?: unknown } }>('sandbox:run', {
      packId: 'com.test.nova',
      characterId: 'nova',
      sessionId: session.id,
      code: 'return await sdk.ui.tray.setMenu([{ id: "kiss", label: "Kiss me" }]);',
    });
    expect(run.result.ok).toBe(true);
    expect(run.result.returnValue).toMatchObject({ shown: false });

    // A desktop with a tray connects later and is handed the menu.
    const client = new DesktopServerClient({ userData: clientDir, appVersion: '0.1.0', deviceName: 'Tray', autoReconnect: false, callBusyIntervalMs: 50 });
    cleanups.push(() => client.stop());
    const trayCalls: Array<Record<string, unknown>> = [];
    const gotTray = new Promise<void>((resolve) => {
      client.registerAbility('ui', async (method, payload) => {
        if (method === 'tray.setMenu') {
          trayCalls.push(payload);
          resolve();
        }
        return { shown: true };
      });
    });
    client.registerAbility('slow', async () => {
      await new Promise((r) => setTimeout(r, 400));
      return 'done';
    });
    await client.pair(server.pair().qr);
    await gotTray;
    expect(trayCalls[0]).toMatchObject({ args: [[{ id: 'kiss', label: 'Kiss me' }]], context: { packId: 'com.test.nova', characterId: 'nova' } });

    // The pack as the desktop's handlers need it: characters and assets, no persona or scripts.
    const view = await client.rpc<Record<string, unknown> & { characters: Array<Record<string, unknown>> }>('packs:clientView', 'com.test.nova');
    expect(view.packId).toBe('com.test.nova');
    expect(view.characters[0]).toMatchObject({ dir: 'characters/nova', definition: { id: 'nova', name: 'Nova' } });
    expect(view.characters[0]).not.toHaveProperty('personaText');

    // The big file arrives whole over HTTPS (/blob), written to disk as it streams: no socket frames.
    const socketFrames: string[] = [];
    const rawSend = (client as unknown as { send(body: Record<string, unknown>): void }).send.bind(client);
    (client as unknown as { send(body: Record<string, unknown>): void }).send = (body) => {
      socketFrames.push(String(body.t));
      rawSend(body);
    };
    const cached = await client.ensureCachedPackAsset('com.test.nova', 'assets/big.dat');
    expect(socketFrames).not.toContain('blob.request');
    const inMemory = await client.fetchBlob('pack:com.test.nova/assets/note.txt');
    expect(Buffer.from(inMemory!.data).toString('utf8')).toBe('server-hosted-asset-bytes');
    expect(await client.fetchBlob('pack:com.test.nova/assets/none.txt')).toBeUndefined();
    expect(socketFrames).not.toContain('blob.request');
    expect(cached).toBeDefined();
    expect(fs.statSync(cached!).size).toBe(65 * block.length + tail.length);
    expect(createHash('sha256').update(fs.readFileSync(cached!)).digest('hex')).toBe(hash.digest('hex'));
    expect(fs.readdirSync(path.dirname(cached!)).filter((f) => f.endsWith('.part'))).toEqual([]);

    // A call that outlasts the server's timeout still completes while the desktop reports it busy.
    const deviceId = client.status().deviceId!;
    await expect(server.gateway.call(deviceId, 'slow', 'go', {}, 150)).resolves.toBe('done');
  }, 60_000);
});
