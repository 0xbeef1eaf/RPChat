import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { phoneExtra } from './phone-extras.js';

const context = { packId: 'com.example.pack', characterId: 'luna' } as ActionContext;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Call = { ability: string; method: string; args: Record<string, unknown> };

function setup(abilities = ['usage', 'alert', 'system-settings', 'torch', 'screenshot', 'app-block'], hushed = false) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-extras-'));
  dirs.push(base);
  const pack = path.join(base, 'pack');
  const home = path.join(base, 'home');
  fs.mkdirSync(pack);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(pack, 'a.png'), 'png');
  fs.writeFileSync(path.join(pack, 'ring.ogg'), 'ogg');
  const upload = path.join(base, 'upload.png');
  fs.writeFileSync(upload, 'shot');
  const calls: Call[] = [];
  const alerts: unknown[] = [];
  const gw = {
    call: async (_d: string, ability: string, method: string, args: Record<string, unknown>) => {
      calls.push({ ability, method, args });
      if (ability === 'screenshot') return { upload: 'up-1', mime: 'image/png' };
      return { ok: true };
    },
    shareBlob: () => ({ blob: 'blob-1' }),
    livePhones: (a: string) => (abilities.includes(a) ? [{ id: 'ph1', name: 'Pixel' }] : []),
    rememberAlert: (...a: unknown[]) => alerts.push(a),
    registry: { get: () => ({ id: 'ph1', name: 'Pixel' }) },
    uploads: { take: (id: string) => (id === 'up-1' ? { id: 'up-1', purpose: 'file', mime: 'image/png', filePath: upload, size: 4 } : undefined) },
  };
  const deps = {
    gw: () => gw as never,
    phoneId: () => 'ph1',
    files: { packRoot: () => pack, homeDir: () => home },
    allowNotify: () => !hushed,
    now: () => Date.parse('2026-12-16T10:00:00Z'),
  };
  return { calls, alerts, deps, home };
}

describe('sdk.phone extras', () => {
  it('alert shares the picture, remembers its buttons and calls alert.show', async () => {
    const { calls, alerts, deps } = setup();
    const r = (await phoneExtra('alert', [{ title: 'Kneel', asset: 'a.png', buttons: [{ id: 'ok' }], timeoutMs: 9000 }], context, deps)) as Record<string, unknown>;
    expect(calls[0]).toMatchObject({ ability: 'alert', method: 'show', args: { characterRef: 'com.example.pack/luna', title: 'Kneel', blob: 'blob-1', timeoutMs: 9000, buttons: [{ id: 'ok', label: 'ok' }] } });
    expect(alerts[0]).toEqual(['ph1', calls[0]!.args.id, 'com.example.pack/luna', [{ id: 'ok', label: 'ok' }]]);
    expect(r.device).toBe('phone');
    await expect(phoneExtra('alert', [{ title: 'x', asset: 'ring.ogg' }], context, deps)).rejects.toThrow(/must be a picture/);
  });

  it('screenshot keeps the PNG in the home under companion/screenshots', async () => {
    const { deps, home } = setup();
    const r = (await phoneExtra('screenshot', [{}], context, deps)) as { asset: { path: string; source: string }; device: string };
    expect(r.asset.source).toBe('home');
    expect(r.asset.path).toMatch(/^companion\/screenshots\/2026-12-16T10-00-00-000Z-up1\.png$/);
    expect(fs.readFileSync(path.join(home, r.asset.path), 'utf8')).toBe('shot');
    expect(r.device).toBe('Pixel');
  });

  it('checks arguments, the switch on the phone, and hushes after Stop (undo and reading are never hushed)', async () => {
    const { calls, deps } = setup();
    await phoneExtra('torch', [{ pattern: [{ on: true, ms: 100 }], repeat: true }], context, deps);
    expect(calls[0]).toMatchObject({ ability: 'torch', method: 'play', args: { repeat: 0 } });
    await phoneExtra('setSound', ['ring.ogg', { kind: 'notification' }], context, deps);
    expect(calls[1]).toMatchObject({ ability: 'system-settings', method: 'sound', args: { kind: 'notification', mime: 'audio/ogg', title: 'luna' } });
    await phoneExtra('blockApps', [{ packages: ['com.a', 'com.a'], durationMs: 120000 }], context, deps);
    expect(calls[2]!.args).toMatchObject({ packages: ['com.a'], durationMs: 120000 });
    await expect(phoneExtra('blockApps', [{ packages: ['bad name'] }], context, deps)).rejects.toThrow(/package names/);
    await expect(phoneExtra('brightness', [{}], context, deps)).rejects.toThrow(/level/);

    const off = setup([]);
    await expect(phoneExtra('usage', [{}], context, off.deps)).rejects.toMatchObject({ details: { reason: 'ability-off' } });
    await phoneExtra('unblockApps', [{}], context, off.deps);
    expect(off.calls[0]).toMatchObject({ ability: 'app-block', method: 'stop' });

    const quiet = setup(undefined, true);
    expect(await phoneExtra('torch', [{ pattern: [{ on: true, ms: 100 }] }], context, quiet.deps)).toEqual({ hushed: true, device: 'phone' });
    await phoneExtra('watchApps', [['com.a']], context, quiet.deps);
    await phoneExtra('restoreSettings', [{}], context, quiet.deps);
    expect(quiet.calls.map((c) => `${c.ability}.${c.method}`)).toEqual(['usage.watch', 'system-settings.restore']);
  });
});
