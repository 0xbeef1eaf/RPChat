import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseServerPairPayload } from '@rp/shared';
import { sendControlRequest } from './control.js';
import { createServer, type RpServer } from './server.js';
import { runSetupWizard } from './setup-wizard.js';
import { TailnetAdminClient, tailnetAdminConfigFromEnv } from './tailnet-api.js';

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

function makeFakeFetch(routes: (call: RecordedCall) => { status?: number; json?: unknown; text?: string }) {
  const calls: RecordedCall[] = [];
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const call: RecordedCall = { method, url, headers, body };
    calls.push(call);
    const res = routes(call);
    const status = res.status ?? 200;
    const payload = res.json !== undefined ? JSON.stringify(res.json) : (res.text ?? '');
    return new Response(payload, {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchFn, calls };
}

describe('TailnetAdminClient (Tailscale OAuth + Headscale)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('exchanges OAuth credentials once, mints pre-authorized client keys, approves and deletes devices', async () => {
    let tokenExchanges = 0;
    const { fetchFn, calls } = makeFakeFetch((call) => {
      if (call.method === 'POST' && call.url === 'https://api.tailscale.com/api/v2/oauth/token') {
        tokenExchanges++;
        return { json: { access_token: 'oauth-tok-123', expires_in: 3600 } };
      }
      if (call.method === 'POST' && call.url === 'https://api.tailscale.com/api/v2/tailnet/-/keys') {
        return { json: { id: 'k1', key: 'tskey-auth-minted-client', expires: '2030-01-01T00:00:00Z' } };
      }
      if (call.method === 'GET' && call.url === 'https://api.tailscale.com/api/v2/tailnet/-/devices') {
        return {
          json: {
            devices: [
              {
                id: 'dev-1',
                hostname: 'rpchat-pixel',
                name: 'rpchat-pixel.tail123.ts.net.',
                addresses: ['100.64.0.9'],
                authorized: false,
                tags: ['tag:rpchat-client'],
                connectedToControl: true,
              },
            ],
          },
        };
      }
      if (call.method === 'POST' && call.url === 'https://api.tailscale.com/api/v2/device/dev-1/authorized') {
        return { json: {} };
      }
      if (call.method === 'DELETE' && call.url === 'https://api.tailscale.com/api/v2/device/dev-1') {
        return { text: '' };
      }
      return { status: 404, text: 'not found' };
    });

    const admin = new TailnetAdminClient({
      oauthClientId: 'cid-1',
      oauthClientSecret: 'csec-1',
      fetch: fetchFn,
    });

    expect(admin.configured).toBe(true);
    expect(admin.provider).toBe('tailscale-oauth');
    expect(admin.status().clientTags).toEqual(['tag:rpchat-client']);

    const minted = await admin.createAuthKey({ role: 'client', expirySeconds: 600, description: 'rpchat client (My-Host!)' });
    expect(minted.key).toBe('tskey-auth-minted-client');

    const keyCall = calls.find((c) => c.url.endsWith('/keys'))!;
    expect(keyCall.headers.authorization).toBe('Bearer oauth-tok-123');
    const keyBody = JSON.parse(keyCall.body!) as {
      description: string;
      capabilities: { devices: { create: { reusable: boolean; preauthorized: boolean; tags: string[] } } };
    };
    expect(keyBody.description).toBe('rpchat client My-Host');
    expect(keyBody.capabilities.devices.create.reusable).toBe(false);
    expect(keyBody.capabilities.devices.create.preauthorized).toBe(true);
    expect(keyBody.capabilities.devices.create.tags).toEqual(['tag:rpchat-client']);

    const approved = await admin.approveDevice('rpchat-pixel');
    expect(approved.id).toBe('dev-1');
    expect(approved.authorized).toBe(true);
    const approveCall = calls.find((c) => c.url.endsWith('/device/dev-1/authorized'))!;
    expect(JSON.parse(approveCall.body!)).toEqual({ authorized: true });

    const del = await admin.deleteDevice('rpchat-pixel');
    expect(del).toEqual({ deleted: true, id: 'dev-1', hostname: 'rpchat-pixel' });

    // OAuth bearer token was cached across all API calls
    expect(tokenExchanges).toBe(1);
  });

  it('retries Tailscale OAuth key minting with combined server+client tags when a single-role tag is rejected', async () => {
    let keyCalls = 0;
    const { fetchFn } = makeFakeFetch((call) => {
      if (call.method === 'POST' && call.url.endsWith('/api/v2/oauth/token')) {
        return { json: { access_token: 'oauth-tok', expires_in: 3600 } };
      }
      if (call.method === 'POST' && call.url.endsWith('/keys')) {
        keyCalls++;
        const parsed = JSON.parse(call.body!) as { capabilities: { devices: { create: { tags: string[] } } } };
        if (parsed.capabilities.devices.create.tags.length === 1) {
          return { status: 400, json: { message: 'requested tags [tag:rpchat-server] are invalid or not permitted' } };
        }
        return { json: { id: 'k2', key: 'tskey-auth-combined' } };
      }
      return { status: 404 };
    });

    const admin = new TailnetAdminClient({
      oauthClientId: 'cid',
      oauthClientSecret: 'csec',
      fetch: fetchFn,
    });
    const minted = await admin.createAuthKey({ role: 'server' });
    expect(minted.key).toBe('tskey-auth-combined');
    expect(keyCalls).toBe(2);
  });

  it('supports Headscale pre-auth key minting, node listing, and deletion', async () => {
    const { fetchFn, calls } = makeFakeFetch((call) => {
      if (call.method === 'GET' && call.url === 'https://hs.example.com/api/v1/user?name=rpchat') {
        return { json: { users: [{ id: '42', name: 'rpchat' }] } };
      }
      if (call.method === 'POST' && call.url === 'https://hs.example.com/api/v1/preauthkey') {
        return { json: { preAuthKey: { id: '7', key: 'hskey-preauth-xyz' } } };
      }
      if (call.method === 'GET' && call.url === 'https://hs.example.com/api/v1/node') {
        return {
          json: {
            nodes: [
              { id: '9', givenName: 'rpchat-phone', ipAddresses: ['100.64.0.2'], forcedTags: ['tag:rpchat-client'], online: true },
            ],
          },
        };
      }
      if (call.method === 'DELETE' && call.url === 'https://hs.example.com/api/v1/node/9') {
        return { text: '' };
      }
      return { status: 404 };
    });

    const cfg = tailnetAdminConfigFromEnv({
      TS_CONTROL_URL: 'https://hs.example.com/',
      HEADSCALE_API_KEY: 'hs-api-secret',
      HEADSCALE_USER: 'rpchat',
      TS_CLIENT_TAGS: 'rpchat-client',
    });
    const admin = new TailnetAdminClient({ ...cfg, fetch: fetchFn });
    expect(admin.provider).toBe('headscale');

    const minted = await admin.createAuthKey({ role: 'client', expirySeconds: 600 });
    expect(minted.key).toBe('hskey-preauth-xyz');
    const createCall = calls.find((c) => c.url.endsWith('/api/v1/preauthkey'))!;
    expect(createCall.headers.authorization).toBe('Bearer hs-api-secret');
    expect(JSON.parse(createCall.body!)).toMatchObject({
      user: '42',
      reusable: false,
      ephemeral: false,
      aclTags: ['tag:rpchat-client'],
    });

    const devs = await admin.listDevices();
    expect(devs).toHaveLength(1);
    expect(devs[0]!.hostname).toBe('rpchat-phone');
    expect(devs[0]!.authorized).toBe(true);

    const deleted = await admin.deleteDevice('rpchat-phone');
    expect(deleted).toEqual({ deleted: true, id: '9', hostname: 'rpchat-phone' });
  });

  it('embeds pre-authorized tailnetAuthKey and controlUrl in server.createPairingInvite and control.sock pair', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-tailnet-api-test-'));
    const { fetchFn } = makeFakeFetch((call) => {
      if (call.method === 'POST' && call.url.endsWith('/api/v1/preauthkey')) {
        return { json: { preAuthKey: { id: '11', key: 'hs-single-use-key' } } };
      }
      if (call.method === 'GET' && call.url.includes('/api/v1/user')) {
        return { json: { users: [{ id: '1', name: 'rpchat' }] } };
      }
      if (call.method === 'GET' && call.url.endsWith('/api/v1/node')) {
        return { json: { nodes: [{ id: '5', givenName: 'rpchat-desktop', ipAddresses: ['100.64.0.5'] }] } };
      }
      return { status: 404 };
    });

    const server: RpServer = await createServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      serverName: 'API-Owned-Tailnet',
      speech: false,
      tailnetAdmin: new TailnetAdminClient({
        controlUrl: 'https://hs.local',
        headscaleApiKey: 'hs-key',
        fetch: fetchFn,
      }),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const invite = await server.createPairingInvite();
    const parsed = parseServerPairPayload(invite.qr);
    expect(parsed.tailnetAuthKey).toBe('hs-single-use-key');
    expect(parsed.tailnetControlUrl).toBe('https://hs.local');

    if (process.platform !== 'win32') {
      const viaControl = await sendControlRequest<{ qr: string }>(tmpDir, { cmd: 'pair' });
      const parsedControl = parseServerPairPayload(viaControl.qr);
      expect(parsedControl.tailnetAuthKey).toBe('hs-single-use-key');

      const devices = await sendControlRequest<Array<{ hostname: string }>>(tmpDir, { cmd: 'tailnet:devices' });
      expect(devices[0]?.hostname).toBe('rpchat-desktop');
    }
  });

  it('runSetupWizard walks through Tailscale OAuth setup, verifies credentials, and writes 0600 env file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-setup-wizard-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const envPath = path.join(tmpDir, 'env');
    const answers = [
      '1', // Tailscale Cloud OAuth
      'My Home RP', // Server name
      '47841', // Port
      'my-home-rp', // Tailnet hostname
      '', // Skip bootstrap TS_API_KEY (manual)
      '', // Enter after manual MagicDNS/tagOwners
      'cid-oauth', // Client ID
      'tskey-client-secret', // Client Secret
      '-', // Tailnet
      envPath, // Output env file
    ];
    let idx = 0;
    const output: string[] = [];
    const { fetchFn } = makeFakeFetch((call) => {
      if (call.url.endsWith('/api/v2/oauth/token')) return { json: { access_token: 'tok', expires_in: 3600 } };
      if (call.url.endsWith('/devices')) return { json: { devices: [] } };
      if (call.url.endsWith('/dns/preferences')) return { json: { magicDNS: true } };
      if (call.url.endsWith('/acl')) return { json: { tagOwners: { 'tag:rpchat-server': ['autogroup:admin'], 'tag:rpchat-client': ['autogroup:admin'] }, grants: [{ src: ['*'], dst: ['*'], ip: ['*'] }] } };
      return { status: 404 };
    });

    const result = await runSetupWizard({
      envFile: envPath,
      fetch: fetchFn,
      io: {
        ask: async () => answers[idx++] ?? '',
        print: (line = '') => {
          output.push(line);
        },
        close: () => undefined,
      },
    });

    expect(result.mode).toBe('tailscale-oauth');
    expect(result.verified).toBe(true);
    expect(result.envFile).toBe(envPath);
    const written = fs.readFileSync(envPath, 'utf8');
    expect(written).toContain('RP_TAILNET=1');
    expect(written).toContain('RP_TAILNET_HOSTNAME=my-home-rp');
    expect(written).toContain('TS_OAUTH_CLIENT_ID=cid-oauth');
    expect(written).toContain('TS_OAUTH_CLIENT_SECRET=tskey-client-secret');
    expect(output.some((l) => l.includes('[OK] Connected to Tailscale API'))).toBe(true);
  });

  it('provisionTailnet enables MagicDNS, merges tagOwners, and adds a grant rule via Tailscale API with If-Match', async () => {
    let savedPolicy: Record<string, unknown> | undefined;
    let ifMatchHeader: string | undefined;
    let magicDnsPosted = false;

    const fetchFn: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/dns/preferences') && method === 'GET') {
        return new Response(JSON.stringify({ magicDNS: false }), { status: 200 });
      }
      if (url.endsWith('/dns/preferences') && method === 'POST') {
        magicDnsPosted = true;
        return new Response(JSON.stringify({ magicDNS: true }), { status: 200 });
      }
      if (url.endsWith('/acl') && method === 'GET') {
        return new Response(
          JSON.stringify({
            groups: { 'group:ops': ['alice@example.com'] },
            tagOwners: { 'tag:existing': ['group:ops'] },
            grants: [{ src: ['group:ops'], dst: ['tag:existing'], ip: ['*'] }],
          }),
          { status: 200, headers: { ETag: '"etag-42"' } },
        );
      }
      if (url.endsWith('/acl') && method === 'POST') {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        ifMatchHeader = hdrs['If-Match'];
        savedPolicy = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(JSON.stringify(savedPolicy), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const admin = new TailnetAdminClient({
      apiKey: 'tskey-api-test',
      fetch: fetchFn,
    });
    const res = await admin.provisionTailnet({ port: 47841 });
    expect(res.magicDns).toBe('enabled');
    expect(res.acl).toBe('updated');
    expect(magicDnsPosted).toBe(true);
    expect(ifMatchHeader).toBe('"etag-42"');
    expect(savedPolicy?.groups).toEqual({ 'group:ops': ['alice@example.com'] });
    expect(savedPolicy?.tagOwners).toEqual({
      'tag:existing': ['group:ops'],
      'tag:rpchat-server': ['autogroup:admin'],
      'tag:rpchat-client': ['autogroup:admin'],
    });
    expect(savedPolicy?.grants).toEqual([
      { src: ['group:ops'], dst: ['tag:existing'], ip: ['*'] },
      { src: ['tag:rpchat-client'], dst: ['tag:rpchat-server'], ip: ['tcp:47841'] },
    ]);
  });
});
