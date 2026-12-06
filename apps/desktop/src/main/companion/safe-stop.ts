/**
 * What the host does every time the phone's Stop button reaches it (docs/spec/companion.md §6.4):
 *
 * 1. stops every toy and closes every media item, for every character;
 * 2. starts the 15-minute hush in core (notifications dropped, wakes paused, one high wake each);
 * 3. raises `safe-stop` `{ by: 'phone', at, source, device }` for every character, so each pack
 *    runs its own safe stop.
 *
 * The stops come first and each step runs even when an earlier one failed: nothing may keep
 * running because a later part went wrong.
 */
import type { HostEvent } from '@rp/shared';

export interface SafeStopDeps {
  stopToys(): Promise<unknown>;
  closeMedia(): Promise<unknown>;
  hush: { start(by: string): unknown };
  emit(event: HostEvent): void;
  logger: { warn(message: string, ...rest: unknown[]): void };
}

export function createSafeStop(deps: SafeStopDeps): (info: { at: string; source: string; device: string }) => Promise<void> {
  return async (info) => {
    const results = await Promise.allSettled([deps.stopToys(), deps.closeMedia()]);
    for (const r of results) if (r.status === 'rejected') deps.logger.warn('[companion] safe-stop: a stop failed', r.reason);
    try {
      deps.hush.start('phone');
    } catch (err) {
      deps.logger.warn('[companion] safe-stop: the hush did not start', err);
    }
    // No characterRef: a host event without one reaches every character.
    deps.emit({ name: 'safe-stop', data: { by: 'phone', at: info.at, source: info.source, device: info.device }, at: new Date().toISOString() });
  };
}
