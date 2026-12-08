/**
 * The policy's `companion` block on the phones (docs/system-integration.md "Companion guard"),
 * through the phone's `policy` ability. No new frames, like the to-do sync: the desktop calls
 * `policy.apply { policy, managedBy }` on every phone that connects and on every connected phone
 * when the policy changes, and the phone answers with what it engaged (`CompanionGuardReport`),
 * which Settings → Companion shows per device.
 *
 * `policy: null` is sent too — it is how a phone learns the block is gone and lets go of what it
 * held. A phone too old to have the ability is skipped: it does not offer `policy` in `hello`.
 */
import type { CompanionDeviceGuard, CompanionGuardReport, CompanionPolicy, CompanionPolicyApply } from '@rp/shared';
import { COMPANION_POLICY_ABILITY } from '@rp/shared';

export interface CompanionPolicySyncDeps {
  /** The effective policy's `companion` block and owner line (null: none). */
  current(): Promise<{ companion: CompanionPolicy | null; managedBy?: string }>;
  gateway: {
    liveDevices(ability: string): string[];
    call(device: string, ability: string, method: string, args: Record<string, unknown>): Promise<unknown>;
    setGuard(deviceId: string, guard: CompanionDeviceGuard): void;
  };
  logger: { debug(message: string, ...rest: unknown[]): void; warn(message: string, ...rest: unknown[]): void };
  now?: () => number;
}

const OWNER_STATES = new Set(['owner', 'none', 'unsupported']);

/** Pure: a phone's `policy.apply` answer as a report, dropping anything malformed. */
export function guardReport(value: unknown): CompanionGuardReport | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.applied !== 'boolean' || typeof v.deviceOwner !== 'string' || !OWNER_STATES.has(v.deviceOwner)) return undefined;
  const out: CompanionGuardReport = { applied: v.applied, deviceOwner: v.deviceOwner as CompanionGuardReport['deviceOwner'] };
  for (const k of ['uninstallBlocked', 'forceStopBlocked', 'safeBootBlocked', 'factoryResetBlocked', 'debuggingBlocked'] as const) {
    if (typeof v[k] === 'boolean') out[k] = v[k] as boolean;
  }
  if (typeof v.permissionsLocked === 'number' && Number.isFinite(v.permissionsLocked) && v.permissionsLocked >= 0) out.permissionsLocked = Math.round(v.permissionsLocked);
  if (Array.isArray(v.problems)) {
    const problems = v.problems.filter((p): p is string => typeof p === 'string').slice(0, 20).map((p) => p.slice(0, 300));
    if (problems.length > 0) out.problems = problems;
  }
  return out;
}

export class CompanionPolicySync {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;

  constructor(private readonly deps: CompanionPolicySyncDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** One at a time, so two applies to one phone never cross. */
  private serial(f: () => Promise<void>): Promise<void> {
    const run = this.chain.then(f, f).catch((err: unknown) => this.deps.logger.debug('[companion] policy sync failed', err));
    this.chain = run;
    return run;
  }

  /** A phone connected: give it the block (or `null`, so it lets go of an old one). */
  deviceReady(deviceId: string): Promise<void> {
    return this.serial(async () => {
      if (!this.deps.gateway.liveDevices(COMPANION_POLICY_ABILITY).includes(deviceId)) return;
      await this.apply(deviceId, await this.args());
    });
  }

  /** The effective policy changed: every connected phone gets the new block. */
  policyChanged(): Promise<void> {
    return this.serial(async () => {
      const devices = this.deps.gateway.liveDevices(COMPANION_POLICY_ABILITY);
      if (devices.length === 0) return;
      const args = await this.args();
      for (const d of devices) await this.apply(d, args);
    });
  }

  private async args(): Promise<CompanionPolicyApply> {
    const { companion, managedBy } = await this.deps.current();
    return { policy: companion, ...(managedBy ? { managedBy } : {}) };
  }

  private async apply(deviceId: string, args: CompanionPolicyApply): Promise<void> {
    try {
      const report = guardReport(await this.deps.gateway.call(deviceId, COMPANION_POLICY_ABILITY, 'apply', args as unknown as Record<string, unknown>));
      if (!report) {
        this.deps.logger.warn(`[companion] ${deviceId} answered policy.apply with something that is not a report`);
        return;
      }
      if (report.problems?.length) this.deps.logger.warn(`[companion] the policy is not fully in force on ${deviceId}: ${report.problems.join('; ')}`);
      this.deps.gateway.setGuard(deviceId, { ...report, at: new Date(this.now()).toISOString() });
    } catch (err) {
      this.deps.logger.warn(`[companion] could not send the policy to ${deviceId}`, err);
    }
  }
}
