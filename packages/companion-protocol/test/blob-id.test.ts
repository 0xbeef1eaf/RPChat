import { describe, expect, it } from 'vitest';
import { LEGACY_BLOB_ID, blobIdFromWire, blobWireId } from '../src/index.js';

describe('blob wire ids', () => {
  it('keeps ids every app reads, and aliases the rest reversibly', () => {
    expect(blobWireId('avatar:p/luna')).toBe('avatar:p/luna');
    const raw = 'home:com.0xbeef1eaf.nyx%2Fnyx/images/2026-12-12T21-33-44-196Z-7badb90b.png';
    const wire = blobWireId(raw);
    expect(wire).toMatch(/^b64:[A-Za-z0-9_-]+$/);
    expect(LEGACY_BLOB_ID.test(wire)).toBe(true);
    expect(blobIdFromWire(wire)).toBe(raw);
    expect(blobWireId(wire)).toBe(wire);
    expect(blobIdFromWire('pack:p/a b ♡.png')).toBe('pack:p/a b ♡.png');
    expect(blobIdFromWire(blobWireId('pack:p/a b ♡.png'))).toBe('pack:p/a b ♡.png');
    expect(blobIdFromWire('b64:!!')).toBe('b64:!!');
  });
});
