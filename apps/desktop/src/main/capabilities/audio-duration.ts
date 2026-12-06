/**
 * How long an audio file plays, read from its headers: WAV, FLAC, Ogg (Vorbis, Opus), MP3 (Xing/Info
 * or VBRI header, else a constant-bitrate estimate) and MP4/M4A (`mvhd`). `sdk.media.analyze` and the
 * crossfade timing of `sdk.media.playPlaylist` use it. Nothing is decoded; formats it cannot read
 * (raw ADTS `.aac`, WebM) give `null`, and the caller may ask `ffprobe` instead.
 *
 * Pure apart from `fileReader`: the parsers take a random-access `read(offset, length)`.
 */
import * as fs from 'node:fs/promises';

export interface ByteSource {
  size: number;
  /** Up to `length` bytes at `offset` (fewer at the end of the file). */
  read(offset: number, length: number): Promise<Buffer>;
}

export function bufferSource(buf: Buffer): ByteSource {
  return { size: buf.length, read: async (offset, length) => buf.subarray(Math.max(0, offset), Math.max(0, offset) + length) };
}

/** A `ByteSource` over a file; `close` when done. */
export async function fileSource(file: string): Promise<ByteSource & { close(): Promise<void> }> {
  const handle = await fs.open(file, 'r');
  const { size } = await handle.stat();
  return {
    size,
    read: async (offset, length) => {
      const len = Math.max(0, Math.min(length, size - offset));
      const buf = Buffer.alloc(len);
      if (len > 0) await handle.read(buf, 0, len, offset);
      return buf;
    },
    close: () => handle.close(),
  };
}

const ms = (seconds: number): number | null => (Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);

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
  // The last page's granule position is the stream's length in samples.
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
  // A Xing/Info (or VBRI) header in the first frame counts the frames exactly.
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
  // Constant bitrate: the audio bytes over the bitrate, without a trailing ID3v1 tag.
  const tail = await src.read(src.size - 128, 3);
  const audio = src.size - start - at - (tail.toString('latin1') === 'TAG' ? 128 : 0);
  return ms((audio * 8) / (frame.bitrateKbps * 1000));
}

export async function mp4DurationMs(src: ByteSource): Promise<number | null> {
  const box = async (offset: number): Promise<{ type: string; size: number; header: number } | null> => {
    const h = await src.read(offset, 16);
    if (h.length < 8) return null;
    let size = h.readUInt32BE(0);
    let header = 8;
    if (size === 1) {
      if (h.length < 16) return null;
      size = Number(h.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) size = src.size - offset;
    if (size < header) return null;
    return { type: h.toString('latin1', 4, 8), size, header };
  };
  const find = async (from: number, to: number, type: string): Promise<{ offset: number; size: number; header: number } | null> => {
    for (let offset = from, guard = 0; offset + 8 <= to && guard < 256; guard += 1) {
      const b = await box(offset);
      if (!b) return null;
      if (b.type === type) return { offset, size: b.size, header: b.header };
      offset += b.size;
    }
    return null;
  };
  const moov = await find(0, src.size, 'moov');
  if (!moov) return null;
  const mvhd = await find(moov.offset + moov.header, moov.offset + moov.size, 'mvhd');
  if (!mvhd) return null;
  const d = await src.read(mvhd.offset + mvhd.header, 32);
  if (d.length < 20) return null;
  const v1 = d[0] === 1;
  if (v1 && d.length < 32) return null;
  const timescale = v1 ? d.readUInt32BE(20) : d.readUInt32BE(12);
  const duration = v1 ? Number(d.readBigUInt64BE(24)) : d.readUInt32BE(16);
  return timescale ? ms(duration / timescale) : null;
}

const BY_EXT: Record<string, (src: ByteSource) => Promise<number | null>> = {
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
};

/** Duration in ms from the file's headers, chosen by extension; null when the format is not read here or the headers make no sense. */
export async function audioDurationMs(src: ByteSource, ext: string): Promise<number | null> {
  const parse = BY_EXT[ext.toLowerCase().replace(/^\./, '')];
  if (!parse) return null;
  try {
    return await parse(src);
  } catch {
    return null;
  }
}

/** `audioDurationMs` for a file on disk. */
export async function fileDurationMs(file: string): Promise<number | null> {
  const ext = file.split('.').pop() ?? '';
  if (!BY_EXT[ext.toLowerCase()]) return null;
  const src = await fileSource(file);
  try {
    return await audioDurationMs(src, ext);
  } finally {
    await src.close();
  }
}
