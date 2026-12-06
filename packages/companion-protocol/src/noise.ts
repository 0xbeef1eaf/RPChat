/**
 * Noise_IK_25519_ChaChaPoly_SHA256 (Noise spec revision 34) on node:crypto.
 *
 * The phone is the initiator: it knows the desktop's static key from the QR code. The desktop is
 * the responder and learns the phone's static key from the first message.
 *
 *   IK:
 *     <- s
 *     ...
 *     -> e, es, s, ss
 *     <- e, ee, se
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto';

export const PROTOCOL_NAME = 'Noise_IK_25519_ChaChaPoly_SHA256';
/** The prologue both sides mix in. A peer with another prologue fails the handshake. */
export const PROLOGUE = 'rpchat-companion/1';
/** The largest Noise message, handshake or transport, in bytes. */
export const MAX_MESSAGE = 65535;
const TAG = 16;
const DHLEN = 32;
const HASHLEN = 32;
/** The largest plaintext of one transport message. */
export const MAX_PLAINTEXT = MAX_MESSAGE - TAG;
/** 2^64 - 1 is reserved by the spec; a CipherState refuses to use it. */
const MAX_NONCE = (1n << 64n) - 1n;

export class NoiseError extends Error {
  override name = 'NoiseError';
}

export interface KeyPair {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');

function privateKeyObject(priv: Uint8Array): KeyObject {
  if (priv.length !== DHLEN) throw new NoiseError('an X25519 private key is 32 bytes');
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, priv]), format: 'der', type: 'pkcs8' });
}
function publicKeyObject(pub: Uint8Array): KeyObject {
  if (pub.length !== DHLEN) throw new NoiseError('an X25519 public key is 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, pub]), format: 'der', type: 'spki' });
}
function rawPublic(key: KeyObject): Uint8Array {
  return new Uint8Array(key.export({ format: 'der', type: 'spki' }).subarray(SPKI_X25519.length));
}

/** A fresh X25519 key pair. */
export function generateKeyPair(): KeyPair {
  const { privateKey } = generateKeyPairSync('x25519');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' });
  return keyPairFromPrivate(new Uint8Array(der.subarray(PKCS8_X25519.length)));
}

/** The key pair for a raw 32-byte X25519 private key. */
export function keyPairFromPrivate(privateKey: Uint8Array): KeyPair {
  return { privateKey: new Uint8Array(privateKey), publicKey: rawPublic(createPublicKey(privateKeyObject(privateKey))) };
}

/** X25519. Throws on an all-zero result (a low-order public key). */
export function dh(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  let out: Uint8Array;
  try {
    out = new Uint8Array(diffieHellman({ privateKey: privateKeyObject(privateKey), publicKey: publicKeyObject(publicKey) }));
  } catch (err) {
    // OpenSSL refuses some low-order points itself.
    if (err instanceof NoiseError) throw err;
    throw new NoiseError('X25519 failed (a low-order public key?)');
  }
  if (out.every((b) => b === 0)) throw new NoiseError('X25519 produced an all-zero shared secret');
  return out;
}

function sha256(...parts: Uint8Array[]): Uint8Array {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}
function hmac(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const h = createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}
/** HKDF as the Noise spec defines it (section 4.3), with two or three outputs. */
export function hkdf(chainingKey: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const temp = hmac(chainingKey, ikm);
  const o1 = hmac(temp, Uint8Array.of(1));
  const o2 = hmac(temp, o1, Uint8Array.of(2));
  if (outputs === 2) return [o1, o2];
  return [o1, o2, hmac(temp, o2, Uint8Array.of(3))];
}

function nonceBytes(n: bigint): Buffer {
  const b = Buffer.alloc(12);
  b.writeBigUInt64LE(n, 4);
  return b;
}

/** A Noise CipherState: a key and a 64-bit counter used as the nonce. */
export class CipherState {
  #k: Uint8Array | undefined;
  #n = 0n;

  constructor(key?: Uint8Array) {
    if (key) this.initializeKey(key);
  }

  initializeKey(key: Uint8Array): void {
    if (key.length !== 32) throw new NoiseError('a cipher key is 32 bytes');
    this.#k = new Uint8Array(key);
    this.#n = 0n;
  }

  hasKey(): boolean {
    return this.#k !== undefined;
  }

  /** The next nonce. */
  get nonce(): bigint {
    return this.#n;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (!this.#k) return new Uint8Array(plaintext);
    if (this.#n >= MAX_NONCE) throw new NoiseError('nonce exhausted');
    const c = createCipheriv('chacha20-poly1305', this.#k, nonceBytes(this.#n), { authTagLength: TAG });
    c.setAAD(ad, { plaintextLength: plaintext.length });
    const out = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
    this.#n += 1n;
    return new Uint8Array(out);
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (!this.#k) return new Uint8Array(ciphertext);
    if (this.#n >= MAX_NONCE) throw new NoiseError('nonce exhausted');
    if (ciphertext.length < TAG) throw new NoiseError('ciphertext shorter than the tag');
    const d = createDecipheriv('chacha20-poly1305', this.#k, nonceBytes(this.#n), { authTagLength: TAG });
    d.setAAD(ad, { plaintextLength: ciphertext.length - TAG });
    d.setAuthTag(ciphertext.subarray(ciphertext.length - TAG));
    let out: Buffer;
    try {
      out = Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - TAG)), d.final()]);
    } catch {
      throw new NoiseError('decryption failed');
    }
    // The nonce only advances on success, so a forged message does not desynchronise the channel.
    this.#n += 1n;
    return new Uint8Array(out);
  }

  /** Seals one transport message (at most MAX_PLAINTEXT bytes in). */
  encrypt(plaintext: Uint8Array): Uint8Array {
    if (!this.#k) throw new NoiseError('cipher has no key');
    if (plaintext.length > MAX_PLAINTEXT) throw new NoiseError(`plaintext over ${MAX_PLAINTEXT} bytes`);
    return this.encryptWithAd(new Uint8Array(0), plaintext);
  }

  /** Opens one transport message (at most MAX_MESSAGE bytes in). */
  decrypt(ciphertext: Uint8Array): Uint8Array {
    if (!this.#k) throw new NoiseError('cipher has no key');
    if (ciphertext.length > MAX_MESSAGE) throw new NoiseError(`message over ${MAX_MESSAGE} bytes`);
    return this.decryptWithAd(new Uint8Array(0), ciphertext);
  }
}

class SymmetricState {
  readonly cipher = new CipherState();
  ck: Uint8Array;
  h: Uint8Array;

  constructor(protocolName: string) {
    const name = new TextEncoder().encode(protocolName);
    if (name.length <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = sha256(name);
    }
    this.ck = new Uint8Array(this.h);
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf(this.ck, ikm, 2) as [Uint8Array, Uint8Array];
    this.ck = ck;
    this.cipher.initializeKey(k);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(this.h, data);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const c = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(c);
    return c;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const p = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return p;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf(this.ck, new Uint8Array(0), 2) as [Uint8Array, Uint8Array];
    return [new CipherState(k1), new CipherState(k2)];
  }
}

/** The two directions of an established channel. */
export interface Transport {
  /** Seals what this side sends. */
  send: CipherState;
  /** Opens what the peer sends. */
  receive: CipherState;
  /** The handshake hash: the same on both sides, unique to this session. */
  handshakeHash: Uint8Array;
  /** The peer's static public key. */
  remoteStatic: Uint8Array;
}

export interface InitiatorOptions {
  /** This side's static key pair (the phone's). */
  s: KeyPair;
  /** The responder's static public key (from the QR code). */
  rs: Uint8Array;
  /** A fixed ephemeral key pair. Only for test vectors; leave it out otherwise. */
  e?: KeyPair;
  /** Defaults to PROLOGUE. */
  prologue?: Uint8Array;
}

export interface ResponderOptions {
  /** This side's static key pair (the desktop's). */
  s: KeyPair;
  /** A fixed ephemeral key pair. Only for test vectors; leave it out otherwise. */
  e?: KeyPair;
  /** Defaults to PROLOGUE. */
  prologue?: Uint8Array;
}

/**
 * The IK handshake as a two-step state machine. The initiator calls writeMessage then
 * readMessage; the responder readMessage then writeMessage. After that, split() gives the
 * transport.
 */
export class HandshakeState {
  readonly role: 'initiator' | 'responder';
  #ss: SymmetricState;
  #s: KeyPair;
  #e: KeyPair | undefined;
  #fixedE: KeyPair | undefined;
  #rs: Uint8Array | undefined;
  #re: Uint8Array | undefined;
  #step = 0;
  #transport: Transport | undefined;

  private constructor(role: 'initiator' | 'responder', s: KeyPair, rs: Uint8Array | undefined, e: KeyPair | undefined, prologue: Uint8Array | undefined) {
    this.role = role;
    this.#s = s;
    this.#rs = rs;
    this.#fixedE = e;
    this.#ss = new SymmetricState(PROTOCOL_NAME);
    this.#ss.mixHash(prologue ?? new TextEncoder().encode(PROLOGUE));
    // Pre-message pattern "<- s": both sides hash the responder's static key.
    this.#ss.mixHash(role === 'initiator' ? rs! : s.publicKey);
  }

  static initiator(opts: InitiatorOptions): HandshakeState {
    if (opts.rs.length !== DHLEN) throw new NoiseError('the remote static key is 32 bytes');
    return new HandshakeState('initiator', opts.s, opts.rs, opts.e, opts.prologue);
  }

  static responder(opts: ResponderOptions): HandshakeState {
    return new HandshakeState('responder', opts.s, undefined, opts.e, opts.prologue);
  }

  /** True once both messages have gone through. */
  get complete(): boolean {
    return this.#step === 2;
  }

  /** The peer's static key: the initiator knows it from the start, the responder after message 1. */
  get remoteStatic(): Uint8Array | undefined {
    return this.#rs;
  }

  /** The running handshake hash. */
  get handshakeHash(): Uint8Array {
    return new Uint8Array(this.#ss.h);
  }

  #myTurnToWrite(): boolean {
    return this.role === 'initiator' ? this.#step === 0 : this.#step === 1;
  }

  writeMessage(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (this.complete) throw new NoiseError('handshake already complete');
    if (!this.#myTurnToWrite()) throw new NoiseError('not this side\'s turn to write');
    const ss = this.#ss;
    const parts: Uint8Array[] = [];
    this.#e = this.#fixedE ?? generateKeyPair();
    parts.push(this.#e.publicKey);
    ss.mixHash(this.#e.publicKey);
    if (this.role === 'initiator') {
      ss.mixKey(dh(this.#e.privateKey, this.#rs!)); // es
      parts.push(ss.encryptAndHash(this.#s.publicKey)); // s
      ss.mixKey(dh(this.#s.privateKey, this.#rs!)); // ss
    } else {
      ss.mixKey(dh(this.#e.privateKey, this.#re!)); // ee
      ss.mixKey(dh(this.#e.privateKey, this.#rs!)); // se
    }
    parts.push(ss.encryptAndHash(payload));
    const msg = concat(parts);
    if (msg.length > MAX_MESSAGE) throw new NoiseError(`handshake message over ${MAX_MESSAGE} bytes`);
    this.#step += 1;
    if (this.complete) this.#finish();
    return msg;
  }

  readMessage(message: Uint8Array): Uint8Array {
    if (this.complete) throw new NoiseError('handshake already complete');
    if (this.#myTurnToWrite()) throw new NoiseError('not this side\'s turn to read');
    if (message.length > MAX_MESSAGE) throw new NoiseError(`handshake message over ${MAX_MESSAGE} bytes`);
    const ss = this.#ss;
    let off = 0;
    const take = (n: number): Uint8Array => {
      if (off + n > message.length) throw new NoiseError('handshake message too short');
      const out = message.subarray(off, off + n);
      off += n;
      return out;
    };
    this.#re = new Uint8Array(take(DHLEN));
    ss.mixHash(this.#re);
    if (this.role === 'responder') {
      ss.mixKey(dh(this.#s.privateKey, this.#re)); // es
      this.#rs = ss.decryptAndHash(take(DHLEN + TAG)); // s
      ss.mixKey(dh(this.#s.privateKey, this.#rs)); // ss
    } else {
      ss.mixKey(dh(this.#e!.privateKey, this.#re)); // ee
      ss.mixKey(dh(this.#s.privateKey, this.#re)); // se
    }
    const payload = ss.decryptAndHash(message.subarray(off));
    this.#step += 1;
    if (this.complete) this.#finish();
    return payload;
  }

  #finish(): void {
    const [c1, c2] = this.#ss.split();
    const i = this.role === 'initiator';
    this.#transport = { send: i ? c1 : c2, receive: i ? c2 : c1, handshakeHash: new Uint8Array(this.#ss.h), remoteStatic: this.#rs! };
  }

  /** The transport ciphers. Only once the handshake is complete. */
  split(): Transport {
    if (!this.#transport) throw new NoiseError('handshake not complete');
    return this.#transport;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
