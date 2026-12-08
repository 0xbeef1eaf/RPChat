/** Settings → Companion: what the gateway reports to the app (docs/spec/companion.md). */
import type { CompanionDeviceGuard } from './companion-policy.js';

/** One paired phone, as Settings lists it. */
export interface CompanionDeviceInfo {
  id: string;
  name: string;
  platform: 'android' | 'ios';
  /** Abilities the user switched on in the app (from its last `hello`). */
  abilities: string[];
  appVersion?: string;
  pairedAt: string;
  /** When it was last connected, or null when never since pairing. */
  lastSeen: string | null;
  online: boolean;
  battery?: { level: number; charging: boolean };
  /** The push service its token is for, when it sent one (it can be woken while offline). */
  push?: 'apns' | 'fcm';
  /** What the policy's `companion` block engaged on it, from its last `policy.apply` answer. */
  guard?: CompanionDeviceGuard;
}

export interface CompanionStatus {
  enabled: boolean;
  /** The server is listening. */
  running: boolean;
  port: number | null;
  /** The addresses the server listens on. */
  hosts: string[];
  tailscale: { detected: boolean; ip: string | null };
  /** The endpoints a pairing QR code advertises, in order. */
  endpoints: string[];
  /** The last start error, if any. */
  error?: string;
  devices: CompanionDeviceInfo[];
  /** The live pairing code, if one is open. */
  pairing: { expiresAt: string } | null;
  /** The connection in use and the Cloudflare side of it (absent in tests without a tunnel). */
  tunnel?: CompanionTunnelStatus;
  /** Which push credentials are stored (never the keys themselves). */
  push?: CompanionPushStatus;
}

/** Settings → Companion → Push: what is stored. The keys are never shown again. */
export interface CompanionPushStatus {
  apns: { configured: boolean; bundleId?: string; production?: boolean };
  fcm: { configured: boolean; projectId?: string };
}

/**
 * New push credentials from Settings. A field left out keeps what is stored; `null` deletes it.
 * - `apns`: the `.p8` auth key text, its key id, the team id, the app's bundle id, and whether to
 *   use production APNs (TestFlight, ad hoc) rather than the sandbox (debug builds).
 * - `fcm`: the service-account JSON text and, optionally, the project id (else the JSON's own).
 */
export interface CompanionPushInput {
  apns?: { key: string; keyId: string; teamId: string; bundleId: string; production: boolean } | null;
  fcm?: { serviceAccount: string; projectId?: string } | null;
}

/** The connection a mode resolved to (`auto` never appears here). */
export type CompanionActiveConnection = 'tailscale' | 'cloudflare' | 'quick-tunnel' | 'own-url';

/** Settings → Companion → Connection: what is in use, why, and how cloudflared is doing. */
export interface CompanionTunnelStatus {
  /** What the setting resolved to. */
  active: CompanionActiveConnection;
  /** Why, in a few words: "cloudflared is logged in", "cloudflared not set up", "chosen in Settings". */
  reason: string;
  /** A tunnel token is stored (the token itself never leaves the main process). */
  tokenSet: boolean;
  /** cloudflared is logged in: an origin certificate was found (its path). */
  originCert: string | null;
  /** The named tunnel's hostname, when there is one. */
  hostname: string | null;
  /** The logged-in setup: the zone name, when known. */
  zone: string | null;
  /** The cloudflared process: `off` when none runs. */
  state: 'off' | 'starting' | 'connected' | 'error';
  /** The last error, or the last stderr line of a cloudflared that failed. */
  error?: string;
  /** The quick tunnel's current URL. */
  quickUrl?: string;
  /** The logged-in setup: an old address the app could not remove from Cloudflare DNS, and what to do. */
  dnsWarning?: string;
  /** The cloudflared binary the app uses, and the app's own install of it. */
  cloudflared: CloudflaredInfo;
}

export interface CloudflaredInfo {
  /** `managed`: the app's own copy (userData/bin); `path`: found on PATH; `none`: not installed. */
  source: 'managed' | 'path' | 'none';
  path: string | null;
  /** `cloudflared --version`, e.g. "2026.11.1", when known. */
  version: string | null;
  /** The version the app downloads. */
  pinned: string;
  /** The download, while one runs or after it failed. */
  install: { state: 'idle' | 'downloading' | 'ready' | 'failed' | 'unsupported'; received?: number; total?: number; error?: string };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** A tunnel DNS label: `rp-` and twelve lowercase base32 characters (60 random bits). */
export const TUNNEL_LABEL_PATTERN = /^rp-[a-z2-7]{12}$/;

/** Pure: a tunnel DNS label from at least 8 random bytes (`crypto.randomBytes` / `getRandomValues`). */
export function tunnelLabelFrom(bytes: Uint8Array): string {
  if (bytes.length < 8) throw new Error('tunnelLabelFrom needs at least 8 random bytes');
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < 12) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
    if (out.length === 12) break;
  }
  return `rp-${out}`;
}

/** A fresh one-time pairing code, ready to show as a QR code. */
export interface CompanionPairing {
  /** The QR text (`encodeQrPayload`). */
  qr: string;
  expiresAt: string;
  endpoints: string[];
}
