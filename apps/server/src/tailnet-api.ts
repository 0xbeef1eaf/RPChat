/**
 * Tailnet Admin API client for `@rp/server`.
 *
 * When the server holds Tailnet API credentials, it owns node enrollment, approval, and cleanup:
 * - **Tailscale Cloud OAuth client** (`TS_OAUTH_CLIENT_ID` + `TS_OAUTH_CLIENT_SECRET`, recommended —
 *   non-expiring credentials; requires `auth_keys` + `devices:core` scopes and `tagOwners` in ACLs)
 * - **Tailscale Cloud API token** (`TS_API_KEY`)
 * - **Self-hosted Headscale API** (`HEADSCALE_API_KEY` + `TS_CONTROL_URL`, optional `HEADSCALE_USER`)
 *
 * Capabilities:
 * - Mint short-lived, single-use, pre-authorized auth keys (`preauthorized: true`) for server
 *   self-enrollment and zero-login / zero-approval client QR pairing.
 * - List tailnet devices, approve pending devices (`POST /api/v2/device/{id}/authorized`), and
 *   remove devices when clients are revoked (`DELETE /api/v2/device/{id}` / Headscale `/api/v1/node/{id}`).
 */
import type { Logger } from '@rp/core';
import type { TailnetAdminStatus, TailnetDeviceInfo } from '@rp/shared';

export interface TailnetAdminConfig {
  /** Tailscale OAuth client ID (`TS_OAUTH_CLIENT_ID`). */
  oauthClientId?: string;
  /** Tailscale OAuth client secret (`TS_OAUTH_CLIENT_SECRET`). */
  oauthClientSecret?: string;
  /** Tailscale API access token (`TS_API_KEY`). */
  apiKey?: string;
  /** Tailscale tailnet name or `-` for the credential's own tailnet (default `-`). */
  tailnet?: string;
  /** Tailscale API base URL (default `https://api.tailscale.com`). */
  apiBaseUrl?: string;
  /** Headscale API key (`HEADSCALE_API_KEY`). */
  headscaleApiKey?: string;
  /** Headscale control plane URL (`TS_CONTROL_URL`), e.g. `https://headscale.example.com`. */
  controlUrl?: string;
  /** Headscale user name or numeric ID for minted pre-auth keys (default `rpchat`). */
  headscaleUser?: string;
  /** ACL tags applied to minted client keys (default `['tag:rpchat-client']` for OAuth). */
  clientTags?: string[];
  /** ACL tags applied to minted server keys (default `['tag:rpchat-server']` for OAuth). */
  serverTags?: string[];
  /** Custom `fetch` implementation (for unit tests). */
  fetch?: typeof globalThis.fetch;
  logger?: Logger;
}

export interface CreateAuthKeyOptions {
  role: 'server' | 'client';
  /** Key validity in seconds (default 600 = 10 minutes). */
  expirySeconds?: number;
  reusable?: boolean;
  ephemeral?: boolean;
  preauthorized?: boolean;
  description?: string;
  tags?: string[];
}

export interface MintedAuthKey {
  key: string;
  id?: string;
  expiresAt?: string;
}

export interface ProvisionTailnetOptions {
  /** Server WebSocket port to allow from client tags to server tags (default 47841). */
  port?: number;
  /** Ensure MagicDNS is enabled via `/dns/preferences` (default true). */
  enableMagicDns?: boolean;
  /** Ensure `tagOwners` and client->server access rules exist via `/acl` (default true). */
  configureAcl?: boolean;
}

export interface ProvisionTailnetResult {
  magicDns: 'enabled' | 'already-enabled' | 'skipped' | 'error';
  acl: 'updated' | 'already-configured' | 'skipped' | 'error';
  tagsConfigured: string[];
  notes: string[];
}

function parseTags(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const tags = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (t.startsWith('tag:') ? t : `tag:${t}`));
  return tags.length > 0 ? tags : undefined;
}

/** Build a TailnetAdminConfig from standard environment variables (returns undefined if unconfigured). */
export function tailnetAdminConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TailnetAdminConfig | undefined {
  const oauthClientId = env.TS_OAUTH_CLIENT_ID?.trim();
  const oauthClientSecret = env.TS_OAUTH_CLIENT_SECRET?.trim();
  const apiKey = env.TS_API_KEY?.trim();
  const headscaleApiKey = env.HEADSCALE_API_KEY?.trim();
  const controlUrl = env.TS_CONTROL_URL?.trim();

  const hasOAuth = Boolean(oauthClientId && oauthClientSecret);
  const hasApiKey = Boolean(apiKey);
  const hasHeadscale = Boolean(headscaleApiKey && controlUrl);
  if (!hasOAuth && !hasApiKey && !hasHeadscale) return undefined;

  const clientTags = parseTags(env.TS_CLIENT_TAGS);
  const serverTags = parseTags(env.TS_SERVER_TAGS);

  return {
    ...(oauthClientId ? { oauthClientId } : {}),
    ...(oauthClientSecret ? { oauthClientSecret } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(env.TS_TAILNET?.trim() ? { tailnet: env.TS_TAILNET.trim() } : {}),
    ...(env.TS_API_URL?.trim() ? { apiBaseUrl: env.TS_API_URL.trim() } : {}),
    ...(headscaleApiKey ? { headscaleApiKey } : {}),
    ...(controlUrl ? { controlUrl } : {}),
    ...(env.HEADSCALE_USER?.trim() ? { headscaleUser: env.HEADSCALE_USER.trim() } : {}),
    ...(clientTags ? { clientTags } : {}),
    ...(serverTags ? { serverTags } : {}),
  };
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function normalizeName(s: string): string {
  return s.trim().toLowerCase().replace(/\.+$/, '');
}

export class TailnetAdminClient {
  readonly provider: TailnetAdminStatus['provider'];
  readonly tailnet: string;
  readonly apiBaseUrl: string;
  readonly controlUrl: string | undefined;
  readonly headscaleUser: string;
  readonly clientTags: string[];
  readonly serverTags: string[];

  private readonly oauthClientId: string | undefined;
  private readonly oauthClientSecret: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly headscaleApiKey: string | undefined;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly logger: Logger | undefined;

  private cachedOAuthToken: { token: string; expiresAtMs: number } | undefined;

  constructor(cfg: TailnetAdminConfig = {}) {
    this.oauthClientId = cfg.oauthClientId;
    this.oauthClientSecret = cfg.oauthClientSecret;
    this.apiKey = cfg.apiKey;
    this.headscaleApiKey = cfg.headscaleApiKey;
    this.controlUrl = cfg.controlUrl ? stripTrailingSlash(cfg.controlUrl) : undefined;
    this.apiBaseUrl = stripTrailingSlash(cfg.apiBaseUrl ?? 'https://api.tailscale.com');
    this.tailnet = cfg.tailnet || '-';
    this.headscaleUser = cfg.headscaleUser || 'rpchat';
    this.fetchFn = cfg.fetch ?? globalThis.fetch.bind(globalThis);
    this.logger = cfg.logger;

    if (this.headscaleApiKey && this.controlUrl) {
      this.provider = 'headscale';
    } else if (this.oauthClientId && this.oauthClientSecret) {
      this.provider = 'tailscale-oauth';
    } else if (this.apiKey) {
      this.provider = 'tailscale-api';
    } else {
      this.provider = 'none';
    }

    // Tailscale OAuth clients require ACL tags on minted auth keys.
    this.clientTags =
      cfg.clientTags ?? (this.provider === 'tailscale-oauth' ? ['tag:rpchat-client'] : []);
    this.serverTags =
      cfg.serverTags ?? (this.provider === 'tailscale-oauth' ? ['tag:rpchat-server'] : []);
  }

  get configured(): boolean {
    return this.provider !== 'none';
  }

  status(): TailnetAdminStatus {
    return {
      configured: this.configured,
      provider: this.provider,
      ...(this.provider === 'tailscale-oauth' || this.provider === 'tailscale-api' ? { tailnet: this.tailnet } : {}),
      ...(this.controlUrl ? { controlUrl: this.controlUrl } : {}),
      clientTags: [...this.clientTags],
      serverTags: [...this.serverTags],
    };
  }

  /** Mint a single-use (by default), pre-authorized auth key for server enrollment or client pairing. */
  async createAuthKey(opts: CreateAuthKeyOptions): Promise<MintedAuthKey> {
    this.assertConfigured();
    const expirySeconds = opts.expirySeconds ?? 600;
    const reusable = opts.reusable ?? false;
    const ephemeral = opts.ephemeral ?? false;
    const preauthorized = opts.preauthorized ?? true;
    const tags = opts.tags ?? (opts.role === 'server' ? this.serverTags : this.clientTags);

    if (this.provider === 'headscale') {
      return this.headscaleCreateAuthKey({ expirySeconds, reusable, ephemeral, tags });
    }

    // Tailscale API rejects punctuation like parentheses in key descriptions (alphanumeric, spaces, hyphens, <=50 chars).
    const rawDescription = opts.description ?? (opts.role === 'server' ? 'rpchat server' : 'rpchat client pairing');
    const safeDescription = rawDescription
      .replace(/[^a-zA-Z0-9 -]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 50) || 'rpchat';

    const makeBody = (reqTags: string[]): Record<string, unknown> => ({
      capabilities: {
        devices: {
          create: {
            reusable,
            ephemeral,
            preauthorized,
            ...(reqTags.length > 0 ? { tags: reqTags } : {}),
          },
        },
      },
      expirySeconds,
      description: safeDescription,
    });

    let res: { id?: string; key?: string; expires?: string };
    try {
      res = await this.tailscaleJson<{ id?: string; key?: string; expires?: string }>(
        'POST',
        `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/keys`,
        makeBody(tags),
      );
    } catch (err) {
      // Tailscale OAuth clients with multiple direct tags require requesting either a tag owned
      // by those tags OR all of the OAuth client's tags together. If a single-role tag list was
      // rejected, automatically retry with the union of serverTags + clientTags.
      const combined = [...new Set([...this.serverTags, ...this.clientTags])];
      const msg = (err as Error).message ?? '';
      if (
        this.provider === 'tailscale-oauth' &&
        msg.includes('requested tags') &&
        combined.length > tags.length
      ) {
        this.logger?.info(`[tailnet-api] retrying auth key creation with combined OAuth tags [${combined.join(', ')}]`);
        res = await this.tailscaleJson<{ id?: string; key?: string; expires?: string }>(
          'POST',
          `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/keys`,
          makeBody(combined),
        );
      } else {
        throw err;
      }
    }
    if (!res.key) {
      throw new Error('Tailscale API did not return an auth key');
    }
    return {
      key: res.key,
      ...(res.id ? { id: res.id } : {}),
      ...(res.expires ? { expiresAt: res.expires } : {}),
    };
  }

  /** List devices/nodes in the tailnet. */
  async listDevices(): Promise<TailnetDeviceInfo[]> {
    this.assertConfigured();
    if (this.provider === 'headscale') {
      return this.headscaleListDevices();
    }

    const res = await this.tailscaleJson<{
      devices?: Array<{
        id?: string;
        nodeId?: string;
        hostname?: string;
        name?: string;
        addresses?: string[];
        authorized?: boolean;
        tags?: string[];
        connectedToControl?: boolean;
        lastSeen?: string;
        os?: string;
      }>;
    }>('GET', `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/devices`);

    return (res.devices ?? []).map((d) => ({
      id: String(d.id ?? d.nodeId ?? ''),
      hostname: String(d.hostname ?? ''),
      name: String(d.name ?? d.hostname ?? '').replace(/\.+$/, ''),
      addresses: Array.isArray(d.addresses) ? d.addresses.filter((a): a is string => typeof a === 'string') : [],
      authorized: d.authorized !== false,
      tags: Array.isArray(d.tags) ? d.tags.filter((t): t is string => typeof t === 'string') : [],
      ...(typeof d.connectedToControl === 'boolean' ? { online: d.connectedToControl } : {}),
      ...(typeof d.lastSeen === 'string' ? { lastSeen: d.lastSeen } : {}),
      ...(typeof d.os === 'string' ? { os: d.os } : {}),
    }));
  }

  /** Approve / authorize a pending tailnet node by device ID, hostname, or DNS name. */
  async approveDevice(idOrName: string): Promise<TailnetDeviceInfo> {
    this.assertConfigured();
    const device = await this.resolveDevice(idOrName);
    if (!device) {
      throw new Error(`Tailnet device "${idOrName}" not found`);
    }
    if (this.provider === 'headscale') {
      // Headscale nodes registered with a pre-auth key are already authorized; return current state.
      return { ...device, authorized: true };
    }
    await this.tailscaleJson<unknown>('POST', `/api/v2/device/${encodeURIComponent(device.id)}/authorized`, {
      authorized: true,
    });
    this.logger?.info(`[tailnet-api] approved device ${device.hostname} (${device.id})`);
    return { ...device, authorized: true };
  }

  /** Delete/remove a tailnet node by device ID, hostname, or DNS name. */
  async deleteDevice(idOrName: string): Promise<{ deleted: boolean; id?: string; hostname?: string }> {
    this.assertConfigured();
    const device = await this.resolveDevice(idOrName);
    if (!device) {
      return { deleted: false };
    }
    if (this.provider === 'headscale') {
      await this.headscaleJson<unknown>('DELETE', `/api/v1/node/${encodeURIComponent(device.id)}`);
    } else {
      await this.tailscaleJson<unknown>('DELETE', `/api/v2/device/${encodeURIComponent(device.id)}`);
    }
    this.logger?.info(`[tailnet-api] deleted device ${device.hostname} (${device.id})`);
    return { deleted: true, id: device.id, hostname: device.hostname };
  }

  /**
   * Automatically provision MagicDNS, `tagOwners` (`tag:rpchat-server`, `tag:rpchat-client`),
   * and client->server access rules via the Tailscale API v2 (`POST /dns/preferences` and
   * `GET`/`POST /acl` with `If-Match` optimistic concurrency).
   *
   * Safe and idempotent: preserves all existing groups, grants, ACLs, SSH rules, and tag owners.
   * Requires `TS_API_KEY` or an OAuth client with `policy_file` + `dns` write scopes.
   */
  async provisionTailnet(opts: ProvisionTailnetOptions = {}): Promise<ProvisionTailnetResult> {
    this.assertConfigured();
    const port = opts.port ?? 47841;
    const serverTags = this.serverTags.length > 0 ? this.serverTags : ['tag:rpchat-server'];
    const clientTags = this.clientTags.length > 0 ? this.clientTags : ['tag:rpchat-client'];
    const allTags = [...new Set([...serverTags, ...clientTags])];
    const notes: string[] = [];

    if (this.provider === 'headscale') {
      return {
        magicDns: 'skipped',
        acl: 'skipped',
        tagsConfigured: allTags,
        notes: ['Headscale MagicDNS and ACL policies are configured directly in Headscale config.yaml.'],
      };
    }

    let magicDns: ProvisionTailnetResult['magicDns'] = 'skipped';
    if (opts.enableMagicDns !== false) {
      try {
        const prefs = await this.tailscaleJson<{ magicDNS?: boolean }>(
          'GET',
          `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/dns/preferences`,
        );
        if (prefs.magicDNS === true) {
          magicDns = 'already-enabled';
        } else {
          await this.tailscaleJson<unknown>(
            'POST',
            `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/dns/preferences`,
            { magicDNS: true },
          );
          magicDns = 'enabled';
          notes.push('Enabled MagicDNS on tailnet.');
        }
      } catch (err) {
        magicDns = 'error';
        notes.push(`MagicDNS: ${(err as Error).message}`);
      }
    }

    let acl: ProvisionTailnetResult['acl'] = 'skipped';
    if (opts.configureAcl !== false) {
      try {
        const token = await this.getTailscaleBearerToken();
        const aclPath = `/api/v2/tailnet/${encodeURIComponent(this.tailnet)}/acl`;
        const getResp = await this.fetchFn(`${this.apiBaseUrl}${aclPath}`, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
          },
        });
        if (!getResp.ok) {
          const text = await getResp.text().catch(() => '');
          throw new Error(`GET ${aclPath} failed (${getResp.status}): ${text || getResp.statusText}`);
        }
        const etag = getResp.headers.get('etag');
        const policy = (await getResp.json()) as Record<string, unknown>;
        let changed = false;

        // 1. Ensure tagOwners contains every configured server & client tag.
        const rawOwners =
          policy.tagOwners && typeof policy.tagOwners === 'object' && !Array.isArray(policy.tagOwners)
            ? { ...(policy.tagOwners as Record<string, unknown>) }
            : {};
        for (const tag of allTags) {
          const existing = Array.isArray(rawOwners[tag])
            ? (rawOwners[tag] as unknown[]).filter((x): x is string => typeof x === 'string')
            : [];
          if (!existing.includes('autogroup:admin')) {
            rawOwners[tag] = [...existing, 'autogroup:admin'];
            changed = true;
          }
        }
        if (changed) {
          policy.tagOwners = rawOwners;
        }

        // 2. Ensure clients can reach the server port unless a wildcard allow-all rule already exists.
        const grants = Array.isArray(policy.grants) ? (policy.grants as Array<Record<string, unknown>>) : undefined;
        const acls = Array.isArray(policy.acls) ? (policy.acls as Array<Record<string, unknown>>) : undefined;

        const hasWildcardGrant = Boolean(
          grants?.some(
            (g) =>
              Array.isArray(g.src) &&
              g.src.includes('*') &&
              Array.isArray(g.dst) &&
              g.dst.includes('*') &&
              Array.isArray(g.ip) &&
              g.ip.includes('*'),
          ),
        );
        const hasWildcardAcl = Boolean(
          acls?.some(
            (a) =>
              a.action === 'accept' &&
              Array.isArray(a.src) &&
              a.src.includes('*') &&
              Array.isArray(a.dst) &&
              a.dst.includes('*:*'),
          ),
        );

        if (!hasWildcardGrant && !hasWildcardAcl) {
          if (grants || !acls) {
            const list = grants ? [...grants] : [];
            const already = list.some(
              (g) =>
                Array.isArray(g.src) &&
                clientTags.every((t) => (g.src as unknown[]).includes(t)) &&
                Array.isArray(g.dst) &&
                serverTags.every((t) => (g.dst as unknown[]).includes(t)),
            );
            if (!already) {
              list.push({
                src: clientTags,
                dst: serverTags,
                ip: [`tcp:${port}`],
              });
              policy.grants = list;
              changed = true;
            }
          } else {
            const list = [...acls];
            const dstPorts = serverTags.map((t) => `${t}:${port}`);
            const already = list.some(
              (a) =>
                a.action === 'accept' &&
                Array.isArray(a.src) &&
                clientTags.every((t) => (a.src as unknown[]).includes(t)) &&
                Array.isArray(a.dst) &&
                dstPorts.every((d) => (a.dst as unknown[]).includes(d)),
            );
            if (!already) {
              list.push({
                action: 'accept',
                src: clientTags,
                dst: dstPorts,
              });
              policy.acls = list;
              changed = true;
            }
          }
        }

        if (changed) {
          const postResp = await this.fetchFn(`${this.apiBaseUrl}${aclPath}`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
              ...(etag ? { 'If-Match': etag } : {}),
            },
            body: JSON.stringify(policy),
          });
          if (!postResp.ok) {
            const text = await postResp.text().catch(() => '');
            throw new Error(`POST ${aclPath} failed (${postResp.status}): ${text || postResp.statusText}`);
          }
          acl = 'updated';
          notes.push(`Updated Tailscale ACL policy (tagOwners: ${allTags.join(', ')}).`);
        } else {
          acl = 'already-configured';
        }
      } catch (err) {
        acl = 'error';
        notes.push(`ACL: ${(err as Error).message}`);
      }
    }

    return { magicDns, acl, tagsConfigured: allTags, notes };
  }

  private async resolveDevice(idOrName: string): Promise<TailnetDeviceInfo | undefined> {
    const devices = await this.listDevices();
    const target = normalizeName(idOrName);
    return (
      devices.find((d) => d.id === idOrName) ??
      devices.find((d) => normalizeName(d.hostname) === target) ??
      devices.find((d) => normalizeName(d.name) === target) ??
      devices.find((d) => normalizeName(d.name).startsWith(`${target}.`))
    );
  }

  // ---- Tailscale Cloud API v2 ------------------------------------------------

  private async getTailscaleBearerToken(): Promise<string> {
    if (this.provider === 'tailscale-api' && this.apiKey) {
      return this.apiKey;
    }
    if (this.provider === 'tailscale-oauth' && this.oauthClientId && this.oauthClientSecret) {
      const now = Date.now();
      if (this.cachedOAuthToken && this.cachedOAuthToken.expiresAtMs - 60_000 > now) {
        return this.cachedOAuthToken.token;
      }
      const form = new URLSearchParams({
        client_id: this.oauthClientId,
        client_secret: this.oauthClientSecret,
      });
      const resp = await this.fetchFn(`${this.apiBaseUrl}/api/v2/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        throw new Error(`Tailscale OAuth token exchange failed (${resp.status}): ${text || resp.statusText}`);
      }
      const data = (await resp.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        throw new Error('Tailscale OAuth response did not contain access_token');
      }
      const ttlSec = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
      this.cachedOAuthToken = {
        token: data.access_token,
        expiresAtMs: now + ttlSec * 1000,
      };
      return data.access_token;
    }
    throw new Error('Tailscale API credentials are not configured');
  }

  private async tailscaleJson<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const token = await this.getTailscaleBearerToken();
    const resp = await this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Tailscale API ${method} ${apiPath} failed (${resp.status}): ${text || resp.statusText}`);
    }
    const text = await resp.text();
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  // ---- Headscale API v1 ------------------------------------------------------

  private async headscaleJson<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    if (!this.controlUrl || !this.headscaleApiKey) {
      throw new Error('Headscale API requires both TS_CONTROL_URL and HEADSCALE_API_KEY');
    }
    const resp = await this.fetchFn(`${this.controlUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.headscaleApiKey}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(`Headscale API ${method} ${apiPath} failed (${resp.status}): ${text || resp.statusText}`);
    }
    const text = await resp.text();
    if (!text) return {} as T;
    return JSON.parse(text) as T;
  }

  private async resolveHeadscaleUser(): Promise<string> {
    if (/^\d+$/.test(this.headscaleUser)) return this.headscaleUser;
    try {
      const res = await this.headscaleJson<{ users?: Array<{ id?: string; name?: string }> }>(
        'GET',
        `/api/v1/user?name=${encodeURIComponent(this.headscaleUser)}`,
      );
      const match = res.users?.find((u) => u.name === this.headscaleUser) ?? res.users?.[0];
      if (match?.id) return String(match.id);
    } catch {
      // Headscale <0.23 accepts username directly on POST /api/v1/preauthkey.
    }
    return this.headscaleUser;
  }

  private async headscaleCreateAuthKey(opts: {
    expirySeconds: number;
    reusable: boolean;
    ephemeral: boolean;
    tags: string[];
  }): Promise<MintedAuthKey> {
    const user = await this.resolveHeadscaleUser();
    const expiration = new Date(Date.now() + opts.expirySeconds * 1000).toISOString();
    const res = await this.headscaleJson<{ preAuthKey?: { id?: string; key?: string; expiration?: string } }>(
      'POST',
      '/api/v1/preauthkey',
      {
        user,
        reusable: opts.reusable,
        ephemeral: opts.ephemeral,
        expiration,
        ...(opts.tags.length > 0 ? { aclTags: opts.tags } : {}),
      },
    );
    const key = res.preAuthKey?.key;
    if (!key) {
      throw new Error('Headscale API did not return a preAuthKey');
    }
    return {
      key,
      ...(res.preAuthKey?.id ? { id: String(res.preAuthKey.id) } : {}),
      ...(res.preAuthKey?.expiration ? { expiresAt: res.preAuthKey.expiration } : { expiresAt: expiration }),
    };
  }

  private async headscaleListDevices(): Promise<TailnetDeviceInfo[]> {
    const res = await this.headscaleJson<{
      nodes?: Array<{
        id?: string;
        name?: string;
        givenName?: string;
        ipAddresses?: string[];
        forcedTags?: string[];
        validTags?: string[];
        online?: boolean;
        lastSeen?: string;
      }>;
    }>('GET', '/api/v1/node');

    return (res.nodes ?? []).map((n) => ({
      id: String(n.id ?? ''),
      hostname: String(n.givenName ?? n.name ?? ''),
      name: String(n.givenName ?? n.name ?? ''),
      addresses: Array.isArray(n.ipAddresses) ? n.ipAddresses.filter((a): a is string => typeof a === 'string') : [],
      authorized: true,
      tags: [...new Set([...(n.forcedTags ?? []), ...(n.validTags ?? [])])],
      ...(typeof n.online === 'boolean' ? { online: n.online } : {}),
      ...(typeof n.lastSeen === 'string' ? { lastSeen: n.lastSeen } : {}),
    }));
  }

  private assertConfigured(): void {
    if (!this.configured) {
      throw new Error(
        'Tailnet Admin API is not configured. Set TS_OAUTH_CLIENT_ID + TS_OAUTH_CLIENT_SECRET (recommended), TS_API_KEY, or TS_CONTROL_URL + HEADSCALE_API_KEY.',
      );
    }
  }
}
