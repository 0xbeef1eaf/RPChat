/**
 * Trusted capture signatures (src/capture.ts) and the upload chunker. fixtures/capture.json is
 * shared with the Dart tests: both sides must make the same message bytes and signatures.
 * RP_UPDATE_FIXTURES=1 rewrites it.
 */
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { captureMessage, roundCaptureLocation, sha256Hex, signCapture, signingKeyPairFromSeed, validateCaptureProof, verifyCapture, type CaptureFields } from '../src/capture.js';
import { UPLOAD_CHUNK_BYTES, decodeFrame, encodeFrame, uploadChunks } from '../src/codec.js';
import { toBase64Url } from '../src/base64url.js';
import { hex, pkg, readJson } from './helpers.js';

const UPDATE = process.env.RP_UPDATE_FIXTURES === '1';
const seed = new Uint8Array(createHash('sha256').update('rpchat-companion fixture: phone signing').digest());
const key = signingKeyPairFromSeed(seed);
const photo = new TextEncoder().encode('not really a jpeg, but bytes all the same');

const cases: Array<{ name: string; fields: CaptureFields }> = [
  { name: 'with location', fields: { sha256: sha256Hex(photo), takenAt: 1765044030000, deviceId: 'dev-7f3a', location: { lat: 52.52001, lon: -13.40495, accuracy: 12 } } },
  { name: 'location without accuracy', fields: { sha256: sha256Hex(photo), takenAt: 1765044030001, deviceId: 'dev-7f3a', location: { lat: -0.00001, lon: 179.99999 } } },
  { name: 'no location', fields: { sha256: sha256Hex(photo), takenAt: 1765044030000, deviceId: 'dev-7f3a' } },
];

function buildFixture() {
  return {
    description: 'Ed25519 capture proofs. message = UTF-8 of the five lines in src/capture.ts. Keys and signatures base64url without padding; seed in hex.',
    seed: hex(seed),
    publicKey: toBase64Url(key.publicKey),
    fileSha256: sha256Hex(photo),
    cases: cases.map((c) => ({ name: c.name, fields: c.fields, message: new TextDecoder().decode(captureMessage(c.fields)), proof: signCapture(c.fields, key) })),
  };
}

describe('capture proofs', () => {
  const fixture = buildFixture();
  if (UPDATE) writeFileSync(join(pkg, 'fixtures/capture.json'), JSON.stringify(fixture, null, 2) + '\n');

  it('reproduces fixtures/capture.json', () => {
    expect(readJson('fixtures/capture.json')).toEqual(fixture);
  });

  it('verifies its own proofs, and they fit the schema', () => {
    for (const c of fixture.cases) {
      expect(verifyCapture(c.proof, fixture.publicKey)).toBe(true);
      expect(validateCaptureProof(c.proof).ok).toBe(true);
    }
  });

  it('refuses a proof whose fields or key changed', () => {
    const p = fixture.cases[0]!.proof;
    expect(verifyCapture({ ...p, takenAt: p.takenAt + 1 }, fixture.publicKey)).toBe(false);
    expect(verifyCapture({ ...p, deviceId: 'dev-other' }, fixture.publicKey)).toBe(false);
    expect(verifyCapture({ ...p, sha256: '0'.repeat(64) }, fixture.publicKey)).toBe(false);
    expect(verifyCapture({ ...p, location: { lat: 52.52002, lon: -13.40495, accuracy: 12 } }, fixture.publicKey)).toBe(false);
    const { location: _l, ...noLocation } = p;
    expect(verifyCapture(noLocation, fixture.publicKey)).toBe(false);
    const other = signingKeyPairFromSeed(new Uint8Array(32).fill(7));
    expect(verifyCapture(p, other.publicKey)).toBe(false);
    expect(verifyCapture(p, 'not-a-key')).toBe(false);
  });

  it('needs coordinates rounded to 5 decimals', () => {
    expect(() => captureMessage({ ...cases[0]!.fields, location: { lat: 52.520011, lon: 1 } })).toThrow();
    expect(roundCaptureLocation({ lat: 52.5200149, lon: -13.404951, accuracy: 11.6 })).toEqual({ lat: 52.52001, lon: -13.40495, accuracy: 12 });
  });
});

describe('uploadChunks', () => {
  it('splits from an offset into frames that fit', () => {
    const data = new Uint8Array(UPLOAD_CHUNK_BYTES * 2 + 5).map((_, i) => i & 0xff);
    const all = uploadChunks('up-12345678', data);
    expect(all.map((c) => c.offset)).toEqual([0, UPLOAD_CHUNK_BYTES, UPLOAD_CHUNK_BYTES * 2]);
    for (const c of all) decodeFrame(encodeFrame({ ...c, seq: 1 }));
    const rest = uploadChunks('up-12345678', data, UPLOAD_CHUNK_BYTES);
    expect(rest).toHaveLength(2);
    expect(Buffer.concat([...all.map((c) => Buffer.from(c.data, 'base64'))]).equals(Buffer.from(data))).toBe(true);
    expect(uploadChunks('up-12345678', data, data.length)).toEqual([]);
  });
});
