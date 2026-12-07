/**
 * Settings → Toys, the parts that are not React: the plain-words status line, the pairing list and
 * the settings patches the card sends. Pure, so it is tested without a DOM.
 */
import { TOYS_MAX_DURATION_MAX_MS, TOYS_MAX_DURATION_MIN_MS, normalizePairedToy, pairedToyNames } from '@rp/shared';
import type { PairedToy, ToyFoundDevice, ToysConnection, ToysSettings, ToysStatus } from '@rp/shared';

/** A row in the "Toys" list: found now, paired, or both. */
export interface ToyRow {
  name: string;
  /** Connected to the engine right now. */
  present: boolean;
  paired: boolean;
  features: string[];
  /** A paired toy's own caps, where the user set them (else the global ones apply). */
  maxStrength?: number;
  maxDurationMs?: number;
}

/**
 * Paired toys first (also those not connected now, so they can be forgotten), then the ones found
 * nearby, each name once.
 */
export function toyRows(settings: ToysSettings, status: ToysStatus | null): ToyRow[] {
  const found: ToyFoundDevice[] = status?.found ?? [];
  const paired = new Set(pairedToyNames(settings));
  const rows = new Map<string, ToyRow>();
  for (const toy of pairedToys(settings)) {
    rows.set(toy.name, { name: toy.name, present: false, paired: true, features: [], ...(toy.maxStrength !== undefined ? { maxStrength: toy.maxStrength } : {}), ...(toy.maxDurationMs !== undefined ? { maxDurationMs: toy.maxDurationMs } : {}) });
  }
  for (const d of found) {
    const row = rows.get(d.name);
    if (row) {
      row.present = true;
      row.features = d.features;
    } else rows.set(d.name, { name: d.name, present: true, paired: paired.has(d.name), features: d.features });
  }
  return [...rows.values()];
}

/** The paired toys as entries (bare names from older settings become `{ name }`). */
function pairedToys(settings: ToysSettings): PairedToy[] {
  return (settings.pairedDevices ?? []).map(normalizePairedToy).filter((t): t is PairedToy => t !== undefined);
}

/** The `toys` patch that pairs or forgets a toy (by its device name). Pairing keeps a toy's caps if it was paired already. */
export function pairPatch(settings: ToysSettings, name: string, pair: boolean): Pick<ToysSettings, 'pairedDevices'> {
  const all = pairedToys(settings);
  const rest = all.filter((t) => t.name !== name);
  if (!pair) return { pairedDevices: rest };
  return { pairedDevices: all.some((t) => t.name === name) ? all : [...rest, { name }] };
}

/**
 * The `toys` patch that sets or clears one paired toy's caps. `null` clears a cap (the global one
 * applies again); `undefined` leaves it as it is. Values are held to the same range as the global
 * caps. A toy that is not paired is left alone.
 */
export function toyCapPatch(settings: ToysSettings, name: string, caps: { maxStrength?: number | null; maxDurationMs?: number | null }): Pick<ToysSettings, 'pairedDevices'> {
  return {
    pairedDevices: pairedToys(settings).map((t) => {
      if (t.name !== name) return t;
      const next: PairedToy = { ...t };
      if (caps.maxStrength === null) delete next.maxStrength;
      else if (caps.maxStrength !== undefined && Number.isFinite(caps.maxStrength)) next.maxStrength = Math.min(1, Math.max(0, caps.maxStrength));
      if (caps.maxDurationMs === null) delete next.maxDurationMs;
      else if (caps.maxDurationMs !== undefined && Number.isFinite(caps.maxDurationMs)) next.maxDurationMs = Math.min(TOYS_MAX_DURATION_MAX_MS, Math.max(TOYS_MAX_DURATION_MIN_MS, Math.round(caps.maxDurationMs)));
      return next;
    }),
  };
}

/**
 * A cap field as typed: empty means "use the global cap" (null), a number is the cap, anything
 * else is not valid (undefined, so nothing changes). `percent` reads 0..100 into 0..1; otherwise
 * the text is seconds and the result is ms.
 */
export function parseCapField(text: string, kind: 'percent' | 'seconds'): number | null | undefined {
  const t = text.trim();
  if (t === '') return null;
  const v = Number(t);
  if (!Number.isFinite(v) || v < 0) return undefined;
  if (kind === 'percent') return v > 100 ? undefined : v / 100;
  return v <= 0 ? undefined : Math.round(v * 1000);
}

/** The caps that really apply to a paired toy, for the hint next to its fields. */
export function rowCapsText(settings: ToysSettings, row: ToyRow): string {
  const strength = Math.min(settings.maxStrength, row.maxStrength ?? Infinity);
  const ms = Math.min(settings.maxDurationMs, row.maxDurationMs ?? Infinity);
  return `Applies: ${Math.round(strength * 100)}% for at most ${Math.round(ms / 1000)} s`;
}

/** The `toys` patch that switches the connection. The external address is kept either way. */
export function connectionPatch(connection: ToysConnection): Pick<ToysSettings, 'connection'> {
  return { connection };
}

/** Validate an external server address; null when it is fine, else why not. */
export function serverUrlProblem(url: string): string | null {
  if (!/^wss?:\/\/[^\s/]+/i.test(url.trim())) return 'The address must start with ws:// or wss://, for example ws://127.0.0.1:12345';
  return null;
}

/** One sentence on where things stand, for the status card. */
export function statusLine(settings: ToysSettings, status: ToysStatus | null): string {
  if (!settings.enabled) return 'Off. Characters cannot use your toys.';
  if (!status) return 'Status unavailable.';
  const builtin = settings.connection === 'builtin';
  if (status.connected) {
    const n = status.devices.length;
    const toys = n === 0 ? (builtin ? 'no paired toy connected' : 'no toy connected') : n === 1 ? `${status.devices[0]!.name} ready` : `${n} toys ready`;
    const where = builtin ? 'Built-in Bluetooth' : `Connected to ${status.serverName ?? 'the Intiface server'}`;
    return `${where}: ${toys}${status.scanning ? ', looking for toys…' : '.'}`;
  }
  if (builtin) {
    const engine = status.engine;
    if (engine?.state === 'missing') return engine.error ?? 'This build does not include the toy engine. Use an external Intiface server under Advanced.';
    if (engine?.state === 'starting') return 'Starting the Bluetooth engine…';
    if (engine?.state === 'failed') return `The Bluetooth engine is not running: ${engine.error ?? status.lastError ?? 'unknown error'}`;
    return status.lastError ? `Not connected: ${status.lastError}` : 'Not started yet. It starts when a character uses a toy, or press Scan.';
  }
  return status.lastError ? `Cannot reach ${status.serverUrl}: ${status.lastError}` : `Not connected to ${status.serverUrl} yet.`;
}
