import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  BlobAssembler,
  HandshakeState,
  Outbox,
  decodeFrame,
  encodeFrame,
  encodePairingPayload,
  fromBase64Url,
  generateKeyPair,
  pairingProof,
  parseQrPayload,
} from '@rp/companion-protocol';
import type { Frame, FrameOf, FrameType, KeyPair, OutboxState, OutgoingFrame, Transport } from '@rp/companion-protocol';
import { RpError } from '@rp/shared';
import type { ChatEvent, ChatMessage, HostEvent, MessageVia, Session } from '@rp/shared';
import { CompanionGateway, bindHosts, companionEndpoints, tunnelEndpoint } from './gateway.js';
import { LocationHandler } from '../capabilities/location.js';
import type { GatewayDeps } from './gateway.js';
import { decodeCursor } from './sync.js';

const silent = { info: () => undefined, warn: () => undefined, debug: () => undefined };
const AVATAR = new Uint8Array(70_000).map((_, i) => i % 251);

interface Rig {
  gw: CompanionGateway;
  deps: GatewayDeps;
  key: KeyPair;
  dir: string;
  port: number;
  sessions: Session[];
  messages: Map<string, ChatMessage[]>;
  emitted: HostEvent[];
  sent: Array<{ sessionId: string; text: string; via: MessageVia }>;
  stops: Array<{ at: string; source: string; device: string }>;
  confirms: Array<{ name: string }>;
  answer: { value: boolean };
  chat(event: ChatEvent): void;
  restart(): Promise<void>;
}

const rigs: Rig[] = [];
const phones: FakePhone[] = [];

afterEach(async () => {
  for (const p of phones.splice(0)) p.terminate();
  for (const r of rigs.splice(0)) {
    await r.gw.dispose();
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

function msg(id: string, sessionId: string, createdAt: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, sessionId, role: 'assistant', content: `text ${id}`, createdAt, ...extra };
}

async function rig(opts: { dir?: string; key?: KeyPair; push?: GatewayDeps['push'] } = {}): Promise<Rig> {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'rp-companion-'));
  const key = opts.key ?? generateKeyPair();
  const sessions: Session[] = [
    { id: 's1', characterRef: 'p/velvet', title: 'Velvet', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:10:00.000Z', messageCount: 3 },
    { id: 's2', characterRef: 'q/daddi', title: 'Daddi', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:20:00.000Z', messageCount: 2 },
  ];
  const messages = new Map<string, ChatMessage[]>([
    [
      's1',
      [
        msg('m1', 's1', '2026-01-01T00:01:00.000Z', { role: 'user', content: 'hi' }),
        msg('m2', 's1', '2026-01-01T00:02:00.000Z', { origin: 'llm', turnId: 't1', buttons: [{ id: 'yes', label: 'Yes please' }] }),
        msg('w1', 's1', '2026-01-01T00:03:00.000Z', { role: 'system', content: '[self-wake] secret prompt' }),
        msg('m3', 's1', '2026-01-01T00:04:00.000Z', { via: { kind: 'telegram', channel: 'velvet', photos: ['x.jpg'] } }),
      ],
    ],
    ['s2', [msg('n1', 's2', '2026-01-01T00:01:30.000Z'), msg('n2', 's2', '2026-01-01T00:05:00.000Z', { kind: 'emote' })]],
  ]);
  const listeners = new Set<(e: ChatEvent) => void>();
  const r = {
    dir,
    key,
    sessions,
    messages,
    emitted: [] as HostEvent[],
    sent: [] as Rig['sent'],
    stops: [] as Rig['stops'],
    confirms: [] as Rig['confirms'],
    answer: { value: true },
  } as Rig;
  r.deps = {
    dir,
    settings: async () => ({ companion: { enabled: true, port: 0, publicUrl: '', pairingExpiryDays: 30 }, callbackBaseUrl: '' }),
    staticKey: async () => key,
    tailscaleIp: async () => null,
    desktopName: () => 'Desk',
    characters: () => [
      { ref: 'p/velvet', name: 'Velvet', avatar: 'avatar:p/velvet' },
      { ref: 'q/daddi', name: 'Daddi' },
    ],
    blob: async (id) => (id === 'avatar:p/velvet' ? { data: AVATAR, mime: 'image/png' } : undefined),
    sessions: {
      list: async () => sessions,
      get: async (id) => sessions.find((s) => s.id === id),
      messages: async (id) => messages.get(id) ?? [],
    },
    onChat: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    send: async (sessionId, text, via) => {
      r.sent.push({ sessionId, text, via });
    },
    emit: (e) => r.emitted.push(e),
    confirmPairing: async (d) => {
      r.confirms.push({ name: d.name });
      return r.answer.value;
    },
    safeStop: async (info) => {
      r.stops.push(info);
    },
    logger: silent,
    hosts: ['127.0.0.1'],
    ...(opts.push ? { push: opts.push } : {}),
  };
  r.chat = (e) => {
    for (const l of listeners) l(e);
  };
  r.gw = new CompanionGateway(r.deps);
  await r.gw.refresh();
  r.port = r.gw.listeningPort!;
  r.restart = async () => {
    await r.gw.dispose();
    listeners.clear();
    r.gw = new CompanionGateway(r.deps);
    await r.gw.refresh();
    r.port = r.gw.listeningPort!;
  };
  rigs.push(r);
  return r;
}

/** A phone written with the protocol package, over a real WebSocket. */
class FakePhone {
  readonly key = generateKeyPair();
  outbox = new Outbox();
  ws: WebSocket | undefined;
  transport: Transport | undefined;
  frames: Frame[] = [];
  closeCode: number | undefined;
  private waiters: Array<() => void> = [];
  readonly deviceId: string;

  constructor(
    readonly name = 'Pixel 9',
    deviceId?: string,
  ) {
    this.deviceId = deviceId ?? `dev-${name.replace(/\W/g, '')}`;
    phones.push(this);
  }

  /** Opens the socket and runs the handshake. Resolves 'open', or the close code when refused. */
  connect(port: number, desktop: Uint8Array, payload?: Uint8Array): Promise<'open' | number> {
    this.frames = [];
    this.closeCode = undefined;
    this.transport = undefined;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/companion`);
    this.ws = ws;
    const hs = HandshakeState.initiator({ s: this.key, rs: desktop });
    return new Promise((resolve) => {
      ws.on('open', () => ws.send(hs.writeMessage(payload ?? new Uint8Array(0))));
      ws.on('message', (data: Buffer) => {
        if (this.ws !== ws) return;
        const bytes = new Uint8Array(data);
        if (!this.transport) {
          hs.readMessage(bytes);
          this.transport = hs.split();
          resolve('open');
          return;
        }
        const frame = decodeFrame(this.transport.receive.decrypt(bytes));
        if (this.outbox.receive(frame)) this.frames.push(frame);
        this.wake();
      });
      ws.on('close', (code) => {
        if (this.ws !== ws) return;
        this.closeCode = code;
        this.transport = undefined;
        resolve(code);
        this.wake();
      });
      ws.on('error', () => undefined);
    });
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  send(body: OutgoingFrame): Frame {
    const frame = this.outbox.send(body);
    this.sendRaw(frame);
    return frame;
  }

  sendRaw(frame: Frame): void {
    this.ws!.send(this.transport!.send.encrypt(encodeFrame(frame)));
  }

  hello(extra: Partial<FrameOf<'hello'>> = {}): void {
    this.send({ t: 'hello', deviceId: this.deviceId, name: this.name, platform: 'android', appVersion: '1.0.0', protocol: 1, abilities: ['notifications'], ...extra });
  }

  /** The next frame of this type (from the ones not taken yet). */
  async next<T extends FrameType>(t: T, pred: (f: FrameOf<T>) => boolean = () => true, ms = 3000): Promise<FrameOf<T>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t && pred(f as FrameOf<T>));
      if (i >= 0) return this.frames.splice(i, 1)[0] as FrameOf<T>;
      if (Date.now() > deadline) throw new Error(`no ${t} frame (got ${this.frames.map((f) => f.t).join(', ') || 'nothing'}, close ${this.closeCode})`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  async closed(ms = 3000): Promise<number> {
    const deadline = Date.now() + ms;
    while (this.closeCode === undefined) {
      if (Date.now() > deadline) throw new Error('still open');
      await new Promise((r) => setTimeout(r, 20));
    }
    return this.closeCode;
  }

  terminate(): void {
    this.ws?.terminate();
  }

  /** Pair through a QR code from the gateway. */
  async pair(r: Rig): Promise<'open' | number> {
    const qr = parseQrPayload((await r.gw.pair()).qr);
    const desktop = fromBase64Url(qr.desktop);
    const port = Number(new URL(qr.endpoints[0]!).port);
    return this.connect(port, desktop, encodePairingPayload(pairingProof(qr.code, this.key.publicKey, desktop)));
  }

  /** Pair and get to welcome. */
  async ready(r: Rig): Promise<FrameOf<'welcome'>> {
    expect(await this.pair(r)).toBe('open');
    this.hello();
    return this.next('welcome');
  }

  /** Reconnect as a paired phone (empty payload) and get to welcome. */
  async reconnect(r: Rig): Promise<FrameOf<'welcome'>> {
    expect(await this.connect(r.port, r.key.publicKey)).toBe('open');
    this.hello();
    return this.next('welcome');
  }
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('pairing', () => {
  it('pairs with a good proof after the user says yes, then the code is used up', async () => {
    const r = await rig();
    const phone = new FakePhone('Pixel 9');
    const qr = parseQrPayload((await r.gw.pair()).qr);
    expect(qr).toMatchObject({ v: 1, name: 'Desk', endpoints: [`ws://127.0.0.1:${r.port}`] });
    expect(fromBase64Url(qr.desktop)).toEqual(r.key.publicKey);

    const desktop = fromBase64Url(qr.desktop);
    expect(await phone.connect(r.port, desktop, encodePairingPayload(pairingProof(qr.code, phone.key.publicKey, desktop)))).toBe('open');
    phone.hello({ battery: { level: 0.5, charging: false } });
    const welcome = await phone.next('welcome');
    expect(welcome).toMatchObject({ name: 'Desk', protocol: 1, characters: [{ ref: 'p/velvet', name: 'Velvet', avatar: 'avatar:p/velvet' }, { ref: 'q/daddi', name: 'Daddi' }] });
    expect(r.confirms).toEqual([{ name: 'Pixel 9' }]);

    const status = await r.gw.status();
    expect(status.devices).toEqual([expect.objectContaining({ id: 'dev-Pixel9', name: 'Pixel 9', platform: 'android', abilities: ['notifications'], online: true, battery: { level: 0.5, charging: false } })]);
    expect(status.pairing).toBeNull();
    const file = path.join(r.dir, 'devices.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).devices[0].publicKey).toBeTypeOf('string');

    // The same code a second time: refused.
    const other = new FakePhone('Thief');
    expect(await other.connect(r.port, desktop, encodePairingPayload(pairingProof(qr.code, other.key.publicKey, desktop)))).toBe(4002);
  });

  it('refuses a bad proof (4002) and an unknown key without one (4001)', async () => {
    const r = await rig();
    const qr = parseQrPayload((await r.gw.pair()).qr);
    const desktop = fromBase64Url(qr.desktop);
    const phone = new FakePhone();
    const wrongCode = 'AAAAAAAAAAAAAAAAAAAAAA';
    expect(await phone.connect(r.port, desktop, encodePairingPayload(pairingProof(wrongCode, phone.key.publicKey, desktop)))).toBe(4002);
    expect(await new FakePhone('Stranger').connect(r.port, desktop)).toBe(4001);
    expect((await r.gw.status()).devices).toEqual([]);
    // A bad proof does not burn the code.
    expect((await r.gw.status()).pairing).not.toBeNull();
    expect(r.confirms).toEqual([]);
  });

  it('says bye rejected when the user declines, and stores nothing', async () => {
    const r = await rig();
    r.answer.value = false;
    const phone = new FakePhone();
    expect(await phone.pair(r)).toBe('open');
    phone.hello();
    expect(await phone.next('bye')).toMatchObject({ reason: 'rejected' });
    expect(await phone.closed()).toBe(1000);
    expect((await r.gw.status()).devices).toEqual([]);
  });
});

describe('known devices', () => {
  it('reconnects with a known key, and a revoked key is refused with bye revoked (4004)', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));

    await phone.reconnect(r);
    expect((await r.gw.status()).devices[0]!.online).toBe(true);

    expect(r.gw.revoke('dev-Pixel9')).toBe(true);
    expect(await phone.next('bye')).toMatchObject({ reason: 'revoked' });
    expect(await phone.closed()).toBe(4004);

    expect(await phone.connect(r.port, r.key.publicKey)).toBe('open');
    expect(await phone.next('bye')).toMatchObject({ reason: 'revoked' });
    expect(await phone.closed()).toBe(4004);
    expect((await r.gw.status()).devices).toEqual([]);
  });

  it('refuses another protocol version with 4003', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    expect(await phone.connect(r.port, r.key.publicKey)).toBe('open');
    phone.hello({ protocol: 2 });
    expect(await phone.next('bye')).toMatchObject({ reason: 'unsupported-version' });
    expect(await phone.closed()).toBe(4003);
  });

  it('forgets pairings unused for longer than the expiry', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    let now = Date.now() + 31 * 24 * 60 * 60 * 1000;
    r.deps.now = () => now;
    await r.gw.refresh();
    expect((await r.gw.status()).devices).toEqual([]);
    now += 1;
    expect(await phone.connect(r.port, r.key.publicKey)).toBe(4001);
  });
});

describe('chat sync', () => {
  it('pages every session and the visible messages, then catches up from the cursor', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);

    const all: string[] = [];
    let sessions: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      phone.send({ t: 'sync.request', requestId: `r${page}`, cursor, limit: 2 });
      const batch = await phone.next('sync.batch', (f) => f.requestId === `r${page}`);
      sessions = sessions.concat(batch.sessions.map((s) => s.id));
      all.push(...batch.messages.map((m) => m.id));
      expect(batch.messages.length).toBeLessThanOrEqual(2);
      cursor = batch.cursor;
      if (!batch.more) break;
    }
    expect(sessions).toEqual(['s1', 's2']);
    // Ordered by time; the self-wake prompt is not shown.
    expect(all).toEqual(['m1', 'n1', 'm2', 'm3', 'n2']);

    // Fields: via loses the photos, origin and turnId stay.
    phone.send({ t: 'sync.request', requestId: 'one', cursor: null, sessionId: 's1' });
    const s1 = await phone.next('sync.batch', (f) => f.requestId === 'one');
    expect(s1.messages.find((m) => m.id === 'm3')!.via).toEqual({ kind: 'telegram', channel: 'velvet' });
    expect(s1.messages.find((m) => m.id === 'm2')).toMatchObject({ origin: 'llm', turnId: 't1', role: 'assistant' });

    // Later: one new, one changed, one removed.
    r.messages.get('s2')!.push(msg('n3', 's2', new Date(Date.now() + 1000).toISOString()));
    const changed = r.messages.get('s1')![1]!;
    changed.sentVia = { kind: 'companion', channel: 'Pixel 9' };
    r.chat({ type: 'message-updated', sessionId: 's1', message: changed });
    r.messages.set('s2', r.messages.get('s2')!.filter((m) => m.id !== 'n1'));
    r.chat({ type: 'message-removed', sessionId: 's2', messageId: 'n1' });
    phone.frames = [];
    phone.send({ t: 'sync.request', requestId: 'later', cursor });
    const later = await phone.next('sync.batch', (f) => f.requestId === 'later');
    expect(later.messages.map((m) => m.id).sort()).toEqual(['m2', 'n3']);
    expect(later.removedMessageIds).toEqual(['n1']);
    expect(later.more).toBe(false);
    expect(decodeCursor(later.cursor)!.t).toBeGreaterThan(0);

    // A session deleted while the phone was away reaches it on the next catch-up.
    r.sessions.splice(r.sessions.findIndex((s) => s.id === 's2'), 1);
    r.messages.delete('s2');
    r.chat({ type: 'session-removed', sessionId: 's2' });
    phone.send({ t: 'sync.request', requestId: 'gone', cursor: later.cursor });
    const gone = await phone.next('sync.batch', (f) => f.requestId === 'gone');
    expect(gone.removedSessionIds).toEqual(['s2']);
    expect(gone.removedMessageIds).toBeUndefined();
  });

  it('cuts a message that would not fit one frame', async () => {
    const r = await rig();
    r.messages.get('s1')!.push(msg('big', 's1', '2026-01-01T00:09:00.000Z', { content: '€'.repeat(40_000) }));
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'sync.request', requestId: 'b', cursor: null, sessionId: 's1' });
    const got: Array<{ id: string; truncated?: boolean; content: string }> = [];
    for (;;) {
      const batch = await phone.next('sync.batch', (f) => f.requestId === 'b');
      got.push(...batch.messages);
      if (!batch.more) break;
      phone.send({ t: 'sync.request', requestId: 'b', cursor: batch.cursor, sessionId: 's1' });
    }
    const big = got.find((m) => m.id === 'big')!;
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBeLessThan(40_000);
  });

  it('pushes live updates and streaming text to a connected phone', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const added = msg('live1', 's1', new Date().toISOString(), { content: 'Hello there' });
    r.chat({ type: 'text-delta', sessionId: 's1', messageId: 'live1', delta: 'Hel' });
    expect(await phone.next('stream.delta')).toMatchObject({ sessionId: 's1', messageId: 'live1', delta: 'Hel' });
    r.chat({ type: 'message-added', sessionId: 's1', message: added });
    const batch = await phone.next('sync.batch', (f) => f.requestId === null);
    expect(batch.messages).toEqual([expect.objectContaining({ id: 'live1', content: 'Hello there' })]);
    expect(batch.sessions.map((s) => s.id)).toEqual(['s1']);
    r.chat({ type: 'message-removed', sessionId: 's1', messageId: 'live1' });
    expect((await phone.next('sync.batch', (f) => f.requestId === null)).removedMessageIds).toEqual(['live1']);
  });

  it('pushes typing indicators on turn-started, turn-finished and session-removed', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);

    r.chat({ type: 'turn-started', sessionId: 's1', turnId: 't1' });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's1', typing: true });

    // A second overlapping turn in the same session does not send a duplicate start, and typing stays on until both finish.
    r.chat({ type: 'turn-started', sessionId: 's1', turnId: 't2' });
    r.chat({ type: 'turn-finished', sessionId: 's1', turnId: 't1' });
    r.chat({ type: 'turn-finished', sessionId: 's1', turnId: 't2' });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's1', typing: false });
    expect(phone.frames.filter((f) => f.t === 'typing')).toEqual([]);

    // Deleting a session while a turn is running clears its typing indicator.
    r.chat({ type: 'turn-started', sessionId: 's2', turnId: 't3' });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's2', typing: true });
    r.chat({ type: 'session-removed', sessionId: 's2' });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's2', typing: false });
  });

  it('skips typing: true in the background and catches up on foreground resume or reconnect', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);

    // Background phone does not receive typing: true while a turn starts, but catches up when foregrounded.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: false });
    await until(() => r.gw.presenceDevices().some((d) => d.foreground === false));
    r.chat({ type: 'turn-started', sessionId: 's1', turnId: 't1' });
    // Send a ping to flush the wire and verify no typing frame arrived while backgrounded.
    phone.send({ t: 'ping', time: 1 });
    await phone.next('pong');
    expect(phone.frames.filter((f) => f.t === 'typing')).toEqual([]);

    phone.send({ t: 'presence', foreground: true, chatVisible: 's1', screenOn: true });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's1', typing: true });

    // Reconnecting while a turn is still running immediately announces it.
    phone.terminate();
    await phone.closed();
    await phone.reconnect(r);
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's1', typing: true });

    // Going to the background still delivers typing: false when the turn finishes.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: false });
    await until(() => r.gw.presenceDevices().some((d) => d.foreground === false));
    r.chat({ type: 'turn-finished', sessionId: 's1', turnId: 't1' });
    expect(await phone.next('typing')).toMatchObject({ sessionId: 's1', typing: false });
  });

  it('serves an avatar in chunks', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'blob.request', id: 'avatar:p/velvet' });
    const asm = new BlobAssembler();
    let out: Uint8Array | null = null;
    while (!out) out = asm.add(await phone.next('blob.chunk'));
    expect(out).toEqual(AVATAR);
    phone.send({ t: 'blob.request', id: 'avatar:nobody' });
    expect((await phone.next('blob.chunk')).error?.code).toBe('NOT_FOUND');
  });
});

describe('shared pack assets', () => {
  const fetchBlob = async (phone: FakePhone, id: string): Promise<Uint8Array | string> => {
    phone.send({ t: 'blob.request', id });
    const asm = new BlobAssembler();
    for (;;) {
      const c = await phone.next('blob.chunk', (f) => f.id === id);
      if (c.error) return c.error.code;
      const out = asm.add(c);
      if (out) return out;
    }
  };

  it('serves a shared asset only to the device it was shared with, and only while the token lives', async () => {
    const r = await rig();
    const a = new FakePhone('Pixel 9');
    await a.ready(r);
    const b = new FakePhone('Pixel 8');
    await b.ready(r);
    const image = new Uint8Array([9, 8, 7]);
    const shared = r.gw.shareBlob('Pixel 9', async () => ({ data: image, mime: 'image/png' }));
    expect(shared.blob).toMatch(/^asset:[0-9a-f-]{36}$/);
    expect(shared.device).toBe('dev-Pixel9');
    expect(await fetchBlob(b, shared.blob)).toBe('NOT_FOUND');
    expect(await fetchBlob(a, shared.blob)).toEqual(image);
    expect(await fetchBlob(a, 'asset:guessed')).toBe('NOT_FOUND');

    const short = r.gw.shareBlob('Pixel 9', async () => ({ data: image }), 1);
    await new Promise((res) => setTimeout(res, 10));
    expect(await fetchBlob(a, short.blob)).toBe('NOT_FOUND');
  });

  it('refuses to share without a paired phone', async () => {
    const r = await rig();
    expect(() => r.gw.shareBlob('phone', async () => undefined)).toThrow(expect.objectContaining({ code: 'CAPABILITY_FAILED' }));
  });
});

describe('send', () => {
  it('goes into the chat with via companion, raises message-received, and drops repeats', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const frame = phone.send({ t: 'send', sessionId: 's1', clientMessageId: 'c1', text: 'from the phone' });
    await until(() => r.sent.length === 1);
    expect(r.sent[0]).toEqual({ sessionId: 's1', text: 'from the phone', via: { kind: 'companion', channel: 'Pixel 9', ref: 'c1' } });
    expect(r.emitted.find((e) => e.name === 'message-received')).toMatchObject({ data: { characterRef: 'p/velvet', channel: 'Pixel 9', kind: 'companion', text: 'from the phone', photos: [] } });
    expect((await phone.next('ack')).ack).toBe(frame.seq);

    // The same frame again (lost ack): acked, not delivered.
    phone.sendRaw(frame);
    expect((await phone.next('ack')).ack).toBe(frame.seq);
    // The same message under a new seq (the phone lost its outbox): dropped by clientMessageId.
    phone.send({ t: 'send', sessionId: 's1', clientMessageId: 'c1', text: 'from the phone' });
    await phone.next('ack');
    expect(r.sent).toHaveLength(1);
  });
});

describe('reliable events', () => {
  it('delivers an event once across a dropped connection and a desktop restart', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    // The phone presses Stop and loses the connection before the ack.
    phone.send({ t: 'event', id: 'e1', name: 'safe-stop', data: { source: 'tile' }, at: Date.parse('2026-01-01T12:00:00Z') });
    phone.terminate();
    await until(() => r.stops.length === 1);
    expect(r.stops[0]).toEqual({ at: '2026-01-01T12:00:00.000Z', source: 'tile', device: 'Pixel 9' });
    expect(phone.outbox.pendingCount).toBe(1);

    // The desktop restarts; the phone reconnects and replays its outbox after welcome.
    await r.restart();
    await phone.reconnect(r);
    for (const f of phone.outbox.replay()) phone.sendRaw(f);
    // An event that happened while offline is delivered now.
    phone.send({ t: 'event', id: 'e2', name: 'presence', data: { foreground: true, chatVisible: 's1', screenOn: true }, at: Date.now() });
    await until(() => phone.outbox.pendingCount === 0);
    expect(r.stops).toHaveLength(1);
    expect(r.gw.presenceDevices('s1')[0]).toMatchObject({ online: true, chatVisible: true, foreground: true });

    // Same id under a new seq (lost outbox): still not delivered twice.
    phone.send({ t: 'event', id: 'e1', name: 'safe-stop', data: { source: 'tile' }, at: Date.now() });
    await until(() => phone.outbox.pendingCount === 0);
    expect(r.stops).toHaveLength(1);
  });

  it('keeps the outbox state on disk, 0600', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'event', id: 'e1', name: 'button', data: { messageId: 'm2', buttonId: 'yes' }, at: Date.now() });
    await until(() => r.emitted.some((e) => e.name === 'message-button'));
    // The label is the message's own, never the button id (the M1 gap).
    expect(r.emitted.find((e) => e.name === 'message-button')).toMatchObject({ data: { characterRef: 'p/velvet', channel: 'Pixel 9', kind: 'companion', id: 'yes', label: 'Yes please', messageId: 'm2', threadId: null } });
    const file = path.join(r.dir, 'state', 'dev-Pixel9.json');
    await until(() => fs.existsSync(file) && (JSON.parse(fs.readFileSync(file, 'utf8')).outbox as OutboxState).lastReceived > 0);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect((JSON.parse(fs.readFileSync(file, 'utf8')).outbox as OutboxState).recentEventIds).toEqual(['e1']);
  });
});

describe('threads and buttons', () => {
  it('syncs thread fields and buttons, pushes thread changes, and drops a tap on a button the message lacks', async () => {
    const r = await rig();
    const thread: Session = {
      id: 's3', characterRef: 'p/velvet', title: 'Practice', parentId: 's1', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:30:00.000Z', messageCount: 1,
      thread: { id: 'practice', title: 'Practice', icon: '🎯', note: 'secret standing note', promptLibrary: ['score'], muted: true, topics: { velvet: { chatId: '-1', topicId: 7 } } },
    };
    r.sessions.push(thread);
    r.messages.set('s3', [msg('p1', 's3', '2026-01-01T00:30:00.000Z', { content: 'Line one?', buttons: [{ id: 'ready', label: 'Ready' }] })]);
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'sync.request', requestId: 'all', cursor: null });
    const batch = await phone.next('sync.batch', (f) => f.requestId === 'all');
    const wired = batch.sessions.find((s) => s.id === 's3')!;
    expect(wired).toMatchObject({ parentId: 's1', thread: { id: 'practice', title: 'Practice', icon: '🎯', muted: true } });
    // The note, the function list and the topics stay on the desktop.
    expect(JSON.stringify(wired)).not.toMatch(/secret|score|topicId/);
    expect(batch.sessions.find((s) => s.id === 's1')!.thread).toBeUndefined();
    expect(batch.messages.find((m) => m.id === 'p1')!.buttons).toEqual([{ id: 'ready', label: 'Ready' }]);

    r.chat({ type: 'session-updated', sessionId: 's3', session: { ...thread, thread: { ...thread.thread!, archived: true } } });
    expect((await phone.next('sync.batch', (f) => f.requestId === null && f.sessions.some((s) => s.id === 's3'))).sessions[0]!.thread).toMatchObject({ archived: true });
    r.chat({ type: 'session-removed', sessionId: 's3' });
    expect(await phone.next('sync.batch', (f) => f.requestId === null && (f.removedSessionIds ?? []).length > 0)).toMatchObject({ removedSessionIds: ['s3'] });

    phone.send({ t: 'event', id: 'e1', name: 'button', data: { messageId: 'p1', buttonId: 'nope' }, at: Date.now() });
    phone.send({ t: 'event', id: 'e2', name: 'button', data: { messageId: 'p1', buttonId: 'ready' }, at: Date.now() });
    await until(() => r.emitted.some((e) => e.name === 'message-button'));
    expect(r.emitted.filter((e) => e.name === 'message-button').map((e) => e.data)).toEqual([
      { characterRef: 'p/velvet', channel: 'Pixel 9', kind: 'companion', id: 'ready', label: 'Ready', messageId: 'p1', threadId: 'practice' },
    ]);
  });
});

describe('calls', () => {
  it('tells onConnectionChange listeners when a phone comes online and drops off', async () => {
    const r = await rig();
    const seen: Array<[string, boolean]> = [];
    const off = r.gw.onConnectionChange((d, online) => seen.push([d.name, online]));
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    await until(() => seen.length === 2);
    expect(seen).toEqual([['Pixel 9', true], ['Pixel 9', false]]);
    off();
  });

  it('fails fast for an offline phone, with lastSeen', async () => {
    const r = await rig();
    await expect(r.gw.notify('phone', { characterRef: 'p/velvet', title: 'Hi', body: 'x' })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device' } });
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    const err = (await r.gw.notify('phone', { characterRef: 'p/velvet', title: 'Hi', body: 'x' }).catch((e: unknown) => e)) as RpError;
    expect(err).toBeInstanceOf(RpError);
    expect(err.code).toBe('CAPABILITY_FAILED');
    expect(err.details).toMatchObject({ reason: 'device-offline' });
    expect(typeof (err.details as { lastSeen: unknown }).lastSeen).toBe('string');
  });

  it('shows a notification with notifications.show and turns a tap into notify-action by phone', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const shown = r.gw.notify('phone', { characterRef: 'p/velvet', title: 'Velvet', body: 'Done?', actions: [{ id: 'yes', label: 'Yes' }] });
    const call = await phone.next('call');
    expect(call).toMatchObject({ ability: 'notifications', method: 'show', args: { title: 'Velvet', body: 'Done?', characterRef: 'p/velvet', actions: [{ id: 'yes', label: 'Yes' }] } });
    const notificationId = call.args.id as string;
    phone.send({ t: 'result', id: call.id, ok: true, value: { shown: true } });
    expect(await shown).toEqual({ notificationId, device: 'Pixel 9', actions: true });

    phone.send({ t: 'event', id: 'tap1', name: 'notify-action', data: { notificationId, actionId: 'yes' }, at: Date.now() });
    await until(() => r.emitted.some((e) => e.name === 'notify-action'));
    expect(r.emitted.find((e) => e.name === 'notify-action')!.data).toEqual({ characterRef: 'p/velvet', id: 'yes', label: 'Yes', notificationId, by: 'phone', device: 'Pixel 9' });
  });

  it('turns a tap under a messaging notification into message-button, kind companion', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const shown = r.gw.notify('phone', { characterRef: 'p/velvet', title: 'Velvet', body: 'Still in?', actions: [{ id: 'in', label: 'Still in' }], message: { threadId: 't1' } });
    const call = await phone.next('call');
    const notificationId = call.args.id as string;
    phone.send({ t: 'result', id: call.id, ok: true, value: { shown: true } });
    await shown;
    phone.send({ t: 'event', id: 'tap2', name: 'notify-action', data: { notificationId, actionId: 'in' }, at: Date.now() });
    await until(() => r.emitted.some((e) => e.name === 'message-button'));
    expect(r.emitted.find((e) => e.name === 'message-button')!.data).toEqual({ characterRef: 'p/velvet', channel: 'Pixel 9', kind: 'companion', id: 'in', label: 'Still in', messageId: notificationId, threadId: 't1' });
    expect(r.emitted.some((e) => e.name === 'notify-action')).toBe(false);
  });

  it('passes on the phone\'s error and refuses an ability that is switched off', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const p = r.gw.call('phone', 'notifications', 'show', { id: 'x', title: 't', body: '', characterRef: 'p/velvet' });
    const call = await phone.next('call');
    phone.send({ t: 'result', id: call.id, ok: false, error: { code: 'CAPABILITY_FAILED', message: 'driving', details: { reason: 'driving' } } });
    await expect(p).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'driving' } });
    await expect(r.gw.call('phone', 'camera', 'capture', {})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('location', () => {
  const ctx = { packId: 'p', characterId: 'velvet', sessionId: 's1', callId: 'c1' } as never;

  it('runs sdk.location through the location ability, with fence ids scoped to the character', async () => {
    const r = await rig();
    const phone = new FakePhone();
    expect(await phone.pair(r)).toBe('open');
    phone.hello({ abilities: ['notifications', 'location'] });
    await phone.next('welcome');
    const loc = new LocationHandler({ call: (d, a, m, args, t) => r.gw.call(d, a, m, args, t) });

    const here = loc.invoke('current', [{ device: 'phone' }], ctx);
    const c1 = await phone.next('call');
    expect(c1).toMatchObject({ ability: 'location', method: 'current', args: { round: 3 } });
    phone.send({ t: 'result', id: c1.id, ok: true, value: { lat: 52.5201, lon: 13.4049, accuracyM: 12, at: Date.parse('2026-12-06T10:00:00Z') } });
    expect(await here).toEqual({ lat: 52.52, lon: 13.405, accuracyM: 56, at: '2026-12-06T10:00:00.000Z' });

    const added = loc.invoke('geofence.add', [{ id: 'tether', center: 'here', radiusM: 300, on: ['exit'] }], ctx);
    const c2 = await phone.next('call');
    expect(c2).toMatchObject({ method: 'geofenceAdd', args: { id: 'p/velvet:tether', characterRef: 'p/velvet', center: 'here', radiusM: 300, on: ['exit'] } });
    phone.send({ t: 'result', id: c2.id, ok: true, value: { fence: { ...c2.args, dwellMs: null, expiresAt: null, addedAt: 0 }, evicted: ['q/daddi:old', 'p/velvet:older'] } });
    expect(await added).toMatchObject({ fence: { id: 'tether', center: 'here', radiusM: 300 }, evicted: ['older'] });

    // A crossing comes back as a reliable event and reaches only that character.
    phone.send({ t: 'event', id: 'g1', name: 'geofence', data: { id: 'p/velvet:tether', transition: 'exit', at: Date.parse('2026-12-06T11:00:00Z') }, at: Date.parse('2026-12-06T11:00:00Z') });
    // One for a character that is gone is dropped.
    phone.send({ t: 'event', id: 'g2', name: 'geofence', data: { id: 'x/gone:tether', transition: 'enter', at: 1 }, at: 1 });
    await until(() => phone.outbox.pendingCount === 0);
    const crossings = r.emitted.filter((e) => e.name === 'geofence');
    expect(crossings).toEqual([
      { name: 'geofence', data: { characterRef: 'p/velvet', id: 'tether', transition: 'exit', at: '2026-12-06T11:00:00.000Z', device: 'Pixel 9' }, at: '2026-12-06T11:00:00.000Z' },
    ]);
  });

  it('fails fast offline, and with PERMISSION_DENIED when the phone does not offer location', async () => {
    const r = await rig();
    const loc = new LocationHandler({ call: (d, a, m, args, t) => r.gw.call(d, a, m, args, t) });
    const phone = new FakePhone();
    await phone.ready(r); // offers notifications only
    await expect(loc.invoke('distanceFrom', ['home'], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    await expect(loc.invoke('current', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
  });
});

describe('push', () => {
  function fakePush() {
    const woken: Array<{ id: string; token: string; reason: string }> = [];
    return { woken, push: { wake: async (d: { id: string; push: { token: string } }, reason: string) => (woken.push({ id: d.id, token: d.push.token, reason }), { sent: true as const, kind: 'apns' as const }), reset: () => undefined } };
  }
  const ios = { platform: 'ios' as const, push: { kind: 'apns' as const, token: 'a1b2c3', sandbox: true } };

  it('records the token from hello, and forgets it when a later hello has none', async () => {
    const r = await rig();
    const phone = new FakePhone('iPhone');
    expect(await phone.pair(r)).toBe('open');
    phone.hello(ios);
    await phone.next('welcome');
    expect((await r.gw.status()).devices[0]).toMatchObject({ platform: 'ios', push: 'apns' });
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'devices.json'), 'utf8')).devices[0].push).toEqual(ios.push);
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    await phone.reconnect(r);
    expect((await r.gw.status()).devices[0]!.push).toBeUndefined();
  });

  it('wakes only offline phones with a token, once per assistant message', async () => {
    const { woken, push } = fakePush();
    const r = await rig({ push });
    const iphone = new FakePhone('iPhone');
    expect(await iphone.pair(r)).toBe('open');
    iphone.hello(ios);
    await iphone.next('welcome');
    const pixel = new FakePhone('Pixel 9');
    await pixel.ready(r); // no token

    // Both connected: no push.
    r.chat({ type: 'message-added', sessionId: 's1', message: msg('a1', 's1', '2026-01-01T01:00:00.000Z') });
    await new Promise((res) => setTimeout(res, 30));
    expect(woken).toEqual([]);

    iphone.terminate();
    pixel.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    // A user message, a still-empty assistant message, a system message: no push.
    r.chat({ type: 'message-added', sessionId: 's1', message: msg('u1', 's1', '2026-01-01T01:01:00.000Z', { role: 'user', content: 'hi' }) });
    r.chat({ type: 'message-added', sessionId: 's1', message: msg('a2', 's1', '2026-01-01T01:02:00.000Z', { content: '' }) });
    await new Promise((res) => setTimeout(res, 30));
    expect(woken).toEqual([]);
    // The stream ends with text: one push, to the phone with a token only.
    r.chat({ type: 'message-updated', sessionId: 's1', message: msg('a2', 's1', '2026-01-01T01:02:00.000Z', { content: 'Hello' }) });
    r.chat({ type: 'message-updated', sessionId: 's1', message: msg('a2', 's1', '2026-01-01T01:02:00.000Z', { content: 'Hello, edited' }) });
    await until(() => woken.length > 0);
    await new Promise((res) => setTimeout(res, 30));
    expect(woken).toEqual([{ id: 'dev-iPhone', token: 'a1b2c3', reason: 'message' }]);
  });

  it('wakes an offline phone when a notification for it fails, and still fails the call', async () => {
    const { woken, push } = fakePush();
    const r = await rig({ push });
    const phone = new FakePhone('iPhone');
    expect(await phone.pair(r)).toBe('open');
    phone.hello(ios);
    await phone.next('welcome');
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    await expect(r.gw.notify('phone', { characterRef: 'p/velvet', title: 'Velvet', body: 'hi' })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
    await until(() => woken.length > 0);
    expect(woken).toEqual([{ id: 'dev-iPhone', token: 'a1b2c3', reason: 'notification' }]);
  });

  it('forgets a dead token', async () => {
    const r = await rig();
    const phone = new FakePhone('iPhone');
    expect(await phone.pair(r)).toBe('open');
    phone.hello(ios);
    await phone.next('welcome');
    r.gw.forgetPushToken('dev-iPhone');
    expect((await r.gw.status()).devices[0]!.push).toBeUndefined();
  });
});

describe('presence and routing', () => {
  it('reports presence.devices and which phone replies can reach', async () => {
    const r = await rig();
    expect(r.gw.presenceDevices()).toEqual([]);
    expect(r.gw.reachableDevice()).toBeUndefined();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'presence', foreground: true, chatVisible: 's1', screenOn: true, battery: { level: 0.8, charging: true } });
    await until(() => r.gw.chatVisible('s1'));
    expect(r.gw.chatVisible('s2')).toBe(false);
    expect(r.gw.presenceDevices('s2')).toEqual([
      { id: 'dev-Pixel9', kind: 'phone', name: 'Pixel 9', online: true, lastSeen: expect.any(String), chatVisible: false, foreground: true, screenOn: true, driving: null, onCall: null, headphones: null, nowPlaying: null, battery: { level: 0.8, charging: true } },
    ]);
    expect(r.gw.reachableDevice()?.name).toBe('Pixel 9');

    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    expect(r.gw.presenceDevices('s1')[0]).toMatchObject({ online: false, chatVisible: null, foreground: null, screenOn: null, driving: null, onCall: null, headphones: null, nowPlaying: null });
    // Just dropped off: still the place to send replies (it syncs when back).
    expect(r.gw.reachableDevice()?.name).toBe('Pixel 9');
    const later = Date.now() + 3 * 60_000;
    r.deps.now = () => later;
    expect(r.gw.reachableDevice()).toBeUndefined();
  });
});

describe('phone sensors', () => {
  const driving = (r: Rig) => r.emitted.filter((e) => e.name === 'phone-driving-started' || e.name === 'phone-driving-ended');

  it('lists driving, call, headphones and screen in presence.devices, and raises the driving events', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: false, driving: true, drivingSource: 'activity', onCall: false, headphones: true });
    await until(() => r.gw.presenceDevices()[0]?.driving === true);
    expect(r.gw.presenceDevices()[0]).toMatchObject({ screenOn: false, driving: true, onCall: false, headphones: true });
    expect(driving(r)).toEqual([{ name: 'phone-driving-started', data: { device: 'Pixel 9', source: 'activity' }, at: expect.any(String) }]);

    // The same state again raises nothing; a battery-only change keeps the sensors.
    phone.send({ t: 'presence', foreground: true, chatVisible: null, screenOn: true, driving: true, drivingSource: 'activity', onCall: true, headphones: true });
    await until(() => r.gw.presenceDevices()[0]?.onCall === true);
    expect(driving(r)).toHaveLength(1);

    phone.send({ t: 'presence', foreground: true, chatVisible: null, screenOn: true, driving: false, drivingSource: 'activity' });
    await until(() => r.gw.presenceDevices()[0]?.driving === false);
    expect(driving(r)[1]).toMatchObject({ name: 'phone-driving-ended', data: { device: 'Pixel 9', source: 'activity' } });
    // A phone that stops saying (switched off, or an older app): unknown again.
    expect(r.gw.presenceDevices()[0]).toMatchObject({ onCall: null, headphones: null });
  });

  it('counts "unknown" after driving as the end, with the source it started from', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, driving: true, drivingSource: 'speed' });
    await until(() => driving(r).length === 1);
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true });
    await until(() => driving(r).length === 2);
    expect(driving(r).map((e) => [e.name, (e.data as { source: string }).source])).toEqual([['phone-driving-started', 'speed'], ['phone-driving-ended', 'speed']]);
    expect(r.gw.presenceDevices()[0]?.driving).toBeNull();
  });

  it('a late presence event carries the sensors too, and an older one never wins', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.send({ t: 'event', id: 'e1', name: 'presence', data: { foreground: false, chatVisible: null, screenOn: true, driving: true, drivingSource: 'speed' }, at: Date.now() - 60_000 });
    await until(() => driving(r).length === 1);
    expect(driving(r)[0]).toMatchObject({ name: 'phone-driving-started', data: { source: 'speed' } });
    phone.send({ t: 'presence', foreground: true, chatVisible: null, screenOn: true, driving: false, drivingSource: 'speed' });
    await until(() => driving(r).length === 2);
    phone.send({ t: 'event', id: 'e2', name: 'presence', data: { foreground: false, chatVisible: null, screenOn: true, driving: true, drivingSource: 'speed' }, at: Date.now() - 30_000 });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.gw.presenceDevices()[0]?.driving).toBe(false);
    expect(driving(r)).toHaveLength(2);
  });

  it('reports phone media playback in presence.devices and raises song-changed for new playing tracks', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const songs = () => r.emitted.filter((e) => e.name === 'song-changed');

    // A stale paused track on connect is reported in presence, without firing song-changed.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Old Track', artist: 'Someone', status: 'paused' } });
    await until(() => r.gw.presenceDevices()[0]?.nowPlaying?.title === 'Old Track');
    expect(songs()).toEqual([]);

    // Pressing play raises song-changed with the phone's name.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun', app: 'Spotify', status: 'playing', durationMs: 258000 } });
    await until(() => songs().length === 1);
    expect(r.gw.presenceDevices()[0]?.nowPlaying).toEqual({ title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun', app: 'Spotify', status: 'playing', durationMs: 258000 });
    expect(songs()[0]).toMatchObject({
      name: 'song-changed',
      data: { title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun', app: 'Spotify', status: 'playing', durationMs: 258000, device: 'Pixel 9' },
    });

    // Pausing and resuming the same track updates presence without repeating song-changed.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun', app: 'Spotify', status: 'paused', durationMs: 258000 } });
    await until(() => r.gw.presenceDevices()[0]?.nowPlaying?.status === 'paused');
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Nightcall', artist: 'Kavinsky', album: 'OutRun', app: 'Spotify', status: 'playing', durationMs: 258000 } });
    await until(() => r.gw.presenceDevices()[0]?.nowPlaying?.status === 'playing');
    expect(songs()).toHaveLength(1);

    // Next track raises song-changed again.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Pacific Coast Highway', artist: 'Kavinsky', status: 'playing' } });
    await until(() => songs().length === 2);
    expect(songs()[1]).toMatchObject({ name: 'song-changed', data: { title: 'Pacific Coast Highway', artist: 'Kavinsky', status: 'playing', device: 'Pixel 9' } });

    // Stopping clears nowPlaying; playing the same track later raises song-changed again.
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true });
    await until(() => r.gw.presenceDevices()[0]?.nowPlaying === null);
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, nowPlaying: { title: 'Pacific Coast Highway', artist: 'Kavinsky', status: 'playing' } });
    await until(() => songs().length === 3);
  });

  it('forwards phone-notification events as host events and drops stale ones', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const notifs = () => r.emitted.filter((e) => e.name === 'phone-notification');
    const removed = () => r.emitted.filter((e) => e.name === 'phone-notification-removed');

    const now = Date.now();
    phone.send({
      t: 'event',
      id: 'pn-1',
      name: 'phone-notification',
      data: { id: '0|com.whatsapp|1', packageName: 'com.whatsapp', app: 'WhatsApp', title: 'Alex', text: 'On my way!', subText: 'Personal', category: 'msg', postedAt: now - 1000 },
      at: now,
    });
    await until(() => notifs().length === 1);
    expect(notifs()[0]).toEqual({
      name: 'phone-notification',
      data: {
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'On my way!',
        subText: 'Personal',
        category: 'msg',
        postedAt: new Date(now - 1000).toISOString(),
        device: 'Pixel 9',
      },
      at: new Date(now).toISOString(),
    });

    phone.send({
      t: 'event',
      id: 'pn-rem-1',
      name: 'phone-notification-removed',
      data: { id: '0|com.whatsapp|1', packageName: 'com.whatsapp', app: 'WhatsApp', title: 'Alex', text: 'On my way!', category: 'msg', reason: 'click', postedAt: now - 1000, removedAt: now },
      at: now,
    });
    await until(() => removed().length === 1);
    expect(removed()[0]).toEqual({
      name: 'phone-notification-removed',
      data: {
        id: '0|com.whatsapp|1',
        packageName: 'com.whatsapp',
        app: 'WhatsApp',
        title: 'Alex',
        text: 'On my way!',
        category: 'msg',
        reason: 'click',
        postedAt: new Date(now - 1000).toISOString(),
        removedAt: new Date(now).toISOString(),
        device: 'Pixel 9',
      },
      at: new Date(now).toISOString(),
    });

    // Notifications older than PHONE_NOTIFICATION_MAX_AGE_MS are dropped so offline bursts do not flood characters.
    phone.send({
      t: 'event',
      id: 'pn-stale',
      name: 'phone-notification',
      data: { packageName: 'com.whatsapp', app: 'WhatsApp', title: 'Old', text: 'Yesterday', postedAt: now - 10 * 60_000 },
      at: now - 10 * 60_000,
    });
    phone.send({
      t: 'event',
      id: 'pn-rem-stale',
      name: 'phone-notification-removed',
      data: { id: '0|com.whatsapp|old', packageName: 'com.whatsapp', reason: 'dismissed', removedAt: now - 10 * 60_000 },
      at: now - 10 * 60_000,
    });
    await new Promise((res) => setTimeout(res, 100));
    expect(notifs()).toHaveLength(1);
    expect(removed()).toHaveLength(1);
  });

  it('refuses toy, vibration, overlay and audio calls without sending them while the phone is driving', async () => {
    const r = await rig();
    const phone = new FakePhone();
    expect(await phone.pair(r)).toBe('open');
    phone.hello({ abilities: ['audio', 'notifications', 'overlay', 'toys', 'vibrate'] });
    await phone.next('welcome');
    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, driving: true, drivingSource: 'activity' });
    await until(() => r.gw.presenceDevices()[0]?.driving === true);
    for (const ability of ['audio', 'overlay', 'toys', 'vibrate']) {
      await expect(r.gw.call('phone', ability, 'play', {})).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'driving', device: 'dev-Pixel9' } });
    }
    await expect(phone.next('call', () => true, 200)).rejects.toThrow(/no call frame/);

    // Turning something off is always allowed: a buzz or an overlay can be stopped while driving.
    const stopped = r.gw.call('phone', 'vibrate', 'stop', {});
    const stopCall = await phone.next('call');
    expect([stopCall.ability, stopCall.method]).toEqual(['vibrate', 'stop']);
    phone.send({ t: 'result', id: stopCall.id, ok: true, value: { stopped: true } });
    await expect(stopped).resolves.toEqual({ stopped: true });

    // Notifications still go: they are words, not touch or sound.
    const shown = r.gw.call('phone', 'notifications', 'show', { id: 'n', title: 't', body: '', characterRef: 'p/velvet' });
    const call = await phone.next('call');
    expect(call.ability).toBe('notifications');
    phone.send({ t: 'result', id: call.id, ok: true, value: { shown: true } });
    await expect(shown).resolves.toEqual({ shown: true });

    phone.send({ t: 'presence', foreground: false, chatVisible: null, screenOn: true, driving: false, drivingSource: 'activity' });
    await until(() => r.gw.presenceDevices()[0]?.driving === false);
    const buzz = r.gw.call('phone', 'vibrate', 'pattern', {});
    const sent = await phone.next('call');
    expect(sent.ability).toBe('vibrate');
    phone.send({ t: 'result', id: sent.id, ok: true, value: null });
    await expect(buzz).resolves.toBeNull();
  });
});

describe('endpoints', () => {
  it('binds to the tailnet, adds loopback for a tunnel, and turns base URLs into wss endpoints', () => {
    expect(bindHosts(null, '')).toEqual(['127.0.0.1']);
    expect(bindHosts('100.101.102.103', '')).toEqual(['100.101.102.103']);
    expect(bindHosts('100.101.102.103', 'https://x.example')).toEqual(['100.101.102.103', '127.0.0.1']);
    expect(tunnelEndpoint('https://desk.example.ts.net/')).toBe('wss://desk.example.ts.net/companion');
    expect(tunnelEndpoint('https://abc.ngrok.app/base')).toBe('wss://abc.ngrok.app/base/companion');
    expect(tunnelEndpoint('http://insecure.example')).toBeUndefined();
    expect(tunnelEndpoint('')).toBeUndefined();
  });

  it('advertises the tailnet first and the tunnel second', async () => {
    const r = await rig();
    r.deps.tailscaleIp = async () => '100.100.1.2';
    r.deps.settings = async () => ({ companion: { enabled: true, port: 0, publicUrl: '', pairingExpiryDays: 30 }, callbackBaseUrl: 'https://cb.example' });
    await r.gw.refresh();
    expect(await r.gw.endpoints()).toEqual([`ws://100.100.1.2:${r.gw.listeningPort}`, 'wss://cb.example/companion']);
  });
});

describe('connection modes', () => {
  it('orders endpoints: the connection in use first, Tailscale as the fallback', () => {
    const base = { tailscale: '100.100.1.2', port: 47841, named: 'wss://rp-abc.example.com/companion', quick: 'wss://a-b.trycloudflare.com/companion', own: 'wss://own.example/companion' };
    const ts = 'ws://100.100.1.2:47841';
    expect(companionEndpoints({ ...base, active: 'cloudflare' })).toEqual([base.named, ts, base.own]);
    expect(companionEndpoints({ ...base, active: 'tailscale' })).toEqual([ts, base.own]);
    expect(companionEndpoints({ ...base, active: 'quick-tunnel' })).toEqual([base.quick, ts, base.own]);
    expect(companionEndpoints({ ...base, active: 'own-url' })).toEqual([base.own, ts]);
    // Cloudflare chosen but not set up yet: Tailscale alone; nothing at all: loopback.
    expect(companionEndpoints({ active: 'cloudflare', tailscale: '100.100.1.2', port: 1 })).toEqual(['ws://100.100.1.2:1']);
    expect(companionEndpoints({ active: 'cloudflare', tailscale: null, port: 1 })).toEqual(['ws://127.0.0.1:1']);
  });

  it('listens on loopback too in a tunnel mode, and advertises the tunnel first', async () => {
    const r = await rig();
    const applied: Array<{ active: string | null; port: number | null }> = [];
    let stopped = 0;
    r.deps.hosts = undefined;
    r.deps.tailscaleIp = async () => '127.0.0.3';
    r.deps.tunnel = {
      resolve: async () => ({ active: 'cloudflare' }),
      apply: async (res, port) => {
        applied.push({ active: res?.active ?? null, port });
      },
      endpoints: () => ({ named: 'wss://rp-abcdefghijkl.example.com/companion' }),
      status: async () => ({ active: 'cloudflare', reason: 'cloudflared is logged in' }) as never,
      settled: async () => undefined,
      stop: () => {
        stopped += 1;
      },
    };
    const gw = new CompanionGateway(r.deps);
    try {
      await gw.refresh();
      const st = await gw.status();
      expect(st.hosts.sort()).toEqual(['127.0.0.1', '127.0.0.3']);
      expect(st.endpoints).toEqual(['wss://rp-abcdefghijkl.example.com/companion', `ws://127.0.0.3:${gw.listeningPort}`]);
      expect(st.tunnel).toMatchObject({ active: 'cloudflare' });
      expect(applied.at(-1)).toEqual({ active: 'cloudflare', port: gw.listeningPort });
    } finally {
      await gw.dispose();
    }
    expect(stopped).toBe(1);
  });

  it('falls back to loopback when the Tailscale address cannot be bound, and rebinds when it can', async () => {
    const r = await rig();
    r.deps.hosts = undefined;
    r.deps.timing = { tailscaleCheckMs: 20 };
    // 192.0.2.1 (TEST-NET-1) is on no interface here: listen fails with EADDRNOTAVAIL.
    let ip: string | null = '192.0.2.1';
    r.deps.tailscaleIp = async () => ip;
    const gw = new CompanionGateway(r.deps);
    try {
      await gw.refresh();
      let st = await gw.status();
      expect(st.running).toBe(true);
      expect(st.hosts).toEqual(['127.0.0.1']);
      expect(st.error).toMatch(/Could not listen on 192\.0\.2\.1 \(EADDRNOTAVAIL\)/);
      // The address shows up (127.0.0.4 stands in for it): the periodic check binds it.
      ip = '127.0.0.4';
      for (let i = 0; i < 100 && !(await gw.status()).hosts.includes('127.0.0.4'); i++) await new Promise((res) => setTimeout(res, 10));
      st = await gw.status();
      expect(st.hosts).toEqual(['127.0.0.4']);
      expect(st.error).toBeUndefined();
    } finally {
      await gw.dispose();
    }
  });
});

describe('wireMessage clientMessageId', () => {
  it('echoes a phone message\'s own id, never anyone else\'s', async () => {
    const { wireMessage } = await import('./sync.js');
    const base = { id: 'm1', sessionId: 's1', content: 'hi', createdAt: '2026-01-01T00:00:00.000Z' } as const;
    const phone = wireMessage({ ...base, role: 'user', via: { kind: 'companion', channel: 'Pixel 9', ref: 'c1' } } as ChatMessage);
    expect(phone.clientMessageId).toBe('c1');
    expect(phone.via).toEqual({ kind: 'companion', channel: 'Pixel 9' });
    expect(wireMessage({ ...base, role: 'user', via: { kind: 'telegram', channel: 'v', ref: 'x' } } as ChatMessage).clientMessageId).toBeUndefined();
    expect(wireMessage({ ...base, role: 'assistant', sentVia: { kind: 'companion', channel: 'Pixel 9' } } as ChatMessage).clientMessageId).toBeUndefined();
  });
});

describe('to-do sync (sdk.todo)', () => {
  /** Answers every `todo` call like the app does, keeping the lists it was sent. */
  async function answerTodo(phone: FakePhone, lists: Map<string, Array<{ id: string }>>, count: number): Promise<string[]> {
    const methods: string[] = [];
    for (let i = 0; i < count; i++) {
      const call = await phone.next('call', (c) => c.ability === 'todo');
      methods.push(call.method);
      const a = call.args as { characterRef?: string; characterRefs?: string[]; items?: Array<{ id: string }> };
      if (call.method === 'retain') for (const k of [...lists.keys()]) if (!a.characterRefs!.includes(k)) lists.delete(k);
      if (call.method === 'sync') lists.set(a.characterRef!, a.items!);
      if (call.method === 'upsert') lists.set(a.characterRef!, [...(lists.get(a.characterRef!) ?? []), ...a.items!]);
      phone.send({ t: 'result', id: call.id, ok: true, value: { ok: true } });
    }
    return methods;
  }

  it('sends the lists when a phone connects and after changes, and applies a tick from the phone', async () => {
    const { TodoStore } = await import('../capabilities/todo.js');
    const { TodoPhoneSync } = await import('./todo-sync.js');
    const r = await rig();
    const store = new TodoStore({ dir: path.join(r.dir, 'todo'), emit: (e) => r.emitted.push(e), logger: silent });
    const sync = new TodoPhoneSync({ lists: () => store.all(), list: (ref) => store.list(ref), gateway: r.gw, logger: silent });
    r.deps.onDeviceReady = (id) => void sync.deviceReady(id);
    r.deps.todoAction = async (a) => {
      await store.act(a.characterRef, a.id, a.action, { by: 'phone', device: a.device });
    };
    store.onChange((ref) => void sync.listChanged(ref));
    await store.add('p/velvet', { id: 'legs', title: 'Leg day', discreetTitle: 'Workout', steps: [{ title: 'Hip thrust', sets: 4, reps: 10, restSec: 60 }] });
    await store.add('p/velvet', { id: 'old', title: 'Old' });
    await store.complete('p/velvet', 'old');

    const phone = new FakePhone();
    expect(await phone.pair(r)).toBe('open');
    phone.hello({ abilities: ['notifications', 'todo'] });
    await phone.next('welcome');
    const lists = new Map<string, Array<{ id: string }>>([['gone/x', [{ id: 'z' }]]]);
    expect(await answerTodo(phone, lists, 2)).toEqual(['retain', 'sync']);
    // Open items only, in the wire shape; the list of a character that is gone was dropped.
    expect([...lists.keys()]).toEqual(['p/velvet']);
    expect(lists.get('p/velvet')).toEqual([
      { id: 'legs', title: 'Leg day', discreetTitle: 'Workout', proof: 'none', locked: false, snoozedTimes: 0, steps: [{ id: 's1', title: 'Hip thrust', sets: 4, reps: 10, restSec: 60 }] },
    ]);

    // A change on the desktop reaches the phone.
    await store.add('p/velvet', { id: 'water', title: 'Water' });
    await answerTodo(phone, lists, 1);
    expect(lists.get('p/velvet')!.map((i) => i.id).sort()).toEqual(['legs', 'water']);

    // A tick on the phone: todo-done by phone, then the shorter list goes back.
    phone.send({ t: 'event', id: 'ev-1', name: 'todo-action', data: { characterRef: 'p/velvet', id: 'water', action: 'done' }, at: Date.now() });
    await until(() => r.emitted.some((e) => e.name === 'todo-done'));
    expect(r.emitted.find((e) => e.name === 'todo-done')!.data).toEqual({ characterRef: 'p/velvet', id: 'water', by: 'phone', device: 'Pixel 9' });
    await answerTodo(phone, lists, 1);
    expect(lists.get('p/velvet')!.map((i) => i.id)).toEqual(['legs']);
    // A bad action is not applied (no snooze rule) and raises nothing.
    phone.send({ t: 'event', id: 'ev-2', name: 'todo-action', data: { characterRef: 'p/velvet', id: 'legs', action: 'snooze' }, at: Date.now() });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.emitted.filter((e) => e.name === 'todo-snoozed')).toEqual([]);
  });

  it('skips phones without the todo ability and offline phones', async () => {
    const { TodoPhoneSync } = await import('./todo-sync.js');
    const r = await rig();
    const calls: string[] = [];
    const sync = new TodoPhoneSync({
      lists: async () => [],
      list: async (ref) => ({ characterRef: ref, items: [] }),
      gateway: { liveDevices: (a) => r.gw.liveDevices(a), call: async (_d, _a, m) => void calls.push(m) },
      logger: silent,
    });
    const phone = new FakePhone();
    await phone.ready(r); // offers notifications only
    await sync.listChanged('p/velvet');
    await sync.deviceReady(phone.deviceId);
    expect(calls).toEqual([]);
  });
});

describe('calendar', () => {
  it('turns calendar-edit and calendar-answer from the phone into host events, and drops unknown ones', async () => {
    const r = await rig();
    r.deps.calendarAnswer = async (ref, eventId, answerId) => (ref === 'p/velvet' && eventId === 'e1' && answerId === 'done' ? { label: 'Done', title: 'Bedtime' } : undefined);
    const phone = new FakePhone();
    await phone.ready(r);
    const at = Date.now();
    phone.send({ t: 'event', id: 'c1', name: 'calendar-edit', data: { characterRef: 'q/nobody', kind: 'block', id: 'x', change: { day: 1 } }, at });
    phone.send({ t: 'event', id: 'c2', name: 'calendar-answer', data: { characterRef: 'p/velvet', eventId: 'e1', answerId: 'nope' }, at });
    phone.send({ t: 'event', id: 'c3', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'override', change: { from: '2026-12-06T18:00:00.000Z', until: '2026-12-06T23:00:00.000Z', situation: 'home-not-alone', note: 'Guests' } }, at });
    phone.send({ t: 'event', id: 'c4', name: 'calendar-answer', data: { characterRef: 'p/velvet', eventId: 'e1', answerId: 'done' }, at });
    await until(() => r.emitted.some((e) => e.name === 'calendar-answer'));
    expect(r.emitted.filter((e) => e.name.startsWith('calendar-'))).toEqual([
      {
        name: 'calendar-edit',
        data: { characterRef: 'p/velvet', kind: 'override', change: { from: '2026-12-06T18:00:00.000Z', until: '2026-12-06T23:00:00.000Z', situation: 'home-not-alone', note: 'Guests' }, by: 'phone', device: 'Pixel 9' },
        at: new Date(at).toISOString(),
      },
      { name: 'calendar-answer', data: { characterRef: 'p/velvet', eventId: 'e1', id: 'done', label: 'Done', title: 'Bedtime', by: 'phone', device: 'Pixel 9' }, at: new Date(at).toISOString() },
    ]);
  });

  it('emits calendar-deleted when the phone deletes one of a character’s own events, and skips gone/hidden/week ones', async () => {
    const r = await rig();
    const { OwnCalendarStore } = await import('../capabilities/own-calendar.js');
    const store = new OwnCalendarStore({ dir: path.join(r.dir, 'calendars') });
    const owner = { packId: 'p', characterId: 'velvet', characterName: 'Velvet' };
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const visible = await store.create(owner, { title: 'Date night', discreetTitle: 'Dinner', start });
    const secret = await store.create(owner, { title: 'Secret plan', start, hidden: true });
    r.deps.calendarEventEdit = async (edit) => {
      if (edit.change.remove && edit.id) {
        const removed = await store.deleteByUser(owner, edit.id);
        return removed ? { deleted: { id: removed.id, title: removed.title } } : undefined;
      }
      return undefined;
    };

    const phone = new FakePhone();
    await phone.ready(r);
    const at = Date.now();
    // Deleting a week override or hidden/missing event never raises calendar-deleted.
    phone.send({ t: 'event', id: 'd1', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'override', id: 'ov-1', change: { remove: true } }, at });
    phone.send({ t: 'event', id: 'd2', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'event', id: secret.id, change: { remove: true } }, at });
    phone.send({ t: 'event', id: 'd3', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'event', id: 'nope', change: { remove: true } }, at });
    // Deleting a visible event raises calendar-deleted with its real title, once.
    phone.send({ t: 'event', id: 'd4', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'event', id: visible.id, change: { remove: true } }, at });
    phone.send({ t: 'event', id: 'd5', name: 'calendar-edit', data: { characterRef: 'p/velvet', kind: 'event', id: visible.id, change: { remove: true } }, at });
    await until(() => r.emitted.filter((e) => e.name === 'calendar-edit').length >= 5);

    expect(r.emitted.filter((e) => e.name === 'calendar-deleted')).toEqual([
      {
        name: 'calendar-deleted',
        data: { characterRef: 'p/velvet', eventId: visible.id, title: 'Date night', by: 'phone', device: 'Pixel 9' },
        at: new Date(at).toISOString(),
      },
    ]);
    // Hidden event survived; visible event is gone.
    expect((await store.list(owner)).map((e) => e.id)).toEqual([secret.id]);
  });

  it('turns lock-changed, lock-request and lock-proposal into host events for the keyholder only', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const at = Date.now();
    const endsAt = Date.parse('2026-12-08T12:00:00.000Z');
    phone.send({ t: 'event', id: 'l1', name: 'lock-changed', data: { characterRef: 'q/nobody', sessionId: 's1', change: 'started' }, at });
    phone.send({ t: 'event', id: 'l2', name: 'lock-changed', data: { characterRef: 'p/velvet', sessionId: 's1', change: 'time', reason: 'task-declined', deltaMs: 3_600_000, endsAt, todoId: 't-1' }, at });
    phone.send({ t: 'event', id: 'l3', name: 'lock-request', data: { characterRef: 'p/velvet', sessionId: 's1', kind: 'hygiene', note: 'Shower' }, at });
    phone.send({ t: 'event', id: 'l4', name: 'lock-proposal', data: { characterRef: 'p/velvet', proposalId: 'lp-1', answer: 'declined' }, at });
    await until(() => r.emitted.some((e) => e.name === 'lock-proposal'));
    const iso = new Date(at).toISOString();
    expect(r.emitted.filter((e) => e.name.startsWith('lock-'))).toEqual([
      { name: 'lock-changed', data: { characterRef: 'p/velvet', sessionId: 's1', change: 'time', reason: 'task-declined', deltaMs: 3_600_000, endsAt: '2026-12-08T12:00:00.000Z', todoId: 't-1', device: 'Pixel 9' }, at: iso },
      { name: 'lock-request', data: { characterRef: 'p/velvet', sessionId: 's1', kind: 'hygiene', note: 'Shower', device: 'Pixel 9' }, at: iso },
      { name: 'lock-proposal', data: { characterRef: 'p/velvet', proposalId: 'lp-1', answer: 'declined', device: 'Pixel 9' }, at: iso },
    ]);
  });

  it('syncs a phone with the calendar ability when it connects, and pushes changes after', async () => {
    const r = await rig();
    const { CalendarSync } = await import('./calendar-sync.js');
    const { OwnCalendarStore } = await import('../capabilities/own-calendar.js');
    let sync: InstanceType<typeof CalendarSync> | undefined;
    const store = new OwnCalendarStore({ dir: path.join(r.dir, 'calendars'), onChange: (o, c) => void sync?.onChange(o, c) });
    sync = new CalendarSync({
      store,
      devices: () => r.gw.onlineWith('calendar'),
      call: (id, method, args, ms) => r.gw.call(id, 'calendar', method, args, ms),
      characterName: (ref) => r.deps.characters().find((c) => c.ref === ref)?.name,
      logger: silent,
    });
    r.deps.onDeviceReady = (id) => void sync!.syncDevice(r.gw.device(id)!);
    const owner = { packId: 'p', characterId: 'velvet', characterName: 'Velvet' };
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const { id } = await store.create(owner, { title: 'Bedtime', discreetTitle: 'Errand', start, answers: [{ id: 'done', label: 'Done' }] }, 'phone');
    await store.create(owner, { title: 'Lock ends', start, hidden: true });
    await store.setWeek(owner, { blocks: [{ day: 1, start: '09:00', end: '17:00', situation: 'work-away', label: 'Office', color: '#5B8DEF' }] });

    const phone = new FakePhone();
    expect(await phone.pair(r)).toBe('open');
    phone.hello({ abilities: ['notifications', 'calendar'] });
    await phone.next('welcome');
    const answer = (call: FrameOf<'call'>) => phone.send({ t: 'result', id: call.id, ok: true, value: {} });
    const prune = await phone.next('call');
    expect(prune).toMatchObject({ ability: 'calendar', method: 'prune', args: { keep: ['p/velvet'] } });
    answer(prune);
    const full = await phone.next('call');
    expect(full.method).toBe('sync');
    expect(full.args).toEqual({
      characterRef: 'p/velvet',
      name: 'Velvet',
      week: { blocks: [{ id: '1-09:00', day: 1, start: '09:00', end: '17:00', situation: 'work-away', label: 'Office', color: '#5b8def' }], overrides: [], situations: [{ id: 'work-away', label: 'Office', color: '#5b8def' }] },
      events: [{ id, title: 'Bedtime', discreetTitle: 'Errand', start, allDay: false, answers: [{ id: 'done', label: 'Done' }], device: true }],
    });
    answer(full);

    // An update that hides the event removes it from the phone.
    const updating = store.update(owner, id, { hidden: true });
    const removal = await phone.next('call');
    expect(removal).toMatchObject({ method: 'remove', args: { characterRef: 'p/velvet', ids: [id] } });
    answer(removal);
    await updating;
    // A new event is upserted, with device false when it targets another phone.
    const created = store.create(owner, { title: 'Workout', start }, 'Other phone');
    const upsert = await phone.next('call');
    expect(upsert).toMatchObject({ method: 'upsert', args: { characterRef: 'p/velvet', name: 'Velvet', events: [{ title: 'Workout', device: false }] } });
    answer(upsert);
    await created;
  });
});

describe('blob offers', () => {
  const fetchBlob = async (phone: FakePhone, id: string): Promise<{ data?: Uint8Array; mime?: string; error?: string }> => {
    phone.send({ t: 'blob.request', id });
    const asm = new BlobAssembler();
    let out: Uint8Array | null = null;
    let mime: string | undefined;
    while (!out) {
      const c = await phone.next('blob.chunk', (f) => f.id === id);
      if (c.error) return { error: c.error.code };
      mime ??= c.mime;
      out = asm.add(c);
    }
    return { data: out, ...(mime ? { mime } : {}) };
  };

  it('serves an offered file under its id until it expires or is withdrawn, never as a path', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const file = path.join(r.dir, 'song.mp3');
    const bytes = new Uint8Array(100_000).map((_, i) => (i * 7) % 256);
    fs.writeFileSync(file, bytes);
    const id = r.gw.offerBlob(file, 'audio/mpeg', 60_000);
    expect(id).toMatch(/^offer:[0-9a-f-]{36}$/);
    expect(await fetchBlob(phone, id)).toEqual({ data: bytes, mime: 'audio/mpeg' });
    // A path or a made-up offer id reaches nothing; an offer: id never falls back to deps.blob.
    expect((await fetchBlob(phone, 'offer:avatar:p/velvet')).error).toBe('NOT_FOUND');
    expect((await fetchBlob(phone, file.slice(1, 120))).error).toBe('NOT_FOUND');

    const withdrawn = r.gw.offerBlob(file, undefined, 60_000);
    expect(r.gw.withdrawBlob(withdrawn)).toBe(true);
    expect((await fetchBlob(phone, withdrawn)).error).toBe('NOT_FOUND');

    // Later than the TTL: gone.
    const start = Date.now();
    r.deps.now = () => start + 61_000;
    expect((await fetchBlob(phone, id)).error).toBe('NOT_FOUND');
    delete r.deps.now;
  });

  it('serves a device-bound offer only to that device, and a vanished file is NOT_FOUND', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const file = path.join(r.dir, 'tts.wav');
    fs.writeFileSync(file, 'RIFF');
    const mine = r.gw.offerBlob(file, 'audio/wav', 60_000, phone.deviceId);
    const theirs = r.gw.offerBlob(file, 'audio/wav', 60_000, 'dev-Other');
    expect((await fetchBlob(phone, mine)).data).toEqual(new Uint8Array(Buffer.from('RIFF')));
    expect((await fetchBlob(phone, theirs)).error).toBe('NOT_FOUND');
    fs.rmSync(file);
    expect((await fetchBlob(phone, mine)).error).toBe('NOT_FOUND');
  });
});

describe('phone events for other modules', () => {
  it('forwards audio events to listeners, with the device, until they unsubscribe', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const seen: Array<{ device: string; name: string; data: unknown }> = [];
    const off = r.gw.onPhoneEvent((e) => seen.push({ device: e.device.name, name: e.name, data: e.data }));
    phone.send({ t: 'event', id: 'a1', name: 'audio-track', data: { playId: 'pl', index: 1 }, at: Date.now() });
    phone.send({ t: 'event', id: 'a3', name: 'audio-ended', data: { playId: 'pl', reason: 'headphones' }, at: Date.now() });
    phone.send({ t: 'event', id: 'a4', name: 'safe-stop', data: { source: 'app' }, at: Date.now() });
    await until(() => r.stops.length === 1);
    expect(seen).toEqual([
      { device: 'Pixel 9', name: 'audio-track', data: { playId: 'pl', index: 1 } },
      { device: 'Pixel 9', name: 'audio-ended', data: { playId: 'pl', reason: 'headphones' } },
    ]);
    off();
    phone.send({ t: 'event', id: 'a5', name: 'audio-track', data: { playId: 'pl', index: 2 }, at: Date.now() });
    await until(() => phone.outbox.pendingCount === 0);
    expect(seen).toHaveLength(2);
    expect(r.gw.resolveDevice('phone')).toEqual({ id: phone.deviceId, name: 'Pixel 9' });
  });

  it('plays a file on the phone end to end: offer, fetch, check the hash, events', async () => {
    const { PhoneAudio } = await import('./phone-audio.js');
    const { createHash } = await import('node:crypto');
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    expect(await phone.connect(r.port, r.key.publicKey)).toBe('open');
    phone.hello({ abilities: ['notifications', 'audio'] });
    await phone.next('welcome');
    const file = path.join(r.dir, 'whisper.ogg');
    fs.writeFileSync(file, 'OggS-whisper');
    const audio = new PhoneAudio({ gateway: () => r.gw, logger: silent });
    const ended: string[] = [];
    const playing = audio.play('phone', [{ file }], { volume: 0.3 }, { onEnded: (why) => ended.push(why) }, 'play');
    const call = await phone.next('call');
    expect(call).toMatchObject({ ability: 'audio', method: 'play', args: { volume: 0.3, track: { size: 12, mime: 'audio/ogg' } } });
    const track = call.args.track as { blob: string; sha256: string };
    phone.send({ t: 'blob.request', id: track.blob });
    const asm = new BlobAssembler();
    let got: Uint8Array | null = null;
    while (!got) got = asm.add(await phone.next('blob.chunk'));
    expect(createHash('sha256').update(got).digest('hex')).toBe(track.sha256);
    phone.send({ t: 'result', id: call.id, ok: true, value: { playing: true, volume: 0.3, route: 'headphones' } });
    const started = await playing;
    expect(started).toMatchObject({ device: 'Pixel 9', route: 'headphones' });
    phone.send({ t: 'event', id: 'e-end', name: 'audio-ended', data: { playId: started.playId, reason: 'ended' }, at: Date.now() });
    await until(() => ended.length === 1);
    expect(ended).toEqual(['ended']);
    // Over: the offer is withdrawn.
    phone.send({ t: 'blob.request', id: track.blob });
    expect((await phone.next('blob.chunk')).error?.code).toBe('NOT_FOUND');
    audio.dispose();
  });
});

describe('HTTP callback delegation', () => {
  it('delegates /cb/* HTTP requests to onRequest while keeping the 404 banner for other paths', async () => {
    const { CallbackStore, WebCallbacks } = await import('../capabilities/web-callbacks.js');
    const events: HostEvent[] = [];
    const r = await rig();
    const callbacks = new WebCallbacks({
      store: new CallbackStore({ file: path.join(r.dir, 'callbacks.json') }),
      settings: async () => ({ callbackBaseUrl: '', callbackPort: 0 }),
      emit: (e) => events.push(e),
      confirm: async () => true,
      cloudflaredAvailable: () => true,
      sharedTunnel: {
        callbackTunnel: async () => ({ mode: 'companion', kind: 'named', url: 'https://rp-abcdefghijkl.example.com' }),
        acquireForCallbacks: async () => ({ url: 'https://rp-abcdefghijkl.example.com', kind: 'named' }),
        releaseForCallbacks: async () => undefined,
      },
    });
    const gw = new CompanionGateway({ ...r.deps, onRequest: (req, res) => callbacks.handleRequest(req, res) });
    try {
      await gw.refresh();
      const url = await callbacks.callbackUrl('p/velvet', 'hook', { rotate: false }, { packId: 'p', characterId: 'velvet', sessionId: 's', packRoot: '/x', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } });
      expect(url).toMatch(/^https:\/\/rp-abcdefghijkl\.example\.com\/cb\/[A-Za-z0-9_-]{32}$/);
      expect(callbacks.port).toBeNull();

      const cbPath = new URL(url).pathname;
      const ok = await fetch(`http://127.0.0.1:${gw.listeningPort}${cbPath}/ping?from=test`, { method: 'POST', body: 'hi' });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('ok\n');
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ name: 'web-callback', data: { characterRef: 'p/velvet', id: 'hook', method: 'POST', path: '/ping', query: { from: 'test' }, body: 'hi' } });

      const other = await fetch(`http://127.0.0.1:${gw.listeningPort}/`);
      expect(other.status).toBe(404);
      expect(await other.text()).toBe('rpchat companion: connect with the phone app\n');
    } finally {
      await gw.dispose();
      await callbacks.dispose();
    }
  });
});
