import { describe, expect, it } from 'vitest';
import { blobIdFromHttpPath, isImmutableBlob, parseByteRange } from './blob-http.js';

describe('blob over HTTP', () => {
  it('reads the wire id from the path', () => {
    expect(blobIdFromHttpPath('/blob/b64%3Aabc')).toBe('b64:abc');
    expect(blobIdFromHttpPath('/blob/b64:abc')).toBe('b64:abc');
    expect(blobIdFromHttpPath('/blob/')).toBeUndefined();
    expect(blobIdFromHttpPath('/health')).toBeUndefined();
    expect(blobIdFromHttpPath('/blob/%E0%A4%A')).toBeUndefined();
  });

  it('parses one byte range', () => {
    expect(parseByteRange(undefined, 100)).toBeUndefined();
    expect(parseByteRange('bytes=0-', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=0-1023', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=10-19', 100)).toEqual({ start: 10, end: 19 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=0-', 0)).toBe('unsatisfiable');
    // Several ranges, a backwards one or another unit: the whole file.
    expect(parseByteRange('bytes=0-1,5-6', 100)).toBeUndefined();
    expect(parseByteRange('bytes=20-10', 100)).toBeUndefined();
    expect(parseByteRange('items=0-1', 100)).toBeUndefined();
  });

  it('caches only generated home media for good', () => {
    expect(isImmutableBlob('home:com.x%2Fnyx/videos/a.mp4')).toBe(true);
    expect(isImmutableBlob('home:com.x%2Fnyx/images/a.png')).toBe(true);
    expect(isImmutableBlob('home:com.x%2Fnyx/notes/a.png')).toBe(false);
    expect(isImmutableBlob('pack:com.x/media/a.mp4')).toBe(false);
  });
});
