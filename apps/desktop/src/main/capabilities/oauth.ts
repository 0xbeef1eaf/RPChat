/**
 * `sdk.oauth`: OAuth 2 authorization-code logins (PKCE by default) with a loopback redirect. The
 * user signs in in their own browser; the host receives the code on `http://127.0.0.1:<port><path>`,
 * exchanges it, and keeps the tokens in the secret store under `oauth:<id>`. The character never
 * sees a token: `sdk.web.fetch(url, { auth: id })` adds the bearer header, refreshing it first when
 * it is about to expire.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, SECRET_NAME_PATTERN, characterRef, hasSecretPlaceholder, scrubSecrets } from '@rp/shared';
import type { Logger } from '@rp/core';
import { HOST_SECRET_PREFIX, resolveSecretPlaceholders } from './secrets.js';
import type { SecretStore } from './secrets.js';

export const OAUTH_DEFAULT_TIMEOUT_MS = 5 * 60_000;
/** Host calls are cut at 10 minutes; leave room for the token exchange. */
export const OAUTH_MAX_TIMEOUT_MS = 9 * 60_000;
export const OAUTH_DEFAULT_REDIRECT_PATH = '/callback';
const TOKEN_TIMEOUT_MS = 20_000;
/** Refresh this long before the access token runs out. */
const REFRESH_MARGIN_MS = 60_000;

/** What `oauth:<id>` holds (JSON). The client secret is kept as written: a literal or a `{{secret:NAME}}` reference. */
export interface StoredConnection {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  accessToken: string;
  tokenType: string;
  refreshToken?: string;
  /** Epoch ms; absent when the server did not say. */
  expiresAt?: number;
  connectedAt: string;
}

export interface ConnectOptions {
  id: string;
  authUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  pkce: boolean;
  redirectPort: number;
  redirectPath: string;
  extraAuthParams: Record<string, string>;
  timeoutMs: number;
}

export interface OAuthHandlerDeps {
  store: SecretStore;
  /** Open a URL in the user's browser (`shell.openExternal`). */
  openExternal(url: string): Promise<void>;
  /** The web allowlist check (`WebHandler.assertAllowed`): token and auth hosts obey it too. */
  assertAllowed(url: string): Promise<void>;
  fetchImpl?: typeof fetch;
  logger?: Pick<Logger, 'warn' | 'info'>;
  now?: () => number;
}

function storeKey(id: string): string {
  return `${HOST_SECRET_PREFIX}${id}`;
}

function idArg(v: unknown): string {
  if (typeof v !== 'string' || !SECRET_NAME_PATTERN.test(v)) throw new RpError('INVALID_ARGUMENT', 'id must match [a-zA-Z0-9_.-]{1,64}');
  return v;
}

/** https anywhere, or plain http to this machine only. */
function endpointArg(v: unknown, name: string): string {
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${name} must be a URL string`);
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new RpError('INVALID_ARGUMENT', `${name} is not a valid URL: ${v}`);
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new RpError('INVALID_ARGUMENT', `${name} must be an https URL`);
  return u.toString();
}

function redirectPathArg(v: unknown): string {
  if (v === undefined || v === null) return OAUTH_DEFAULT_REDIRECT_PATH;
  if (typeof v !== 'string' || !/^\/[a-zA-Z0-9/_.-]{0,127}$/.test(v)) throw new RpError('INVALID_ARGUMENT', 'redirectPath must start with / and use only letters, digits and / _ . -');
  return v;
}

function redirectPortArg(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1024 || v > 65535) throw new RpError('INVALID_ARGUMENT', 'redirectPort must be an integer from 1024 to 65535');
  return v;
}

/** Pure: validate `sdk.oauth.connect` options. */
export function parseConnectOptions(raw: unknown): ConnectOptions {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const scopesRaw = o['scopes'];
  const scopes = typeof scopesRaw === 'string' ? scopesRaw.split(/\s+/).filter(Boolean) : Array.isArray(scopesRaw) ? scopesRaw.filter((s): s is string => typeof s === 'string' && s.length > 0) : [];
  if (typeof o['clientId'] !== 'string' || o['clientId'].length === 0) throw new RpError('INVALID_ARGUMENT', 'clientId must be a non-empty string');
  if (o['clientSecret'] !== undefined && (typeof o['clientSecret'] !== 'string' || o['clientSecret'].length === 0)) throw new RpError('INVALID_ARGUMENT', 'clientSecret must be a non-empty string when given');
  const extra: Record<string, string> = {};
  if (o['extraAuthParams'] && typeof o['extraAuthParams'] === 'object' && !Array.isArray(o['extraAuthParams'])) {
    for (const [k, v] of Object.entries(o['extraAuthParams'] as Record<string, unknown>)) if (typeof v === 'string') extra[k] = v;
  }
  const timeout = typeof o['timeoutMs'] === 'number' && o['timeoutMs'] > 0 ? Math.min(OAUTH_MAX_TIMEOUT_MS, Math.max(10_000, Math.round(o['timeoutMs']))) : OAUTH_DEFAULT_TIMEOUT_MS;
  const options: ConnectOptions = {
    id: idArg(o['id']),
    authUrl: endpointArg(o['authUrl'], 'authUrl'),
    tokenUrl: endpointArg(o['tokenUrl'], 'tokenUrl'),
    clientId: o['clientId'],
    scopes,
    pkce: o['pkce'] !== false,
    redirectPort: redirectPortArg(o['redirectPort']),
    redirectPath: redirectPathArg(o['redirectPath']),
    extraAuthParams: extra,
    timeoutMs: timeout,
  };
  if (typeof o['clientSecret'] === 'string') options.clientSecret = o['clientSecret'];
  return options;
}

/** Pure: the authorization URL the browser opens. */
export function authorizationUrl(o: Pick<ConnectOptions, 'authUrl' | 'clientId' | 'scopes' | 'extraAuthParams'>, redirectUri: string, state: string, challenge?: string): string {
  const u = new URL(o.authUrl);
  for (const [k, v] of Object.entries(o.extraAuthParams)) u.searchParams.set(k, v);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', o.clientId);
  u.searchParams.set('redirect_uri', redirectUri);
  if (o.scopes.length > 0) u.searchParams.set('scope', o.scopes.join(' '));
  u.searchParams.set('state', state);
  if (challenge) {
    u.searchParams.set('code_challenge', challenge);
    u.searchParams.set('code_challenge_method', 'S256');
  }
  return u.toString();
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

const DONE_PAGE = (ok: boolean, text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>rpchat</title><body style="font:16px system-ui;margin:3em;color:#222"><h2>${ok ? 'Connected' : 'Not connected'}</h2><p>${text}</p><p>You can close this tab.</p></body>`;

interface CallbackResult {
  code?: string;
  error?: string;
}

/** Listen on the loopback for one redirect carrying `state`. Resolves with its code or error, or `{ error: 'timeout' }`. */
async function awaitRedirect(port: number, pathName: string, state: string, timeoutMs: number, onListening: (port: number) => Promise<void>): Promise<CallbackResult> {
  const server = http.createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
  } catch (err) {
    throw new RpError('CAPABILITY_FAILED', `Could not listen on 127.0.0.1:${port} for the OAuth redirect: ${(err as Error).message}`);
  }
  try {
    const result = new Promise<CallbackResult>((resolve) => {
      const timer = setTimeout(() => resolve({ error: 'timeout' }), timeoutMs);
      server.on('request', (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (url.pathname !== pathName || url.searchParams.get('state') !== state) {
          res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
          return;
        }
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');
        const ok = Boolean(code) && !error;
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' }).end(DONE_PAGE(ok, ok ? 'rpchat received the sign-in.' : `The sign-in did not complete (${(error ?? 'no code').replace(/[<>&"]/g, '')}).`));
        clearTimeout(timer);
        resolve(ok ? { code: code! } : { error: error ?? 'no code in the redirect' });
      });
    });
    await onListening((server.address() as AddressInfo).port);
    return await result;
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}

export class OAuthHandler implements CapabilityHandler {
  readonly moduleId = 'oauth';

  constructor(private readonly deps: OAuthHandlerDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'connect':
        return (await this.connect(owner, parseConnectOptions(args[0]))) as unknown as Json;
      case 'status': {
        const conn = await this.load(owner, idArg(args[0]));
        if (!conn) return { connected: false };
        return {
          connected: true,
          scopes: conn.scopes,
          refreshable: conn.refreshToken !== undefined,
          ...(conn.expiresAt !== undefined ? { expiresAt: new Date(conn.expiresAt).toISOString() } : {}),
          connectedAt: conn.connectedAt,
        };
      }
      case 'disconnect':
        return this.deps.store.delete(owner, storeKey(idArg(args[0])));
      case 'redirectUri': {
        const o = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? (args[0] as Record<string, unknown>) : {};
        const port = redirectPortArg(o['redirectPort']);
        if (port === 0) throw new RpError('INVALID_ARGUMENT', 'redirectPort is required: without one the port is picked at random on every connect');
        return `http://127.0.0.1:${port}${redirectPathArg(o['redirectPath'])}`;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.oauth.${method}`);
    }
  }

  async connect(owner: string, o: ConnectOptions): Promise<{ connected: boolean; redirectUri?: string; scopes?: string[]; expiresAt?: string; error?: string }> {
    await this.deps.assertAllowed(o.authUrl);
    await this.deps.assertAllowed(o.tokenUrl);
    const state = randomBytes(24).toString('base64url');
    const pkce = o.pkce ? pkcePair() : undefined;
    let redirectUri = '';
    const result = await awaitRedirect(o.redirectPort, o.redirectPath, state, o.timeoutMs, async (port) => {
      redirectUri = `http://127.0.0.1:${port}${o.redirectPath}`;
      await this.deps.openExternal(authorizationUrl(o, redirectUri, state, pkce?.challenge));
    });
    if (!result.code) return { connected: false, redirectUri, error: result.error ?? 'unknown' };
    const body: Record<string, string> = { grant_type: 'authorization_code', code: result.code, redirect_uri: redirectUri, client_id: o.clientId };
    if (pkce) body['code_verifier'] = pkce.verifier;
    const token = await this.tokenRequest(owner, o.tokenUrl, body, o.clientSecret);
    const conn: StoredConnection = {
      tokenUrl: o.tokenUrl,
      clientId: o.clientId,
      scopes: token.scopes ?? o.scopes,
      accessToken: token.accessToken,
      tokenType: token.tokenType,
      connectedAt: new Date(this.now()).toISOString(),
      ...(o.clientSecret !== undefined ? { clientSecret: o.clientSecret } : {}),
      ...(token.refreshToken !== undefined ? { refreshToken: token.refreshToken } : {}),
      ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
    };
    await this.deps.store.set(owner, storeKey(o.id), JSON.stringify(conn));
    this.deps.logger?.info(`[oauth] ${owner} connected "${o.id}"`);
    return { connected: true, redirectUri, scopes: conn.scopes, ...(conn.expiresAt !== undefined ? { expiresAt: new Date(conn.expiresAt).toISOString() } : {}) };
  }

  /**
   * The `Authorization` header value for a connection, refreshed first when it is about to expire.
   * Throws INVALID_ARGUMENT when the character has no such connection, CAPABILITY_FAILED when a
   * needed refresh fails (the connection is then dropped if the server rejected the refresh token).
   */
  async authorization(owner: string, idRaw: unknown): Promise<{ header: string; token: string }> {
    const id = idArg(idRaw);
    let conn = await this.load(owner, id);
    if (!conn) throw new RpError('INVALID_ARGUMENT', `There is no OAuth connection "${id}" for this character; call sdk.oauth.connect first`, { auth: id });
    if (conn.expiresAt !== undefined && conn.expiresAt - REFRESH_MARGIN_MS <= this.now()) {
      if (!conn.refreshToken) {
        await this.deps.store.delete(owner, storeKey(id));
        throw new RpError('CAPABILITY_FAILED', `The OAuth connection "${id}" expired and cannot be refreshed; call sdk.oauth.connect again`, { auth: id });
      }
      conn = await this.refresh(owner, id, conn);
    }
    const type = /^bearer$/i.test(conn.tokenType) || !conn.tokenType ? 'Bearer' : conn.tokenType;
    return { header: `${type} ${conn.accessToken}`, token: conn.accessToken };
  }

  private async refresh(owner: string, id: string, conn: StoredConnection): Promise<StoredConnection> {
    let token;
    try {
      token = await this.tokenRequest(owner, conn.tokenUrl, { grant_type: 'refresh_token', refresh_token: conn.refreshToken!, client_id: conn.clientId }, conn.clientSecret);
    } catch (err) {
      if (err instanceof RpError && (err.details as { status?: number } | undefined)?.status === 400) {
        await this.deps.store.delete(owner, storeKey(id));
        throw new RpError('CAPABILITY_FAILED', `The OAuth connection "${id}" was refused on refresh and has been removed; call sdk.oauth.connect again`, { auth: id });
      }
      throw err;
    }
    const next: StoredConnection = { ...conn, accessToken: token.accessToken, tokenType: token.tokenType, ...(token.scopes ? { scopes: token.scopes } : {}) };
    if (token.refreshToken !== undefined) next.refreshToken = token.refreshToken;
    if (token.expiresAt !== undefined) next.expiresAt = token.expiresAt;
    else delete next.expiresAt;
    await this.deps.store.set(owner, storeKey(id), JSON.stringify(next));
    return next;
  }

  private async load(owner: string, id: string): Promise<StoredConnection | undefined> {
    const raw = await this.deps.store.get(owner, storeKey(id));
    if (raw === undefined) return undefined;
    try {
      const conn = JSON.parse(raw) as StoredConnection;
      return typeof conn.accessToken === 'string' && typeof conn.tokenUrl === 'string' ? conn : undefined;
    } catch {
      return undefined;
    }
  }

  private async tokenRequest(
    owner: string,
    tokenUrl: string,
    params: Record<string, string>,
    clientSecret: string | undefined,
  ): Promise<{ accessToken: string; tokenType: string; refreshToken?: string; expiresAt?: number; scopes?: string[] }> {
    const body = new URLSearchParams(params);
    let used: Record<string, string> = {};
    if (clientSecret !== undefined) {
      if (hasSecretPlaceholder(clientSecret)) {
        const resolved = await resolveSecretPlaceholders(this.deps.store, owner, [clientSecret]);
        used = resolved.used;
        body.set('client_secret', resolved.texts[0]!);
      } else {
        body.set('client_secret', clientSecret);
      }
    }
    for (const k of ['code', 'refresh_token', 'code_verifier']) if (params[k]) used[`oauth-${k}`] = params[k]!;
    if (clientSecret !== undefined && !hasSecretPlaceholder(clientSecret)) used['oauth-client-secret'] = clientSecret;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TOKEN_TIMEOUT_MS);
    let res: Response;
    let text: string;
    try {
      res = await (this.deps.fetchImpl ?? fetch)(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        signal: controller.signal,
      });
      text = await res.text();
    } catch (err) {
      const reason = (err as Error).name === 'AbortError' ? `timed out after ${TOKEN_TIMEOUT_MS} ms` : scrubSecrets((err as Error).message, used);
      throw new RpError('CAPABILITY_FAILED', `The token request to ${tokenUrl} failed: ${reason}`);
    } finally {
      clearTimeout(timer);
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // handled below
    }
    if (!res.ok || typeof json['access_token'] !== 'string') {
      const detail = typeof json['error'] === 'string' ? `${json['error']}${typeof json['error_description'] === 'string' ? `: ${json['error_description']}` : ''}` : `HTTP ${res.status}`;
      throw new RpError('CAPABILITY_FAILED', `The token endpoint refused the request (${scrubSecrets(detail, used).slice(0, 300)})`, { status: res.status });
    }
    const expiresIn = typeof json['expires_in'] === 'number' ? json['expires_in'] : typeof json['expires_in'] === 'string' ? Number(json['expires_in']) : NaN;
    const out: { accessToken: string; tokenType: string; refreshToken?: string; expiresAt?: number; scopes?: string[] } = {
      accessToken: json['access_token'],
      tokenType: typeof json['token_type'] === 'string' ? json['token_type'] : 'Bearer',
    };
    if (typeof json['refresh_token'] === 'string') out.refreshToken = json['refresh_token'];
    if (Number.isFinite(expiresIn) && expiresIn > 0) out.expiresAt = this.now() + expiresIn * 1000;
    if (typeof json['scope'] === 'string') out.scopes = json['scope'].split(/\s+/).filter(Boolean);
    return out;
  }
}
