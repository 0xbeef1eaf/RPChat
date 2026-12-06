/**
 * Trusted captures: the phone signs `{ sha256, takenAt, deviceId, location? }` of each photo or
 * clip its own camera screen took, with an Ed25519 key it keeps next to its static key. The
 * desktop checks the signature against the key the phone sent in `hello` (pinned on first sight).
 *
 * Why a separate Ed25519 key: the static key is X25519, which can only agree keys, not sign. An
 * HMAC under the Noise session would only prove something to the desktop, during that one
 * connection, and the desktop could make the same MAC itself. A signature can be checked again
 * later (`sdk.vision.meta()` does) by anyone holding the public key, and only the phone can make it.
 *
 * The signed message is UTF-8 text, five lines joined with "\n" (no trailing newline):
 *
 *     rpchat-capture/1
 *     <sha256, lowercase hex>
 *     <takenAt, ms since the epoch, decimal>
 *     <deviceId>
 *     <round(lat * 1e5)>,<round(lon * 1e5)>,<accuracy or empty>   or "-" without a location
 */
import { createHash, createPrivateKey, createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import { fromBase64Url, toBase64Url } from './base64url.js';
import { SCHEMAS, type CaptureLocation, type CaptureProof } from './generated/frames.js';
import { validate, type ValidationResult } from './validator.js';

export const CAPTURE_CONTEXT = 'rpchat-capture/1';

const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export type CaptureFields = Omit<CaptureProof, 'signature'>;

export interface SigningKeyPair {
  /** The 32-byte Ed25519 seed. */
  privateKey: Uint8Array;
  /** The 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
}

/** An Ed25519 key pair from its 32-byte seed. */
export function signingKeyPairFromSeed(seed: Uint8Array): SigningKeyPair {
  if (seed.length !== 32) throw new Error('an Ed25519 seed is 32 bytes');
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  return { privateKey: new Uint8Array(seed), publicKey: new Uint8Array(spki.subarray(SPKI_PREFIX.length)) };
}

/** Whether a number has at most 5 decimals (so `round(x * 1e5)` is exact on both sides). */
function e5(x: number): number | undefined {
  const n = Math.round(x * 1e5);
  return Math.abs(x * 1e5 - n) < 1e-6 ? n : undefined;
}

/** A location rounded the way the proof needs: 5 decimals, whole metres. */
export function roundCaptureLocation(loc: { lat: number; lon: number; accuracy?: number }): CaptureLocation {
  const r = (x: number): number => Math.round(x * 1e5) / 1e5;
  return { lat: r(loc.lat), lon: r(loc.lon), ...(loc.accuracy !== undefined ? { accuracy: Math.max(0, Math.round(loc.accuracy)) } : {}) };
}

/** The exact bytes that are signed. Throws when a coordinate has more than 5 decimals. */
export function captureMessage(f: CaptureFields): Uint8Array {
  let where = '-';
  if (f.location) {
    const lat = e5(f.location.lat);
    const lon = e5(f.location.lon);
    if (lat === undefined || lon === undefined) throw new Error('capture coordinates must have at most 5 decimals');
    where = `${lat},${lon},${f.location.accuracy ?? ''}`;
  }
  return new TextEncoder().encode([CAPTURE_CONTEXT, f.sha256, String(f.takenAt), f.deviceId, where].join('\n'));
}

export function signCapture(f: CaptureFields, key: SigningKeyPair): CaptureProof {
  const pk = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, key.privateKey]), format: 'der', type: 'pkcs8' });
  const signature = toBase64Url(new Uint8Array(edSign(null, captureMessage(f), pk)));
  return { ...f, signature };
}

/** True when the signature is the signing key's over these fields. Never throws. */
export function verifyCapture(proof: CaptureProof, signingKey: string | Uint8Array): boolean {
  try {
    const pub = typeof signingKey === 'string' ? fromBase64Url(signingKey) : signingKey;
    if (pub.length !== 32) return false;
    const sig = fromBase64Url(proof.signature);
    if (sig.length !== 64) return false;
    const { signature: _s, ...fields } = proof;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, pub]), format: 'der', type: 'spki' });
    return edVerify(null, captureMessage(fields), key, sig);
  } catch {
    return false;
  }
}

export function validateCaptureProof(value: unknown): ValidationResult<CaptureProof> {
  return validate<CaptureProof>(SCHEMAS, 'defs.json', 'CaptureProof', value);
}

/** Lowercase hex SHA-256, as `upload.start.sha256` and the proof carry it. */
export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}
