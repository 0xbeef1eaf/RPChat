/** Settings → Companion: what the gateway reports to the app (docs/spec/companion.md). */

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
}

/** A fresh one-time pairing code, ready to show as a QR code. */
export interface CompanionPairing {
  /** The QR text (`encodeQrPayload`). */
  qr: string;
  expiresAt: string;
  endpoints: string[];
}
