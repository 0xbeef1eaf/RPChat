/** `sdk.presence`: fresh numbers from the senses provider. */
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { SensesProviderLike } from '../phase2.js';

export class PresenceHandler implements CapabilityHandler {
  readonly moduleId = 'presence';

  constructor(private readonly senses: SensesProviderLike) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const snap = await this.senses.snapshot(context.sessionId);
    switch (method) {
      case 'status':
        return snap as unknown as Json;
      case 'nowPlaying': {
        const opts = args[0];
        if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
          throw new RpError('INVALID_ARGUMENT', 'sdk.presence.nowPlaying expects { device? }');
        }
        const device = opts && typeof opts === 'object' ? (opts as { device?: unknown }).device : undefined;
        if (device === undefined || device === null || device === 'desktop') {
          return (snap.nowPlaying ?? null) as unknown as Json;
        }
        if (typeof device !== 'string' || device.trim().length === 0) {
          throw new RpError('INVALID_ARGUMENT', 'device must be a non-empty string');
        }
        const devices = Array.isArray(snap.devices) ? snap.devices : [];
        const picked =
          device === 'phone'
            ? devices.find((d) => d.online && d.nowPlaying !== null) ?? devices.find((d) => d.online)
            : devices.find((d) => d.id === device) ?? devices.find((d) => d.name === device);
        return (picked?.online ? (picked.nowPlaying ?? null) : null) as unknown as Json;
      }
      case 'activeWindow':
        return (snap.activeWindow ?? null) as unknown as Json;
      case 'idleMs':
        return snap.idleMs;
      case 'appIdleMs':
        return snap.appIdleMs;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.presence.${method}`);
    }
  }
}
