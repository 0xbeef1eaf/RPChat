/**
 * Cross-package contracts for the server-client architecture:
 * - The server (`apps/server`) owns characters/packs, sessions, state, memories, settings and policy.
 * - Clients (`apps/desktop`, `apps/companion`, web) connect over Noise IK WebSocket, receive
 *   authoritative settings & policy snapshots (`ClientConfigPush`), apply them locally, and execute
 *   local capabilities on behalf of characters.
 */
import type { CompanionDeviceGuard, CompanionPolicy } from './companion-policy.js';
import type { AppSettings } from './settings.js';
import type { AppPolicy, AppRestrictions, ManagedSettingsPaths, PolicyFile } from './system.js';

export type ClientKind = 'desktop' | 'phone' | 'web';
export type ClientPlatform = 'android' | 'ios' | 'linux' | 'macos' | 'windows' | 'web';

/** Authoritative settings + policy snapshot pushed by the server to clients on connect & on change. */
export interface ClientConfigPush {
  /** Monotonic revision number incremented whenever settings or policy change on the server. */
  revision: number;
  /** Effective settings after the server's policy has been applied. */
  settings: AppSettings;
  /** Effective server policy document (null when no policy is active). */
  policy: PolicyFile | null;
  /** Effective app-level restrictions derived from `policy`. */
  restrictions: AppRestrictions;
  /** Effective `app` block (`allowQuit`, `users`) derived from `policy`. */
  app: AppPolicy;
  /** Dotted settings paths pinned by `policy` (read-only on clients). */
  managed: ManagedSettingsPaths;
  /** Free-text administrator label from `policy.managedBy`. */
  managedBy?: string;
  /** Phone-specific companion policy block from `policy.companion`. */
  companionPolicy?: CompanionPolicy | null;
  /** Whether the receiving client currently holds server administrator permissions. */
  isAdmin?: boolean;
}

/** A paired/connected client as known to the server (desktop or phone). */
export interface ConnectedClientInfo {
  deviceId: string;
  name: string;
  platform: ClientPlatform;
  clientKind: ClientKind;
  appVersion: string;
  abilities: string[];
  pairedAt: string;
  lastSeen: string;
  online: boolean;
  /** Whether this client is authorized to administer server packs, settings, character state, memories, and policy. */
  isAdmin?: boolean;
  policyRevision?: number;
  guard?: CompanionDeviceGuard;
}

/** Invite payload printed by `rpchat-server --pair` (or shown as a QR code) to pair a new client. */
export interface ServerPairPayload {
  /** Format version (2 = TLS wss:// + bearer token). */
  v: 2;
  /** Server WebSocket URLs (`wss://...`), tried in order. */
  endpoints: string[];
  /** Single-use pairing code exchanged for a persistent client bearer token on first connect. */
  code: string;
  /** Human-readable server label. */
  name: string;
  /**
   * Optional SHA-256 hex fingerprint of the server's self-signed TLS certificate.
   * When present, clients pin this exact certificate; when omitted, standard CA TLS verification applies.
   */
  tlsFingerprint?: string;
  /**
   * Optional short-lived, single-use, pre-authorized Tailscale/Headscale auth key minted by the
   * server via the Tailnet Admin API so new clients join the tailnet with zero login or manual approval.
   */
  tailnetAuthKey?: string;
  /** Optional custom Tailscale/Headscale control plane URL (e.g. `https://headscale.example.com`). */
  tailnetControlUrl?: string;
}

/** Persisted client-side configuration for connecting to an rpchat server over TLS WebSocket. */
export interface ServerConnectionConfig {
  /** WebSocket endpoints of the server, tried in order (`wss://...`). */
  endpoints: string[];
  /** Per-client bearer token issued by the server on pairing. */
  token: string;
  /** Optional SHA-256 hex fingerprint of the server's self-signed TLS certificate. */
  tlsFingerprint?: string;
  /** Optional custom Tailscale/Headscale control plane URL learned from pairing. */
  tailnetControlUrl?: string;
  /** Human-readable server label from pairing / `welcome`. */
  serverName: string;
  /** This client's stable identifier. */
  deviceId: string;
  /** This client's display name (e.g. hostname). */
  deviceName: string;
}

/** A device/node reported by the server's Tailnet Admin API (Tailscale API v2 or Headscale API). */
export interface TailnetDeviceInfo {
  id: string;
  hostname: string;
  name: string;
  addresses: string[];
  authorized: boolean;
  tags: string[];
  online?: boolean;
  lastSeen?: string;
  os?: string;
}

/** Status of the server's Tailnet Admin API integration (for automated key minting & device approval). */
export interface TailnetAdminStatus {
  configured: boolean;
  provider: 'tailscale-oauth' | 'tailscale-api' | 'headscale' | 'none';
  tailnet?: string;
  controlUrl?: string;
  clientTags: string[];
  serverTags: string[];
}

export type ServerConnectionState = 'unpaired' | 'disconnected' | 'connecting' | 'pairing' | 'connected' | 'error';

/**
 * How the desktop's own tailnet node (`rp-tsnet dial`) reaches the server, from its `path` events.
 * - `direct`: UDP straight to the server (`endpoint`), usually over the LAN.
 * - `derp`: relayed through a Tailscale DERP server (`derpRegion`): works through VPNs and
 *   firewalls that block the direct path, but slower.
 * - `peer-relay`: relayed through another tailnet node.
 * - `connecting`: no WireGuard handshake with the server yet.
 * - `peer-missing`: the server's node is not in this node's netmap (offline, or not shared).
 * - `down`: the node itself is not running (logged out, cannot reach the control plane).
 */
export type TailnetPathKind = 'direct' | 'derp' | 'peer-relay' | 'connecting' | 'peer-missing' | 'down';

export interface TailnetPathStatus {
  kind: TailnetPathKind;
  endpoint?: string;
  derpRegion?: string;
  derpRegionName?: string;
  /** This node's home DERP region. */
  homeDerp?: string;
  peerOnline?: boolean;
  /** Seconds since the last WireGuard handshake with the server. */
  handshakeAgoSec?: number;
  /** tsnet health warnings (no DERP connection, no UDP, …). */
  health?: string[];
  /** ISO time this path was reported. */
  at: string;
}

/** Status of the desktop thin client's connection to the rpchat server. */
export interface ServerConnectionStatus {
  state: ServerConnectionState;
  paired: boolean;
  serverName?: string;
  endpoints: string[];
  activeEndpoint?: string;
  deviceId?: string;
  connectedAt?: string;
  lastError?: string;
  /** Tailscale interactive login URL emitted when the app-local desktop tsnet node needs first-time authorization. */
  tailnetAuthUrl?: string;
  /** How the app's tailnet node last reported reaching the server (tailnet endpoints only). */
  tailnetPath?: TailnetPathStatus;
  policyRevision?: number;
  managedBy?: string;
  tlsFingerprint?: string;
  /** Whether this client currently has server admin permissions. */
  isAdmin?: boolean;
  /**
   * The server revoked this desktop's token. It stays paired on paper, but only pairing again gets
   * it back — which is why `allowServerUnpair: false` does not refuse pairing a revoked desktop.
   */
  revoked?: boolean;
}

/** Parse and validate a JSON pairing invite payload produced by `rpchat-server --pair`. */
export function parseServerPairPayload(text: string): ServerPairPayload {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    throw new Error('Pairing payload must be valid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Pairing payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.v !== 2) {
    throw new Error(`Unsupported pairing payload version "${String(obj.v)}" (expected 2)`);
  }
  if (!Array.isArray(obj.endpoints) || obj.endpoints.length === 0 || !obj.endpoints.every((e) => typeof e === 'string' && /^wss?:\/\//.test(e))) {
    throw new Error('Pairing payload must include at least one ws:// or wss:// endpoint');
  }
  if (typeof obj.code !== 'string' || obj.code.length < 8) {
    throw new Error('Pairing payload must include a valid pairing code');
  }
  if (typeof obj.name !== 'string' || obj.name.length === 0) {
    throw new Error('Pairing payload must include a server name');
  }
  const fp = obj.tlsFingerprint;
  if (fp !== undefined && (typeof fp !== 'string' || !/^[0-9a-fA-F]{64}$/.test(fp))) {
    throw new Error('Pairing payload tlsFingerprint must be a 64-character SHA-256 hex string');
  }
  const tailnetAuthKey = obj.tailnetAuthKey;
  if (tailnetAuthKey !== undefined && (typeof tailnetAuthKey !== 'string' || tailnetAuthKey.length === 0)) {
    throw new Error('Pairing payload tailnetAuthKey must be a non-empty string');
  }
  const tailnetControlUrl = obj.tailnetControlUrl;
  if (tailnetControlUrl !== undefined && (typeof tailnetControlUrl !== 'string' || !/^https?:\/\//.test(tailnetControlUrl))) {
    throw new Error('Pairing payload tailnetControlUrl must be an http:// or https:// URL');
  }
  return {
    v: 2,
    endpoints: [...(obj.endpoints as string[])],
    code: obj.code,
    name: obj.name,
    ...(fp ? { tlsFingerprint: fp.toLowerCase() } : {}),
    ...(tailnetAuthKey ? { tailnetAuthKey } : {}),
    ...(tailnetControlUrl ? { tailnetControlUrl } : {}),
  };
}

/** Server-side policy view returned by `server.getPolicy` / `server.setPolicy`. */
export interface ServerPolicyStatus {
  present: boolean;
  policy: PolicyFile | null;
  restrictions: AppRestrictions;
  app: AppPolicy;
  managed: ManagedSettingsPaths;
  managedBy?: string;
  revision: number;
}
