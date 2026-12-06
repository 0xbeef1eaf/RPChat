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
  /** The push service its token is for, when it sent one (it can be woken while offline). */
  push?: 'apns' | 'fcm';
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

/** A fresh one-time pairing code, ready to show as a QR code. */
export interface CompanionPairing {
  /** The QR text (`encodeQrPayload`). */
  qr: string;
  expiresAt: string;
  endpoints: string[];
}
