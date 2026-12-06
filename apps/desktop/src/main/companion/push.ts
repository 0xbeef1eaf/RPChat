/**
 * Content-free pushes to a sleeping phone, sent by the desktop itself (docs/spec/companion.md §4).
 * No relay and no SDK: `node:http2` and `node:crypto` only.
 *
 * - **APNs** (iOS): an alert with the fixed text "New message" and `content-available: 1`,
 *   authenticated with an ES256 JWT made from the user's `.p8` auth key.
 * - **FCM HTTP v1** (Android): a data-only message `{ t: "sync" }`, authenticated with an OAuth
 *   token. The token comes from Google's token endpoint, in exchange for an RS256 JWT signed with
 *   the user's service-account key.
 *
 * A push never carries message text, a character name or anything else private. The phone wakes,
 * connects over the tunnel and syncs.
 *
 * `PushNotifier` decides whether to send: credentials present, not hushed, and at most one push per
 * device per `debounceMs`. The gateway decides which devices: paired, with a token, not connected.
 */
import * as http2 from 'node:http2';
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import type { PushToken } from '@rp/companion-protocol';
import { RpError } from '@rp/shared';

/** Secret store owner (the gateway's own) and the names the push credentials are kept under. */
export const PUSH_SECRET_OWNER = 'rpchat:companion';
export const APNS_SECRET = 'push:apns';
export const FCM_SECRET = 'push:fcm';

/** The fixed, neutral text of an iOS push. Never the message. */
export const PUSH_ALERT_TEXT = 'New message';
/** At most one push per device in this window. */
export const PUSH_DEBOUNCE_MS = 60_000;

export const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
export const APNS_SANDBOX_ORIGIN = 'https://api.sandbox.push.apple.com';
export const FCM_ORIGIN = 'https://fcm.googleapis.com';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** APNs wants a fresh JWT at least every hour and refuses one renewed more than every 20 minutes. */
const APNS_JWT_TTL_S = 50 * 60;
const REQUEST_TIMEOUT_MS = 15_000;

export interface ApnsCredentials {
  /** The `.p8` auth key (PEM, PKCS#8, EC P-256). */
  key: string;
  /** The key's id (10 characters, from the Apple developer account). */
  keyId: string;
  /** The Apple developer team id (10 characters). */
  teamId: string;
  /** The app's bundle id, the APNs topic, e.g. `app.rpchat.companion`. */
  bundleId: string;
  /** Production APNs (TestFlight, ad hoc) or the sandbox (debug builds from Xcode). A device's own `sandbox` flag wins. */
  production: boolean;
}

export interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
  token_uri?: string;
}

export interface FcmCredentials {
  serviceAccount: ServiceAccount;
  projectId: string;
}

export interface PushCredentials {
  apns?: ApnsCredentials;
  fcm?: FcmCredentials;
}

/** What Settings → Companion may show about the stored credentials (never the keys). */
export interface PushCredentialSummary {
  apns: { configured: boolean; bundleId?: string; production?: boolean };
  fcm: { configured: boolean; projectId?: string };
}

export function summarize(c: PushCredentials): PushCredentialSummary {
  return {
    apns: c.apns ? { configured: true, bundleId: c.apns.bundleId, production: c.apns.production } : { configured: false },
    fcm: c.fcm ? { configured: true, projectId: c.fcm.projectId } : { configured: false },
  };
}

// ---- validation (Settings pastes) -----------------------------------------------------------

const APPLE_ID = /^[A-Z0-9]{10}$/;
const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const PROJECT_ID = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$/;

/** Checks pasted APNs fields; throws `INVALID_ARGUMENT` with a plain reason. */
export function parseApnsCredentials(input: unknown): ApnsCredentials {
  const r = (input ?? {}) as Record<string, unknown>;
  const key = typeof r['key'] === 'string' ? r['key'].trim() : '';
  const keyId = typeof r['keyId'] === 'string' ? r['keyId'].trim().toUpperCase() : '';
  const teamId = typeof r['teamId'] === 'string' ? r['teamId'].trim().toUpperCase() : '';
  const bundleId = typeof r['bundleId'] === 'string' ? r['bundleId'].trim() : '';
  if (!APPLE_ID.test(keyId)) throw new RpError('INVALID_ARGUMENT', 'The key id is 10 letters and digits (Apple developer account → Keys)');
  if (!APPLE_ID.test(teamId)) throw new RpError('INVALID_ARGUMENT', 'The team id is 10 letters and digits (Apple developer account → Membership)');
  if (!BUNDLE_ID.test(bundleId) || bundleId.length > 155) throw new RpError('INVALID_ARGUMENT', 'The bundle id looks like app.rpchat.companion');
  let k: KeyObject;
  try {
    k = createPrivateKey(key);
  } catch {
    throw new RpError('INVALID_ARGUMENT', 'The APNs key must be the whole .p8 file, from -----BEGIN PRIVATE KEY----- to the end');
  }
  if (k.asymmetricKeyType !== 'ec' || k.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new RpError('INVALID_ARGUMENT', 'The APNs key must be an Apple .p8 auth key (EC P-256)');
  return { key, keyId, teamId, bundleId, production: r['production'] !== false };
}

/** Checks a pasted service-account JSON (and an optional project id); throws `INVALID_ARGUMENT`. */
export function parseFcmCredentials(input: unknown): FcmCredentials {
  const r = (input ?? {}) as Record<string, unknown>;
  let sa: Record<string, unknown>;
  try {
    sa = typeof r['serviceAccount'] === 'string' ? (JSON.parse(r['serviceAccount']) as Record<string, unknown>) : ((r['serviceAccount'] ?? {}) as Record<string, unknown>);
  } catch {
    throw new RpError('INVALID_ARGUMENT', 'The service account must be the JSON file from Firebase (Project settings → Service accounts)');
  }
  if (!sa || typeof sa !== 'object' || typeof sa['client_email'] !== 'string' || typeof sa['private_key'] !== 'string') {
    throw new RpError('INVALID_ARGUMENT', 'The service account JSON needs client_email and private_key');
  }
  let k: KeyObject;
  try {
    k = createPrivateKey(sa['private_key']);
  } catch {
    throw new RpError('INVALID_ARGUMENT', 'The service account private_key is not a readable key');
  }
  if (k.asymmetricKeyType !== 'rsa') throw new RpError('INVALID_ARGUMENT', 'The service account private_key must be an RSA key');
  const given = typeof r['projectId'] === 'string' ? r['projectId'].trim() : '';
  const projectId = given || (typeof sa['project_id'] === 'string' ? sa['project_id'] : '');
  if (!PROJECT_ID.test(projectId)) throw new RpError('INVALID_ARGUMENT', 'The Firebase project id looks like my-project-1234');
  const serviceAccount: ServiceAccount = {
    client_email: sa['client_email'],
    private_key: sa['private_key'],
    ...(typeof sa['project_id'] === 'string' ? { project_id: sa['project_id'] } : {}),
    ...(typeof sa['token_uri'] === 'string' && sa['token_uri'].startsWith('https://') ? { token_uri: sa['token_uri'] } : {}),
  };
  return { serviceAccount, projectId };
}

// ---- JWTs ----------------------------------------------------------------------------------

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url');
}

function signJwt(header: Record<string, unknown>, claims: Record<string, unknown>, sign: (input: string) => Buffer): string {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  return `${input}.${b64url(sign(input))}`;
}

/** The APNs provider token: ES256, `{ alg, kid }` / `{ iss: teamId, iat }`, the signature as raw r||s. */
export function apnsJwt(c: Pick<ApnsCredentials, 'key' | 'keyId' | 'teamId'>, nowSec: number): string {
  return signJwt({ alg: 'ES256', kid: c.keyId }, { iss: c.teamId, iat: nowSec }, (input) =>
    createSign('SHA256').update(input).sign({ key: c.key, dsaEncoding: 'ieee-p1363' }),
  );
}

/** The assertion exchanged at Google's token endpoint: RS256, one hour. */
export function googleAssertion(sa: ServiceAccount, nowSec: number, scope = FCM_SCOPE, audience = sa.token_uri ?? GOOGLE_TOKEN_URL): string {
  return signJwt({ alg: 'RS256', typ: 'JWT' }, { iss: sa.client_email, scope, aud: audience, iat: nowSec, exp: nowSec + 3600 }, (input) =>
    createSign('RSA-SHA256').update(input).sign(sa.private_key),
  );
}

// ---- HTTP/2 --------------------------------------------------------------------------------

export interface H2Response {
  status: number;
  headers: http2.IncomingHttpHeaders;
  body: string;
}

export type H2Request = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<H2Response>;

/** One HTTP/2 request on a fresh session (pushes are rare; no pooling needed). */
export const h2Request: H2Request = (url, init) =>
  new Promise((resolve, reject) => {
    const u = new URL(url);
    const session = http2.connect(u.origin);
    const fail = (err: unknown) => {
      session.destroy();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    session.on('error', fail);
    session.setTimeout(REQUEST_TIMEOUT_MS, () => fail(new Error(`${u.host} timed out`)));
    const req = session.request({ ':method': init.method, ':path': `${u.pathname}${u.search}`, ...init.headers });
    let headers: http2.IncomingHttpHeaders = {};
    let body = '';
    req.setEncoding('utf8');
    req.on('response', (h) => (headers = h));
    req.on('data', (chunk: string) => {
      if (body.length < 65_536) body += chunk;
    });
    req.on('end', () => {
      session.close();
      resolve({ status: Number(headers[':status'] ?? 0), headers, body });
    });
    req.on('error', fail);
    req.end(init.body);
  });

// ---- senders -------------------------------------------------------------------------------

export type PushOutcome =
  | { sent: true; kind: PushToken['kind'] }
  /** `invalid-token`: the phone's token is dead (uninstalled, or the wrong environment); forget it. */
  | { sent: false; reason: 'no-credentials' | 'invalid-token' | 'failed'; message?: string };

export interface PushSenderOptions {
  credentials(): Promise<PushCredentials>;
  request?: H2Request;
  now?: () => number;
  /** Tests: other origins than Apple's and Google's. */
  origins?: { apnsProduction?: string; apnsSandbox?: string; fcm?: string; googleToken?: string };
}

/** Sends one push to one token. Keeps the APNs JWT and the Google access token while they are good. */
export class PushSender {
  private apnsToken: { jwt: string; keyId: string; teamId: string; at: number } | undefined;
  private googleToken: { token: string; email: string; expiresAt: number } | undefined;

  constructor(private readonly o: PushSenderOptions) {}

  private nowMs(): number {
    return (this.o.now ?? Date.now)();
  }

  private get request(): H2Request {
    return this.o.request ?? h2Request;
  }

  async send(push: PushToken): Promise<PushOutcome> {
    const creds = await this.o.credentials();
    try {
      if (push.kind === 'apns') return creds.apns ? await this.sendApns(creds.apns, push) : { sent: false, reason: 'no-credentials' };
      return creds.fcm ? await this.sendFcm(creds.fcm, push) : { sent: false, reason: 'no-credentials' };
    } catch (err) {
      return { sent: false, reason: 'failed', message: (err as Error).message };
    }
  }

  private apnsJwt(c: ApnsCredentials): string {
    const now = Math.floor(this.nowMs() / 1000);
    const t = this.apnsToken;
    if (t && t.keyId === c.keyId && t.teamId === c.teamId && now - t.at < APNS_JWT_TTL_S) return t.jwt;
    const jwt = apnsJwt(c, now);
    this.apnsToken = { jwt, keyId: c.keyId, teamId: c.teamId, at: now };
    return jwt;
  }

  private async sendApns(c: ApnsCredentials, push: PushToken): Promise<PushOutcome> {
    const sandbox = push.sandbox ?? !c.production;
    const origin = sandbox ? (this.o.origins?.apnsSandbox ?? APNS_SANDBOX_ORIGIN) : (this.o.origins?.apnsProduction ?? APNS_PRODUCTION_ORIGIN);
    const token = push.token.replace(/[^0-9a-fA-F]/g, '');
    if (!token) return { sent: false, reason: 'invalid-token' };
    const res = await this.request(`${origin}/3/device/${token}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${this.apnsJwt(c)}`,
        'apns-topic': c.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        // A newer push replaces an older one still waiting: one "New message" at a time.
        'apns-collapse-id': 'rpchat-sync',
        'apns-expiration': String(Math.floor(this.nowMs() / 1000) + 24 * 3600),
        'content-type': 'application/json',
      },
      body: JSON.stringify(apnsPayload()),
    });
    if (res.status === 200) return { sent: true, kind: 'apns' };
    const reason = readJson(res.body)?.['reason'];
    if (res.status === 403 && reason === 'ExpiredProviderToken') this.apnsToken = undefined;
    if (res.status === 410 || (res.status === 400 && (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic'))) {
      return { sent: false, reason: 'invalid-token', message: String(reason ?? res.status) };
    }
    return { sent: false, reason: 'failed', message: `APNs ${res.status}${typeof reason === 'string' ? ` ${reason}` : ''}` };
  }

  private async accessToken(c: FcmCredentials): Promise<string> {
    const now = this.nowMs();
    const t = this.googleToken;
    if (t && t.email === c.serviceAccount.client_email && now < t.expiresAt) return t.token;
    const url = this.o.origins?.googleToken ?? c.serviceAccount.token_uri ?? GOOGLE_TOKEN_URL;
    const assertion = googleAssertion(c.serviceAccount, Math.floor(now / 1000), FCM_SCOPE, c.serviceAccount.token_uri ?? GOOGLE_TOKEN_URL);
    const res = await this.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
    });
    const json = readJson(res.body);
    const token = json?.['access_token'];
    if (res.status !== 200 || typeof token !== 'string') throw new Error(`Google token endpoint ${res.status}${typeof json?.['error'] === 'string' ? ` ${json['error']}` : ''}`);
    const ttl = typeof json?.['expires_in'] === 'number' ? json['expires_in'] : 3600;
    this.googleToken = { token, email: c.serviceAccount.client_email, expiresAt: now + Math.max(60, ttl - 60) * 1000 };
    return token;
  }

  private async sendFcm(c: FcmCredentials, push: PushToken): Promise<PushOutcome> {
    const access = await this.accessToken(c);
    const origin = this.o.origins?.fcm ?? FCM_ORIGIN;
    const res = await this.request(`${origin}/v1/projects/${encodeURIComponent(c.projectId)}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
      body: JSON.stringify(fcmMessage(push.token)),
    });
    if (res.status === 200) return { sent: true, kind: 'fcm' };
    const err = readJson(res.body)?.['error'] as { status?: string; message?: string } | undefined;
    if (res.status === 401) this.googleToken = undefined;
    if (res.status === 404 || err?.status === 'NOT_FOUND' || err?.status === 'UNREGISTERED') return { sent: false, reason: 'invalid-token', message: err?.status ?? String(res.status) };
    return { sent: false, reason: 'failed', message: `FCM ${res.status}${err?.status ? ` ${err.status}` : ''}` };
  }
}

/** The whole APNs payload. Fixed: nothing from the message is in it. */
export function apnsPayload(): Record<string, unknown> {
  return { aps: { alert: { body: PUSH_ALERT_TEXT }, sound: 'default', 'content-available': 1 } };
}

/** The whole FCM message. Data only (no `notification`), so the app decides what to show after it syncs. */
export function fcmMessage(token: string): Record<string, unknown> {
  return { message: { token, data: { t: 'sync' }, android: { priority: 'HIGH', ttl: '86400s', collapse_key: 'rpchat-sync' } } };
}

function readJson(body: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(body) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

// ---- policy --------------------------------------------------------------------------------

export type PushReason = 'message' | 'notification';

export interface PushNotifierOptions {
  sender: Pick<PushSender, 'send'>;
  /** True while the user's Stop hush is on: no push at all. */
  hushed(): boolean;
  /** A device's token turned out dead; the gateway forgets it. */
  onInvalidToken?(deviceId: string): void;
  logger?: { info(message: string, ...rest: unknown[]): void; warn(message: string, ...rest: unknown[]): void };
  now?: () => number;
  debounceMs?: number;
}

/** Whether to wake a device now: hush, then debounce, then send. */
export class PushNotifier {
  private readonly last = new Map<string, number>();

  constructor(private readonly o: PushNotifierOptions) {}

  /** Wake one offline device. Resolves with what happened; never throws. */
  async wake(device: { id: string; name: string; push: PushToken }, reason: PushReason): Promise<PushOutcome | { sent: false; reason: 'hushed' | 'debounced' }> {
    if (this.o.hushed()) return { sent: false, reason: 'hushed' };
    const now = (this.o.now ?? Date.now)();
    const last = this.last.get(device.id);
    if (last !== undefined && now - last < (this.o.debounceMs ?? PUSH_DEBOUNCE_MS)) return { sent: false, reason: 'debounced' };
    this.last.set(device.id, now);
    const out = await this.o.sender.send(device.push).catch((err: unknown) => ({ sent: false as const, reason: 'failed' as const, message: (err as Error).message }));
    if (out.sent) this.o.logger?.info(`[companion] push (${reason}) sent to ${device.name}`);
    else if (out.reason === 'invalid-token') {
      this.o.logger?.warn(`[companion] ${device.name}'s push token is no longer valid; it registers again when the app opens`);
      this.o.onInvalidToken?.(device.id);
    } else if (out.reason === 'no-credentials') {
      // Nothing to send with: let the next message try again once credentials are set.
      this.last.delete(device.id);
    } else this.o.logger?.warn(`[companion] push to ${device.name} failed: ${out.message ?? 'unknown error'}`);
    return out;
  }

  /** Forget a device's debounce (it connected, or was revoked). */
  reset(deviceId: string): void {
    this.last.delete(deviceId);
  }
}

// ---- credential storage --------------------------------------------------------------------

export interface PushSecretStore {
  get(owner: string, name: string): Promise<string | undefined>;
  set(owner: string, name: string, value: string): Promise<void>;
  delete(owner: string, name: string): Promise<boolean>;
}

/** The push credentials in the secret store, one JSON value per service. Read on every push (the store caches). */
export class PushCredentialStore {
  constructor(private readonly store: PushSecretStore) {}

  async load(): Promise<PushCredentials> {
    const [apns, fcm] = await Promise.all([this.read(APNS_SECRET, parseApnsCredentials), this.read(FCM_SECRET, parseFcmCredentials)]);
    return { ...(apns ? { apns } : {}), ...(fcm ? { fcm } : {}) };
  }

  /** Checks, then stores or deletes. A field left out is kept; `null` deletes. Nothing is stored when a check fails. */
  async update(input: { apns?: unknown; fcm?: unknown }): Promise<PushCredentials> {
    const apns = input.apns === undefined || input.apns === null ? input.apns : parseApnsCredentials(input.apns);
    const fcm = input.fcm === undefined || input.fcm === null ? input.fcm : parseFcmCredentials(input.fcm);
    if (apns === null) await this.store.delete(PUSH_SECRET_OWNER, APNS_SECRET);
    else if (apns) await this.store.set(PUSH_SECRET_OWNER, APNS_SECRET, JSON.stringify(apns));
    if (fcm === null) await this.store.delete(PUSH_SECRET_OWNER, FCM_SECRET);
    else if (fcm) await this.store.set(PUSH_SECRET_OWNER, FCM_SECRET, JSON.stringify(fcm));
    return this.load();
  }

  private async read<T>(name: string, parse: (v: unknown) => T): Promise<T | undefined> {
    const raw = await this.store.get(PUSH_SECRET_OWNER, name);
    if (!raw) return undefined;
    try {
      return parse(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
}
