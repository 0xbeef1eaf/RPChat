/**
 * `sdk.videos.join` against a fake ffmpeg / ffprobe: request checks, the lossless concat when the
 * parts match, the re-encode when they do not, and the failures.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VideoJoinService, parseJoinRequest, probeStreams, type RunResult } from './video-join.js';

const logger = { info: () => undefined, warn: () => undefined };

const probe = (o: { width?: number; height?: number; fps?: string; audio?: boolean } = {}) =>
  JSON.stringify({
    streams: [
      { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: o.width ?? 544, height: o.height ?? 768, r_frame_rate: o.fps ?? '24/1' },
      ...(o.audio === false ? [] : [{ codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2 }]),
    ],
  });

describe('parseJoinRequest', () => {
  it('takes clip files and home paths, in order', () => {
    expect(
      parseJoinRequest([{ source: 'home', path: 'videos/a.mp4', kind: 'video' }, 'home:videos/b.mp4', 'videos/c.mp4'], { id: 'beach walk' }),
    ).toEqual({ parts: ['videos/a.mp4', 'videos/b.mp4', 'videos/c.mp4'], id: 'beach walk', trimSeams: false });
    expect(parseJoinRequest(['videos/a.mp4', 'videos/b.mp4'], undefined).id).toBe('joined');
  });

  it('rejects anything but 2..12 clips in the home videos/', () => {
    expect(() => parseJoinRequest(['videos/a.mp4'], undefined)).toThrow(/2 to 12/);
    expect(() => parseJoinRequest(Array(13).fill('videos/a.mp4'), undefined)).toThrow(/2 to 12/);
    expect(() => parseJoinRequest('videos/a.mp4', undefined)).toThrow(/join expects/);
    expect(() => parseJoinRequest(['videos/a.mp4', 'images/b.png'], undefined)).toThrow(/parts\[1\]/);
    expect(() => parseJoinRequest(['videos/a.mp4', 'videos/../secrets.mp4'], undefined)).toThrow(/parts\[1\]/);
    expect(() => parseJoinRequest(['videos/a.mp4', { source: 'pack', path: 'videos/b.mp4' }], undefined)).toThrow(/home/);
    expect(() => parseJoinRequest(['videos/a.mp4', 'videos/b.mp4'], { id: 4 })).toThrow(/id/);
  });
});

describe('probeStreams', () => {
  it('reads the first video and audio stream', () => {
    expect(probeStreams(probe())).toEqual({ video: 'h264/yuv420p', audio: 'aac/44100/2', width: 544, height: 768, fps: '24/1' });
    expect(probeStreams(probe({ audio: false }))?.audio).toBeNull();
    expect(probeStreams('{"streams":[]}')).toBeUndefined();
    expect(probeStreams('nope')).toBeUndefined();
  });
});

describe('VideoJoinService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-join-test-'));
    fs.mkdirSync(path.join(dir, 'videos'), { recursive: true });
    for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(dir, 'videos', `${n}.mp4`), Buffer.alloc(100, n.charCodeAt(0)));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setup(o: { probes?: Record<string, string>; ffmpegFails?: boolean; has?: boolean; outBytes?: number } = {}) {
    const calls: Array<{ cmd: string; args: string[]; list?: string }> = [];
    const run = async (cmd: string, args: string[]): Promise<RunResult> => {
      if (cmd === 'ffprobe') {
        calls.push({ cmd, args });
        return { code: 0, stdout: o.probes?.[path.basename(args[args.length - 1]!)] ?? probe(), stderr: '' };
      }
      const i = args.indexOf('-i');
      const list = args.includes('concat') ? fs.readFileSync(args[i + 1]!, 'utf8') : undefined;
      calls.push({ cmd, args, ...(list ? { list } : {}) });
      if (o.ffmpegFails) return { code: 1, stdout: '', stderr: 'Error while opening encoder\nInvalid argument' };
      fs.writeFileSync(args[args.length - 1]!, Buffer.alloc(o.outBytes ?? 300, 7));
      return { code: 0, stdout: '', stderr: '' };
    };
    const service = new VideoJoinService({ homeDir: () => dir, logger, run, has: () => o.has ?? true, now: () => Date.parse('2026-12-13T21:00:00Z') });
    return { service, calls };
  }

  it('joins matching parts losslessly with the concat demuxer', async () => {
    const { service, calls } = setup();
    const out = await service.request([{ source: 'home', path: 'videos/a.mp4' }, 'videos/b.mp4', 'home:videos/c.mp4'], { id: 'Beach walk!' }, 'p/nyx');
    expect(out).toMatchObject({ source: 'home', kind: 'video', mime: 'video/mp4', bytes: 300 });
    expect(out.path).toMatch(/^videos\/2026-12-13T21-00-00-000Z-beach-walk-[0-9a-f]{8}\.mp4$/);
    expect(fs.statSync(path.join(dir, out.path)).size).toBe(300);
    const ffmpeg = calls.find((c) => c.cmd === 'ffmpeg')!;
    expect(ffmpeg.args).toEqual(expect.arrayContaining(['-f', 'concat', '-c', 'copy']));
    expect(ffmpeg.list!.trim().split('\n')).toEqual(['a', 'b', 'c'].map((n) => `file '${path.join(dir, 'videos', `${n}.mp4`)}'`));
  });

  it('re-encodes at the first part size when the parts differ, keeping the sound', async () => {
    const { service, calls } = setup({ probes: { 'b.mp4': probe({ width: 768, height: 512 }) } });
    await service.request(['videos/a.mp4', 'videos/b.mp4'], undefined, 'p/nyx');
    const ffmpeg = calls.find((c) => c.cmd === 'ffmpeg')!;
    expect(ffmpeg.args).not.toContain('copy');
    const graph = ffmpeg.args[ffmpeg.args.indexOf('-filter_complex') + 1]!;
    expect(graph).toContain('scale=544:768');
    expect(graph).toContain('concat=n=2:v=1:a=1[v][a]');
    expect(ffmpeg.args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-c:a', 'aac']));
  });

  it('trimSeams drops the first frame (and its sound) of every part after the first, re-encoding', async () => {
    const { service, calls } = setup();
    await service.request(['videos/a.mp4', 'videos/b.mp4', 'videos/c.mp4'], { trimSeams: true }, 'p/nyx');
    const ffmpeg = calls.find((c) => c.cmd === 'ffmpeg')!;
    expect(ffmpeg.args).not.toContain('copy');
    const graph = ffmpeg.args[ffmpeg.args.indexOf('-filter_complex') + 1]!;
    expect(graph).not.toMatch(/\[0:v\]trim/);
    expect(graph).toContain('[1:v]trim=start_frame=1,setpts=PTS-STARTPTS,');
    expect(graph).toContain('[2:v]trim=start_frame=1,');
    expect(graph).toMatch(/\[1:a\]atrim=start=0\.0\d+,asetpts=PTS-STARTPTS,/);
    expect(() => parseJoinRequest(['videos/a.mp4', 'videos/b.mp4'], { trimSeams: 'yes' })).toThrow(/trimSeams/);
  });

  it('re-encodes without sound when a part has none', async () => {
    const { service, calls } = setup({ probes: { 'a.mp4': probe({ audio: false }) } });
    await service.request(['videos/a.mp4', 'videos/b.mp4'], undefined, 'p/nyx');
    const ffmpeg = calls.find((c) => c.cmd === 'ffmpeg')!;
    expect(ffmpeg.args[ffmpeg.args.indexOf('-filter_complex') + 1]).toContain('concat=n=2:v=1:a=0[v]');
    expect(ffmpeg.args).not.toContain('[a]');
  });

  it('fails clearly: no ffmpeg, a missing part, ffmpeg errors, too big', async () => {
    await expect(setup({ has: false }).service.request(['videos/a.mp4', 'videos/b.mp4'], undefined, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'no-ffmpeg' } });
    await expect(setup().service.request(['videos/a.mp4', 'videos/gone.mp4'], undefined, 'p/nyx')).rejects.toThrow(/parts\[1\].*not a clip/);
    await expect(setup({ ffmpegFails: true }).service.request(['videos/a.mp4', 'videos/b.mp4'], undefined, 'p/nyx')).rejects.toThrow(/could not be joined: Error while opening encoder/);
    await expect(setup({ outBytes: 51 * 1024 * 1024 }).service.request(['videos/a.mp4', 'videos/b.mp4'], undefined, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'too-large' } });
    // Nothing half-made is left in videos/.
    expect(fs.readdirSync(path.join(dir, 'videos')).sort()).toEqual(['a.mp4', 'b.mp4', 'c.mp4']);
  });
});
