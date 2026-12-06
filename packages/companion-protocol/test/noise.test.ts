import { describe, expect, it } from 'vitest';
import { CipherState, HandshakeState, MAX_MESSAGE, MAX_PLAINTEXT, NoiseError, PROLOGUE, dh, generateKeyPair, keyPairFromPrivate } from '../src/noise.js';
import { hex, readJson, unhex } from './helpers.js';

interface Vector {
  source: string;
  protocol_name: string;
  init_prologue: string;
  init_static: string;
  init_ephemeral: string;
  init_remote_static: string;
  resp_prologue: string;
  resp_static: string;
  resp_ephemeral: string;
  handshake_hash?: string;
  messages: Array<{ payload: string; ciphertext: string }>;
}

const { vectors } = readJson<{ vectors: Vector[] }>('test/vectors/noise-ik.json');

describe('official Noise test vectors', () => {
  it('has the vectors for this protocol', () => {
    expect(vectors.length).toBeGreaterThanOrEqual(2);
    for (const v of vectors) expect(v.protocol_name).toBe('Noise_IK_25519_ChaChaPoly_SHA256');
  });

  for (const v of vectors) {
    it(`matches ${v.source.split('/')[4]}`, () => {
      const init = HandshakeState.initiator({
        s: keyPairFromPrivate(unhex(v.init_static)),
        e: keyPairFromPrivate(unhex(v.init_ephemeral)),
        rs: unhex(v.init_remote_static),
        prologue: unhex(v.init_prologue),
      });
      const resp = HandshakeState.responder({
        s: keyPairFromPrivate(unhex(v.resp_static)),
        e: keyPairFromPrivate(unhex(v.resp_ephemeral)),
        prologue: unhex(v.resp_prologue),
      });
      const [m1, m2, ...rest] = v.messages;
      const c1 = init.writeMessage(unhex(m1!.payload));
      expect(hex(c1)).toBe(m1!.ciphertext);
      expect(hex(resp.readMessage(c1))).toBe(m1!.payload);
      expect(hex(resp.remoteStatic!)).toBe(hex(keyPairFromPrivate(unhex(v.init_static)).publicKey));
      const c2 = resp.writeMessage(unhex(m2!.payload));
      expect(hex(c2)).toBe(m2!.ciphertext);
      expect(hex(init.readMessage(c2))).toBe(m2!.payload);
      expect(init.complete && resp.complete).toBe(true);
      const ti = init.split();
      const tr = resp.split();
      if (v.handshake_hash) {
        expect(hex(ti.handshakeHash)).toBe(v.handshake_hash);
        expect(hex(tr.handshakeHash)).toBe(v.handshake_hash);
      }
      rest.forEach((m, i) => {
        const [from, to] = i % 2 === 0 ? [ti, tr] : [tr, ti];
        const c = from.send.encrypt(unhex(m.payload));
        expect(hex(c)).toBe(m.ciphertext);
        expect(hex(to.receive.decrypt(c))).toBe(m.payload);
      });
    });
  }
});

function pair() {
  const phone = generateKeyPair();
  const desk = generateKeyPair();
  const init = HandshakeState.initiator({ s: phone, rs: desk.publicKey });
  const resp = HandshakeState.responder({ s: desk });
  return { phone, desk, init, resp };
}

describe('handshake', () => {
  it('derives the same keys on both sides with random ephemerals', () => {
    const { phone, init, resp } = pair();
    resp.readMessage(init.writeMessage(new TextEncoder().encode('hi')));
    init.readMessage(resp.writeMessage());
    const a = init.split();
    const b = resp.split();
    expect(hex(a.handshakeHash)).toBe(hex(b.handshakeHash));
    expect(hex(b.remoteStatic)).toBe(hex(phone.publicKey));
    const msg = new TextEncoder().encode('{"t":"ping","seq":1,"time":1}');
    expect(b.receive.decrypt(a.send.encrypt(msg))).toEqual(msg);
    expect(a.receive.decrypt(b.send.encrypt(msg))).toEqual(msg);
    expect(a.send.nonce).toBe(1n);
  });

  it('fails when the initiator has the wrong desktop key', () => {
    const desk = generateKeyPair();
    const init = HandshakeState.initiator({ s: generateKeyPair(), rs: generateKeyPair().publicKey });
    const resp = HandshakeState.responder({ s: desk });
    expect(() => resp.readMessage(init.writeMessage())).toThrow(NoiseError);
  });

  it('fails with another prologue', () => {
    const desk = generateKeyPair();
    const init = HandshakeState.initiator({ s: generateKeyPair(), rs: desk.publicKey, prologue: new TextEncoder().encode('other/1') });
    const resp = HandshakeState.responder({ s: desk });
    expect(() => resp.readMessage(init.writeMessage())).toThrow(NoiseError);
  });

  it('uses the rpchat prologue by default', () => {
    expect(PROLOGUE).toBe('rpchat-companion/1');
  });

  it('rejects tampered handshake messages', () => {
    const { init, resp } = pair();
    const m1 = init.writeMessage();
    m1[40] = m1[40]! ^ 1;
    expect(() => resp.readMessage(m1)).toThrow(NoiseError);
  });

  it('enforces turn order and completion', () => {
    const { init, resp } = pair();
    expect(() => init.readMessage(new Uint8Array(96))).toThrow(/turn/);
    expect(() => resp.writeMessage()).toThrow(/turn/);
    expect(() => init.split()).toThrow(/not complete/);
    resp.readMessage(init.writeMessage());
    init.readMessage(resp.writeMessage());
    expect(() => init.writeMessage()).toThrow(/complete/);
  });

  it('rejects short and oversized handshake messages', () => {
    const { init, resp } = pair();
    expect(() => resp.readMessage(new Uint8Array(10))).toThrow(/too short/);
    expect(() => init.writeMessage(new Uint8Array(MAX_MESSAGE))).toThrow(/over/);
  });

  it('refuses a low-order public key', () => {
    expect(() => dh(generateKeyPair().privateKey, new Uint8Array(32))).toThrow(NoiseError);
  });
});

describe('CipherState', () => {
  it('enforces the message limit', () => {
    const c = new CipherState(new Uint8Array(32));
    expect(c.encrypt(new Uint8Array(MAX_PLAINTEXT)).length).toBe(MAX_MESSAGE);
    expect(() => c.encrypt(new Uint8Array(MAX_PLAINTEXT + 1))).toThrow(/over/);
    expect(() => c.decrypt(new Uint8Array(MAX_MESSAGE + 1))).toThrow(/over/);
  });

  it('does not advance the nonce on a failed decrypt', () => {
    const a = new CipherState(new Uint8Array(32).fill(7));
    const b = new CipherState(new Uint8Array(32).fill(7));
    const c = a.encrypt(Uint8Array.of(1, 2, 3));
    const bad = new Uint8Array(c);
    bad[0] = bad[0]! ^ 1;
    expect(() => b.decrypt(bad)).toThrow(/decryption failed/);
    expect(b.nonce).toBe(0n);
    expect(b.decrypt(c)).toEqual(Uint8Array.of(1, 2, 3));
    expect(() => b.decrypt(c)).toThrow(); // replay: nonce moved on
  });

  it('has no transport use without a key', () => {
    expect(() => new CipherState().encrypt(Uint8Array.of(1))).toThrow(/no key/);
  });
});

describe('runs inside Electron', () => {
  it("does not use node:crypto's chacha20-poly1305, which Electron's BoringSSL lacks", async () => {
    // Electron 44 answers createCipheriv('chacha20-poly1305') with "Unknown cipher", so a desktop
    // built on it could not finish a handshake although every test here passed under plain Node.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/noise.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/createCipheriv|createDecipheriv/);
    expect(src).toMatch(/@noble\/ciphers/);
  });
});
