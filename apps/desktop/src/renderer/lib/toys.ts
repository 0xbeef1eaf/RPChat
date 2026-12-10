/**
 * Settings → Toys, the parts that are not React: plain-words status line and cap summary for
 * toys connected through the phone companion. Pure, so it is tested without a DOM.
 */
import type { ToyDeviceView, ToysSettings, ToysStatus } from '@rp/shared';

/** One sentence on where things stand, for the status card. */
export function statusLine(status: ToysStatus | null): string {
  if (!status) return 'Status unavailable.';
  const phones = Array.isArray(status.phones) ? status.phones : [];
  const devices = Array.isArray(status.devices) ? status.devices : [];
  if (phones.length === 0) {
    return 'No phone with toys enabled is connected. Pair your phone in Settings → Server → Pair phone or desktop…, then open Toys on the phone and turn on "Let characters use these toys".';
  }
  const connected = phones.filter((p) => p.connected);
  if (connected.length === 0) {
    const firstErr = phones.find((p) => p.lastError)?.lastError;
    return firstErr ? `Could not reach phone toys: ${firstErr}` : 'Phone toys are not reachable right now.';
  }
  const n = devices.length;
  const toys = n === 0 ? 'no toy connected' : n === 1 ? `${devices[0]!.name} ready` : `${n} toys ready`;
  const where = connected.length === 1 ? (connected[0]!.device ?? 'Phone') : `${connected.length} phones`;
  return `${where}: ${toys}${status.playing > 0 ? ` (${status.playing} playing)` : ''}.`;
}

/** The caps that apply to a phone toy, for display in Settings → Toys. */
export function toyCapsText(settings: ToysSettings, toy: Pick<ToyDeviceView, 'caps'>): string {
  const strength = toy.caps ? Math.min(settings.maxStrength, toy.caps.maxStrength) : settings.maxStrength;
  const ms = toy.caps ? Math.min(settings.maxDurationMs, toy.caps.maxDurationMs) : settings.maxDurationMs;
  return `Applies: ${Math.round(strength * 100)}% for at most ${Math.round(ms / 1000)} s`;
}
