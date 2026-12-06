/**
 * Phone media through the gateway, against a fake phone over a real socket: uploads (resume,
 * restart, bad hash), trusted captures (signature, device, time, cancel), voice messages and photos.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  HandshakeState,
  Outbox,
  decodeFrame,
  encodeFrame,
  encodePairingPayload,
  fromBase64Url,
  generateKeyPair,
  pairingProof,
  parseQrPayload,
  sha256Hex,
  signCapture,
  signingKeyPairFromSeed,
  toBase64Url,
  uploadChunks,
} from '@rp/companion-protocol';
import type { CaptureFields, Frame, FrameOf, FrameType, KeyPair, OutgoingFrame, SigningKeyPair, Transport } from '@rp/companion-protocol';
import type { HostEvent, MessageVia, Session } from '@rp/shared';
import { CompanionGateway } from './gateway.js';
import type { GatewayDeps } from './gateway.js';
import { NOT_TRANSCRIBED } from './media.js';

const silent = { info: () => undefined, warn: () => undefined, debug: () => undefined };

interface Rig {
  gw: CompanionGateway;
  deps: GatewayDeps;
  key: KeyPair;
  dir: string;
  home: string;
  port: number;
  emitted: HostEvent[];
  sent: Array<{ sessionId: string; text: string; via: MessageVia }>;
  stt: { result: { transcript?: string; error?: string } | undefined; files: string[] };
  restart(): Promise<void>;
}

const rigs: Rig[] = [];
const phones: FakePhone[] = [];

afterEach(async () => {
  for (const p of phones.splice(0)) p.terminate();
  for (const r of rigs.splice(0)) {
    await r.gw.dispose();
    fs.rmSync(r.dir, { recursive: true, force: true });
    fs.rmSync(r.home, { recursive: true, force: true });
  }
});

async function rig(opts: { transcribe?: boolean } = {}): Promise<Rig> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-companion-media-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-companion-home-'));
  const key = generateKeyPair();
  const sessions: Session[] = [{ id: 's1', characterRef: 'p/velvet', title: 'Velvet', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:10:00.000Z', messageCount: 0 }];
  const r = { dir, home, key, emitted: [] as HostEvent[], sent: [] as Rig['sent'], stt: { result: { transcript: 'on my way home' }, files: [] as string[] } } as Rig;
  r.deps = {
    dir,
    settings: async () => ({ companion: { enabled: true, port: 0, publicUrl: '', pairingExpiryDays: 30 }, callbackBaseUrl: '' }),
    staticKey: async () => key,
    tailscaleIp: async () => null,
    desktopName: () => 'Desk',
    characters: () => [{ ref: 'p/velvet', name: 'Velvet' }],
    blob: async () => undefined,
    sessions: { list: async () => sessions, get: async (id) => sessions.find((s) => s.id === id), messages: async () => [] },
    onChat: () => () => undefined,
    send: async (sessionId, text, via) => {
      r.sent.push({ sessionId, text, via });
    },
    emit: (e) => r.emitted.push(e),
    confirmPairing: async () => true,
    safeStop: async () => undefined,
    logger: silent,
    hosts: ['127.0.0.1'],
    homeDir: (ref) => path.join(home, ref.replace('/', '_')),
    ...(opts.transcribe === false
      ? {}
      : {
          transcribe: async (file: string) => {
            r.stt.files.push(file);
            return r.stt.result ?? {};
          },
        }),
  };
  r.gw = new CompanionGateway(r.deps);
  await r.gw.refresh();
  r.port = r.gw.listeningPort!;
  r.restart = async () => {
    await r.gw.dispose();
    r.gw = new CompanionGateway(r.deps);
    await r.gw.refresh();
    r.port = r.gw.listeningPort!;
  };
  rigs.push(r);
  return r;
}

const seed = (label: string): Uint8Array => new Uint8Array(createHash('sha256').update(label).digest());

class FakePhone {
  readonly key = generateKeyPair();
  readonly signing: SigningKeyPair = signingKeyPairFromSeed(seed(`signing ${Math.random()}`));
  outbox = new Outbox();
  ws: WebSocket | undefined;
  transport: Transport | undefined;
  frames: Frame[] = [];
  closeCode: number | undefined;
  readonly deviceId = 'dev-pixel';
  /** Answers capture.take calls. */
  onCall: ((call: FrameOf<'call'>) => Promise<void> | void) | undefined;
  private waiters: Array<() => void> = [];

  constructor() {
    phones.push(this);
  }

  connect(port: number, desktop: Uint8Array, payload?: Uint8Array): Promise<'open' | number> {
    this.frames = [];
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
        if (!this.outbox.receive(frame)) return;
        if (frame.t === 'call' && this.onCall) void this.onCall(frame);
        else this.frames.push(frame);
        for (const w of this.waiters.splice(0)) w();
      });
      ws.on('close', (code) => {
        if (this.ws !== ws) return;
        this.closeCode = code;
        this.transport = undefined;
        resolve(code);
      });
      ws.on('error', () => undefined);
    });
  }

  send(body: OutgoingFrame): void {
    this.ws!.send(this.transport!.send.encrypt(encodeFrame(this.outbox.send(body))));
  }

  hello(extra: Partial<FrameOf<'hello'>> = {}): void {
    this.send({ t: 'hello', deviceId: this.deviceId, name: 'Pixel 9', platform: 'android', appVersion: '1.0.0', protocol: 1, abilities: ['notifications', 'capture'], signingKey: toBase64Url(this.signing.publicKey), ...extra });
  }

  async next<T extends FrameType>(t: T, pred: (f: FrameOf<T>) => boolean = () => true, ms = 3000): Promise<FrameOf<T>> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t && pred(f as FrameOf<T>));
      if (i >= 0) return this.frames.splice(i, 1)[0] as FrameOf<T>;
      if (Date.now() > deadline) throw new Error(`no ${t} frame (got ${this.frames.map((f) => f.t).join(', ') || 'nothing'})`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  terminate(): void {
    this.ws?.terminate();
  }

  async ready(r: Rig, extra: Partial<FrameOf<'hello'>> = {}): Promise<void> {
    const qr = parseQrPayload((await r.gw.pair()).qr);
    const desktop = fromBase64Url(qr.desktop);
    expect(await this.connect(r.port, desktop, encodePairingPayload(pairingProof(qr.code, this.key.publicKey, desktop)))).toBe('open');
    this.hello(extra);
    await this.next('welcome');
  }

  async reconnect(r: Rig): Promise<void> {
    expect(await this.connect(r.port, r.key.publicKey)).toBe('open');
    this.hello();
    await this.next('welcome');
  }

  /** Uploads a whole file: start, chunks (from where the desktop is), done. Returns the final ack. */
  async upload(id: string, data: Uint8Array, mime: string, purpose: 'capture' | 'photo' | 'voice', stopAfter?: number): Promise<FrameOf<'upload.ack'> | 'stopped'> {
    this.send({ t: 'upload.start', id, mime, size: data.length, sha256: sha256Hex(data), purpose });
    const start = await this.next('upload.ack', (a) => a.id === id);
    if (start.complete) return start;
    let sent = 0;
    for (const c of uploadChunks(id, data, start.offset)) {
      if (stopAfter !== undefined && sent >= stopAfter) return 'stopped';
      this.send(c);
      await this.next('upload.ack', (a) => a.id === id && a.offset === c.offset + Buffer.from(c.data, 'base64').length);
      sent++;
    }
    this.send({ t: 'upload.done', id });
    return this.next('upload.ack', (a) => a.id === id && a.complete);
  }

  proof(data: Uint8Array, extra: Partial<CaptureFields> = {}) {
    return signCapture({ sha256: sha256Hex(data), takenAt: Date.now(), deviceId: this.deviceId, location: { lat: 52.52001, lon: 13.40495, accuracy: 9 }, ...extra }, this.signing);
  }
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const bytes = (n: number, salt = 1): Uint8Array => new Uint8Array(n).map((_, i) => (i * 31 + salt) & 0xff);

describe('uploads', () => {
  it('resumes after a dropped connection and after a desktop restart', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const data = bytes(32768 * 5 + 100);
    expect(await phone.upload('up-resume-1', data, 'image/jpeg', 'photo', 2)).toBe('stopped');
    phone.terminate();
    await r.restart();
    await phone.reconnect(r);
    // The desktop says where to go on from: two chunks are already there.
    phone.send({ t: 'upload.start', id: 'up-resume-1', mime: 'image/jpeg', size: data.length, sha256: sha256Hex(data), purpose: 'photo' });
    expect(await phone.next('upload.ack')).toMatchObject({ offset: 65536, complete: false });
    const done = await phone.upload('up-resume-1', data, 'image/jpeg', 'photo');
    expect(done).toMatchObject({ offset: data.length, complete: true });
    // Asking again for a finished upload is answered at once.
    expect(await phone.upload('up-resume-1', data, 'image/jpeg', 'photo')).toMatchObject({ complete: true });
  });

  it('ignores a chunk at the wrong offset and says where it is', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const data = bytes(40000);
    phone.send({ t: 'upload.start', id: 'up-gap-0001', mime: 'audio/mp4', size: data.length, sha256: sha256Hex(data), purpose: 'voice' });
    await phone.next('upload.ack');
    const [, second] = uploadChunks('up-gap-0001', data);
    phone.send(second!);
    expect(await phone.next('upload.ack')).toMatchObject({ offset: 0, complete: false });
    phone.send({ t: 'upload.done', id: 'up-gap-0001' });
    expect(await phone.next('upload.ack')).toMatchObject({ offset: 0, complete: false });
  });

  it('refuses a wrong hash, an unknown id and a type the purpose does not take', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const data = bytes(1000);
    phone.send({ t: 'upload.start', id: 'up-badhash1', mime: 'image/jpeg', size: data.length, sha256: '0'.repeat(64), purpose: 'photo' });
    await phone.next('upload.ack');
    for (const c of uploadChunks('up-badhash1', data)) phone.send(c);
    await phone.next('upload.ack');
    phone.send({ t: 'upload.done', id: 'up-badhash1' });
    expect(await phone.next('upload.error')).toMatchObject({ id: 'up-badhash1', error: { code: 'INVALID_ARGUMENT', details: { reason: 'hash-mismatch' } } });
    phone.send({ t: 'upload.chunk', id: 'up-badhash1', offset: 0, data: 'AAAA' });
    expect(await phone.next('upload.error')).toMatchObject({ error: { code: 'NOT_FOUND' } });
    phone.send({ t: 'upload.start', id: 'up-badtype1', mime: 'application/pdf', size: 10, sha256: '0'.repeat(64), purpose: 'photo' });
    expect(await phone.next('upload.error')).toMatchObject({ error: { details: { reason: 'bad-type' } } });
  });
});

describe('trusted capture', () => {
  it('pins the signing key, verifies the capture and saves it under companion/', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const data = bytes(50000, 3);
    phone.onCall = async (call) => {
      expect(call).toMatchObject({ ability: 'capture', method: 'take', args: { kind: 'photo', facing: 'front', overlay: 'three fingers' }, timeoutMs: 300000 });
      await phone.upload('up-capture1', data, 'image/jpeg', 'capture');
      phone.send({ t: 'result', id: call.id, ok: true, value: { upload: 'up-capture1', proof: phone.proof(data) } });
    };
    const shot = await r.gw.capture('phone', 'p/velvet', { kind: 'photo', facing: 'front', overlay: 'three fingers' });
    expect(shot).toMatchObject({ kind: 'photo', device: 'Pixel 9', verified: true, location: { lat: 52.52001, lon: 13.40495, accuracyM: 9 }, asset: { source: 'home', kind: 'image', mime: 'image/jpeg', bytes: data.length } });
    expect(shot.asset.path).toMatch(/^companion\/.+\.jpg$/);
    const file = path.join(r.home, 'p_velvet', ...shot.asset.path.split('/'));
    expect(new Uint8Array(fs.readFileSync(file))).toEqual(data);
    // vision.meta's lookup: by hash, signature checked again.
    expect(await r.gw.captureInfo(file)).toMatchObject({ device: 'Pixel 9', verified: true, takenAt: shot.takenAt });
    fs.appendFileSync(file, 'x');
    expect(await r.gw.captureInfo(file)).toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'devices.json'), 'utf8')).devices[0].signingKey).toBe(toBase64Url(phone.signing.publicKey));
  });

  it('refuses a proof from another key, for other bytes, or from long ago', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const data = bytes(3000, 5);
    const other = signingKeyPairFromSeed(seed('someone else'));
    const proofs = [
      signCapture({ sha256: sha256Hex(data), takenAt: Date.now(), deviceId: phone.deviceId }, other),
      phone.proof(bytes(3000, 6)),
      phone.proof(data, { takenAt: Date.now() - 60 * 60_000 }),
      phone.proof(data, { deviceId: 'dev-other' }),
    ];
    for (const [i, proof] of proofs.entries()) {
      phone.onCall = async (call) => {
        await phone.upload(`up-refuse-${i}`, data, 'image/jpeg', 'capture');
        phone.send({ t: 'result', id: call.id, ok: true, value: { upload: `up-refuse-${i}`, proof } });
      };
      await expect(r.gw.capture('phone', 'p/velvet', { kind: 'photo' })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'unverified' } });
    }
    expect(fs.existsSync(path.join(r.home, 'p_velvet', 'companion'))).toBe(false);
  });

  it('keeps the first signing key when a later hello sends another', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.terminate();
    expect(await phone.connect(r.port, r.key.publicKey)).toBe('open');
    phone.hello({ signingKey: toBase64Url(signingKeyPairFromSeed(seed('swapped')).publicKey) });
    await phone.next('welcome');
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'devices.json'), 'utf8')).devices[0].signingKey).toBe(toBase64Url(phone.signing.publicKey));
  });

  it('passes a cancel on, and fails fast for an offline phone', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    phone.onCall = (call) => phone.send({ t: 'result', id: call.id, ok: false, error: { code: 'CAPABILITY_FAILED', message: 'cancelled', details: { reason: 'cancelled' } } });
    await expect(r.gw.capture('phone', 'p/velvet', { kind: 'video', seconds: 5 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'cancelled' } });
    phone.terminate();
    await until(() => r.gw.presenceDevices().every((d) => !d.online));
    await expect(r.gw.capture('phone', 'p/velvet', { kind: 'photo' })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
  });

  it('refuses a phone app that sends no signing key', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r, { signingKey: undefined });
    await expect(r.gw.capture('phone', 'p/velvet', { kind: 'photo' })).rejects.toMatchObject({ details: { reason: 'no-signing-key' } });
  });
});

describe('voice messages and photos', () => {
  it('saves a voice message, transcribes it and sends it as the user', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const clip = bytes(20000, 9);
    await phone.upload('up-voice-01', clip, 'audio/mp4', 'voice');
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-v1', kind: 'voice', upload: 'up-voice-01', durationMs: 4200 });
    await until(() => r.sent.length === 1);
    const { text, via } = r.sent[0]!;
    const rel = /^\[voice: (companion\/[^\]]+\.m4a)\]\non my way home$/.exec(text)?.[1];
    expect(rel).toBeTruthy();
    expect(via).toEqual({ kind: 'companion', channel: 'Pixel 9', ref: 'cm-v1', voice: rel });
    expect(r.stt.files).toEqual([path.join(r.home, 'p_velvet', ...rel!.split('/'))]);
    expect(r.emitted.find((e) => e.name === 'message-received')?.data).toMatchObject({ characterRef: 'p/velvet', kind: 'companion', photos: [], voice: { path: rel, mime: 'audio/mp4', bytes: clip.length, durationMs: 4200, transcript: 'on my way home' } });
    // A repeat of the same message is dropped.
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-v1', kind: 'voice', upload: 'up-voice-01' });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.sent).toHaveLength(1);
  });

  it('says "(not transcribed)" without a transcribe command', async () => {
    const r = await rig({ transcribe: false });
    const phone = new FakePhone();
    await phone.ready(r);
    await phone.upload('up-voice-02', bytes(500), 'audio/mp4', 'voice');
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-v2', kind: 'voice', upload: 'up-voice-02' });
    await until(() => r.sent.length === 1);
    expect(r.sent[0]!.text).toMatch(new RegExp(`^\\[voice: companion/.+\\.m4a\\]\\n\\${NOT_TRANSCRIBED.slice(0, -1)}\\)$`));
  });

  it('sends a verified photo like a Telegram one, and drops one with a bad proof', async () => {
    const r = await rig();
    const phone = new FakePhone();
    await phone.ready(r);
    const pic = bytes(9000, 11);
    await phone.upload('up-photo-01', pic, 'image/jpeg', 'photo');
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-p1', kind: 'photo', upload: 'up-photo-01', caption: 'Done.', capture: phone.proof(pic) });
    await until(() => r.sent.length === 1);
    const rel = /^\[photo: (companion\/[^\]]+\.jpg)\]\nDone\.$/.exec(r.sent[0]!.text)?.[1];
    expect(rel).toBeTruthy();
    expect(r.sent[0]!.via).toEqual({ kind: 'companion', channel: 'Pixel 9', ref: 'cm-p1', photos: [rel] });
    expect(r.emitted.find((e) => e.name === 'message-received')?.data).toMatchObject({ photos: [{ path: rel, mime: 'image/jpeg', bytes: pic.length, asFile: true, caption: 'Done.', capture: { device: 'Pixel 9', verified: true } }] });
    expect(await r.gw.captureInfo(path.join(r.home, 'p_velvet', ...rel!.split('/')))).toMatchObject({ verified: true });

    await phone.upload('up-photo-02', pic, 'image/jpeg', 'photo');
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-p2', kind: 'photo', upload: 'up-photo-02', capture: phone.proof(bytes(9000, 12)) });
    phone.send({ t: 'send.media', sessionId: 's1', clientMessageId: 'cm-p3', kind: 'photo', upload: 'up-photo-03' });
    await new Promise((res) => setTimeout(res, 150));
    expect(r.sent).toHaveLength(1);
  });
});
