import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '../src/noise.js';
import { encodePairingPayload, encodeQrPayload, generatePairingCode, PairingError, pairingProof, parseQrPayload, readPairingPayload, verifyPairingProof } from '../src/pairing.js';
import { fromBase64Url, toBase64Url } from '../src/base64url.js';

describe('pairing', () => {
  const phone = generateKeyPair();
  const desk = generateKeyPair();

  it('round-trips the QR payload and rejects bad ones', () => {
    const p = { v: 1 as const, endpoints: ['ws://desk.ts.net:47841'], code: generatePairingCode(), desktop: toBase64Url(desk.publicKey), name: 'Desk' };
    expect(parseQrPayload(encodeQrPayload(p))).toEqual(p);
    expect(() => parseQrPayload('nope')).toThrow(PairingError);
    expect(() => parseQrPayload(JSON.stringify({ ...p, v: 2 }))).toThrow(/v/);
    expect(() => parseQrPayload(JSON.stringify({ ...p, endpoints: ['http://x'] }))).toThrow(PairingError);
    expect(() => encodeQrPayload({ ...p, desktop: 'short' })).toThrow(PairingError);
  });

  it('verifies a proof only with the right code and keys', () => {
    const code = generatePairingCode();
    expect(fromBase64Url(code)).toHaveLength(16);
    const proof = readPairingPayload(encodePairingPayload(pairingProof(code, phone.publicKey, desk.publicKey)))!;
    expect(verifyPairingProof(proof, code, phone.publicKey, desk.publicKey)).toBe(true);
    expect(verifyPairingProof(proof, generatePairingCode(), phone.publicKey, desk.publicKey)).toBe(false);
    expect(verifyPairingProof(proof, code, desk.publicKey, phone.publicKey)).toBe(false);
    expect(verifyPairingProof({ pair: 'garbage' }, code, phone.publicKey, desk.publicKey)).toBe(false);
  });

  it('reads an empty first payload as an ordinary connection', () => {
    expect(readPairingPayload(new Uint8Array(0))).toBeNull();
    expect(() => readPairingPayload(new TextEncoder().encode('{"pair":1}'))).toThrow(PairingError);
  });

  it('decodes base64url strictly', () => {
    expect(() => fromBase64Url('ab=')).toThrow();
    expect(() => fromBase64Url('a+b/')).toThrow();
  });
});
