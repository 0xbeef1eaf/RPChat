/**
 * Pure header-based media metadata reader: image dimensions, video dimensions & length, and audio
 * length, read straight from container headers without decoding or external processes.
 *
 * - Images (`png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`/`heif`, `bmp`, `svg`): pixel `width`/`height`
 *   (EXIF / HEIF rotation applied where the format carries it).
 * - Videos (`mp4`, `mov`, `m4v`, `webm`, `mkv`): pixel `width`/`height` (MP4 display matrix
 *   rotation applied) and `durationMs`.
 * - Audio (`wav`, `flac`, `ogg`, `opus`, `mp3`, `m4a`, `aac`): `durationMs`.
 *
 * Unreadable, truncated or unsupported files yield an empty object (fields omitted) and never throw.
 */
import * as fs from 'node:fs/promises';
import type { AssetKind } from '@rp/shared';
import { assetKindFor, extensionOf } from './assets.js';

export interface ByteSource {
  size: number;
  /** Up to `length` bytes at `offset` (fewer at the end of the file). */
  read(offset: number, length: number): Promise<Buffer>;
}

/** Header-extracted metadata for a media asset. Fields that cannot be read are omitted. */
export interface MediaMetadata {
  width?: number;
  height?: number;
  durationMs?: number;
}

export function bufferSource(buf: Buffer): ByteSource {
  return {
    size: buf.length,
    read: async (offset, length) => {
      const start = Math.max(0, Math.min(offset, buf.length));
      const end = Math.max(start, Math.min(start + Math.max(0, length), buf.length));
      return buf.subarray(start, end);
    },
  };
}

/** A `ByteSource` over a file on disk; call `close()` when done. */
export async function fileSource(file: string): Promise<ByteSource & { close(): Promise<void> }> {
  const handle = await fs.open(file, 'r');
  const { size } = await handle.stat();
  return {
    size,
    read: async (offset, length) => {
      const start = Math.max(0, offset);
      const len = Math.max(0, Math.min(length, size - start));
      const buf = Buffer.alloc(len);
      if (len > 0) await handle.read(buf, 0, len, start);
      return buf;
    },
    close: () => handle.close(),
  };
}

const ms = (seconds: number): number | null => (Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);

function dims(width: number, height: number): { width: number; height: number } | null {
  const w = Math.round(width);
  const h = Math.round(height);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { width: w, height: h } : null;
}

// --- EXIF orientation helper (minimal TIFF IFD0 tag 0x0112) --------------------------------------

function tiffOrientation(payload: Buffer): number {
  let tiff = payload;
  if (tiff.length >= 6 && tiff.toString('latin1', 0, 6) === 'Exif\0\0') tiff = tiff.subarray(6);
  if (tiff.length < 8) return 1;
  const order = tiff.toString('latin1', 0, 2);
  const le = order === 'II';
  if (!le && order !== 'MM') return 1;
  const u16 = (o: number): number => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number): number => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (u16(2) !== 42) return 1;
  const ifd0 = u32(4);
  if (ifd0 < 8 || ifd0 + 2 > tiff.length) return 1;
  const count = Math.min(u16(ifd0), 512);
  for (let n = 0; n < count; n += 1) {
    const entry = ifd0 + 2 + n * 12;
    if (entry + 12 > tiff.length) break;
    if (u16(entry) === 0x0112 && u16(entry + 2) === 3 && u32(entry + 4) >= 1) {
      const v = u16(entry + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

// --- image dimensions ----------------------------------------------------------------------------

async function pngDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 32);
  if (head.length < 24 || head[0] !== 0x89 || head.toString('latin1', 1, 4) !== 'PNG') return null;
  if (head.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = head.readUInt32BE(16);
  const height = head.readUInt32BE(20);
  // Check for an eXIf chunk before IDAT so orientation 5..8 is respected when present.
  let offset = 8;
  let orientation = 1;
  for (let guard = 0; guard < 128 && offset + 12 <= src.size; guard += 1) {
    const ch = await src.read(offset, 8);
    if (ch.length < 8) break;
    const len = ch.readUInt32BE(0);
    const type = ch.toString('latin1', 4, 8);
    if (type === 'IDAT' || type === 'IEND') break;
    if (type === 'eXIf' && len >= 8 && len <= 1024 * 1024) {
      orientation = tiffOrientation(await src.read(offset + 8, len));
      break;
    }
    offset += 12 + len;
  }
  return orientation >= 5 ? dims(height, width) : dims(width, height);
}

async function jpegDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 3);
  if (head.length < 3 || head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) return null;
  let offset = 2;
  let width = 0;
  let height = 0;
  let orientation = 1;
  let foundExif = false;
  for (let guard = 0; guard < 512 && offset + 2 <= src.size; guard += 1) {
    const seg = await src.read(offset, 10);
    if (seg.length < 2 || seg[0] !== 0xff) break;
    let p = 1;
    while (p < seg.length && seg[p] === 0xff) p += 1;
    if (p >= seg.length) {
      offset += p;
      continue;
    }
    const marker = seg[p]!;
    const afterMarker = offset + p + 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset = afterMarker;
      continue;
    }
    if (p + 3 > seg.length) break;
    const length = seg.readUInt16BE(p + 1);
    if (length < 2 || afterMarker + length > src.size) break;
    const bodyStart = afterMarker + 2;
    const bodyLen = length - 2;
    if (marker === 0xe1 && !foundExif && bodyLen >= 14) {
      const exifProbe = await src.read(bodyStart, Math.min(bodyLen, 64 * 1024));
      if (exifProbe.toString('latin1', 0, 6) === 'Exif\0\0') {
        orientation = tiffOrientation(exifProbe);
        foundExif = true;
      }
    }
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof && bodyLen >= 5 && width === 0) {
      const sofData = await src.read(bodyStart, 5);
      if (sofData.length >= 5) {
        height = sofData.readUInt16BE(1);
        width = sofData.readUInt16BE(3);
      }
    }
    if (width > 0 && height > 0 && foundExif) break;
    offset = afterMarker + length;
  }
  return orientation >= 5 ? dims(height, width) : dims(width, height);
}

async function gifDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 10);
  if (head.length < 10) return null;
  const sig = head.toString('latin1', 0, 6);
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null;
  return dims(head.readUInt16LE(6), head.readUInt16LE(8));
}

async function webpDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 12);
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WEBP') return null;
  let offset = 12;
  let width = 0;
  let height = 0;
  let orientation = 1;
  for (let guard = 0; guard < 128 && offset + 8 <= src.size; guard += 1) {
    const ch = await src.read(offset, 8);
    if (ch.length < 8) break;
    const type = ch.toString('latin1', 0, 4);
    const len = ch.readUInt32LE(4);
    const body = offset + 8;
    if (body + len > src.size) break;
    if (type === 'VP8X' && len >= 10) {
      const d = await src.read(body, 10);
      if (d.length >= 10) {
        width = 1 + d.readUIntLE(4, 3);
        height = 1 + d.readUIntLE(7, 3);
      }
    } else if (type === 'VP8 ' && len >= 10 && width === 0) {
      const d = await src.read(body, 10);
      if (d.length >= 10 && d[3] === 0x9d && d[4] === 0x01 && d[5] === 0x2a) {
        width = d.readUInt16LE(6) & 0x3fff;
        height = d.readUInt16LE(8) & 0x3fff;
      }
    } else if (type === 'VP8L' && len >= 5 && width === 0) {
      const d = await src.read(body, 5);
      if (d.length >= 5 && d[0] === 0x2f) {
        const b = d.readUInt32LE(1);
        width = (b & 0x3fff) + 1;
        height = ((b >> 14) & 0x3fff) + 1;
      }
    } else if (type === 'EXIF' && len >= 8 && len <= 1024 * 1024) {
      orientation = tiffOrientation(await src.read(body, len));
    }
    offset = body + len + (len % 2);
  }
  return orientation >= 5 ? dims(height, width) : dims(width, height);
}

async function bmpDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 26);
  if (head.length < 22 || head[0] !== 0x42 || head[1] !== 0x4d) return null;
  const dibSize = head.readUInt32LE(14);
  if (dibSize === 12) {
    return dims(head.readUInt16LE(18), head.readUInt16LE(20));
  }
  if (dibSize >= 40 && head.length >= 26) {
    const width = head.readInt32LE(18);
    const height = Math.abs(head.readInt32LE(22));
    return dims(width, height);
  }
  return null;
}

/** ISO-BMFF box list inside a buffer slice `[start, end)`. */
function bufferBoxes(buf: Buffer, start: number, end: number): Array<{ type: string; body: number; end: number }> {
  const out: Array<{ type: string; body: number; end: number }> = [];
  let i = start;
  while (i + 8 <= end && out.length < 4096) {
    let size = buf.readUInt32BE(i);
    const type = buf.toString('latin1', i + 4, i + 8);
    let body = i + 8;
    if (size === 1) {
      if (i + 16 > end) break;
      size = Number(buf.readBigUInt64BE(i + 8));
      body = i + 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < body - i || i + size > end) break;
    out.push({ type, body, end: i + size });
    i += size;
  }
  return out;
}

/** AVIF / HEIC / HEIF: primary item's `ispe` size and `irot` quarter turns. */
async function heifDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 64);
  if (head.length < 12 || head.toString('latin1', 4, 8) !== 'ftyp') return null;
  const ftypSize = head.readUInt32BE(0);
  const ftypEnd = Math.min(head.length, Math.max(12, ftypSize));
  const brands = head.toString('latin1', 8, ftypEnd);
  if (!/avif|avis|heic|heix|hevc|heim|heis|mif1|msf1/.test(brands)) return null;

  const meta = await findIsoBox(src, 0, src.size, 'meta');
  if (!meta) return null;
  const metaBodyLen = Math.min(meta.size - meta.header, 2 * 1024 * 1024);
  if (metaBodyLen < 12) return null;
  const buf = await src.read(meta.offset + meta.header, metaBodyLen);
  const inner = bufferBoxes(buf, 4, buf.length); // meta is a FullBox
  let primary: number | undefined;
  const props: Array<{ type: string; body: number; end: number }> = [];
  const assoc = new Map<number, number[]>();
  for (const b of inner) {
    const version = buf[b.body] ?? 0;
    if (b.type === 'pitm' && b.body + (version === 0 ? 6 : 8) <= b.end) {
      primary = version === 0 ? buf.readUInt16BE(b.body + 4) : buf.readUInt32BE(b.body + 4);
    } else if (b.type === 'iprp') {
      for (const c of bufferBoxes(buf, b.body, b.end)) {
        if (c.type === 'ipco') {
          for (const prop of bufferBoxes(buf, c.body, c.end)) props.push(prop);
        } else if (c.type === 'ipma' && c.body + 8 <= c.end) {
          const v = buf[c.body]!;
          const flags = buf.readUIntBE(c.body + 1, 3);
          let p = c.body + 4;
          const count = buf.readUInt32BE(p);
          p += 4;
          for (let n = 0; n < count && p < c.end; n += 1) {
            if (p + (v < 1 ? 3 : 5) > c.end) break;
            const id = v < 1 ? buf.readUInt16BE(p) : buf.readUInt32BE(p);
            p += v < 1 ? 2 : 4;
            const k = buf[p]!;
            p += 1;
            const list: number[] = [];
            for (let a = 0; a < k && p < c.end; a += 1) {
              if (flags & 1) {
                if (p + 2 > c.end) break;
                list.push(buf.readUInt16BE(p) & 0x7fff);
                p += 2;
              } else {
                list.push(buf[p]! & 0x7f);
                p += 1;
              }
            }
            assoc.set(id, list);
          }
        }
      }
    }
  }
  const own = primary !== undefined ? (assoc.get(primary) ?? []) : [];
  const propsOf = own.map((idx) => props[idx - 1]).filter((p): p is { type: string; body: number; end: number } => p !== undefined);
  const ispe =
    propsOf.find((p) => p.type === 'ispe' && p.body + 12 <= p.end) ??
    props
      .filter((p) => p.type === 'ispe' && p.body + 12 <= p.end)
      .sort((a, b) => buf.readUInt32BE(b.body + 4) - buf.readUInt32BE(a.body + 4))[0];
  if (!ispe) return null;
  const width = buf.readUInt32BE(ispe.body + 4);
  const height = buf.readUInt32BE(ispe.body + 8);
  const irot = propsOf.find((p) => p.type === 'irot' && p.body < p.end);
  const turns = irot ? (4 - (buf[irot.body]! & 3)) % 4 : 0;
  return turns % 2 === 1 ? dims(height, width) : dims(width, height);
}

const SVG_UNIT_PX: Record<string, number> = {
  '': 1,
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  pt: 96 / 72,
  pc: 16,
};

function parseSvgLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z%]*)\s*$/i.exec(raw);
  if (!m) return null;
  const n = Number.parseFloat(m[1]!);
  const factor = SVG_UNIT_PX[m[2]!.toLowerCase()];
  if (!Number.isFinite(n) || n <= 0 || factor === undefined) return null;
  return n * factor;
}

async function svgDimensions(src: ByteSource): Promise<{ width: number; height: number } | null> {
  const buf = await src.read(0, Math.min(src.size, 64 * 1024));
  if (buf.length < 4) return null;
  const text = buf.toString('utf8').replace(/<!--[\s\S]*?-->/g, '');
  const open = /<svg\b([^>]*)>/i.exec(text);
  if (!open) return null;
  const attrs = open[1]!;
  const attr = (name: string): string | undefined => {
    const m = new RegExp(`(?:^|[\\s/])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
    return m ? (m[1] ?? m[2]) : undefined;
  };
  let w = parseSvgLength(attr('width'));
  let h = parseSvgLength(attr('height'));
  const vb = attr('viewBox');
  if ((w === null || h === null) && vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number.parseFloat);
    if (parts.length === 4 && parts.every(Number.isFinite) && parts[2]! > 0 && parts[3]! > 0) {
      const vbW = parts[2]!;
      const vbH = parts[3]!;
      if (w === null && h === null) {
        w = vbW;
        h = vbH;
      } else if (w === null && h !== null) {
        w = (h * vbW) / vbH;
      } else if (h === null && w !== null) {
        h = (w * vbH) / vbW;
      }
    }
  }
  return w !== null && h !== null ? dims(w, h) : null;
}

async function imageDimensions(src: ByteSource, ext: string): Promise<{ width: number; height: number } | null> {
  const head = await src.read(0, 12);
  if (head.length >= 8 && head[0] === 0x89 && head.toString('latin1', 1, 4) === 'PNG') return pngDimensions(src);
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return jpegDimensions(src);
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return webpDimensions(src);
  if (head.length >= 6 && head.toString('latin1', 0, 4) === 'GIF8') return gifDimensions(src);
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return bmpDimensions(src);
  if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') return heifDimensions(src);
  if (ext === 'svg') return svgDimensions(src);
  return null;
}

// --- ISO-BMFF (MP4 / MOV / M4V / M4A) ------------------------------------------------------------

interface IsoBox {
  type: string;
  offset: number;
  size: number;
  header: number;
}

async function readIsoBox(src: ByteSource, offset: number, limit: number): Promise<IsoBox | null> {
  if (offset + 8 > limit) return null;
  const h = await src.read(offset, 16);
  if (h.length < 8) return null;
  let size = h.readUInt32BE(0);
  let header = 8;
  if (size === 1) {
    if (h.length < 16) return null;
    size = Number(h.readBigUInt64BE(8));
    header = 16;
  } else if (size === 0) {
    size = limit - offset;
  }
  if (size < header || offset + size > limit) return null;
  return { type: h.toString('latin1', 4, 8), offset, size, header };
}

async function findIsoBox(src: ByteSource, from: number, to: number, type: string): Promise<IsoBox | null> {
  for (let offset = from, guard = 0; offset + 8 <= to && guard < 256; guard += 1) {
    const b = await readIsoBox(src, offset, to);
    if (!b) return null;
    if (b.type === type) return b;
    offset += b.size;
  }
  return null;
}

export async function mp4DurationMs(src: ByteSource): Promise<number | null> {
  const moov = await findIsoBox(src, 0, src.size, 'moov');
  if (!moov) return null;
  return mp4MvhdDurationMs(src, moov);
}

async function mp4MvhdDurationMs(src: ByteSource, moov: IsoBox): Promise<number | null> {
  const mvhd = await findIsoBox(src, moov.offset + moov.header, moov.offset + moov.size, 'mvhd');
  if (!mvhd) return null;
  const d = await src.read(mvhd.offset + mvhd.header, 32);
  if (d.length < 20) return null;
  const v1 = d[0] === 1;
  if (v1 && d.length < 32) return null;
  const timescale = v1 ? d.readUInt32BE(20) : d.readUInt32BE(12);
  const duration = v1 ? Number(d.readBigUInt64BE(24)) : d.readUInt32BE(16);
  return timescale ? ms(duration / timescale) : null;
}

async function mp4VideoMeta(src: ByteSource): Promise<MediaMetadata> {
  const moov = await findIsoBox(src, 0, src.size, 'moov');
  if (!moov) return {};
  const out: MediaMetadata = {};
  const durationMs = await mp4MvhdDurationMs(src, moov);
  if (durationMs !== null) out.durationMs = durationMs;

  const moovEnd = moov.offset + moov.size;
  for (let offset = moov.offset + moov.header, guard = 0; offset + 8 <= moovEnd && guard < 256; guard += 1) {
    const child = await readIsoBox(src, offset, moovEnd);
    if (!child) break;
    offset += child.size;
    if (child.type !== 'trak') continue;
    const trakStart = child.offset + child.header;
    const trakEnd = child.offset + child.size;
    const mdia = await findIsoBox(src, trakStart, trakEnd, 'mdia');
    if (!mdia) continue;
    const hdlr = await findIsoBox(src, mdia.offset + mdia.header, mdia.offset + mdia.size, 'hdlr');
    if (!hdlr) continue;
    const hdlrData = await src.read(hdlr.offset + hdlr.header, 12);
    if (hdlrData.length < 12 || hdlrData.toString('latin1', 8, 12) !== 'vide') continue;

    let w = 0;
    let h = 0;
    let rotated90 = false;
    const tkhd = await findIsoBox(src, trakStart, trakEnd, 'tkhd');
    if (tkhd) {
      const d = await src.read(tkhd.offset + tkhd.header, 96);
      if (d.length >= 84) {
        const v1 = d[0] === 1;
        const matrixAt = v1 ? 52 : 40;
        if (d.length >= matrixAt + 44) {
          const a = d.readInt32BE(matrixAt);
          const b = d.readInt32BE(matrixAt + 4);
          const c = d.readInt32BE(matrixAt + 12);
          const dVal = d.readInt32BE(matrixAt + 16);
          rotated90 = a === 0 && dVal === 0 && b !== 0 && c !== 0;
          w = d.readUInt32BE(matrixAt + 36) / 65536;
          h = d.readUInt32BE(matrixAt + 40) / 65536;
        }
      }
    }
    if (w <= 0 || h <= 0) {
      const minf = await findIsoBox(src, mdia.offset + mdia.header, mdia.offset + mdia.size, 'minf');
      const stbl = minf ? await findIsoBox(src, minf.offset + minf.header, minf.offset + minf.size, 'stbl') : null;
      const stsd = stbl ? await findIsoBox(src, stbl.offset + stbl.header, stbl.offset + stbl.size, 'stsd') : null;
      if (stsd) {
        const d = await src.read(stsd.offset + stsd.header, 44);
        if (d.length >= 44) {
          w = d.readUInt16BE(40);
          h = d.readUInt16BE(42);
        }
      }
    }
    const resolved = rotated90 ? dims(h, w) : dims(w, h);
    if (resolved) {
      out.width = resolved.width;
      out.height = resolved.height;
      break;
    }
  }
  return out;
}

// --- Matroska / WebM (EBML) ----------------------------------------------------------------------

function readEbmlId(buf: Buffer, pos: number): { id: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || pos + len > buf.length) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) id = id * 256 + buf[pos + i]!;
  return { id, len };
}

function readEbmlSize(buf: Buffer, pos: number): { size: number; len: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || pos + len > buf.length) return null;
  let val = first & (mask - 1);
  let allOnes = val === mask - 1;
  for (let i = 1; i < len; i += 1) {
    const b = buf[pos + i]!;
    if (b !== 0xff) allOnes = false;
    val = val * 256 + b;
  }
  return { size: allOnes ? -1 : val, len };
}

function readEbmlUint(buf: Buffer, start: number, size: number): number {
  let v = 0;
  for (let i = 0; i < size && start + i < buf.length; i += 1) v = v * 256 + buf[start + i]!;
  return v;
}

function readEbmlFloat(buf: Buffer, start: number, size: number): number | null {
  if (size === 4 && start + 4 <= buf.length) return buf.readFloatBE(start);
  if (size === 8 && start + 8 <= buf.length) return buf.readDoubleBE(start);
  return null;
}

const EBML_HEADER_ID = 0x1a45dfa3;
const EBML_SEGMENT_ID = 0x18538067;
const EBML_SEEKHEAD_ID = 0x114d9b74;
const EBML_INFO_ID = 0x1549a966;
const EBML_TRACKS_ID = 0x1654ae6b;
const EBML_CLUSTER_ID = 0x1f43b675;

function parseEbmlInfo(buf: Buffer): number | null {
  let scale = 1_000_000;
  let duration: number | null = null;
  let p = 0;
  while (p < buf.length) {
    const id = readEbmlId(buf, p);
    if (!id) break;
    const sz = readEbmlSize(buf, p + id.len);
    if (!sz || sz.size < 0) break;
    const body = p + id.len + sz.len;
    const next = body + sz.size;
    if (next > buf.length) break;
    if (id.id === 0x2ad7b1 && sz.size > 0 && sz.size <= 8) scale = readEbmlUint(buf, body, sz.size);
    else if (id.id === 0x4489) duration = readEbmlFloat(buf, body, sz.size);
    p = next;
  }
  if (duration === null || !Number.isFinite(duration) || duration <= 0 || scale <= 0) return null;
  return ms((duration * scale) / 1_000_000_000);
}

function parseEbmlTracks(buf: Buffer): { width: number; height: number } | null {
  let p = 0;
  while (p < buf.length) {
    const id = readEbmlId(buf, p);
    if (!id) break;
    const sz = readEbmlSize(buf, p + id.len);
    if (!sz || sz.size < 0) break;
    const body = p + id.len + sz.len;
    const next = body + sz.size;
    if (next > buf.length) break;
    if (id.id === 0xae) {
      let trackType = 0;
      let videoSlice: Buffer | null = null;
      let q = body;
      while (q < next) {
        const cid = readEbmlId(buf, q);
        if (!cid) break;
        const csz = readEbmlSize(buf, q + cid.len);
        if (!csz || csz.size < 0) break;
        const cbody = q + cid.len + csz.len;
        const cnext = cbody + csz.size;
        if (cnext > next) break;
        if (cid.id === 0x83 && csz.size > 0 && csz.size <= 4) trackType = readEbmlUint(buf, cbody, csz.size);
        else if (cid.id === 0xe0) videoSlice = buf.subarray(cbody, cnext);
        q = cnext;
      }
      if (trackType === 1 && videoSlice) {
        let pixelW = 0;
        let pixelH = 0;
        let displayW = 0;
        let displayH = 0;
        let displayUnit = 0;
        let v = 0;
        while (v < videoSlice.length) {
          const vid = readEbmlId(videoSlice, v);
          if (!vid) break;
          const vsz = readEbmlSize(videoSlice, v + vid.len);
          if (!vsz || vsz.size < 0) break;
          const vbody = v + vid.len + vsz.len;
          const vnext = vbody + vsz.size;
          if (vnext > videoSlice.length) break;
          if (vsz.size > 0 && vsz.size <= 4) {
            const val = readEbmlUint(videoSlice, vbody, vsz.size);
            if (vid.id === 0xb0) pixelW = val;
            else if (vid.id === 0xba) pixelH = val;
            else if (vid.id === 0x54b0) displayW = val;
            else if (vid.id === 0x54ba) displayH = val;
            else if (vid.id === 0x54b2) displayUnit = val;
          }
          v = vnext;
        }
        const resolved = dims(pixelW, pixelH) ?? (displayUnit === 0 ? dims(displayW, displayH) : null);
        if (resolved) return resolved;
      }
    }
    p = next;
  }
  return null;
}

function parseEbmlSeekHead(buf: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  let p = 0;
  while (p < buf.length) {
    const id = readEbmlId(buf, p);
    if (!id) break;
    const sz = readEbmlSize(buf, p + id.len);
    if (!sz || sz.size < 0) break;
    const body = p + id.len + sz.len;
    const next = body + sz.size;
    if (next > buf.length) break;
    if (id.id === 0x4dbb) {
      let seekId: number | undefined;
      let seekPos: number | undefined;
      let q = body;
      while (q < next) {
        const cid = readEbmlId(buf, q);
        if (!cid) break;
        const csz = readEbmlSize(buf, q + cid.len);
        if (!csz || csz.size < 0) break;
        const cbody = q + cid.len + csz.len;
        const cnext = cbody + csz.size;
        if (cnext > next) break;
        if (cid.id === 0x53ab && csz.size > 0 && csz.size <= 4) seekId = readEbmlUint(buf, cbody, csz.size);
        else if (cid.id === 0x53ac && csz.size > 0 && csz.size <= 8) seekPos = readEbmlUint(buf, cbody, csz.size);
        q = cnext;
      }
      if (seekId !== undefined && seekPos !== undefined && !map.has(seekId)) map.set(seekId, seekPos);
    }
    p = next;
  }
  return map;
}

async function ebmlVideoMeta(src: ByteSource): Promise<MediaMetadata> {
  const head = await src.read(0, 64);
  const firstId = readEbmlId(head, 0);
  if (!firstId || firstId.id !== EBML_HEADER_ID) return {};
  const firstSz = readEbmlSize(head, firstId.len);
  if (!firstSz || firstSz.size < 0) return {};

  let offset = firstId.len + firstSz.len + firstSz.size;
  let segBodyStart = -1;
  let segEnd = src.size;
  for (let guard = 0; guard < 16 && offset < src.size; guard += 1) {
    const h = await src.read(offset, 16);
    const id = readEbmlId(h, 0);
    if (!id) return {};
    const sz = readEbmlSize(h, id.len);
    if (!sz) return {};
    const body = offset + id.len + sz.len;
    if (id.id === EBML_SEGMENT_ID) {
      segBodyStart = body;
      segEnd = sz.size < 0 ? src.size : Math.min(src.size, body + sz.size);
      break;
    }
    if (sz.size < 0) return {};
    offset = body + sz.size;
  }
  if (segBodyStart < 0) return {};

  const out: MediaMetadata = {};
  const seekPositions = new Map<number, number>();
  let gotInfo = false;
  let gotTracks = false;

  const readElementAt = async (at: number, expectedId?: number): Promise<{ id: number; body: Buffer } | null> => {
    const h = await src.read(at, 16);
    const id = readEbmlId(h, 0);
    if (!id || (expectedId !== undefined && id.id !== expectedId)) return null;
    const sz = readEbmlSize(h, id.len);
    if (!sz || sz.size <= 0 || sz.size > 4 * 1024 * 1024) return null;
    const body = await src.read(at + id.len + sz.len, sz.size);
    return { id: id.id, body };
  };

  let cur = segBodyStart;
  for (let guard = 0; guard < 128 && cur < segEnd; guard += 1) {
    const h = await src.read(cur, 16);
    const id = readEbmlId(h, 0);
    if (!id) break;
    const sz = readEbmlSize(h, id.len);
    if (!sz) break;
    const bodyAt = cur + id.len + sz.len;
    if (id.id === EBML_CLUSTER_ID) break;
    if (sz.size < 0) break;
    if (id.id === EBML_SEEKHEAD_ID && sz.size <= 256 * 1024) {
      for (const [k, v] of parseEbmlSeekHead(await src.read(bodyAt, sz.size))) {
        if (!seekPositions.has(k)) seekPositions.set(k, v);
      }
    } else if (id.id === EBML_INFO_ID && !gotInfo && sz.size <= 256 * 1024) {
      gotInfo = true;
      const d = parseEbmlInfo(await src.read(bodyAt, sz.size));
      if (d !== null) out.durationMs = d;
    } else if (id.id === EBML_TRACKS_ID && !gotTracks && sz.size <= 2 * 1024 * 1024) {
      gotTracks = true;
      const d = parseEbmlTracks(await src.read(bodyAt, sz.size));
      if (d) {
        out.width = d.width;
        out.height = d.height;
      }
    }
    if (gotInfo && gotTracks) break;
    cur = bodyAt + sz.size;
  }

  // Some muxers place Info or Tracks after Clusters and point to them via SeekHead.
  if (!gotInfo && seekPositions.has(EBML_INFO_ID)) {
    const el = await readElementAt(segBodyStart + seekPositions.get(EBML_INFO_ID)!, EBML_INFO_ID);
    if (el) {
      const d = parseEbmlInfo(el.body);
      if (d !== null) out.durationMs = d;
    }
  }
  if (!gotTracks && seekPositions.has(EBML_TRACKS_ID)) {
    const el = await readElementAt(segBodyStart + seekPositions.get(EBML_TRACKS_ID)!, EBML_TRACKS_ID);
    if (el) {
      const d = parseEbmlTracks(el.body);
      if (d) {
        out.width = d.width;
        out.height = d.height;
      }
    }
  }
  return out;
}

async function videoMeta(src: ByteSource, ext: string): Promise<MediaMetadata> {
  const head = await src.read(0, 12);
  if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
    return ebmlVideoMeta(src);
  }
  if (head.length >= 8 && head.toString('latin1', 4, 8) === 'ftyp') {
    return mp4VideoMeta(src);
  }
  if (ext === 'webm' || ext === 'mkv') return ebmlVideoMeta(src);
  if (ext === 'mp4' || ext === 'mov' || ext === 'm4v') return mp4VideoMeta(src);
  return {};
}

// --- audio durations -----------------------------------------------------------------------------

export async function wavDurationMs(src: ByteSource): Promise<number | null> {
  const head = await src.read(0, 12);
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let byteRate = 0;
  for (let guard = 0; guard < 64 && offset + 8 <= src.size; guard += 1) {
    const chunk = await src.read(offset, 8);
    if (chunk.length < 8) break;
    const id = chunk.toString('latin1', 0, 4);
    const size = chunk.readUInt32LE(4);
    if (id === 'fmt ') {
      const fmt = await src.read(offset + 8, 16);
      if (fmt.length >= 12) byteRate = fmt.readUInt32LE(8);
    } else if (id === 'data') {
      if (!byteRate) return null;
      const available = src.size - (offset + 8);
      const data = size === 0xffffffff || size > available ? available : size;
      return ms(data / byteRate);
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** Bytes an ID3v2 tag takes at the start (0 when there is none). */
async function id3v2Length(src: ByteSource): Promise<number> {
  const h = await src.read(0, 10);
  if (h.length < 10 || h.toString('latin1', 0, 3) !== 'ID3') return 0;
  const size = ((h[6]! & 0x7f) << 21) | ((h[7]! & 0x7f) << 14) | ((h[8]! & 0x7f) << 7) | (h[9]! & 0x7f);
  return 10 + size + (h[5]! & 0x10 ? 10 : 0);
}

export async function flacDurationMs(src: ByteSource): Promise<number | null> {
  const start = await id3v2Length(src);
  const b = await src.read(start, 26);
  if (b.length < 26 || b.toString('latin1', 0, 4) !== 'fLaC' || (b[4]! & 0x7f) !== 0) return null;
  const rate = (b[18]! << 12) | (b[19]! << 4) | (b[20]! >> 4);
  const total = (b[21]! & 0x0f) * 2 ** 32 + b.readUInt32BE(22);
  return rate ? ms(total / rate) : null;
}

export async function oggDurationMs(src: ByteSource): Promise<number | null> {
  const head = await src.read(0, 512);
  if (head.toString('latin1', 0, 4) !== 'OggS') return null;
  let rate = 0;
  let preSkip = 0;
  const opus = head.indexOf('OpusHead', 0, 'latin1');
  const vorbis = head.indexOf('\u0001vorbis', 0, 'latin1');
  if (opus >= 0 && opus + 12 <= head.length) {
    rate = 48_000; // Opus granule positions always count 48 kHz samples
    preSkip = head.readUInt16LE(opus + 10);
  } else if (vorbis >= 0 && vorbis + 16 <= head.length) {
    rate = head.readUInt32LE(vorbis + 12);
  } else {
    const flac = head.indexOf('\u007fFLAC', 0, 'latin1');
    if (flac >= 0 && flac + 9 + 4 + 26 <= head.length) {
      const si = flac + 13 + 4; // "\x7fFLAC" + version(2) + header count(2) + "fLaC" + block header(4)
      rate = (head[si + 10]! << 12) | (head[si + 11]! << 4) | (head[si + 12]! >> 4);
    }
  }
  if (!rate) return null;
  const tailLen = Math.min(src.size, 65_536);
  const tail = await src.read(src.size - tailLen, tailLen);
  const last = tail.lastIndexOf('OggS', tail.length, 'latin1');
  if (last < 0 || last + 14 > tail.length) return null;
  const granule = Number(tail.readBigInt64LE(last + 6));
  if (granule <= 0) return null;
  return ms((granule - preSkip) / rate);
}

const MP3_BITRATES: Record<string, number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_RATES: Record<number, number[]> = { 1: [44100, 48000, 32000], 2: [22050, 24000, 16000], 25: [11025, 12000, 8000] };

export interface Mp3Frame {
  version: 1 | 2 | 25;
  layer: 1 | 2 | 3;
  bitrateKbps: number;
  sampleRate: number;
  mono: boolean;
  samplesPerFrame: number;
}

/** The MPEG audio frame header at `b[i]`, or null. */
export function mp3FrameAt(b: Buffer, i: number): Mp3Frame | null {
  if (i + 4 > b.length || b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return null;
  const vBits = (b[i + 1]! >> 3) & 3;
  const lBits = (b[i + 1]! >> 1) & 3;
  if (vBits === 1 || lBits === 0) return null;
  const version = vBits === 3 ? 1 : vBits === 2 ? 2 : 25;
  const layer = (4 - lBits) as 1 | 2 | 3;
  const bIdx = b[i + 2]! >> 4;
  const rIdx = (b[i + 2]! >> 2) & 3;
  if (bIdx === 0 || bIdx === 15 || rIdx === 3) return null;
  const bitrateKbps = MP3_BITRATES[`${version === 1 ? 1 : 2}-${layer}`]![bIdx]!;
  const sampleRate = MP3_RATES[version]![rIdx]!;
  const mono = b[i + 3]! >> 6 === 3;
  const samplesPerFrame = layer === 1 ? 384 : layer === 2 ? 1152 : version === 1 ? 1152 : 576;
  return { version, layer, bitrateKbps, sampleRate, mono, samplesPerFrame };
}

export async function mp3DurationMs(src: ByteSource): Promise<number | null> {
  const start = await id3v2Length(src);
  const scan = await src.read(start, 64 * 1024);
  let at = -1;
  let frame: Mp3Frame | null = null;
  for (let i = 0; i + 4 <= scan.length; i += 1) {
    frame = mp3FrameAt(scan, i);
    if (frame) {
      at = i;
      break;
    }
  }
  if (!frame || at < 0) return null;
  const side = frame.version === 1 ? (frame.mono ? 17 : 32) : frame.mono ? 9 : 17;
  const xing = at + 4 + side;
  const tag = scan.toString('latin1', xing, xing + 4);
  if ((tag === 'Xing' || tag === 'Info') && xing + 12 <= scan.length && scan.readUInt32BE(xing + 4) & 1) {
    return ms((scan.readUInt32BE(xing + 8) * frame.samplesPerFrame) / frame.sampleRate);
  }
  const vbri = at + 4 + 32;
  if (scan.toString('latin1', vbri, vbri + 4) === 'VBRI' && vbri + 18 <= scan.length) {
    return ms((scan.readUInt32BE(vbri + 14) * frame.samplesPerFrame) / frame.sampleRate);
  }
  const tail = await src.read(src.size - 128, 3);
  const audio = src.size - start - at - (tail.toString('latin1') === 'TAG' ? 128 : 0);
  return ms((audio * 8) / (frame.bitrateKbps * 1000));
}

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** Raw ADTS AAC duration, walking frame headers (up to a bounded sample for very large files). */
export async function aacDurationMs(src: ByteSource): Promise<number | null> {
  const start = await id3v2Length(src);
  let offset = start;
  let frames = 0;
  let samples = 0;
  let sampleRate = 0;
  let bufStart = 0;
  let buf: Buffer = Buffer.alloc(0);
  const MAX_SCAN_BYTES = 16 * 1024 * 1024;
  const scanLimit = Math.min(src.size, start + MAX_SCAN_BYTES);

  while (offset + 7 <= scanLimit && frames < 100_000) {
    if (offset < bufStart || offset + 7 > bufStart + buf.length) {
      bufStart = offset;
      buf = await src.read(offset, Math.min(64 * 1024, scanLimit - offset));
      if (buf.length < 7) break;
    }
    const i = offset - bufStart;
    if (buf[i] !== 0xff || (buf[i + 1]! & 0xf6) !== 0xf0) break;
    const rateIdx = (buf[i + 2]! >> 2) & 0x0f;
    const rate = ADTS_SAMPLE_RATES[rateIdx];
    if (!rate) break;
    const frameLen = ((buf[i + 3]! & 0x03) << 11) | (buf[i + 4]! << 3) | (buf[i + 5]! >> 5);
    if (frameLen < 7 || offset + frameLen > src.size) break;
    if (sampleRate === 0) sampleRate = rate;
    else if (rate !== sampleRate) break;
    const blocks = (buf[i + 6]! & 0x03) + 1;
    samples += blocks * 1024;
    frames += 1;
    offset += frameLen;
  }

  // Require at least two chained frames, or one frame that spans the whole payload.
  if (sampleRate === 0 || (frames < 2 && offset !== src.size)) return null;
  if (offset < src.size && scanLimit < src.size && offset > start) {
    // Very large file: extrapolate from the scanned prefix.
    const scannedBytes = offset - start;
    const totalBytes = src.size - start;
    return ms(((samples / sampleRate) * totalBytes) / scannedBytes);
  }
  return ms(samples / sampleRate);
}

const DURATION_BY_EXT: Record<string, (src: ByteSource) => Promise<number | null>> = {
  wav: wavDurationMs,
  flac: flacDurationMs,
  ogg: oggDurationMs,
  opus: oggDurationMs,
  oga: oggDurationMs,
  mp3: mp3DurationMs,
  m4a: mp4DurationMs,
  mp4: mp4DurationMs,
  m4v: mp4DurationMs,
  mov: mp4DurationMs,
  aac: aacDurationMs,
  webm: async (src) => (await ebmlVideoMeta(src)).durationMs ?? null,
  mkv: async (src) => (await ebmlVideoMeta(src)).durationMs ?? null,
};

/** Duration in ms from the file's headers, chosen by extension; null when unreadable. */
export async function audioDurationMs(src: ByteSource, ext: string): Promise<number | null> {
  const parse = DURATION_BY_EXT[ext.toLowerCase().replace(/^\./, '')];
  if (!parse) return null;
  try {
    return await parse(src);
  } catch {
    return null;
  }
}

/** `audioDurationMs` for a file on disk. */
export async function fileDurationMs(file: string): Promise<number | null> {
  const ext = extensionOf(file);
  if (!DURATION_BY_EXT[ext]) return null;
  const src = await fileSource(file);
  try {
    return await audioDurationMs(src, ext);
  } finally {
    await src.close();
  }
}

// --- unified entry points ------------------------------------------------------------------------

/**
 * Read metadata for a media asset from its headers, shaped to its kind:
 * - `image`: `{ width, height }`
 * - `video`: `{ width?, height?, durationMs? }`
 * - `audio`: `{ durationMs? }`
 * - `text` / `other`: `{}`
 */
export async function readMediaMeta(src: ByteSource, kind: AssetKind, ext: string): Promise<MediaMetadata> {
  const cleanExt = ext.toLowerCase().replace(/^\./, '');
  try {
    if (kind === 'image') {
      const d = await imageDimensions(src, cleanExt);
      return d ? { width: d.width, height: d.height } : {};
    }
    if (kind === 'video') {
      const m = await videoMeta(src, cleanExt);
      const out: MediaMetadata = {};
      if (m.width !== undefined && m.height !== undefined) {
        out.width = m.width;
        out.height = m.height;
      }
      if (m.durationMs !== undefined) out.durationMs = m.durationMs;
      return out;
    }
    if (kind === 'audio') {
      const d = await audioDurationMs(src, cleanExt);
      return d !== null ? { durationMs: d } : {};
    }
  } catch {
    // Truncated or malformed file: report nothing rather than failing pack loading.
  }
  return {};
}

/** `readMediaMeta` for a file on disk. Kind defaults to `assetKindFor(file)`. */
export async function readFileMediaMeta(file: string, kind: AssetKind = assetKindFor(file)): Promise<MediaMetadata> {
  if (kind !== 'image' && kind !== 'video' && kind !== 'audio') return {};
  let src: (ByteSource & { close(): Promise<void> }) | undefined;
  try {
    src = await fileSource(file);
    return await readMediaMeta(src, kind, extensionOf(file));
  } catch {
    return {};
  } finally {
    await src?.close().catch(() => undefined);
  }
}
