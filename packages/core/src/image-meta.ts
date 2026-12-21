/**
 * Image metadata read straight from the file bytes, with no decoder and no model: pixel size, and
 * the EXIF block where the container has one (JPEG APP1, HEIC/HEIF `Exif` item, PNG `eXIf`, WebP
 * `EXIF`). Used by `sdk.vision.meta` (date, GPS, camera) and by `sdk.vision.look`, which needs the
 * orientation to turn a phone photo upright. Pure functions over a Buffer, so they are testable.
 */

/** A parsed TIFF/EXIF value: text for ASCII, numbers (rationals divided out) for everything else. */
type TagValue = string | number[];
type Ifd = Map<number, TagValue>;

export interface ExifData {
  ifd0: Ifd;
  exif: Ifd;
  gps: Ifd;
}

export interface ImageMeta {
  /** Displayed size (EXIF / HEIF rotation applied); 0 when the header could not be read. */
  width: number;
  height: number;
  takenAt: string | null;
  gps: { lat: number; lon: number; accuracyM?: number } | null;
  camera: string | null;
  stripped: boolean;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
const MAX_IFD_ENTRIES = 512;

/** Parse a TIFF structure (what follows "Exif\0\0"): IFD0 plus the EXIF and GPS sub-IFDs. */
export function parseTiff(tiff: Buffer): ExifData | undefined {
  if (tiff.length < 8) return undefined;
  const order = tiff.toString('latin1', 0, 2);
  const le = order === 'II';
  if (!le && order !== 'MM') return undefined;
  const u16 = (o: number): number => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number): number => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const s32 = (o: number): number => (le ? tiff.readInt32LE(o) : tiff.readInt32BE(o));
  if (u16(2) !== 42) return undefined;

  const readIfd = (offset: number): Ifd => {
    const out: Ifd = new Map();
    if (offset < 8 || offset + 2 > tiff.length) return out;
    const count = Math.min(u16(offset), MAX_IFD_ENTRIES);
    for (let n = 0; n < count; n++) {
      const entry = offset + 2 + n * 12;
      if (entry + 12 > tiff.length) break;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const items = u32(entry + 4);
      const size = TYPE_SIZE[type];
      if (size === undefined || items === 0 || items > 65_536) continue;
      const total = size * items;
      const at = total <= 4 ? entry + 8 : u32(entry + 8);
      if (at + total > tiff.length) continue;
      if (type === 2) {
        out.set(tag, tiff.toString('latin1', at, at + total).replace(/\0[\s\S]*$/, '').trim());
        continue;
      }
      const values: number[] = [];
      for (let k = 0; k < Math.min(items, 64); k++) {
        const o = at + k * size;
        switch (type) {
          case 3: values.push(u16(o)); break;
          case 4: values.push(u32(o)); break;
          case 9: values.push(s32(o)); break;
          case 5: { const d = u32(o + 4); values.push(d === 0 ? NaN : u32(o) / d); break; }
          case 10: { const d = s32(o + 4); values.push(d === 0 ? NaN : s32(o) / d); break; }
          default: values.push(tiff[o]!);
        }
      }
      out.set(tag, values);
    }
    return out;
  };

  const ifd0 = readIfd(u32(4));
  const pointer = (tag: number): number | undefined => {
    const v = ifd0.get(tag);
    return Array.isArray(v) && typeof v[0] === 'number' ? v[0] : undefined;
  };
  const exifAt = pointer(0x8769);
  const gpsAt = pointer(0x8825);
  return { ifd0, exif: exifAt !== undefined ? readIfd(exifAt) : new Map(), gps: gpsAt !== undefined ? readIfd(gpsAt) : new Map() };
}

/** The TIFF bytes of an "Exif\0\0"-prefixed (or bare) EXIF payload. */
function tiffOf(payload: Buffer): Buffer | undefined {
  if (payload.length >= 6 && payload.toString('latin1', 0, 6) === 'Exif\0\0') return payload.subarray(6);
  const head = payload.toString('latin1', 0, 2);
  return head === 'II' || head === 'MM' ? payload : undefined;
}

// --- containers ---------------------------------------------------------------------------------

export type ImageFormat = 'jpeg' | 'png' | 'webp' | 'gif' | 'heif' | 'unknown';

export function detectFormat(buf: Buffer): ImageFormat {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 8 && buf.toString('latin1', 1, 4) === 'PNG') return 'png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 6 && buf.toString('latin1', 0, 4) === 'GIF8') return 'gif';
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    const brands = buf.toString('latin1', 8, Math.min(buf.length, 8 + Math.max(8, buf.readUInt32BE(0) - 8)));
    if (/heic|heix|hevc|heim|heis|mif1|msf1|avif|avis/.test(brands)) return 'heif';
  }
  return 'unknown';
}

interface Raw {
  /** HEIF rotates with `irot`; its EXIF orientation is informational only and must not be applied again. */
  heif?: boolean;
  width: number;
  height: number;
  /** Clockwise quarter turns the container itself asks for (HEIF `irot`), applied before EXIF is consulted. */
  turns: number;
  tiff?: Buffer;
}

function jpeg(buf: Buffer): Raw {
  const raw: Raw = { width: 0, height: 0, turns: 0 };
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) break;
    const marker = buf[i + 1]!;
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = buf.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > buf.length) break;
    const start = i + 4;
    if (marker === 0xe1 && !raw.tiff && buf.toString('latin1', start, start + 6) === 'Exif\0\0') raw.tiff = buf.subarray(start + 6, i + 2 + length);
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof && length >= 7 && raw.width === 0) {
      raw.height = buf.readUInt16BE(start + 1);
      raw.width = buf.readUInt16BE(start + 3);
    }
    i += 2 + length;
  }
  return raw;
}

function png(buf: Buffer): Raw {
  const raw: Raw = { width: buf.length >= 24 ? buf.readUInt32BE(16) : 0, height: buf.length >= 24 ? buf.readUInt32BE(20) : 0, turns: 0 };
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    if (i + 12 + len > buf.length) break;
    if (type === 'eXIf') raw.tiff = tiffOf(buf.subarray(i + 8, i + 8 + len));
    if (type === 'IDAT' || type === 'IEND') break; // eXIf must come before the image data
    i += 12 + len;
  }
  return raw;
}

function webp(buf: Buffer): Raw {
  const raw: Raw = { width: 0, height: 0, turns: 0 };
  let i = 12;
  while (i + 8 <= buf.length) {
    const type = buf.toString('latin1', i, i + 4);
    const len = buf.readUInt32LE(i + 4);
    const body = i + 8;
    if (body + len > buf.length) break;
    if (type === 'VP8X' && len >= 10) {
      raw.width = 1 + buf.readUIntLE(body + 4, 3);
      raw.height = 1 + buf.readUIntLE(body + 7, 3);
    } else if (type === 'VP8 ' && len >= 10 && raw.width === 0) {
      raw.width = buf.readUInt16LE(body + 6) & 0x3fff;
      raw.height = buf.readUInt16LE(body + 8) & 0x3fff;
    } else if (type === 'VP8L' && len >= 5 && raw.width === 0) {
      const b = buf.readUInt32LE(body + 1);
      raw.width = (b & 0x3fff) + 1;
      raw.height = ((b >> 14) & 0x3fff) + 1;
    } else if (type === 'EXIF') {
      raw.tiff = tiffOf(buf.subarray(body, body + len));
    }
    i = body + len + (len % 2);
  }
  return raw;
}

function gif(buf: Buffer): Raw {
  return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8), turns: 0 };
}

/** ISO-BMFF boxes directly inside `[start, end)`. */
function boxes(buf: Buffer, start: number, end: number): Array<{ type: string; start: number; body: number; end: number }> {
  const out: Array<{ type: string; start: number; body: number; end: number }> = [];
  let i = start;
  while (i + 8 <= end && out.length < 4096) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let body = i + 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = Number(buf.readBigUInt64BE(i + 8));
      body = i + 16;
    } else if (size === 0) size = end - i;
    if (size < body - i || i + size > end) break;
    out.push({ type, start: i, body, end: i + size });
    i += size;
  }
  return out;
}

function uint(buf: Buffer, at: number, bytes: number): number {
  switch (bytes) {
    case 0: return 0;
    case 1: return buf[at]!;
    case 2: return buf.readUInt16BE(at);
    case 4: return buf.readUInt32BE(at);
    case 8: return Number(buf.readBigUInt64BE(at));
    default: throw new RangeError('bad field size');
  }
}

/** HEIC/HEIF/AVIF: the primary item's `ispe` size and `irot`, and the `Exif` item's TIFF. */
function heif(buf: Buffer): Raw {
  const raw: Raw = { heif: true, width: 0, height: 0, turns: 0 };
  try {
    const meta = boxes(buf, 0, buf.length).find((b) => b.type === 'meta');
    if (!meta) return raw;
    const inner = boxes(buf, meta.body + 4, meta.end); // meta is a full box
    let primary: number | undefined;
    let exifItem: number | undefined;
    const locations = new Map<number, { method: number; base: number; extents: Array<[number, number]> }>();
    const props: Array<{ type: string; body: number; end: number }> = [];
    const assoc = new Map<number, number[]>();
    for (const b of inner) {
      const version = buf[b.body]!;
      if (b.type === 'pitm') primary = version === 0 ? buf.readUInt16BE(b.body + 4) : buf.readUInt32BE(b.body + 4);
      else if (b.type === 'iinf') {
        const first = b.body + 4 + (version === 0 ? 2 : 4);
        for (const infe of boxes(buf, first, b.end)) {
          if (infe.type !== 'infe') continue;
          const v = buf[infe.body]!;
          if (v < 2) continue;
          const id = v === 2 ? buf.readUInt16BE(infe.body + 4) : buf.readUInt32BE(infe.body + 4);
          const typeAt = infe.body + 4 + (v === 2 ? 2 : 4) + 2;
          if (buf.toString('latin1', typeAt, typeAt + 4) === 'Exif') exifItem = id;
        }
      } else if (b.type === 'iloc') {
        let p = b.body + 4;
        const offsetSize = buf[p]! >> 4;
        const lengthSize = buf[p]! & 15;
        const baseSize = buf[p + 1]! >> 4;
        const indexSize = version >= 1 ? buf[p + 1]! & 15 : 0;
        p += 2;
        const count = version < 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
        p += version < 2 ? 2 : 4;
        for (let n = 0; n < count && p < b.end; n++) {
          const id = version < 2 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
          p += version < 2 ? 2 : 4;
          let method = 0;
          if (version >= 1) { method = buf.readUInt16BE(p) & 15; p += 2; }
          p += 2; // data_reference_index
          const base = uint(buf, p, baseSize);
          p += baseSize;
          const extentCount = buf.readUInt16BE(p);
          p += 2;
          const extents: Array<[number, number]> = [];
          for (let e = 0; e < extentCount; e++) {
            p += indexSize;
            const off = uint(buf, p, offsetSize);
            p += offsetSize;
            const len = uint(buf, p, lengthSize);
            p += lengthSize;
            extents.push([off, len]);
          }
          locations.set(id, { method, base, extents });
        }
      } else if (b.type === 'iprp') {
        for (const c of boxes(buf, b.body, b.end)) {
          if (c.type === 'ipco') for (const prop of boxes(buf, c.body, c.end)) props.push(prop);
          else if (c.type === 'ipma') {
            const v = buf[c.body]!;
            const flags = buf.readUIntBE(c.body + 1, 3);
            let p = c.body + 4;
            const count = buf.readUInt32BE(p);
            p += 4;
            for (let n = 0; n < count && p < c.end; n++) {
              const id = v < 1 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
              p += v < 1 ? 2 : 4;
              const k = buf[p]!;
              p += 1;
              const list: number[] = [];
              for (let a = 0; a < k; a++) {
                if (flags & 1) { list.push(buf.readUInt16BE(p) & 0x7fff); p += 2; } else { list.push(buf[p]! & 0x7f); p += 1; }
              }
              assoc.set(id, list);
            }
          }
        }
      }
    }
    const own = primary !== undefined ? assoc.get(primary) ?? [] : [];
    const propsOf = own.map((index) => props[index - 1]).filter((p): p is { type: string; body: number; end: number } => p !== undefined);
    const ispe = propsOf.find((p) => p.type === 'ispe') ?? props.filter((p) => p.type === 'ispe').sort((a, b) => buf.readUInt32BE(b.body + 4) - buf.readUInt32BE(a.body + 4))[0];
    if (ispe) {
      raw.width = buf.readUInt32BE(ispe.body + 4);
      raw.height = buf.readUInt32BE(ispe.body + 8);
    }
    const irot = propsOf.find((p) => p.type === 'irot');
    // irot turns counter-clockwise; only the parity matters for the displayed size.
    if (irot) raw.turns = (4 - (buf[irot.body]! & 3)) % 4;
    const loc = exifItem !== undefined ? locations.get(exifItem) : undefined;
    if (loc && loc.method === 0 && loc.extents.length > 0) {
      const parts = loc.extents.map(([off, len]) => buf.subarray(loc.base + off, loc.base + off + len));
      const data = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
      if (data.length > 4) {
        const skip = data.readUInt32BE(0);
        raw.tiff = tiffOf(data.subarray(4 + skip)) ?? tiffOf(data.subarray(4));
      }
    }
  } catch {
    // A truncated or unusual file: report what was found so far.
  }
  return raw;
}

function rawMeta(buf: Buffer): Raw {
  switch (detectFormat(buf)) {
    case 'jpeg': return jpeg(buf);
    case 'png': return png(buf);
    case 'webp': return webp(buf);
    case 'gif': return gif(buf);
    case 'heif': return heif(buf);
    default: return { width: 0, height: 0, turns: 0 };
  }
}

// --- reading values ------------------------------------------------------------------------------

function text(ifd: Ifd, tag: number): string | undefined {
  const v = ifd.get(tag);
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function nums(ifd: Ifd, tag: number): number[] | undefined {
  const v = ifd.get(tag);
  return Array.isArray(v) && v.length > 0 && v.every((n) => Number.isFinite(n)) ? v : undefined;
}

/** EXIF orientation 1..8 from parsed EXIF; 1 when absent. */
export function orientationOf(exif: ExifData | undefined): number {
  const v = exif ? nums(exif.ifd0, 0x0112)?.[0] : undefined;
  return v !== undefined && Number.isInteger(v) && v >= 1 && v <= 8 ? v : 1;
}

/** EXIF orientation 1..8 of an image buffer (any supported container); 1 when there is none. */
export function exifOrientation(buf: Buffer): number {
  const raw = rawMeta(buf);
  if (raw.heif || !raw.tiff) return 1;
  return orientationOf(parseTiff(raw.tiff));
}

/** "2026:12:05 14:03:07" (+ optional "+01:00") → ISO 8601; without an offset the time is the camera's local time. */
export function exifDateToIso(value: string | undefined, offset?: string): string | null {
  const m = value ? /^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(value) : null;
  if (!m || m[1] === '0000') return null;
  const zone = offset && /^[+-]\d{2}:\d{2}$/.test(offset.trim()) ? offset.trim() : '';
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`;
}

function degrees(parts: number[] | undefined, ref: string | undefined, negative: string): number | undefined {
  if (!parts) return undefined;
  const [d = 0, mi = 0, s = 0] = parts;
  const value = d + mi / 60 + s / 3600;
  if (!Number.isFinite(value)) return undefined;
  return ref?.toUpperCase().startsWith(negative) ? -value : value;
}

export function gpsOf(exif: ExifData | undefined): ImageMeta['gps'] {
  if (!exif) return null;
  const lat = degrees(nums(exif.gps, 2), text(exif.gps, 1), 'S');
  const lon = degrees(nums(exif.gps, 4), text(exif.gps, 3), 'W');
  if (lat === undefined || lon === undefined || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const out: NonNullable<ImageMeta['gps']> = { lat: Math.round(lat * 1e7) / 1e7, lon: Math.round(lon * 1e7) / 1e7 };
  const accuracy = nums(exif.gps, 0x1f)?.[0];
  if (accuracy !== undefined && accuracy >= 0) out.accuracyM = Math.round(accuracy * 100) / 100;
  return out;
}

export function cameraOf(exif: ExifData | undefined): string | null {
  if (!exif) return null;
  const make = text(exif.ifd0, 0x010f);
  const model = text(exif.ifd0, 0x0110);
  if (!make && !model) return null;
  if (make && model) return model.toLowerCase().startsWith(make.toLowerCase()) ? model : `${make} ${model}`;
  return (make ?? model)!;
}

/** Everything `sdk.vision.meta` reports, from the file's bytes. */
export function readImageMeta(buf: Buffer): ImageMeta {
  const raw = rawMeta(buf);
  const exif = raw.tiff ? parseTiff(raw.tiff) : undefined;
  const orientation = raw.heif ? 1 : orientationOf(exif);
  // Orientations 5–8 and an odd number of HEIF quarter turns show the picture on its side.
  const sideways = (orientation >= 5) !== (raw.turns % 2 === 1);
  const takenAt =
    exifDateToIso(text(exif?.exif ?? new Map(), 0x9003), text(exif?.exif ?? new Map(), 0x9011)) ??
    exifDateToIso(text(exif?.exif ?? new Map(), 0x9004), text(exif?.exif ?? new Map(), 0x9012));
  return {
    width: sideways ? raw.height : raw.width,
    height: sideways ? raw.width : raw.height,
    takenAt,
    gps: gpsOf(exif),
    camera: cameraOf(exif),
    stripped: exif === undefined,
  };
}
