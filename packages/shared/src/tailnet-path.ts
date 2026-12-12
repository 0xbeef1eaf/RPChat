/**
 * Parsing and wording for the desktop tailnet node's route to the server (`rp-tsnet dial`'s
 * `path` events), shared by the desktop main process (logs, error text) and renderer (status UI).
 */
import type { TailnetPathKind, TailnetPathStatus } from './server.js';

const KINDS: readonly TailnetPathKind[] = ['direct', 'derp', 'peer-relay', 'connecting', 'peer-missing', 'down'];

/**
 * Shown where a relayed or failing tailnet path may be down to a VPN. A VPN that blocks the local
 * network (ProtonVPN without "Allow LAN connections", or a kill switch) takes away the direct path.
 */
export const TAILNET_VPN_HINT =
  'If a VPN is on, it may be blocking the local network: allow LAN connections in the VPN, or exclude RPChat from it with split tunnelling';

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** Parse an rp-tsnet `path` event (or a `dial-error` event's `path`); undefined if it is not one. */
export function parseTailnetPathEvent(ev: unknown, at: Date = new Date()): TailnetPathStatus | undefined {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return undefined;
  const o = ev as Record<string, unknown>;
  const kind = o.kind;
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) return undefined;
  const endpoint = str(o.endpoint);
  const derpRegion = str(o.derpRegion);
  const derpRegionName = str(o.derpRegionName);
  const homeDerp = str(o.homeDerp);
  const health = Array.isArray(o.health) ? o.health.filter((h): h is string => typeof h === 'string' && h.length > 0) : [];
  return {
    kind: kind as TailnetPathKind,
    ...(endpoint ? { endpoint } : {}),
    ...(derpRegion ? { derpRegion } : {}),
    ...(derpRegionName ? { derpRegionName } : {}),
    ...(homeDerp ? { homeDerp } : {}),
    ...(typeof o.peerOnline === 'boolean' ? { peerOnline: o.peerOnline } : {}),
    ...(typeof o.handshakeAgoSec === 'number' && o.handshakeAgoSec > 0 ? { handshakeAgoSec: o.handshakeAgoSec } : {}),
    ...(health.length > 0 ? { health } : {}),
    at: at.toISOString(),
  };
}

function region(p: TailnetPathStatus): string {
  if (p.derpRegionName && p.derpRegion) return `${p.derpRegionName}, ${p.derpRegion}`;
  return p.derpRegionName ?? p.derpRegion ?? 'unknown region';
}

function isPrivateEndpoint(endpoint: string): boolean {
  const host = endpoint.replace(/^\[/, '').replace(/\](:\d+)?$/, '').replace(/:\d+$/, '');
  return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|fe80:|fd|fc)/i.test(host);
}

export interface TailnetPathDescription {
  /** One line: "Direct over the LAN (192.168.1.20:41641)", "Relayed through DERP (Frankfurt, fra)". */
  label: string;
  /** Whether the path is usable (direct or relayed) rather than broken or still forming. */
  ok: boolean;
  /** Extra explanation, e.g. why it is relayed and what to change; absent when nothing to add. */
  hint?: string;
}

/** Plain-language description of a tailnet path, for the status UI and logs. */
export function describeTailnetPath(p: TailnetPathStatus): TailnetPathDescription {
  const health = p.health && p.health.length > 0 ? ` (${p.health.join('; ')})` : '';
  switch (p.kind) {
    case 'direct':
      return {
        label: p.endpoint
          ? `Direct${isPrivateEndpoint(p.endpoint) ? ' over the LAN' : ''} (${p.endpoint})`
          : 'Direct',
        ok: true,
      };
    case 'derp':
      return {
        label: `Relayed through Tailscale DERP (${region(p)})`,
        ok: true,
        hint: `Works, but slower than a direct connection. ${TAILNET_VPN_HINT}, to connect directly.`,
      };
    case 'peer-relay':
      return { label: `Relayed through a tailnet peer relay${p.endpoint ? ` (${p.endpoint})` : ''}`, ok: true };
    case 'connecting':
      return {
        label: `No tunnel to the server yet${health}`,
        ok: false,
        ...(p.peerOnline === false ? { hint: 'The server’s tailnet node is offline.' } : {}),
      };
    case 'peer-missing':
      return {
        label: 'The server is not on this app’s tailnet',
        ok: false,
        hint: 'The server’s tailnet node is offline, or not shared with this desktop’s node.',
      };
    case 'down':
    default:
      return {
        label: `The app’s tailnet node is not running${health}`,
        ok: false,
        hint: 'It may be signed out, or unable to reach Tailscale’s servers: a VPN kill switch or firewall can block them. Excluding RPChat from the VPN with split tunnelling avoids that.',
      };
  }
}

/** Short form for logs: `direct 192.168.1.20:41641`, `derp fra (Frankfurt)`, `connecting [health…]`. */
export function formatTailnetPathForLog(p: TailnetPathStatus): string {
  const parts: string[] = [p.kind];
  if (p.endpoint) parts.push(p.endpoint);
  if (p.derpRegion) parts.push(p.derpRegionName ? `${p.derpRegion} (${p.derpRegionName})` : p.derpRegion);
  if (p.homeDerp) parts.push(`home=${p.homeDerp}`);
  if (p.peerOnline === false) parts.push('server-offline');
  if (p.handshakeAgoSec !== undefined) parts.push(`handshake=${p.handshakeAgoSec}s ago`);
  if (p.health?.length) parts.push(`health=[${p.health.join('; ')}]`);
  return parts.join(' ');
}
