/**
 * The shared fixtures: the TS side must reproduce the handshake transcripts and the pairing MAC
 * exactly, and accept/reject every frame example. The Dart tests read the same files.
 *
 * RP_UPDATE_FIXTURES=1 rewrites fixtures/noise/handshake.json and fixtures/pairing.json from the
 * fixed keys below.
 */
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame } from '../src/codec.js';
import { FRAME_TYPES, validateFrame } from '../src/generated/frames.js';
import { HandshakeState, PROLOGUE, PROTOCOL_NAME, keyPairFromPrivate, type KeyPair } from '../src/noise.js';
import { encodePairingPayload, encodeQrPayload, pairingMac, pairingProof, readPairingPayload, verifyPairingProof } from '../src/pairing.js';
import { fromBase64Url, toBase64Url } from '../src/base64url.js';
import { hex, listJson, pkg, readJson, unhex } from './helpers.js';

const UPDATE = process.env.RP_UPDATE_FIXTURES === '1';
const seed = (label: string): Uint8Array => new Uint8Array(createHash('sha256').update(`rpchat-companion fixture: ${label}`).digest());
const keys = (label: string): KeyPair => keyPairFromPrivate(seed(label));
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

const phoneS = keys('phone static');
const deskS = keys('desktop static');
const code = toBase64Url(seed('pairing code').subarray(0, 16));

const kp = (k: KeyPair) => ({ private: hex(k.privateKey), public: hex(k.publicKey) });

function transcript(name: string, phoneE: KeyPair, deskE: KeyPair, payload1: Uint8Array, payload2: Uint8Array, frames: Array<['phone' | 'desktop', object]>) {
  const init = HandshakeState.initiator({ s: phoneS, rs: deskS.publicKey, e: phoneE });
  const resp = HandshakeState.responder({ s: deskS, e: deskE });
  const m1 = init.writeMessage(payload1);
  resp.readMessage(m1);
  const m2 = resp.writeMessage(payload2);
  init.readMessage(m2);
  const ti = init.split();
  const tr = resp.split();
  return {
    name,
    phone: { static: kp(phoneS), ephemeral: kp(phoneE) },
    desktop: { static: kp(deskS), ephemeral: kp(deskE) },
    message1: { payload: hex(payload1), ciphertext: hex(m1) },
    message2: { payload: hex(payload2), ciphertext: hex(m2) },
    handshakeHash: hex(ti.handshakeHash),
    transport: frames.map(([from, frame]) => {
      const text = JSON.stringify(frame);
      const c = (from === 'phone' ? ti : tr).send.encrypt(enc(text));
      return { from, plaintext: text, ciphertext: hex(c) };
    }),
  };
}

function buildHandshakeFixture() {
  const proof = pairingProof(code, phoneS.publicKey, deskS.publicKey);
  return {
    description: 'Deterministic Noise_IK_25519_ChaChaPoly_SHA256 transcripts with the rpchat prologue. Keys are hex. message1 goes phone to desktop, message2 back. Transport ciphertexts are in order per direction (each side\'s nonce starts at 0); plaintext is the frame JSON as UTF-8.',
    protocol: PROTOCOL_NAME,
    prologue: hex(enc(PROLOGUE)),
    cases: [
      transcript('pairing', keys('phone ephemeral 1'), keys('desktop ephemeral 1'), encodePairingPayload(proof), new Uint8Array(0), [
        ['phone', { t: 'hello', seq: 1, deviceId: 'dev-7f3a', name: 'Pixel 9', platform: 'android', appVersion: '0.1.0', protocol: 1, abilities: ['notify'] }],
        ['desktop', { t: 'welcome', seq: 1, name: 'Desk', protocol: 1, characters: [{ ref: 'com.example.luna/luna', name: 'Luna' }], serverTime: 1765040400000 }],
      ]),
      transcript('reconnect', keys('phone ephemeral 2'), keys('desktop ephemeral 2'), new Uint8Array(0), new Uint8Array(0), [
        ['phone', { t: 'hello', seq: 7, ack: 3, deviceId: 'dev-7f3a', name: 'Pixel 9', platform: 'android', appVersion: '0.1.0', protocol: 1, abilities: ['notify'] }],
        ['phone', { t: 'event', seq: 5, ack: 3, id: 'ev-1', name: 'safe-stop', data: { source: 'app' }, at: 1765044030000 }],
        ['desktop', { t: 'welcome', seq: 4, ack: 5, name: 'Desk', protocol: 1, characters: [], serverTime: 1765044031000 }],
        ['desktop', { t: 'stream.delta', seq: 5, sessionId: 's-1', messageId: 'm-5', delta: 'Héllo 👋' }],
        ['phone', { t: 'ack', seq: 8, ack: 5 }],
      ]),
    ],
  };
}

function buildPairingFixture() {
  const mac = pairingMac(code, phoneS.publicKey, deskS.publicKey);
  const qr = { v: 1 as const, endpoints: ['ws://desk.tailnet-1234.ts.net:47841', 'wss://example.trycloudflare.com/companion'], code, desktop: toBase64Url(deskS.publicKey), name: 'Desk' };
  return {
    description: 'Pairing MAC = HMAC-SHA256(key = the 16 code bytes, phoneStaticPub || desktopStaticPub). Keys and MAC in hex and base64url.',
    code,
    codeHex: hex(fromBase64Url(code)),
    phoneStaticPublic: hex(phoneS.publicKey),
    desktopStaticPublic: hex(deskS.publicKey),
    mac: hex(mac),
    proof: { pair: toBase64Url(mac) },
    payload: new TextDecoder().decode(encodePairingPayload({ pair: toBase64Url(mac) })),
    wrongCode: toBase64Url(seed('another code').subarray(0, 16)),
    qr: { payload: qr, text: encodeQrPayload(qr) },
  };
}

describe('fixtures', () => {
  const handshake = buildHandshakeFixture();
  const pairing = buildPairingFixture();
  if (UPDATE) {
    writeFileSync(join(pkg, 'fixtures/noise/handshake.json'), JSON.stringify(handshake, null, 2) + '\n');
    writeFileSync(join(pkg, 'fixtures/pairing.json'), JSON.stringify(pairing, null, 2) + '\n');
  }

  it('reproduces the handshake transcripts', () => {
    expect(readJson('fixtures/noise/handshake.json')).toEqual(handshake);
  });

  it('replays the transcripts as the responder from the stored messages', () => {
    const f = readJson('fixtures/noise/handshake.json');
    for (const c of f.cases) {
      const resp = HandshakeState.responder({ s: keyPairFromPrivate(unhex(c.desktop.static.private)), e: keyPairFromPrivate(unhex(c.desktop.ephemeral.private)) });
      expect(hex(resp.readMessage(unhex(c.message1.ciphertext)))).toBe(c.message1.payload);
      expect(hex(resp.writeMessage(unhex(c.message2.payload)))).toBe(c.message2.ciphertext);
      const t = resp.split();
      for (const m of c.transport) {
        if (m.from === 'phone') {
          const text = new TextDecoder().decode(t.receive.decrypt(unhex(m.ciphertext)));
          expect(text).toBe(m.plaintext);
          expect(decodeFrame(text)).toEqual(JSON.parse(m.plaintext));
        } else {
          expect(hex(t.send.encrypt(enc(m.plaintext)))).toBe(m.ciphertext);
        }
      }
    }
  });

  it('reproduces the pairing MAC', () => {
    const f = readJson('fixtures/pairing.json');
    expect(f).toEqual(pairing);
    const proof = readPairingPayload(enc(f.payload))!;
    expect(verifyPairingProof(proof, f.code, unhex(f.phoneStaticPublic), unhex(f.desktopStaticPublic))).toBe(true);
    expect(verifyPairingProof(proof, f.wrongCode, unhex(f.phoneStaticPublic), unhex(f.desktopStaticPublic))).toBe(false);
  });

  const files = listJson('fixtures/frames');
  it('has a fixture file for every frame type', () => {
    expect(files.map((f) => f.replace(/\.json$/, '')).sort()).toEqual([...FRAME_TYPES].sort());
  });

  for (const file of files) {
    const f = readJson<{ type: string; valid: object[]; invalid: Array<{ why: string; frame: object }> }>(`fixtures/frames/${file}`);
    it(`${f.type}: accepts the valid examples and round-trips them`, () => {
      expect(f.valid.length).toBeGreaterThan(0);
      for (const v of f.valid) {
        const r = validateFrame(v);
        expect(r.ok ? [] : r.errors).toEqual([]);
        expect((v as { t: string }).t).toBe(f.type);
        expect(JSON.parse(new TextDecoder().decode(encodeFrame(decodeFrame(JSON.stringify(v)))))).toEqual(v);
      }
    });
    it(`${f.type}: rejects the invalid examples`, () => {
      expect(f.invalid.length).toBeGreaterThan(0);
      for (const { why, frame } of f.invalid) {
        expect(validateFrame(frame).ok, why).toBe(false);
      }
    });
  }
});
