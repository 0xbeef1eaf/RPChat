/**
 * Pairing: the QR payload, and the proof the phone puts in the first Noise message to show it read
 * the QR code.
 *
 *   proof = base64url(HMAC-SHA256(key = code bytes, phoneStaticPub || desktopStaticPub))
 *
 * The HMAC key is the 16 decoded bytes of the code, not its text.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fromBase64Url, toBase64Url } from './base64url.js';
import { validatePairingProof, validateQrPayload, type PairingProof, type QrPayload } from './generated/frames.js';

export class PairingError extends Error {
  override name = 'PairingError';
}

/** How long a pairing code stays valid. It is also single-use. */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/** A fresh one-time pairing code: 16 random bytes, base64url. */
export function generatePairingCode(): string {
  return toBase64Url(randomBytes(16));
}

/** The text to put in the QR code. Checks the payload first. */
export function encodeQrPayload(payload: QrPayload): string {
  const p: QrPayload = { v: 1, endpoints: payload.endpoints, code: payload.code, desktop: payload.desktop, name: payload.name };
  const r = validateQrPayload(p);
  if (!r.ok) throw new PairingError(`invalid QR payload: ${r.errors.join('; ')}`);
  return JSON.stringify(p);
}

/** Parses and checks the text of a scanned QR code. */
export function parseQrPayload(text: string): QrPayload {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new PairingError('the QR code is not JSON');
  }
  const r = validateQrPayload(json);
  if (!r.ok) throw new PairingError(`invalid QR payload: ${r.errors.join('; ')}`);
  return r.value;
}

function keyBytes(code: string | Uint8Array): Uint8Array {
  const k = typeof code === 'string' ? fromBase64Url(code) : code;
  if (k.length !== 16) throw new PairingError('a pairing code is 16 bytes');
  return k;
}
function checkKey(name: string, k: Uint8Array): void {
  if (k.length !== 32) throw new PairingError(`${name} must be a 32-byte X25519 public key`);
}

/** HMAC-SHA256(code, phoneStaticPub || desktopStaticPub). */
export function pairingMac(code: string | Uint8Array, phoneStatic: Uint8Array, desktopStatic: Uint8Array): Uint8Array {
  checkKey('phoneStatic', phoneStatic);
  checkKey('desktopStatic', desktopStatic);
  return new Uint8Array(createHmac('sha256', keyBytes(code)).update(phoneStatic).update(desktopStatic).digest());
}

/** The proof the phone sends: `{ pair: base64url(mac) }`. */
export function pairingProof(code: string | Uint8Array, phoneStatic: Uint8Array, desktopStatic: Uint8Array): PairingProof {
  return { pair: toBase64Url(pairingMac(code, phoneStatic, desktopStatic)) };
}

/** The payload of Noise message 1 when pairing (UTF-8 JSON). */
export function encodePairingPayload(proof: PairingProof): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ pair: proof.pair }));
}

/**
 * Reads the payload of Noise message 1. Empty means an ordinary connection from a paired phone
 * (null). Anything else must be a pairing proof.
 */
export function readPairingPayload(payload: Uint8Array): PairingProof | null {
  if (payload.length === 0) return null;
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload));
  } catch {
    throw new PairingError('the first message payload is not JSON');
  }
  const r = validatePairingProof(json);
  if (!r.ok) throw new PairingError(`invalid pairing proof: ${r.errors.join('; ')}`);
  return r.value;
}

/** Checks a proof in constant time. False for a wrong code or keys, never throws on bad input. */
export function verifyPairingProof(proof: PairingProof, code: string | Uint8Array, phoneStatic: Uint8Array, desktopStatic: Uint8Array): boolean {
  let got: Uint8Array;
  let want: Uint8Array;
  try {
    got = fromBase64Url(proof.pair);
    want = pairingMac(code, phoneStatic, desktopStatic);
  } catch {
    return false;
  }
  return got.length === want.length && timingSafeEqual(got, want);
}
