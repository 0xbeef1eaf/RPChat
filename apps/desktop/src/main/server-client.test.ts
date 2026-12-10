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
});
