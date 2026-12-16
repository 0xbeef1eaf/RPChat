import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '@rp/shared';
import {
  ServerUpdateManager,
  compareVersions,
  isWithinMaintenanceWindow,
  parseGitHubRelease,
  parseSha256Text,
} from './updates.js';

const temps: string[] = [];

function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of temps.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeSettings(overrides: Partial<AppSettings['updates']> = {}): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    updates: {
      ...DEFAULT_SETTINGS.updates,
      ...overrides,
    },
  };
}

describe('updates helpers', () => {
  it('compares semver strings accurately', () => {
    expect(compareVersions('0.1.2', '0.1.1')).toBe(1);
    expect(compareVersions('v0.1.10', '0.1.2')).toBe(1);
    expect(compareVersions('0.1.5+42', 'v0.1.5')).toBe(0);
    expect(compareVersions('0.1.4', '0.2.0')).toBe(-1);
  });

  it('handles normal and overnight maintenance windows', () => {
    const at = (h: number, m: number) => new Date(2026, 5, 10, h, m, 0);
    expect(isWithinMaintenanceWindow(at(3, 30), '03:00', '05:00')).toBe(true);
    expect(isWithinMaintenanceWindow(at(5, 0), '03:00', '05:00')).toBe(false);
    expect(isWithinMaintenanceWindow(at(2, 59), '03:00', '05:00')).toBe(false);

    // Overnight wraparound 23:00 -> 02:00
    expect(isWithinMaintenanceWindow(at(23, 30), '23:00', '02:00')).toBe(true);
    expect(isWithinMaintenanceWindow(at(1, 15), '23:00', '02:00')).toBe(true);
    expect(isWithinMaintenanceWindow(at(14, 0), '23:00', '02:00')).toBe(false);
  });

  it('parses GitHub release assets for server tarball and Android APK', () => {
    const parsed = parseGitHubRelease(
      {
        tag_name: 'v0.1.99',
        body: 'Bug fixes',
        published_at: '2026-12-10T10:00:00Z',
        html_url: 'https://github.com/0xbeef1eaf/RPChat/releases/tag/v0.1.99',
        assets: [
          { name: 'rpchat-server-0.1.99-linux-x64.tar.gz', browser_download_url: 'https://example.test/srv.tar.gz', size: 1234 },
          { name: 'rpchat-server-0.1.99-linux-x64.tar.gz.sha256', browser_download_url: 'https://example.test/srv.tar.gz.sha256' },
          { name: 'companion-0.1.99.apk', browser_download_url: 'https://example.test/app.apk', size: 5678 },
          { name: 'companion-0.1.99.apk.sha256', browser_download_url: 'https://example.test/app.apk.sha256' },
        ],
      },
      'linux',
      'x64',
    );
    expect(parsed?.version).toBe('0.1.99');
    expect(parsed?.serverAsset?.url).toBe('https://example.test/srv.tar.gz');
    expect(parsed?.serverAsset?.sha256Url).toBe('https://example.test/srv.tar.gz.sha256');
    expect(parsed?.apkAsset?.url).toBe('https://example.test/app.apk');
    expect(parsed?.apkAsset?.sha256Url).toBe('https://example.test/app.apk.sha256');
    expect(parseSha256Text('a'.repeat(64) + '  companion-0.1.99.apk')).toBe('a'.repeat(64));
  });
});

describe('ServerUpdateManager', () => {
  it('holds updates in manual mode until explicitly applied, then notifies clients including reconnects', async () => {
    const dataDir = mkTemp('rp-upd-data-');
    const broadcasts: Array<{ event: string; data: unknown }> = [];
    const direct: Array<{ clientId: string; event: string; data: unknown }> = [];

    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.1.50',
          body: 'Release 0.1.50',
          published_at: '2026-12-10T12:00:00Z',
          html_url: 'https://github.com/0xbeef1eaf/RPChat/releases/tag/v0.1.50',
          assets: [
            { name: 'companion-0.1.50.apk', browser_download_url: 'https://example.test/companion-0.1.50.apk', size: 1000 },
            { name: 'companion-0.1.50.apk.sha256', browser_download_url: 'https://example.test/companion-0.1.50.apk.sha256' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    const mgr = new ServerUpdateManager({
      dataDir,
      currentVersion: '0.1.40',
      canSelfUpdate: false,
      settings: async () => makeSettings({ applyMode: 'manual', forceRestart: true, restartCountdownSeconds: 30 }),
      policy: () => null,
      clients: () => [{ deviceId: 'phone-1', name: 'Pixel', clientKind: 'phone', platform: 'android', appVersion: '0.1.40', online: true }],
      broadcastEvent: (event, data) => broadcasts.push({ event, data }),
      sendEventToClient: (clientId, event, data) => direct.push({ clientId, event, data }),
      fetchImpl: mockFetch,
    });

    const st1 = await mgr.check({ autoTrigger: true });
    expect(st1.state).toBe('pending');
    expect(broadcasts.some((b) => b.event === 'updates:apply')).toBe(false);

    await mgr.apply({ clients: true, server: false });
    const applyEv = broadcasts.find((b) => b.event === 'updates:apply');
    expect(applyEv).toBeDefined();
    expect((applyEv!.data as { version: string; apkUrl: string; forceRestart: boolean }).version).toBe('0.1.50');
    expect((applyEv!.data as { apkUrl: string }).apkUrl).toBe('https://example.test/companion-0.1.50.apk');
    expect((applyEv!.data as { forceRestart: boolean }).forceRestart).toBe(true);

    // Late-reconnecting outdated client receives updates:apply automatically
    await mgr.notifyClientIfOutdated('desk-2', '0.1.40');
    expect(direct).toHaveLength(1);
    expect(direct[0]!.clientId).toBe('desk-2');
    expect(direct[0]!.event).toBe('updates:apply');

    // Already-updated client does not get re-triggered
    await mgr.notifyClientIfOutdated('desk-3', '0.1.50');
    expect(direct).toHaveLength(1);
  });

  it('verifies SHA-256 and atomically swaps server install dir on self-update', async () => {
    const dataDir = mkTemp('rp-upd-data-');
    const installDir = mkTemp('rp-upd-install-');
    const buildDir = mkTemp('rp-upd-tar-');

    // Seed old install
    fs.mkdirSync(path.join(installDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(installDir, 'dist', 'cli.js'), '// old v0.1.40\n');
    fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: '@rp/server', version: '0.1.40' }));

    // Build new tarball
    fs.mkdirSync(path.join(buildDir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'dist', 'cli.js'), '// new v0.1.55\n');
    fs.writeFileSync(path.join(buildDir, 'package.json'), JSON.stringify({ name: '@rp/server', version: '0.1.55' }));
    const tarPath = path.join(buildDir, 'rpchat-server-0.1.55-linux-x64.tar.gz');
    execFileSync('tar', ['-czf', tarPath, '-C', buildDir, 'dist', 'package.json']);
    const tarBytes = fs.readFileSync(tarPath);
    const sha = createHash('sha256').update(tarBytes).digest('hex');

    let restartedTo: string | undefined;
    const makeFetch = (checksumOverride?: string): typeof fetch => async (input) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.1.55',
            html_url: 'https://github.com/0xbeef1eaf/RPChat/releases/tag/v0.1.55',
            assets: [
              { name: 'rpchat-server-0.1.55-linux-x64.tar.gz', browser_download_url: 'https://example.test/srv.tar.gz', size: tarBytes.byteLength },
              { name: 'rpchat-server-0.1.55-linux-x64.tar.gz.sha256', browser_download_url: 'https://example.test/srv.tar.gz.sha256' },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('.sha256')) {
        return new Response(`${checksumOverride ?? sha}  rpchat-server-0.1.55-linux-x64.tar.gz\n`, { status: 200 });
      }
      return new Response(tarBytes, { status: 200 });
    };

    // Bad SHA-256 must fail without modifying installDir
    const badMgr = new ServerUpdateManager({
      dataDir,
      installDir,
      currentVersion: '0.1.40',
      canSelfUpdate: true,
      arch: 'x64',
      platform: 'linux',
      settings: async () => makeSettings({ applyMode: 'manual', updateServer: true, updateClients: false }),
      policy: () => null,
      clients: () => [],
      broadcastEvent: () => undefined,
      fetchImpl: makeFetch('0'.repeat(64)),
      onRestart: (v) => {
        restartedTo = v;
      },
    });
    const badStatus = await badMgr.apply({ server: true, clients: false });
    expect(badStatus.state).toBe('error');
    expect(badStatus.error).toContain('SHA-256 mismatch');
    expect(fs.readFileSync(path.join(installDir, 'dist', 'cli.js'), 'utf8')).toContain('old v0.1.40');
    expect(restartedTo).toBeUndefined();

    // An open pack install holds the self-update: nothing is swapped and it stays pending
    const heldMgr = new ServerUpdateManager({
      dataDir,
      installDir,
      currentVersion: '0.1.40',
      canSelfUpdate: true,
      arch: 'x64',
      platform: 'linux',
      settings: async () => makeSettings({ applyMode: 'manual', updateServer: true, updateClients: false }),
      policy: () => null,
      clients: () => [],
      broadcastEvent: () => undefined,
      fetchImpl: makeFetch(),
      holdRestart: () => 'a pack install is open',
      onRestart: (v) => {
        restartedTo = v;
      },
    });
    expect((await heldMgr.apply({ server: true, clients: false })).state).toBe('pending');
    expect(restartedTo).toBeUndefined();
    expect(fs.readFileSync(path.join(installDir, 'dist', 'cli.js'), 'utf8')).toContain('old v0.1.40');

    // Valid SHA-256 swaps cleanly and triggers onRestart
    const goodMgr = new ServerUpdateManager({
      dataDir,
      installDir,
      currentVersion: '0.1.40',
      canSelfUpdate: true,
      arch: 'x64',
      platform: 'linux',
      settings: async () => makeSettings({ applyMode: 'manual', updateServer: true, updateClients: false }),
      policy: () => null,
      clients: () => [],
      broadcastEvent: () => undefined,
      fetchImpl: makeFetch(),
      onRestart: (v) => {
        restartedTo = v;
      },
    });
    const okStatus = await goodMgr.apply({ server: true, clients: false });
    expect(okStatus.state).toBe('restarting');
    expect(restartedTo).toBe('0.1.55');
    expect(fs.readFileSync(path.join(installDir, 'dist', 'cli.js'), 'utf8')).toContain('new v0.1.55');
    expect(JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8')).version).toBe('0.1.55');
  });
});
