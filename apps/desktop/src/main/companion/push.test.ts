import * as http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  APNS_SECRET,
  FCM_SECRET,
  PUSH_ALERT_TEXT,
  PUSH_SECRET_OWNER,
  PushCredentialStore,
  PushNotifier,
  PushSender,
  apnsJwt,
  googleAssertion,
  h2Request,
  parseApnsCredentials,
  parseFcmCredentials,
} from './push.js';
import type { ApnsCredentials, FcmCredentials, PushOutcome } from './push.js';

// Test keys made here; nothing real.
const EC = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const RSA = generateKeyPairSync('rsa', { modulusLength: 2048 });
const P8 = EC.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const RSA_PEM = RSA.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const APNS: ApnsCredentials = { key: P8, keyId: 'ABC123DEFG', teamId: 'TEAM123456', bundleId: 'app.rpchat.companion', production: true };
const FCM: FcmCredentials = { serviceAccount: { client_email: 'push@demo-project.iam.gserviceaccount.com', private_key: RSA_PEM, project_id: 'demo-project' }, projectId: 'demo-project' };

function decodeJwt(jwt: string) {
  const [h, c, s] = jwt.split('.');
  return {
    header: JSON.parse(Buffer.from(h!, 'base64url').toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(c!, 'base64url').toString()) as Record<string, unknown>,
    input: `${h}.${c}`,
    signature: Buffer.from(s!, 'base64url'),
  };
}

describe('JWTs', () => {
  it('builds the APNs provider token: ES256, kid, iss, iat, a raw 64-byte signature', () => {
    const jwt = decodeJwt(apnsJwt(APNS, 1_800_000_000));
    expect(jwt.header).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' });
    expect(jwt.claims).toEqual({ iss: 'TEAM123456', iat: 1_800_000_000 });
    expect(jwt.signature.length).toBe(64);
    const ok = createVerify('SHA256').update(jwt.input).verify({ key: createPublicKey(EC.privateKey), dsaEncoding: 'ieee-p1363' }, jwt.signature);
    expect(ok).toBe(true);
  });

  it('builds the Google assertion: RS256, scope, audience, one hour', () => {
    const jwt = decodeJwt(googleAssertion(FCM.serviceAccount, 1_800_000_000));
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(jwt.claims).toEqual({
      iss: 'push@demo-project.iam.gserviceaccount.com',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_800_000_000,
      exp: 1_800_003_600,
    });
    expect(createVerify('RSA-SHA256').update(jwt.input).verify(RSA.publicKey, jwt.signature)).toBe(true);
  });
});

describe('credential checks', () => {
  it('accepts a .p8 key and normalises the ids', () => {
    expect(parseApnsCredentials({ ...APNS, keyId: 'abc123defg', production: false })).toMatchObject({ keyId: 'ABC123DEFG', production: false });
  });

  it('refuses a wrong key, wrong ids, an RSA key as .p8', () => {
    expect(() => parseApnsCredentials({ ...APNS, key: 'nope' })).toThrow(/\.p8/);
    expect(() => parseApnsCredentials({ ...APNS, key: RSA_PEM })).toThrow(/EC P-256/);
    expect(() => parseApnsCredentials({ ...APNS, teamId: 'x' })).toThrow(/team id/);
    expect(() => parseApnsCredentials({ ...APNS, bundleId: 'nodots' })).toThrow(/bundle id/);
  });

  it('reads a pasted service-account JSON and takes its project id', () => {
    const c = parseFcmCredentials({ serviceAccount: JSON.stringify({ type: 'service_account', ...FCM.serviceAccount, extra: 1 }) });
    expect(c.projectId).toBe('demo-project');
    expect(Object.keys(c.serviceAccount).sort()).toEqual(['client_email', 'private_key', 'project_id']);
    expect(() => parseFcmCredentials({ serviceAccount: '{bad' })).toThrow(/JSON/);
    expect(() => parseFcmCredentials({ serviceAccount: JSON.stringify({ client_email: 'a', private_key: P8, project_id: 'demo-project' }) })).toThrow(/RSA/);
  });

  it('stores credentials as secrets, keeps a field left out, deletes on null', async () => {
    const data = new Map<string, string>();
    const store = new PushCredentialStore({
      get: async (o, n) => data.get(`${o}/${n}`),
      set: async (o, n, v) => void data.set(`${o}/${n}`, v),
      delete: async (o, n) => data.delete(`${o}/${n}`),
    });
    await store.update({ apns: APNS, fcm: { serviceAccount: JSON.stringify(FCM.serviceAccount) } });
    expect([...data.keys()].sort()).toEqual([`${PUSH_SECRET_OWNER}/${APNS_SECRET}`, `${PUSH_SECRET_OWNER}/${FCM_SECRET}`]);
    const after = await store.update({ apns: null });
    expect(after.apns).toBeUndefined();
    expect(after.fcm?.projectId).toBe('demo-project');
    await expect(store.update({ fcm: { serviceAccount: '{}' } })).rejects.toThrow();
    expect((await store.load()).fcm).toBeDefined();
  });
});

// ---- a fake Apple / Google over real HTTP/2 (cleartext) ----

interface Seen {
  method: string;
  path: string;
  headers: http2.IncomingHttpHeaders;
  body: string;
}

const servers: http2.Http2Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

async function fakeServer(answer: (req: Seen) => { status: number; body?: unknown }): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http2.createServer();
  server.on('stream', (stream, headers) => {
    let body = '';
    stream.setEncoding('utf8');
    stream.on('data', (c: string) => (body += c));
    stream.on('end', () => {
      const req = { method: String(headers[':method']), path: String(headers[':path']), headers, body };
      seen.push(req);
      const a = answer(req);
      stream.respond({ ':status': a.status, 'content-type': 'application/json' });
      stream.end(a.body === undefined ? '' : JSON.stringify(a.body));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe('PushSender over HTTP/2', () => {
  it('sends the APNs alert: fixed text, content-available, topic, bearer JWT, the sandbox host for a sandbox token', async () => {
    const prod = await fakeServer(() => ({ status: 200 }));
    const sandbox = await fakeServer(() => ({ status: 200 }));
    const sender = new PushSender({ credentials: async () => ({ apns: APNS }), request: h2Request, now: () => 1_800_000_000_000, origins: { apnsProduction: prod.origin, apnsSandbox: sandbox.origin } });
    expect(await sender.send({ kind: 'apns', token: 'ab cd 12' })).toEqual({ sent: true, kind: 'apns' });
    expect(await sender.send({ kind: 'apns', token: 'ffee', sandbox: true })).toEqual({ sent: true, kind: 'apns' });
    expect(prod.seen).toHaveLength(1);
    expect(sandbox.seen).toHaveLength(1);
    const req = prod.seen[0]!;
    expect(req.method).toBe('POST');
    expect(req.path).toBe('/3/device/abcd12');
    expect(req.headers['apns-topic']).toBe('app.rpchat.companion');
    expect(req.headers['apns-push-type']).toBe('alert');
    expect(req.headers['apns-priority']).toBe('10');
    expect(JSON.parse(req.body)).toEqual({ aps: { alert: { body: PUSH_ALERT_TEXT }, sound: 'default', 'content-available': 1 } });
    const auth = String(req.headers['authorization']);
    expect(auth.startsWith('bearer ')).toBe(true);
    expect(decodeJwt(auth.slice(7)).claims).toEqual({ iss: 'TEAM123456', iat: 1_800_000_000 });
    // The JWT is reused while it is fresh.
    expect(sandbox.seen[0]!.headers['authorization']).toBe(auth);
  });

  it('reports a dead APNs token', async () => {
    const apple = await fakeServer(() => ({ status: 410, body: { reason: 'Unregistered' } }));
    const sender = new PushSender({ credentials: async () => ({ apns: APNS }), request: h2Request, origins: { apnsProduction: apple.origin } });
    expect(await sender.send({ kind: 'apns', token: 'abcd' })).toMatchObject({ sent: false, reason: 'invalid-token' });
  });

  it('gets a Google token once, then sends a data-only FCM message', async () => {
    const google = await fakeServer(() => ({ status: 200, body: { access_token: 'ya29.test', expires_in: 3599, token_type: 'Bearer' } }));
    const fcm = await fakeServer(() => ({ status: 200, body: { name: 'projects/demo-project/messages/1' } }));
    const sender = new PushSender({ credentials: async () => ({ fcm: FCM }), request: h2Request, now: () => 1_800_000_000_000, origins: { googleToken: `${google.origin}/token`, fcm: fcm.origin } });
    expect(await sender.send({ kind: 'fcm', token: 'reg-token-1' })).toEqual({ sent: true, kind: 'fcm' });
    expect(await sender.send({ kind: 'fcm', token: 'reg-token-1' })).toEqual({ sent: true, kind: 'fcm' });
    expect(google.seen).toHaveLength(1);
    const form = new URLSearchParams(google.seen[0]!.body);
    expect(google.seen[0]!.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    expect(decodeJwt(form.get('assertion')!).claims['iss']).toBe(FCM.serviceAccount.client_email);
    expect(fcm.seen).toHaveLength(2);
    expect(fcm.seen[0]!.path).toBe('/v1/projects/demo-project/messages:send');
    expect(fcm.seen[0]!.headers['authorization']).toBe('Bearer ya29.test');
    const body = JSON.parse(fcm.seen[0]!.body) as { message: Record<string, unknown> };
    expect(body.message['token']).toBe('reg-token-1');
    expect(body.message['data']).toEqual({ t: 'sync' });
    expect(body.message['notification']).toBeUndefined();
  });

  it('reports a dead FCM token, and no credentials', async () => {
    const google = await fakeServer(() => ({ status: 200, body: { access_token: 't', expires_in: 3600 } }));
    const fcm = await fakeServer(() => ({ status: 404, body: { error: { status: 'NOT_FOUND', message: 'Requested entity was not found.' } } }));
    const sender = new PushSender({ credentials: async () => ({ fcm: FCM }), request: h2Request, origins: { googleToken: google.origin, fcm: fcm.origin } });
    expect(await sender.send({ kind: 'fcm', token: 'gone' })).toMatchObject({ sent: false, reason: 'invalid-token' });
    expect(await sender.send({ kind: 'apns', token: 'ab' })).toEqual({ sent: false, reason: 'no-credentials' });
  });
});

describe('PushNotifier', () => {
  function notifier(opts: { hushed?: boolean; outcome?: PushOutcome } = {}) {
    let now = 1_000_000;
    let hushed = opts.hushed ?? false;
    const sent: string[] = [];
    const invalid: string[] = [];
    const n = new PushNotifier({
      sender: { send: async (p) => (sent.push(p.token), opts.outcome ?? { sent: true, kind: p.kind }) },
      hushed: () => hushed,
      onInvalidToken: (id) => invalid.push(id),
      now: () => now,
      debounceMs: 60_000,
    });
    return { n, sent, invalid, advance: (ms: number) => (now += ms), hush: (v: boolean) => (hushed = v) };
  }
  const phone = { id: 'd1', name: 'iPhone', push: { kind: 'apns' as const, token: 'aa' } };

  it('sends at most one push per device per window', async () => {
    const t = notifier();
    expect((await t.n.wake(phone, 'message')).sent).toBe(true);
    expect(await t.n.wake(phone, 'message')).toEqual({ sent: false, reason: 'debounced' });
    expect((await t.n.wake({ ...phone, id: 'd2', push: { kind: 'fcm', token: 'bb' } }, 'notification')).sent).toBe(true);
    t.advance(60_000);
    expect((await t.n.wake(phone, 'message')).sent).toBe(true);
    expect(t.sent).toEqual(['aa', 'bb', 'aa']);
  });

  it('sends nothing while hushed', async () => {
    const t = notifier({ hushed: true });
    expect(await t.n.wake(phone, 'message')).toEqual({ sent: false, reason: 'hushed' });
    t.hush(false);
    expect((await t.n.wake(phone, 'message')).sent).toBe(true);
    expect(t.sent).toEqual(['aa']);
  });

  it('forgets a dead token', async () => {
    const t = notifier({ outcome: { sent: false, reason: 'invalid-token' } });
    await t.n.wake(phone, 'message');
    expect(t.invalid).toEqual(['d1']);
  });

  it('does not use up the window when there are no credentials', async () => {
    const t = notifier({ outcome: { sent: false, reason: 'no-credentials' } });
    await t.n.wake(phone, 'message');
    await t.n.wake(phone, 'message');
    expect(t.sent).toEqual(['aa', 'aa']);
  });
});
