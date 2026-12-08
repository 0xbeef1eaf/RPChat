import { describe, expect, it } from 'vitest';
import type { CompanionDeviceGuard, CompanionPolicy } from '@rp/shared';
import { RpError } from '@rp/shared';
import { parsePolicy } from '../system/policy.js';
import { CompanionPolicySync, guardReport } from './policy-sync.js';

function harness(opts: { companion?: CompanionPolicy | null; live?: string[]; answer?: (device: string) => unknown } = {}) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown> }> = [];
  const guards: Array<{ device: string; guard: CompanionDeviceGuard }> = [];
  const warnings: string[] = [];
  let companion: CompanionPolicy | null = opts.companion ?? null;
  const sync = new CompanionPolicySync({
    current: async () => ({ companion, managedBy: 'family PC' }),
    gateway: {
      liveDevices: () => opts.live ?? ['d1'],
      call: async (device, ability, method, args) => {
        calls.push({ device, ability, method, args });
        if (opts.answer) return opts.answer(device);
        return { applied: true, deviceOwner: 'owner', uninstallBlocked: true };
      },
      setGuard: (device, guard) => guards.push({ device, guard }),
    },
    logger: { debug: () => undefined, warn: (m: string) => warnings.push(m) },
    now: () => Date.parse('2026-12-08T10:00:00Z'),
  });
  return { sync, calls, guards, warnings, set: (c: CompanionPolicy | null) => (companion = c) };
}

describe('CompanionPolicySync', () => {
  it('sends the block to a phone that connects and keeps its report', async () => {
    const h = harness({ companion: { allowUnpair: false } });
    await h.sync.deviceReady('d1');
    expect(h.calls).toEqual([{ device: 'd1', ability: 'policy', method: 'apply', args: { policy: { allowUnpair: false }, managedBy: 'family PC' } }]);
    expect(h.guards).toEqual([{ device: 'd1', guard: { applied: true, deviceOwner: 'owner', uninstallBlocked: true, at: '2026-12-08T10:00:00.000Z' } }]);
  });

  it('sends null when there is no block, so a phone lets go of an old one', async () => {
    const h = harness();
    await h.sync.deviceReady('d1');
    expect(h.calls[0]?.args).toEqual({ policy: null, managedBy: 'family PC' });
  });

  it('skips a phone too old to offer the ability', async () => {
    const h = harness({ live: [] });
    await h.sync.deviceReady('d1');
    expect(h.calls).toEqual([]);
  });

  it('a policy change reaches every connected phone; a failing one does not stop the rest', async () => {
    const h = harness({
      live: ['d1', 'd2'],
      answer: (d) => {
        if (d === 'd1') throw new RpError('CAPABILITY_FAILED', 'offline');
        return { applied: true, deviceOwner: 'none', problems: ['not the device owner'] };
      },
    });
    h.set({ settings: { phoneToys: false } });
    await h.sync.policyChanged();
    expect(h.calls.map((c) => c.device)).toEqual(['d1', 'd2']);
    expect(h.guards.map((g) => g.device)).toEqual(['d2']);
    expect(h.warnings.join('\n')).toMatch(/could not send the policy to d1/);
    expect(h.warnings.join('\n')).toMatch(/not fully in force on d2: not the device owner/);
  });
});

describe('guardReport', () => {
  it('keeps the known fields and drops the rest', () => {
    expect(guardReport({ applied: true, deviceOwner: 'owner', permissionsLocked: 2.4, safeBootBlocked: 'yes', extra: 1, problems: ['a', 3] })).toEqual({ applied: true, deviceOwner: 'owner', permissionsLocked: 2, problems: ['a'] });
    expect(guardReport({ applied: true, deviceOwner: 'root' })).toBeUndefined();
    expect(guardReport(null)).toBeUndefined();
  });
});

describe('the policy companion block', () => {
  it('parses a full block', () => {
    const p = parsePolicy({ version: 1, companion: { settings: { phoneToys: false, lockMaxMs: 86_400_000, audioVolumeCap: 0.5 }, allowUnpair: false, allowCharacterOverrides: false, deviceOwner: { blockFactoryReset: true } } });
    expect(p.companion).toEqual({ settings: { phoneToys: false, lockMaxMs: 86_400_000, audioVolumeCap: 0.5 }, allowUnpair: false, allowCharacterOverrides: false, deviceOwner: { blockFactoryReset: true } });
  });

  it.each([
    [{ companion: 'on' }, /companion must be an object/],
    [{ companion: { lockApp: true } }, /companion.lockApp is not/],
    [{ companion: { settings: { appLock: true } } }, /companion.settings.appLock is not/],
    [{ companion: { settings: { phoneToys: 1 } } }, /phoneToys must be a boolean/],
    [{ companion: { settings: { lockMaxMs: 60_000 } } }, /lockMaxMs must be a number from/],
    [{ companion: { allowUnpair: 'no' } }, /allowUnpair must be a boolean/],
    [{ companion: { deviceOwner: { blockEverything: true } } }, /blockEverything is not a device-owner switch/],
  ])('refuses %j', (extra, why) => {
    expect(() => parsePolicy({ version: 1, ...extra })).toThrow(why);
  });
});
