/**
 * `sdk.videos.join`: clips the character made (its home `videos/`) put end to end into one MP4, so
 * chained parts (each started on the last one's `lastFrame`) reach the user as one video.
 *
 * - Needs ffmpeg and ffprobe on the server's PATH (CAPABILITY_FAILED `no-ffmpeg` without).
 * - Parts that match (same video codec, size, frame rate and pixel format; same audio codec, rate
 *   and channels, or no audio in any) are joined with the concat demuxer and `-c copy`: fast and
 *   lossless. Anything else is re-encoded (H.264 + AAC) at the first part's size and frame rate.
 * - `trimSeams: true` drops the first frame of every part after the first (and as much sound): for
 *   keyframed parts, where a part starts on the frame the one before ended on. It always re-encodes.
 * - Runs on the CPU, not the GPU queue, and counts against no daily limit; one join at a time.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';
import { prune } from './images.js';
import { KEEP_VIDEOS, VIDEOS_DIR } from './videos.js';

export const JOIN_PARTS_MIN = 2;
export const JOIN_PARTS_MAX = 12;
/** The most a joined clip may weigh: what a message may attach. */
export const MAX_JOINED_BYTES = 50 * 1024 * 1024;
const JOIN_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30 * 1000;

export interface JoinedVideo {
  source: 'home';
  path: string;
  kind: 'video';
  mime: 'video/mp4';
  bytes: number;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface VideoJoinDeps {
  homeDir(ref: string): string;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  /** Runs a command. Default: spawn, output kept, killed after timeoutMs. */
  run?: (cmd: string, args: string[], timeoutMs: number) => Promise<RunResult>;
  /** Whether a command is on PATH. */
  has?: (cmd: string) => boolean;
  now?: () => number;
}

/** `join(parts, { id?, trimSeams? })` checked: the parts as home paths under `videos/`, the id and whether to trim seams. */
export function parseJoinRequest(partsArg: unknown, optsArg: unknown): { parts: string[]; id: string; trimSeams: boolean } {
  if (!Array.isArray(partsArg)) throw new RpError('INVALID_ARGUMENT', 'join expects (parts: Array<AssetRef | string>, { id?, trimSeams? })');
  if (partsArg.length < JOIN_PARTS_MIN || partsArg.length > JOIN_PARTS_MAX) {
    throw new RpError('INVALID_ARGUMENT', `join takes ${JOIN_PARTS_MIN} to ${JOIN_PARTS_MAX} clips`);
  }
  const parts = partsArg.map((p, i) => {
    let rel: string | undefined;
    if (typeof p === 'string') rel = p.startsWith(HOME_ASSET_PREFIX) ? p.slice(HOME_ASSET_PREFIX.length) : p;
    else if (p && typeof p === 'object' && typeof (p as { path?: unknown }).path === 'string') {
      const ref = p as { path: string; source?: unknown };
      if (ref.source !== undefined && ref.source !== 'home') throw new RpError('INVALID_ARGUMENT', `parts[${i}] must be a clip in your home (videos/…), not a ${String(ref.source)} file`);
      rel = ref.path.startsWith(HOME_ASSET_PREFIX) ? ref.path.slice(HOME_ASSET_PREFIX.length) : ref.path;
    }
    const norm = rel === undefined ? undefined : path.posix.normalize(rel.replace(/\\/g, '/'));
    if (!norm || !norm.startsWith(`${VIDEOS_DIR}/`) || norm.includes('/../') || !/\.mp4$/i.test(norm)) {
      throw new RpError('INVALID_ARGUMENT', `parts[${i}] must be a clip sdk.videos made: its file, or a "videos/….mp4" path in your home`);
    }
    return norm;
  });
  let id = 'joined';
  let trimSeams = false;
  const o = optsArg;
  if (o !== undefined && o !== null) {
    if (typeof o !== 'object' || Array.isArray(o)) throw new RpError('INVALID_ARGUMENT', 'join options must be { id?, trimSeams? }');
    const trim = (o as { trimSeams?: unknown }).trimSeams;
    if (trim !== undefined && trim !== null && typeof trim !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'trimSeams must be a boolean');
    trimSeams = trim === true;
    const raw = (o as { id?: unknown }).id;
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().length > 64) throw new RpError('INVALID_ARGUMENT', 'id must be a string of 1 to 64 characters');
      id = raw.trim();
    }
  }
  return { parts, id, trimSeams };
}

/** What a part's streams must share for a lossless join. */
interface Streams {
  video: string;
  audio: string | null;
  width: number;
  height: number;
  fps: string;
}

/** The parsed ffprobe JSON of one part: its first video and audio streams. */
export function probeStreams(json: string): Streams | undefined {
  let data: { streams?: Array<Record<string, unknown>> };
  try {
    data = JSON.parse(json) as typeof data;
  } catch {
    return undefined;
  }
  const streams = data.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video');
  if (!v) return undefined;
  const a = streams.find((s) => s.codec_type === 'audio');
  return {
    video: `${String(v.codec_name)}/${String(v.pix_fmt)}`,
    audio: a ? `${String(a.codec_name)}/${String(a.sample_rate)}/${String(a.channels)}` : null,
    width: Number(v.width),
    height: Number(v.height),
    fps: String(v.r_frame_rate ?? v.avg_frame_rate ?? ''),
  };
}

/**
 * The `ffmpeg` arguments of a re-encode at the first part's size and frame rate. With `trimSeams`,
 * every part after the first loses its first frame (and one frame's length of sound).
 */
export function reencodeArgs(files: readonly string[], first: Streams, withAudio: boolean, out: string, trimSeams = false): string[] {
  const { width: w, height: h } = first;
  const fps = /^\d+(\/\d+)?$/.test(first.fps) && !first.fps.startsWith('0') ? first.fps : '24';
  const [num, den = '1'] = fps.split('/');
  const frameSeconds = (Number(den) / Number(num)).toFixed(6);
  const filters = files.map((_, i) => {
    const trim = trimSeams && i > 0;
    const v = `[${i}:v]${trim ? 'trim=start_frame=1,setpts=PTS-STARTPTS,' : ''}scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${i}]`;
    const a = withAudio ? `;[${i}:a]${trim ? `atrim=start=${frameSeconds},asetpts=PTS-STARTPTS,` : ''}aresample=48000,aformat=channel_layouts=stereo[a${i}]` : '';
    return v + a;
  });
  const inputs = files.map((_, i) => (withAudio ? `[v${i}][a${i}]` : `[v${i}]`)).join('');
  const graph = `${filters.join(';')};${inputs}concat=n=${files.length}:v=1:a=${withAudio ? 1 : 0}${withAudio ? '[v][a]' : '[v]'}`;
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...files.flatMap((f) => ['-i', f]),
    '-filter_complex', graph,
    '-map', '[v]', ...(withAudio ? ['-map', '[a]'] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    ...(withAudio ? ['-c:a', 'aac', '-b:a', '160k'] : []),
    '-movflags', '+faststart', out,
  ];
}

export class VideoJoinService {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: VideoJoinDeps) {}

  /** `sdk.videos.join(parts, opts)` as called: checked, then joined. */
  request(partsArg: unknown, optsArg: unknown, characterRef: string): Promise<JoinedVideo> {
    const { parts, id, trimSeams } = parseJoinRequest(partsArg, optsArg);
    return this.join(parts, id, characterRef, trimSeams);
  }

  /** Join the parts into one clip in the character's home; one join at a time. */
  join(parts: readonly string[], id: string, characterRef: string, trimSeams = false): Promise<JoinedVideo> {
    const next = this.chain.then(() => this.make(parts, id, characterRef, trimSeams));
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async make(parts: readonly string[], id: string, characterRef: string, trimSeams: boolean): Promise<JoinedVideo> {
    const has = this.deps.has ?? onPath;
    if (!has('ffmpeg') || !has('ffprobe')) {
      throw new RpError('CAPABILITY_FAILED', 'sdk.videos.join needs ffmpeg and ffprobe on the server, and they were not found; ask the user to install ffmpeg', { reason: 'no-ffmpeg' });
    }
    const home = this.deps.homeDir(characterRef);
    const files = await Promise.all(
      parts.map(async (rel, i) => {
        const file = path.join(home, ...rel.split('/'));
        const stat = await fs.promises.stat(file).catch(() => undefined);
        if (!stat?.isFile()) throw new RpError('INVALID_ARGUMENT', `parts[${i}] "${rel}" is not a clip in your home (it may have been pruned)`);
        return file;
      }),
    );
    const run = this.deps.run ?? spawnCapture;
    const probes = await Promise.all(
      files.map(async (file, i) => {
        const r = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels', '-of', 'json', file], PROBE_TIMEOUT_MS);
        const s = r.code === 0 ? probeStreams(r.stdout) : undefined;
        if (!s) throw new RpError('CAPABILITY_FAILED', `parts[${i}] "${parts[i]}" could not be read as a video${r.stderr ? `: ${tail(r.stderr)}` : ''}`, { reason: 'failed' });
        return s;
      }),
    );
    const first = probes[0]!;
    const same = probes.every((p) => p.video === first.video && p.audio === first.audio && p.width === first.width && p.height === first.height && p.fps === first.fps);

    const stamp = new Date((this.deps.now ?? Date.now)()).toISOString().replace(/[:.]/g, '-');
    const slug = id.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'joined';
    const rel = `${VIDEOS_DIR}/${stamp}-${slug}-${randomBytes(4).toString('hex')}.mp4`;
    const out = path.join(home, ...rel.split('/'));
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rp-join-'));
    const partial = path.join(tmp, 'joined.mp4');
    try {
      let result: RunResult;
      if (same && !trimSeams) {
        const list = path.join(tmp, 'parts.txt');
        await fs.promises.writeFile(list, files.map((f) => `file '${f.replace(/'/g, `'\\''`)}'`).join('\n') + '\n');
        result = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', partial], JOIN_TIMEOUT_MS);
      } else {
        const withAudio = probes.every((p) => p.audio !== null);
        this.deps.logger.info(`[videos] join: ${trimSeams ? 'trimming the seams of' : 'the parts differ,'} ${files.length} parts, re-encoding${withAudio ? '' : ' without sound (a part has none)'}`);
        result = await run('ffmpeg', reencodeArgs(files, first, withAudio, partial, trimSeams), JOIN_TIMEOUT_MS);
      }
      if (result.code !== 0) throw new RpError('CAPABILITY_FAILED', `The clips could not be joined${result.stderr ? `: ${tail(result.stderr)}` : ''}`, { reason: 'failed' });
      const stat = await fs.promises.stat(partial).catch(() => undefined);
      if (!stat || stat.size === 0) throw new RpError('CAPABILITY_FAILED', 'The clips could not be joined: ffmpeg wrote nothing', { reason: 'failed' });
      if (stat.size > MAX_JOINED_BYTES) throw new RpError('CAPABILITY_FAILED', `The joined clip is over ${MAX_JOINED_BYTES / 1024 / 1024} MB, too big to send; join fewer parts`, { reason: 'too-large' });
      await fs.promises.mkdir(path.dirname(out), { recursive: true });
      await fs.promises.copyFile(partial, out);
      void prune(path.dirname(out), KEEP_VIDEOS, '.mp4');
      this.deps.logger.info(`[videos] joined ${files.length} clips for ${characterRef} into ${rel} (${same ? 'copied' : 're-encoded'}, ${stat.size} bytes)`);
      return { source: 'home', path: rel, kind: 'video', mime: 'video/mp4', bytes: stat.size };
    } finally {
      await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function tail(s: string): string {
  return s.trim().split('\n').slice(-3).join(' ').slice(0, 300);
}

function onPath(cmd: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function spawnCapture(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-8000)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}
