import { describe, expect, it } from 'vitest';
import { detectFormat, exifDateToIso, exifOrientation, readImageMeta } from './image-meta.js';
import { orientBitmap } from './image-orient.js';

type Entry = { tag: number; ascii: string } | { tag: number; short: number } | { tag: number; long: number } | { tag: number; rationals: Array<[number, number]> };

/** A little-endian TIFF with IFD0, an EXIF IFD and a GPS IFD, laid out one after another. */
function tiff(ifd0: Entry[], exif: Entry[] = [], gps: Entry[] = []): Buffer {
  const parts: Buffer[] = [];
  let cursor = 8;
  const layout = (entries: Entry[]): { at: number; size: number } => {
    let data = 0;
    for (const e of entries) {
      const size = 'ascii' in e ? e.ascii.length + 1 : 'rationals' in e ? e.rationals.length * 8 : 0;
      if (size > 4) data += size + (size % 2);
    }
    const size = 2 + entries.length * 12 + 4 + data;
    const at = cursor;
    cursor += size;
    return { at, size };
  };
  const all = [ifd0, exif, gps];
  // Sub-IFD pointers go into IFD0 first so its size is known before the layout.
  const withPointers = [...ifd0];
  if (exif.length > 0) withPointers.push({ tag: 0x8769, long: 0 });
  if (gps.length > 0) withPointers.push({ tag: 0x8825, long: 0 });
  all[0] = withPointers;
  const places = all.map((entries) => (entries.length > 0 ? layout(entries) : { at: 0, size: 0 }));
  for (const e of withPointers) {
    if ('long' in e && e.tag === 0x8769) e.long = places[1]!.at;
    if ('long' in e && e.tag === 0x8825) e.long = places[2]!.at;
  }
  const header = Buffer.alloc(8);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(places[0]!.at, 4);
  parts.push(header);
  all.forEach((entries, n) => {
    if (entries.length === 0) return;
    const { at, size } = places[n]!;
    const buf = Buffer.alloc(size);
    buf.writeUInt16LE(entries.length, 0);
    let data = 2 + entries.length * 12 + 4;
    entries.forEach((e, i) => {
      const o = 2 + i * 12;
      buf.writeUInt16LE(e.tag, o);
      if ('ascii' in e) {
        const bytes = Buffer.from(`${e.ascii}\0`, 'latin1');
        buf.writeUInt16LE(2, o + 2);
        buf.writeUInt32LE(bytes.length, o + 4);
        if (bytes.length <= 4) bytes.copy(buf, o + 8);
        else {
          buf.writeUInt32LE(at + data, o + 8);
          bytes.copy(buf, data);
          data += bytes.length + (bytes.length % 2);
        }
      } else if ('short' in e) {
        buf.writeUInt16LE(3, o + 2);
        buf.writeUInt32LE(1, o + 4);
        buf.writeUInt16LE(e.short, o + 8);
      } else if ('long' in e) {
        buf.writeUInt16LE(4, o + 2);
        buf.writeUInt32LE(1, o + 4);
        buf.writeUInt32LE(e.long, o + 8);
      } else {
        buf.writeUInt16LE(5, o + 2);
        buf.writeUInt32LE(e.rationals.length, o + 4);
        buf.writeUInt32LE(at + data, o + 8);
        for (const [num, den] of e.rationals) {
          buf.writeUInt32LE(num, data);
          buf.writeUInt32LE(den, data + 4);
          data += 8;
        }
      }
    });
    parts.push(buf);
  });
  return Buffer.concat(parts);
}

/** SOI, an APP1 Exif segment, a baseline SOF0 of `w`×`h`, EOI. */
function jpeg(w: number, h: number, exif?: Buffer): Buffer {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (exif) {
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exif]);
    const seg = Buffer.alloc(4);
    seg.writeUInt16BE(0xffe1, 0);
    seg.writeUInt16BE(body.length + 2, 2);
    parts.push(seg, body);
  }
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

const PHONE = tiff(
  [{ tag: 0x010f, ascii: 'Apple' }, { tag: 0x0110, ascii: 'iPhone 13' }, { tag: 0x0112, short: 6 }],
  [{ tag: 0x9003, ascii: '2026:12:05 14:03:07' }, { tag: 0x9011, ascii: '+01:00' }],
  [
    { tag: 1, ascii: 'N' },
    { tag: 2, rationals: [[51, 1], [30, 1], [2628, 100]] },
    { tag: 3, ascii: 'W' },
    { tag: 4, rationals: [[0, 1], [7, 1], [3960, 100]] },
    { tag: 0x1f, rationals: [[35, 10]] },
  ],
);

describe('readImageMeta', () => {
  it('reads date, GPS, camera and the displayed size of a phone JPEG', () => {
    const meta = readImageMeta(jpeg(4032, 3024, PHONE));
    expect(meta).toEqual({
      width: 3024, // orientation 6: shown on its side
      height: 4032,
      takenAt: '2026-12-05T14:03:07+01:00',
      gps: { lat: 51.5073, lon: -0.1276667, accuracyM: 3.5 },
      camera: 'Apple iPhone 13',
      stripped: false,
    });
    expect(exifOrientation(jpeg(10, 10, PHONE))).toBe(6);
  });

  it('reports a JPEG without EXIF as stripped, with nulls', () => {
    expect(readImageMeta(jpeg(640, 480))).toEqual({ width: 640, height: 480, takenAt: null, gps: null, camera: null, stripped: true });
    expect(exifOrientation(jpeg(640, 480))).toBe(1);
  });

  it('does not repeat the make in the camera name, and leaves out a GPS block without coordinates', () => {
    const t = tiff([{ tag: 0x010f, ascii: 'Google' }, { tag: 0x0110, ascii: 'Google Pixel 8' }], [{ tag: 0x9003, ascii: '2026:01:02 03:04:05' }], [{ tag: 1, ascii: 'N' }]);
    expect(readImageMeta(jpeg(100, 50, t))).toMatchObject({ camera: 'Google Pixel 8', takenAt: '2026-01-02T03:04:05', gps: null, stripped: false });
  });

  it('reads the size of PNG, GIF and WebP headers and finds no EXIF in them', () => {
    const png = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'latin1');
    png.writeUInt32BE(800, 16);
    png.writeUInt32BE(600, 20);
    expect(readImageMeta(png)).toMatchObject({ width: 800, height: 600, stripped: true });

    const gif = Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1');
    expect(readImageMeta(gif)).toMatchObject({ width: 320, height: 240, stripped: true });

    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'latin1');
    webp.writeUInt32LE(22, 4);
    webp.write('WEBPVP8X', 8, 'latin1');
    webp.writeUInt32LE(10, 16);
    webp.writeUIntLE(1919, 24, 3);
    webp.writeUIntLE(1079, 27, 3);
    expect(detectFormat(webp)).toBe('webp');
    expect(readImageMeta(webp)).toMatchObject({ width: 1920, height: 1080, gps: null, stripped: true });
  });

  it('survives garbage and truncated files', () => {
    expect(readImageMeta(Buffer.from('not an image'))).toEqual({ width: 0, height: 0, takenAt: null, gps: null, camera: null, stripped: true });
    const cut = jpeg(4032, 3024, PHONE).subarray(0, 40);
    expect(() => readImageMeta(cut)).not.toThrow();
  });

  it('formats EXIF dates as ISO and rejects empty ones', () => {
    expect(exifDateToIso('2026:12:05 14:03:07', '-05:00')).toBe('2026-12-05T14:03:07-05:00');
    expect(exifDateToIso('0000:00:00 00:00:00')).toBeNull();
    expect(exifDateToIso(undefined)).toBeNull();
  });
});

describe('orientBitmap', () => {
  // 3×2 bitmap, one byte per pixel tagged in the first channel: row-major a b c / d e f.
  const px = (s: string): Buffer => Buffer.from([...s].flatMap((c) => [c.charCodeAt(0), 0, 0, 255]));
  const read = (b: { data: Buffer; width: number }): string => {
    let out = '';
    for (let i = 0; i < b.data.length; i += 4) out += String.fromCharCode(b.data[i]!);
    return out;
  };
  const src = px('abcdef');

  it.each([
    [1, 3, 'abcdef'],
    [2, 3, 'cbafed'],
    [3, 3, 'fedcba'],
    [4, 3, 'defabc'],
    [5, 2, 'adbecf'],
    [6, 2, 'daebfc'],
    [7, 2, 'fcebda'],
    [8, 2, 'cfbead'],
  ])('orientation %i', (orientation, width, expected) => {
    const out = orientBitmap(src, 3, 2, orientation);
    expect(out.width).toBe(width);
    expect(read(out)).toBe(expected);
  });
});
