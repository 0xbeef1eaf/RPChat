import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, decodeFrame } from '@rp/companion-protocol';
import { parseServerPairPayload, type CompanionPairing, type LlmProvider, type ProviderConfig } from '@rp/shared';
import { sendControlRequest } from './control.js';
import { runSessionsCommand } from './sessions-command.js';
import { renderTerminalQr } from './qr.js';
import { createServer, type RpServer } from './server.js';

type WireMsg = Record<string, unknown> & { t: string };

/** Minimal TLS `wss://` + Bearer Token JSON WebSocket test client with SHA-256 cert pinning. */
class TestTlsClient {
  token: string | undefined;
  readonly configSyncs: WireMsg[] = [];
  readonly serverEvents: WireMsg[] = [];
  readonly calls: WireMsg[] = [];
  readonly received: WireMsg[] = [];
  welcome: WireMsg | undefined;
  private ws: WebSocket | undefined;
  private readonly rpcWaiters = new Map<string, { resolve: (r: WireMsg) => void; reject: (e: Error) => void }>();
  private readonly frameWaiters: Array<{ pred: (f: WireMsg) => boolean; resolve: (f: WireMsg) => void }> = [];
  private callHandler?: (call: WireMsg) => Promise<unknown> | unknown;

  constructor(
    readonly opts: {
      deviceId: string;
      name: string;
      platform: 'linux' | 'android' | 'ios' | 'macos' | 'windows' | 'web';
      clientKind?: 'desktop' | 'phone' | 'web';
      abilities: string[];
      token?: string;
    },
  ) {
    this.token = opts.token;
  }

  onCall(handler: (call: WireMsg) => Promise<unknown> | unknown): void {
    this.callHandler = handler;
  }

  async connect(url: string, opts: { pairCode?: string; tlsFingerprint?: string } = {}): Promise<WireMsg> {
    const pinnedFp = opts.tlsFingerprint?.toLowerCase();
    const ws = new WebSocket(url, {
      ...(pinnedFp
        ? {
            rejectUnauthorized: false,
            checkServerIdentity: () => undefined,
          }
        : {}),
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        if (pinnedFp && url.startsWith('wss://')) {
          const sock = (ws as unknown as { _socket?: tls.TLSSocket })._socket;
          const cert = sock?.getPeerCertificate?.(true);
          const got = cert?.raw ? createHash('sha256').update(cert.raw).digest('hex') : '';
          if (got !== pinnedFp) {
            ws.terminate();
            reject(new Error(`TLS fingerprint mismatch: expected ${pinnedFp}, got ${got}`));
            return;
          }
        }
        resolve();
      });
      ws.once('error', reject);
    });

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8');
      const frame = JSON.parse(text) as WireMsg;
      this.dispatch(frame);
    });

    const welcomePromise = this.waitFor((f) => f.t === 'welcome');
    this.send({
      t: 'hello',
      deviceId: this.opts.deviceId,
      name: this.opts.name,
      platform: this.opts.platform,
      ...(this.opts.clientKind ? { clientKind: this.opts.clientKind } : {}),
      appVersion: '0.1.0',
      protocol: PROTOCOL_VERSION,
      abilities: this.opts.abilities,
      ...(this.token ? { token: this.token } : {}),
      ...(opts.pairCode ? { pairCode: opts.pairCode } : {}),
    });

    this.welcome = await welcomePromise;
    if (typeof this.welcome.token === 'string') {
      this.token = this.welcome.token;
    }
    return this.welcome;
  }

  send(body: Record<string, unknown>): void {
    this.ws!.send(JSON.stringify(body));
  }

  async rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const id = `rpc-${Math.random().toString(36).slice(2)}`;
    const p = new Promise<WireMsg>((resolve, reject) => {
      this.rpcWaiters.set(id, { resolve, reject });
    });
    this.send({ t: 'rpc.request', id, method, args });
    const res = await p;
    if (res.ok !== true) {
      const e = res.error as { code?: string; message?: string } | undefined;
      const err = new Error(e?.message ?? 'RPC error') as Error & { code?: string };
      err.code = e?.code;
      throw err;
    }
    return res.value as T;
  }

  waitFor(pred: (f: WireMsg) => boolean, timeoutMs = 5000): Promise<WireMsg> {
    return new Promise<WireMsg>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for frame')), timeoutMs);
      this.frameWaiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f);
        },
      });
    });
  }

  close(): void {
    this.ws?.close();
  }

  private dispatch(frame: WireMsg): void {
    this.received.push(frame);
    if (frame.t === 'config.sync') this.configSyncs.push(frame);
    if (frame.t === 'server.event') this.serverEvents.push(frame);
    if (frame.t === 'rpc.response') {
      const w = this.rpcWaiters.get(String(frame.id ?? ''));
      if (w) {
        this.rpcWaiters.delete(String(frame.id ?? ''));
        w.resolve(frame);
      }
    }
    if (frame.t === 'call') {
      this.calls.push(frame);
      if (this.callHandler) {
        void Promise.resolve(this.callHandler(frame))
          .then((value) => this.send({ t: 'result', id: frame.id, ok: true, value }))
          .catch((err: unknown) =>
            this.send({ t: 'result', id: frame.id, ok: false, error: { code: 'CAPABILITY_FAILED', message: (err as Error).message } }),
          );
      }
    }
    for (let i = this.frameWaiters.length - 1; i >= 0; i--) {
      const w = this.frameWaiters[i]!;
      if (w.pred(frame)) {
        this.frameWaiters.splice(i, 1);
        w.resolve(frame);
      }
    }
  }
}

function createTempPack(dir: string): string {
  const packDir = path.join(dir, 'sample-pack');
  fs.mkdirSync(path.join(packDir, 'characters', 'aria'), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'pack.json'),
    JSON.stringify({
      formatVersion: 1,
      id: 'com.test.sample',
      name: 'Sample Pack',
      version: '1.0.0',
      description: 'Test pack for server-client architecture',
      author: { name: 'test' },
      characters: ['characters/aria'],
    }),
  );
  fs.writeFileSync(
    path.join(packDir, 'characters', 'aria', 'character.json'),
    JSON.stringify({
      id: 'aria',
      name: 'Aria',
      tagline: 'Test character',
      persona: 'persona.md',
      greeting: 'Hello from server!',
    }),
  );
  fs.writeFileSync(path.join(packDir, 'characters', 'aria', 'persona.md'), 'You are Aria.');
  return packDir;
}

function mockProviderFactory(): (config: ProviderConfig) => LlmProvider {
  return () => ({
    name: 'mock',
    async *chat() {
      yield { type: 'text-delta' as const, delta: 'Hi from the TLS server!' };
      yield { type: 'done' as const, stopReason: 'stop' as const };
    },
  });
}

describe('@rp/server TLS (wss://) + Bearer Token architecture', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startTestServer(): Promise<{ server: RpServer; tmpDir: string }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-server-tls-test-'));
    const server = await createServer({
      dataDir: path.join(tmpDir, 'server'),
      host: '127.0.0.1',
      port: 0,
      serverName: 'Test-RP-Server',
      updates: false,
      speech: false,
      providerFactory: mockProviderFactory(),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    return { server, tmpDir };
  }

  it('serves encrypted wss:// with pinned TLS fingerprint, pairs desktop & phone, pushes config.sync, and enforces policy', async () => {
    const { server, tmpDir } = await startTestServer();
    expect(server.wsUrl.startsWith('wss://')).toBe(true);
    expect(server.tlsFingerprint).toMatch(/^[0-9a-f]{64}$/);

    const packDir = createTempPack(tmpDir);
    await server.engine.packs.install(packDir);

    // 0. Reject mismatched TLS fingerprint
    const badPair = parseServerPairPayload(server.pair().qr);
    const badClient = new TestTlsClient({ deviceId: 'bad', name: 'Bad', platform: 'linux', clientKind: 'desktop', abilities: [] });
    await expect(
      badClient.connect(badPair.endpoints[0]!, { pairCode: badPair.code, tlsFingerprint: '0'.repeat(64) }),
    ).rejects.toThrow(/fingerprint mismatch/i);

    // 1. Pair desktop client over encrypted wss:// with admin invite
    const desktopPair = parseServerPairPayload(server.pair({ grantAdmin: true }).qr);
    expect(desktopPair.v).toBe(2);
    expect(desktopPair.tlsFingerprint).toBe(server.tlsFingerprint);

    const desktop = new TestTlsClient({
      deviceId: 'desk-1',
      name: 'Workstation',
      platform: 'linux',
      clientKind: 'desktop',
      abilities: ['media', 'ui', 'display', 'wallpaper'],
    });
    cleanups.push(() => desktop.close());

    const initialConfigP = desktop.waitFor((f) => f.t === 'config.sync');
    const welcome = await desktop.connect(desktopPair.endpoints[0]!, {
      pairCode: desktopPair.code,
      tlsFingerprint: desktopPair.tlsFingerprint,
    });
    expect(welcome.name).toBe('Test-RP-Server');
    expect(typeof desktop.token).toBe('string');
    expect((welcome.characters as Array<{ ref: string }>).some((c) => c.ref === 'com.test.sample/aria')).toBe(true);

    const initialConfig = await initialConfigP;
    expect(initialConfig.revision).toBeGreaterThanOrEqual(1);
    expect(initialConfig.isAdmin).toBe(true);

    // 2. Pair phone client over encrypted wss://
    const phonePair = parseServerPairPayload(server.pair().qr);
    const phone = new TestTlsClient({
      deviceId: 'phone-1',
      name: 'Pixel',
      platform: 'android',
      clientKind: 'phone',
      abilities: ['notifications', 'policy'],
    });
    phone.onCall(async (call) => {
      if (call.ability === 'policy' && call.method === 'apply') {
        return { ok: true, guard: { deviceOwner: false, uninstallBlocked: false, permissionsPinned: false } };
      }
      return { ok: true };
    });
    cleanups.push(() => phone.close());

    const phoneConfigP = phone.waitFor((f) => f.t === 'config.sync');
    await phone.connect(phonePair.endpoints[0]!, {
      pairCode: phonePair.code,
      tlsFingerprint: phonePair.tlsFingerprint,
    });
    await phoneConfigP;

    // 3. Verify server lists both connected clients
    const clients = await desktop.rpc<Array<{ deviceId: string; clientKind: string; online: boolean }>>('server:clients');
    expect(clients).toHaveLength(2);
    expect(clients.every((c) => c.online)).toBe(true);

    // 4. Set server policy -> both desktop and phone receive live config.sync
    const desktopNextConfig = desktop.waitFor((f) => f.t === 'config.sync' && Number(f.revision) > Number(initialConfig.revision));
    const phoneNextConfig = phone.waitFor((f) => f.t === 'config.sync' && Number(f.revision) > Number(initialConfig.revision));
    await desktop.rpc(
      'server:setPolicy',
      JSON.stringify({
        version: 1,
        managedBy: 'Server Admin',
        settings: { closeToTray: true },
        app: { allowQuit: false, allowPackRemove: false, allowSandbox: false },
        companion: { allowUnpair: false, settings: { desktopNotifications: true } },
      }),
    );

    const deskPush = await desktopNextConfig;
    const phonePush = await phoneNextConfig;
    expect(deskPush.managedBy).toBe('Server Admin');
    expect((deskPush.restrictions as { allowPackRemove: boolean }).allowPackRemove).toBe(false);
    expect((deskPush.app as { allowQuit: boolean }).allowQuit).toBe(false);
    expect(phonePush.companionPolicy).toMatchObject({ allowUnpair: false, settings: { desktopNotifications: true } });

    // Every frame the phone got must pass the strict schema the Flutter app decodes with: an
    // unknown key there closes the link with a protocol error right after `welcome`.
    for (const f of phone.received) {
      const { token: _issued, ...wire } = f;
      expect(() => decodeFrame(JSON.stringify(wire)), `frame ${f.t}`).not.toThrow();
    }

    // 5. Server enforces policy on RPCs & strips managed settings
    await expect(desktop.rpc('packs:uninstall', 'com.test.sample')).rejects.toThrow(/Server Admin|policy/i);
    await expect(desktop.rpc('sandbox:run', { packId: 'com.test.sample', characterId: 'aria', code: '1+1' })).rejects.toThrow(/Server Admin|policy/i);
    const updated = await desktop.rpc<{ closeToTray: boolean }>('settings:update', { closeToTray: false });
    expect(updated.closeToTray).toBe(true);

    // 6. Desktop reconnects seamlessly using its bearer token (no pairing code!)
    const savedToken = desktop.token!;
    desktop.close();
    const reconnected = new TestTlsClient({
      deviceId: 'desk-1',
      name: 'Workstation',
      platform: 'linux',
      clientKind: 'desktop',
      abilities: ['media', 'ui', 'display', 'wallpaper'],
      token: savedToken,
    });
    cleanups.push(() => reconnected.close());
    const reconnectConfig = reconnected.waitFor((f) => f.t === 'config.sync');
    await reconnected.connect(desktopPair.endpoints[0]!, { tlsFingerprint: desktopPair.tlsFingerprint });
    const synced = await reconnectConfig;
    expect(synced.managedBy).toBe('Server Admin');
  });

  it('handles large RPC responses (>64 KiB) natively and dispatches sandbox SDK calls to connected desktop client', async () => {
    const { server, tmpDir } = await startTestServer();
    const packDir = createTempPack(tmpDir);
    await server.engine.packs.install(packDir);

    const pair = parseServerPairPayload(server.pair({ grantAdmin: true }).qr);
    const desktop = new TestTlsClient({
      deviceId: 'desk-cap',
      name: 'CapabilityDesktop',
      platform: 'linux',
      clientKind: 'desktop',
      abilities: ['display', 'ui', 'media'],
    });
    cleanups.push(() => desktop.close());

    desktop.onCall(async (call) => {
      if (call.ability === 'display' && call.method === 'monitors') {
        return [{ id: 'DP-1', width: 2560, height: 1440, primary: true }];
      }
      return null;
    });

    await desktop.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });

    // Large RPC response (>64 KiB) over TLS JSON WebSocket in one clean frame
    const typings = await desktop.rpc<string>('capabilities:typings');
    expect(Buffer.byteLength(typings, 'utf8')).toBeGreaterThan(65_535);
    expect(typings).toContain('interface Sdk');

    // Sandbox script on server calls desktop ability over encrypted WSS
    const session = await desktop.rpc<{ id: string }>('sessions:create', { characterRef: 'com.test.sample/aria' });
    const run = await desktop.rpc<{ result: { ok: boolean; returnValue?: unknown } }>('sandbox:run', {
      packId: 'com.test.sample',
      characterId: 'aria',
      sessionId: session.id,
      code: 'return await sdk.display.monitors();',
    });
    expect(run.result.ok).toBe(true);
    expect(run.result.returnValue).toEqual([{ id: 'DP-1', width: 2560, height: 1440, primary: true }]);

    // Memories stored on server
    const mem = await desktop.rpc<{ id: string; text: string }>('memories:add', 'com.test.sample/aria', 'User likes TLS', { importance: 4 });
    const list = await desktop.rpc<Array<{ id: string }>>('memories:list', 'com.test.sample/aria');
    expect(list.some((m) => m.id === mem.id)).toBe(true);

    // Character home files (`sdk.files`) live authoritatively on the server under <dataDir>/characters/
    const writeRun = await desktop.rpc<{ result: { ok: boolean; returnValue?: unknown } }>('sandbox:run', {
      packId: 'com.test.sample',
      characterId: 'aria',
      sessionId: session.id,
      code: `
        await sdk.files.write('notes/hello.txt', 'stored on server');
        const text = await sdk.files.read('notes/hello.txt');
        const entries = await sdk.files.list('notes');
        return { text, count: entries.length };
      `,
    });
    expect(writeRun.result.ok).toBe(true);
    expect(writeRun.result.returnValue).toEqual({ text: 'stored on server', count: 1 });

    // Server serves character home files via `home:<encodedRef>/<relPath>` blobs
    const blobId = `home:${encodeURIComponent('com.test.sample/aria')}/notes/hello.txt`;
    const chunkP = desktop.waitFor((f) => f.t === 'blob.chunk' && f.id === blobId);
    desktop.send({ t: 'blob.request', id: blobId, offset: 0 });
    const chunk = await chunkP;
    expect(Buffer.from(String(chunk.data), 'base64').toString('utf8')).toBe('stored on server');
  });

  it('enforces server admin permissions for packs, settings, character state, memories, and policy with live grant and revoke', async () => {
    const { server, tmpDir } = await startTestServer();
    const packDir = createTempPack(tmpDir);
    await server.engine.packs.install(packDir);

    // Pair desktop WITHOUT --admin -> defaults to standard (non-admin) client
    const pair = parseServerPairPayload(server.pair().qr);
    const desktop = new TestTlsClient({
      deviceId: 'desk-std',
      name: 'StandardDesktop',
      platform: 'linux',
      clientKind: 'desktop',
      abilities: ['display'],
    });
    cleanups.push(() => desktop.close());

    const initCfgP = desktop.waitFor((f) => f.t === 'config.sync');
    await desktop.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });
    const initCfg = await initCfgP;
    expect(initCfg.isAdmin).toBe(false);

    // Non-admin can read & create sessions, but cannot mutate packs, settings, character state, memories, or policy
    const packs = await desktop.rpc<Array<{ packId: string }>>('packs:list');
    expect(packs).toHaveLength(1);
    await expect(desktop.rpc('settings:update', { closeToTray: true })).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('memories:add', 'com.test.sample/aria', 'Should fail')).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('characters:resetState', 'com.test.sample/aria')).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('packs:uninstall', 'com.test.sample')).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('server:setPolicy', '{}')).rejects.toThrow(/admin permission/i);

    // Editing a message's text is admin-only: a standard client is refused and the text stays.
    const chat = await server.engine.sessions.create({ characterRef: 'com.test.sample/aria' });
    const said = await server.engine.sessions.addMessage({ sessionId: chat.id, role: 'assistant', content: 'Hi ah!' });
    await expect(desktop.rpc('sessions:editMessage', chat.id, said.id, 'Hi Sam!')).rejects.toThrow(/admin permission/i);
    expect((await server.engine.sessions.messages(chat.id)).find((m) => m.id === said.id)?.content).toBe('Hi ah!');

    // Grant admin on the server -> live config.sync pushes isAdmin: true and mutations immediately succeed
    const grantedCfgP = desktop.waitFor((f) => f.t === 'config.sync' && f.isAdmin === true);
    expect(await server.setClientAdmin('desk-std', true)).toBe(true);
    await grantedCfgP;

    const updated = await desktop.rpc<{ closeToTray: boolean }>('settings:update', { closeToTray: true });
    expect(updated.closeToTray).toBe(true);
    const mem = await desktop.rpc<{ id: string }>('memories:add', 'com.test.sample/aria', 'Allowed as admin');
    expect(mem.id).toBeTruthy();
    await desktop.rpc('characters:resetState', 'com.test.sample/aria');
    const edited = await desktop.rpc<{ id: string; role: string; createdAt: string; content: string }>('sessions:editMessage', chat.id, said.id, 'Hi Sam!');
    expect(edited).toMatchObject({ id: said.id, role: 'assistant', createdAt: said.createdAt, content: 'Hi Sam!' });
    expect((await server.engine.sessions.messages(chat.id)).find((m) => m.id === said.id)?.content).toBe('Hi Sam!');

    // Revoke admin on the server -> live config.sync pushes isAdmin: false and mutations are immediately blocked again
    const revokedCfgP = desktop.waitFor((f) => f.t === 'config.sync' && f.isAdmin === false);
    expect(await server.setClientAdmin('desk-std', false)).toBe(true);
    await revokedCfgP;

    await expect(desktop.rpc('settings:update', { closeToTray: false })).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('memories:add', 'com.test.sample/aria', 'Blocked again')).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('packs:uninstall', 'com.test.sample')).rejects.toThrow(/admin permission/i);
    await expect(desktop.rpc('sessions:editMessage', chat.id, said.id, 'Hi again')).rejects.toThrow(/admin permission/i);
  });

  it('syncs sessions and messages with a phone client via sync.request over wss://', async () => {
    const { server, tmpDir } = await startTestServer();
    const packDir = createTempPack(tmpDir);
    await server.engine.packs.install(packDir);
    const session = await server.engine.sessions.create({ characterRef: 'com.test.sample/aria' });

    const pair = parseServerPairPayload(server.pair({ grantAdmin: true }).qr);
    const phone = new TestTlsClient({
      deviceId: 'phone-sync',
      name: 'Pixel Sync',
      platform: 'android',
      clientKind: 'phone',
      abilities: ['notifications'],
    });
    cleanups.push(() => phone.close());

    await phone.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });

    const batchP = phone.waitFor((f) => f.t === 'sync.batch' && f.requestId === 'sync-1');
    phone.send({ t: 'sync.request', requestId: 'sync-1', cursor: null });
    const batch = await batchP;
    expect((batch.sessions as Array<{ id: string }>).some((s) => s.id === session.id)).toBe(true);
    expect((batch.messages as Array<{ content: string }>).some((m) => m.content === 'Hello from server!')).toBe(true);
  });

  it('sends typing frames for running turns, with who is writing to phones that show group chats', async () => {
    const { server } = await startTestServer();
    const phones: TestTlsClient[] = [];
    for (const [id, abilities] of [
      ['phone-cast', ['notifications', 'thread-cast']],
      ['phone-old', ['notifications']],
    ] as const) {
      const pair = parseServerPairPayload(server.pair().qr);
      const phone = new TestTlsClient({ deviceId: id, name: id, platform: 'android', clientKind: 'phone', abilities: [...abilities] });
      cleanups.push(() => phone.close());
      await phone.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });
      phones.push(phone);
    }
    const [cast, old] = phones as [TestTlsClient, TestTlsClient];
    const emit = (e: Record<string, unknown>) => server.engine.events.emit('chat', e as never);

    let castNext = cast.waitFor((f) => f.t === 'typing');
    let oldNext = old.waitFor((f) => f.t === 'typing');
    emit({ type: 'turn-started', sessionId: 's9', turnId: 't1' });
    expect(await castNext).toMatchObject({ sessionId: 's9', typing: true });
    expect(await oldNext).toMatchObject({ sessionId: 's9', typing: true });

    castNext = cast.waitFor((f) => f.t === 'typing' && f.as === 'mika');
    emit({ type: 'typing', sessionId: 's9', turnId: 't1', as: 'mika' });
    expect(await castNext).toMatchObject({ sessionId: 's9', typing: true, as: 'mika' });

    // A phone connecting mid-turn hears about it.
    const pair = parseServerPairPayload(server.pair().qr);
    const late = new TestTlsClient({ deviceId: 'phone-late', name: 'late', platform: 'android', clientKind: 'phone', abilities: ['thread-cast'] });
    cleanups.push(() => late.close());
    const lateTyping = late.waitFor((f) => f.t === 'typing');
    await late.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });
    expect(await lateTyping).toMatchObject({ sessionId: 's9', typing: true, as: 'mika' });

    castNext = cast.waitFor((f) => f.t === 'typing' && f.typing === false);
    oldNext = old.waitFor((f) => f.t === 'typing' && f.typing === false);
    emit({ type: 'turn-finished', sessionId: 's9', turnId: 't1' });
    expect(await castNext).toMatchObject({ sessionId: 's9' });
    expect(await oldNext).toMatchObject({ sessionId: 's9' });

    // The phone without the marker never got `as`, and every frame passes the strict schema.
    expect(old.received.some((f) => f.t === 'typing' && 'as' in f)).toBe(false);
    for (const f of [...cast.received, ...old.received]) {
      const { token: _issued, ...wire } = f;
      expect(() => decodeFrame(JSON.stringify(wire)), `frame ${f.t}`).not.toThrow();
    }
  });

  it('serves live pairing QR codes and status over the local Unix control socket', async () => {
    const { server } = await startTestServer();
    const status = await sendControlRequest<{ serverName: string; wsUrl: string; tlsFingerprint: string | null }>(server.dataDir, { cmd: 'status' });
    expect(status.serverName).toBe('Test-RP-Server');
    expect(status.wsUrl).toBe(server.wsUrl);
    expect(status.tlsFingerprint).toBe(server.tlsFingerprint);

    const pairing = await sendControlRequest<CompanionPairing>(server.dataDir, { cmd: 'pair' });
    const parsed = parseServerPairPayload(pairing.qr);
    expect(parsed.v).toBe(2);
    expect(parsed.endpoints).toContain(server.wsUrl);

    const qrArt = renderTerminalQr(pairing.qr);
    expect(qrArt.split('\n').length).toBeGreaterThan(15);

    // Pair a client using the code obtained via the control socket
    const client = new TestTlsClient({ deviceId: 'ctrl-desk', name: 'CtrlDesktop', platform: 'linux', clientKind: 'desktop', abilities: [] });
    cleanups.push(() => client.close());
    await client.connect(parsed.endpoints[0]!, { pairCode: parsed.code, tlsFingerprint: parsed.tlsFingerprint });
    expect(client.token).toBeTruthy();
  });

  it('lists a session\'s messages and edits one through the control socket (rpchat-server sessions)', async () => {
    const { server, tmpDir } = await startTestServer();
    await server.engine.packs.install(createTempPack(tmpDir));
    const chat = await server.engine.sessions.create({ characterRef: 'com.test.sample/aria' });
    const said = await server.engine.sessions.addMessage({ sessionId: chat.id, role: 'assistant', content: 'Morning, ah.' });
    const updated: string[] = [];
    server.engine.events.on('chat', (e) => {
      if (e.type === 'message-updated') updated.push(e.message.content);
    });
    const run = async (positional: string[], extra: { file?: string } = {}) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runSessionsCommand({ dataDir: server.dataDir, positional, out: (l) => out.push(l), err: (l) => err.push(l), ...extra });
      return { code, out: out.join('\n'), err: err.join('\n') };
    };

    const listed = await run(['list']);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain(chat.id);
    const messages = await run(['messages', chat.id]);
    expect(messages.code).toBe(0);
    expect(messages.out).toContain(said.id);
    expect(messages.out).toContain('    Morning, ah.');

    expect((await run(['edit-message', chat.id, said.id, 'Morning, Sam.'])).code).toBe(0);
    const file = path.join(tmpDir, 'fixed.txt');
    fs.writeFileSync(file, 'Morning, Sam.\nCoffee?\n');
    expect((await run(['edit-message', chat.id, said.id], { file })).code).toBe(0);
    const after = (await server.engine.sessions.messages(chat.id)).find((m) => m.id === said.id);
    expect(after).toEqual({ ...said, content: 'Morning, Sam.\nCoffee?' });
    expect(updated).toEqual(['Morning, Sam.', 'Morning, Sam.\nCoffee?']);

    const missing = await run(['edit-message', chat.id, 'no-such-id', 'x']);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/does not exist/);
    expect((await run(['edit-message', chat.id])).code).toBe(2);
    expect((await run(['messages', 'no-such-session'])).code).toBe(1);
  });

  it('acks reliable phone frames and turns a send.media voice message into a user message', async () => {
    const { server, tmpDir } = await startTestServer();
    const packDir = createTempPack(tmpDir);
    await server.engine.packs.install(packDir);
    const session = await server.engine.sessions.create({ characterRef: 'com.test.sample/aria' });

    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new TestTlsClient({ deviceId: 'phone-ack', name: 'Pixel Ack', platform: 'android', clientKind: 'phone', abilities: [] });
    cleanups.push(() => phone.close());
    await phone.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });

    // A burst of reliable frames (a reconnect replay) gets one cumulative ack.
    const ack1 = phone.waitFor((f) => f.t === 'ack' && f.ack === 12);
    phone.send({ t: 'event', seq: 10, id: 'ev-1', name: 'presence', at: Date.now(), data: { foreground: true, chatVisible: null, screenOn: true } });
    phone.send({ t: 'event', seq: 11, id: 'ev-2', name: 'presence', at: Date.now(), data: { foreground: false, chatVisible: null, screenOn: true } });
    phone.send({ t: 'send', seq: 12, sessionId: session.id, clientMessageId: 'm-1', text: 'hi from the phone' });
    await ack1;
    // A repeat (the phone missed the ack) is acked again and not delivered twice.
    const ack2 = phone.waitFor((f) => f.t === 'ack' && f.ack === 12);
    phone.send({ t: 'send', seq: 12, sessionId: session.id, clientMessageId: 'm-1', text: 'hi from the phone' });
    await ack2;

    const bytes = Buffer.from('not really audio');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    phone.send({ t: 'upload.start', seq: 13, id: 'up-1', mime: 'audio/mp4', size: bytes.length, sha256, purpose: 'voice' });
    phone.send({ t: 'upload.chunk', seq: 14, id: 'up-1', offset: 0, data: bytes.toString('base64') });
    const done = phone.waitFor((f) => f.t === 'upload.ack' && f.complete === true);
    phone.send({ t: 'upload.done', seq: 15, id: 'up-1' });
    await done;
    const ack3 = phone.waitFor((f) => f.t === 'ack' && f.ack === 16);
    phone.send({ t: 'send.media', seq: 16, sessionId: session.id, clientMessageId: 'm-2', kind: 'voice', upload: 'up-1', durationMs: 1200 });
    await ack3;

    const texts = (await server.engine.sessions.messages(session.id)).filter((m) => m.role === 'user').map((m) => m.content);
    expect(texts.filter((t) => t === 'hi from the phone')).toHaveLength(1);
    const voice = texts.find((t) => t.startsWith('[voice: companion/'));
    expect(voice).toBeDefined();
    const rel = /\[voice: (companion\/[^\]]+)\]/.exec(voice!)![1]!;
    const saved = (fs.readdirSync(path.join(tmpDir, 'server', 'characters'), { recursive: true }) as string[]).filter((f) => f.endsWith(path.basename(rel)));
    expect(saved).toHaveLength(1);
    expect(rel.endsWith('.m4a')).toBe(true);
  });

  it('returns a valid ToysStatus from toys:status RPC with and without phone clients', async () => {
    const { server } = await startTestServer();
    const pair = parseServerPairPayload(server.pair({ grantAdmin: true }).qr);
    const desktop = new TestTlsClient({
      deviceId: 'desk-toys',
      name: 'Desktop Toys',
      platform: 'linux',
      clientKind: 'desktop',
      abilities: [],
    });
    cleanups.push(() => desktop.close());
    await desktop.connect(pair.endpoints[0]!, { pairCode: pair.code, tlsFingerprint: pair.tlsFingerprint });

    const empty = await desktop.rpc<{
      enabled: boolean;
      connected: boolean;
      devices: unknown[];
      phones: unknown[];
      playing: number;
      maxStrength: number;
      maxDurationMs: number;
    }>('toys:status');
    expect(empty).toMatchObject({
      enabled: false,
      connected: false,
      devices: [],
      phones: [],
      playing: 0,
    });
    expect(typeof empty.maxStrength).toBe('number');
    expect(typeof empty.maxDurationMs).toBe('number');

    const stopEmpty = await desktop.rpc<{ stopped: number; phones: number }>('toys:stopAll');
    expect(stopEmpty).toEqual({ stopped: 0, phones: 0 });
  });
});
