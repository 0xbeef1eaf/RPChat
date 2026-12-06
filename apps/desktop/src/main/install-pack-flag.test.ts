import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CliInstallNotice, InstalledPackView, PackInspection } from '@rp/shared';
import { DEFAULT_APP_RESTRICTIONS, RpError, cliInstallNoticeText } from '@rp/shared';
import { applyDevGuard } from './dev-guard.js';
import { CliNoticeQueue, INSTALL_PACK_REFUSED, InstallPackFlag, installDecision, installPackFromSecondInstance, installPackLockData, installPackRefusal, parseInstallPackArg } from './install-pack-flag.js';
import { refusalFor } from './system/restrictions.js';

const CWD = path.resolve('/home/dev/packs');

function inspection(id: string, version: string, characterIds: string[]): PackInspection {
  return {
    manifest: { formatVersion: 1, id, name: `Pack ${id}`, version, characters: characterIds.map((c) => `characters/${c}`) } as PackInspection['manifest'],
    characters: characterIds.map((c) => ({ id: c, name: c })),
    assetCounts: {},
    assetTags: [],
  };
}

function installed(id: string, version: string, characterIds: string[]): InstalledPackView {
  return {
    packId: id,
    version,
    name: `Pack ${id}`,
    root: `/data/packs/${id}/${version}`,
    installedAt: '2026-12-01T00:00:00.000Z',
    characterIds,
    manifest: inspection(id, version, characterIds).manifest,
    characters: [],
    assetTags: [],
    assetCounts: {},
  } as InstalledPackView;
}

describe('parseInstallPackArg', () => {
  it('is undefined when the flag is absent', () => {
    expect(parseInstallPackArg(['/opt/rpchat/rpchat', '--hidden'], CWD)).toBeUndefined();
  });

  it('takes the next argument and resolves it against the given working directory', () => {
    expect(parseInstallPackArg(['/opt/rpchat/rpchat', '--install-pack', 'luna'], CWD)).toBe(path.join(CWD, 'luna'));
    expect(parseInstallPackArg(['electron', 'out/main/index.js', '--install-pack', '../dist/luna.rppack'], CWD)).toBe(path.resolve(CWD, '../dist/luna.rppack'));
  });

  it('accepts --install-pack=<path> and keeps absolute paths', () => {
    expect(parseInstallPackArg(['rpchat', '--install-pack=/srv/luna'], CWD)).toBe('/srv/luna');
    expect(parseInstallPackArg(['rpchat', '--install-pack=./luna'], CWD)).toBe(path.join(CWD, 'luna'));
  });

  it('is null when the flag has no path', () => {
    expect(parseInstallPackArg(['rpchat', '--install-pack'], CWD)).toBeNull();
    expect(parseInstallPackArg(['rpchat', '--install-pack', '--hidden'], CWD)).toBeNull();
    expect(parseInstallPackArg(['rpchat', '--install-pack='], CWD)).toBeNull();
  });

  it('the last occurrence wins', () => {
    expect(parseInstallPackArg(['rpchat', '--install-pack', 'a', '--install-pack=b'], CWD)).toBe(path.join(CWD, 'b'));
  });

  it('does not mistake a similarly named switch for it', () => {
    expect(parseInstallPackArg(['rpchat', '--install-packs', 'x'], CWD)).toBeUndefined();
  });
});

describe('second-instance hand-over', () => {
  it('a second launch sends its own resolved path only when it asks to install', () => {
    expect(installPackLockData(['rpchat', '--install-pack', 'luna'], CWD)).toEqual({ installPack: path.join(CWD, 'luna') });
    expect(installPackLockData(['rpchat', '--install-pack'], CWD)).toEqual({ installPack: null });
    expect(installPackLockData(['rpchat', '--hidden'], CWD)).toBeUndefined();
  });

  it('prefers that data over the argv Chromium reordered', () => {
    const reordered = ['electron', '--install-pack', '.', './luna'];
    expect(installPackFromSecondInstance(reordered, CWD, { installPack: path.join(CWD, 'luna') })).toBe(path.join(CWD, 'luna'));
    expect(installPackFromSecondInstance(reordered, CWD, { installPack: null })).toBeNull();
  });

  it('falls back to the argv and the second process working directory without data', () => {
    expect(installPackFromSecondInstance(['rpchat', '--install-pack', 'luna'], '/elsewhere', undefined)).toBe(path.resolve('/elsewhere', 'luna'));
    expect(installPackFromSecondInstance(['rpchat', '--install-pack=luna'], '/elsewhere', { unrelated: true })).toBe(path.resolve('/elsewhere', 'luna'));
    expect(installPackFromSecondInstance(['rpchat'], '/elsewhere', {})).toBeUndefined();
  });
});

describe('policy gate', () => {
  it('refuses while dev switches are locked off, allows otherwise', () => {
    expect(installPackRefusal({ allow: true })).toBeNull();
    expect(installPackRefusal({ allow: false })).toBe(INSTALL_PACK_REFUSED);
  });

  it('follows the dev-guard boot decision', () => {
    const locked = applyDevGuard({ env: {}, argv: ['rpchat', '--install-pack', 'x'], path: '/p', readFile: () => JSON.stringify({ version: 1, dev: { allow: false } }) });
    // The flag is refused, not the launch: it is no debugging channel.
    expect(locked.refuse).toBe(false);
    expect(installPackRefusal(locked.rules)).toBe(INSTALL_PACK_REFUSED);
    const open = applyDevGuard({ env: {}, argv: [], path: '/p', readFile: () => JSON.stringify({ version: 1 }) });
    expect(installPackRefusal(open.rules)).toBeNull();
  });
});

describe('installDecision', () => {
  it('asks for a pack the app does not have', () => {
    expect(installDecision(inspection('com.example.luna', '1.0.0', ['luna']), undefined)).toEqual({ kind: 'prompt', reason: 'new' });
  });

  it('reinstalls quietly when the same characters come back, whatever the version', () => {
    expect(installDecision(inspection('com.example.luna', '1.0.0', ['luna']), installed('com.example.luna', '1.0.0', ['luna']))).toEqual({ kind: 'quiet' });
    expect(installDecision(inspection('com.example.luna', '1.1.0', ['luna']), installed('com.example.luna', '1.0.0', ['luna']))).toEqual({ kind: 'quiet' });
  });

  it('asks when the characters changed', () => {
    expect(installDecision(inspection('com.example.luna', '1.1.0', ['nova']), installed('com.example.luna', '1.0.0', ['luna']))).toEqual({ kind: 'prompt', reason: 'characters-changed' });
    expect(installDecision(inspection('com.example.luna', '1.1.0', ['luna', 'nova']), installed('com.example.luna', '1.0.0', ['luna']))).toEqual({ kind: 'prompt', reason: 'characters-changed' });
  });

  it('treats a record for another id as no install', () => {
    expect(installDecision(inspection('com.example.luna', '1.0.0', ['luna']), installed('com.example.nova', '1.0.0', ['luna']))).toEqual({ kind: 'prompt', reason: 'new' });
  });
});

function harness(over: { allow?: boolean; installed?: InstalledPackView[]; inspection?: PackInspection; installError?: Error; frozen?: boolean } = {}) {
  const notices: CliInstallNotice[] = [];
  const insp = over.inspection ?? inspection('com.example.luna', '1.1.0', ['luna']);
  const install = vi.fn(async (sourcePath: string) => {
    if (over.installError) throw over.installError;
    void sourcePath;
    return installed(insp.manifest.id, insp.manifest.version, insp.characters.map((c) => c.id));
  });
  const inspect = vi.fn(async () => insp);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const flag = new InstallPackFlag({
    devRules: { allow: over.allow ?? true },
    inspect,
    installed: async () => over.installed ?? [],
    install,
    restrictions: async () => ({ restrictions: { ...DEFAULT_APP_RESTRICTIONS, allowPackInstall: !over.frozen }, managedBy: 'family PC' }),
    refusalFor: (r, m) => refusalFor('packs:install', r, m),
    notify: (n) => notices.push(n),
    logger,
  });
  return { flag, notices, install, inspect, logger };
}

describe('InstallPackFlag', () => {
  it('reinstalls an unchanged pack quietly through packs.install and says so', async () => {
    const h = harness({ installed: [installed('com.example.luna', '1.0.0', ['luna'])] });
    await h.flag.request('/dev/luna');
    expect(h.install).toHaveBeenCalledWith('/dev/luna');
    expect(h.notices).toEqual([{ kind: 'installed', name: 'Pack com.example.luna', version: '1.1.0' }]);
    expect(cliInstallNoticeText(h.notices[0]!)).toBe('Reinstalled Pack com.example.luna 1.1.0');
  });

  it('hands a new pack to the Install dialog instead of installing it', async () => {
    const h = harness();
    await h.flag.request('/dev/luna');
    expect(h.install).not.toHaveBeenCalled();
    expect(h.notices).toEqual([{ kind: 'confirm', sourcePath: '/dev/luna', inspection: expect.objectContaining({ manifest: expect.objectContaining({ id: 'com.example.luna' }) }) }]);
  });

  it('refuses under a policy that locks dev switches, without reading the pack', async () => {
    const h = harness({ allow: false, installed: [installed('com.example.luna', '1.0.0', ['luna'])] });
    await h.flag.request('/dev/luna');
    expect(h.inspect).not.toHaveBeenCalled();
    expect(h.install).not.toHaveBeenCalled();
    expect(h.notices).toEqual([{ kind: 'refused', message: INSTALL_PACK_REFUSED }]);
    expect(h.logger.warn).toHaveBeenCalledWith(expect.stringContaining('refused'));
  });

  it('respects a frozen pack store as Packs → Install does', async () => {
    const h = harness({ frozen: true, installed: [installed('com.example.luna', '1.0.0', ['luna'])] });
    await h.flag.request('/dev/luna');
    expect(h.install).not.toHaveBeenCalled();
    expect(h.notices[0]).toMatchObject({ kind: 'error', message: expect.stringContaining('Installing a pack') });
  });

  it('reports and logs an install failure', async () => {
    const h = harness({ installed: [installed('com.example.luna', '1.0.0', ['luna'])], installError: new RpError('PACK_INVALID', 'pack.json: "id" is required') });
    await h.flag.request('/dev/luna');
    expect(h.notices).toEqual([{ kind: 'error', message: 'pack.json: "id" is required' }]);
    expect(h.logger.error).toHaveBeenCalled();
    expect(cliInstallNoticeText(h.notices[0]!)).toBe('Install failed: pack.json: "id" is required');
  });

  it('says what is missing when the flag has no path', async () => {
    const h = harness();
    await h.flag.request(null);
    expect(h.inspect).not.toHaveBeenCalled();
    expect(h.notices).toEqual([{ kind: 'error', message: '--install-pack needs a pack folder or .rppack file' }]);
  });

  it('runs requests one after another', async () => {
    const order: string[] = [];
    const h = harness({ installed: [installed('com.example.luna', '1.0.0', ['luna'])] });
    h.install.mockImplementation(async (p: string) => {
      order.push(`start ${p}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${p}`);
      return installed('com.example.luna', '1.1.0', ['luna']);
    });
    await Promise.all([h.flag.request('/a'), h.flag.request('/b')]);
    expect(order).toEqual(['start /a', 'end /a', 'start /b', 'end /b']);
  });
});

describe('CliNoticeQueue', () => {
  const note = (n: number): CliInstallNotice => ({ kind: 'installed', name: `p${n}`, version: '1' });

  it('holds notices until the renderer takes them, then sends directly', () => {
    const sent: CliInstallNotice[] = [];
    const q = new CliNoticeQueue((n) => (sent.push(n), true));
    q.push(note(1));
    expect(sent).toEqual([]);
    expect(q.take()).toEqual([note(1)]);
    q.push(note(2));
    expect(sent).toEqual([note(2)]);
    expect(q.take()).toEqual([]);
  });

  it('queues again for a new window, and when sending fails', () => {
    const sent: CliInstallNotice[] = [];
    let windowUp = true;
    const q = new CliNoticeQueue((n) => (windowUp ? (sent.push(n), true) : false));
    q.take();
    q.rendererGone();
    q.push(note(1));
    expect(sent).toEqual([]);
    expect(q.take()).toEqual([note(1)]);
    windowUp = false;
    q.push(note(2));
    expect(q.take()).toEqual([note(2)]);
  });
});
