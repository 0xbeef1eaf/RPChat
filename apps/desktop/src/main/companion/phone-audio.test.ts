/**
 * Audio on the phone, desktop side: `PhoneAudio` against a fake gateway, and the `device` routing
 * of `sdk.media` and `sdk.voice`. The gateway half (blob offers over a real socket, event
 * forwarding) is in gateway.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RpError } from '@rp/shared';
import type { ActionContext, AppSettings, HostEvent, LoadedPack } from '@rp/shared';
import { defaultSettings } from '@rp/core';
import { PhoneAudio, audioMime, hashFile, phoneOptions } from './phone-audio.js';
import type { PhoneAudioGateway, PhonePlayListener, PhonePlayOptions, PhoneTrack } from './phone-audio.js';
import type { PhoneEvent } from './gateway.js';
import { MediaManager, deviceOption, phoneCloseReason } from '../capabilities/media.js';
import type { PhoneAudioPort } from '../capabilities/media.js';
import { HomeAssetRoots } from '../capabilities/files.js';
import { VoiceHandler } from '../capabilities/voice.js';
import { CommandRunner } from '../capabilities/commands-runner.js';
import type { DisplayBackend, OverlayWindowLike } from '../display/backend.js';

const silent = { warn: () => undefined, debug: () => undefined };
let root: string;
let userData: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-phone-audio-'));
  fs.mkdirSync(path.join(root, 'media', 'audio'), { recursive: true });
  fs.writeFileSync(path.join(root, 'media', 'audio', 'a.mp3'), 'aaaa');
  fs.writeFileSync(path.join(root, 'media', 'audio', 'b.ogg'), 'bbbbbb');
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-phone-audio-home-'));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(userData, { recursive: true, force: true });
});

/** The gateway as `PhoneAudio` sees it, with one phone. */
class FakeGateway implements PhoneAudioGateway {
  readonly calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
  readonly offers = new Map<string, { file: string; mime?: string; ttlMs: number; device?: string }>();
  readonly withdrawn: string[] = [];
  private listeners = new Set<(e: PhoneEvent) => void>();
  answer: (method: string, args: Record<string, unknown>) => Promise<unknown> = async () => ({ playing: true, volume: 0.5, route: 'headphones' });
  devices = [{ id: 'dev-1', name: 'Pixel 9' }];
  private n = 0;

  resolveDevice(device: string) {
    return device === 'phone' ? this.devices[0] : this.devices.find((d) => d.id === device || d.name === device);
  }
  async call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown> {
    this.calls.push({ device, ability, method, args, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
    return this.answer(method, args);
  }
  offerBlob(file: string, mime: string | undefined, ttlMs: number, device?: string): string {
    const id = `offer:${++this.n}`;
    this.offers.set(id, { file, ...(mime ? { mime } : {}), ttlMs, ...(device ? { device } : {}) });
    return id;
  }
  withdrawBlob(id: string): boolean {
    this.withdrawn.push(id);
    return this.offers.delete(id);
  }
  onPhoneEvent(listener: (e: PhoneEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  event(name: string, data: Record<string, unknown>, deviceId = 'dev-1'): void {
    for (const l of this.listeners) l({ device: { id: deviceId, name: 'Pixel 9' }, name, data, at: Date.now() });
  }
}

const file = (name: string) => path.join(root, 'media', 'audio', name);

describe('PhoneAudio', () => {
  it('offers each file to that phone only, sends hashes and sizes, and answers with the phone\'s name', async () => {
    const gw = new FakeGateway();
    const audio = new PhoneAudio({ gateway: () => gw, logger: silent });
    const r = await audio.play('phone', [{ file: file('a.mp3') }, { file: file('b.ogg') }], { volume: 2, crossfadeMs: 3000, fadeOutMs: 9 }, {}, 'playlist');
    expect(r).toMatchObject({ device: 'Pixel 9', deviceId: 'dev-1', volume: 0.5, route: 'headphones' });
    const call = gw.calls[0]!;
    expect(call).toMatchObject({ device: 'dev-1', ability: 'audio', method: 'playlist', timeoutMs: 90_000 });
    expect(call.args).toEqual({
      playId: r.playId,
      volume: 1,
      crossfadeMs: 3000,
      tracks: [
        { blob: 'offer:1', sha256: (await hashFile(file('a.mp3'))).sha256, size: 4, mime: 'audio/mpeg' },
        { blob: 'offer:2', sha256: (await hashFile(file('b.ogg'))).sha256, size: 6, mime: 'audio/ogg' },
      ],
    });
    expect([...gw.offers.values()].map((o) => o.device)).toEqual(['dev-1', 'dev-1']);
    expect(gw.offers.get('offer:1')!.ttlMs).toBe(3 * 60 * 60_000);
  });

  it('hashes a file once while it is unchanged', async () => {
    const gw = new FakeGateway();
    const hash = vi.fn(hashFile);
    const audio = new PhoneAudio({ gateway: () => gw, logger: silent, hash });
    await audio.play('phone', [{ file: file('a.mp3') }], {}, {}, 'play');
    await audio.play('phone', [{ file: file('a.mp3') }], {}, {}, 'play');
    expect(hash).toHaveBeenCalledTimes(1);
    expect(gw.calls[0]!.args.track).toMatchObject({ blob: 'offer:1', size: 4 });
    expect(gw.offers.get('offer:1')!.ttlMs).toBe(10 * 60_000);
  });

  it('routes track and end events to the play\'s listener, then forgets it and withdraws its blobs', async () => {
    const gw = new FakeGateway();
    const audio = new PhoneAudio({ gateway: () => gw, logger: silent });
    const seen: string[] = [];
    const listener: PhonePlayListener = { onTrack: (i) => seen.push(`track ${i}`), onEnded: (r) => seen.push(`ended ${r}`) };
    // The phone's first event may beat its result.
    gw.answer = async (_m, args) => {
      gw.event('audio-track', { playId: args.playId, index: 0 });
      return { volume: 1 };
    };
    const { playId } = await audio.play('phone', [{ file: file('a.mp3') }, { file: file('b.ogg') }], {}, listener, 'playlist');
    gw.event('audio-track', { playId, index: 1 });
    gw.event('audio-track', { playId, index: 1 }, 'dev-other'); // another phone: ignored
    gw.event('audio-ended', { playId, reason: 'ended' });
    gw.event('audio-ended', { playId, reason: 'ended' }); // already over: ignored
    gw.event('audio-track', { playId: 'unknown', index: 0 });
    expect(seen).toEqual(['track 0', 'track 1', 'ended ended']);
    expect(audio.has(playId)).toBe(false);
    expect(gw.withdrawn).toEqual(['offer:1', 'offer:2']);
  });

  it('stop sends audio.stop, skips onEnded, and never throws for a phone that is gone', async () => {
    const gw = new FakeGateway();
    const audio = new PhoneAudio({ gateway: () => gw, logger: silent });
    const onEnded = vi.fn();
    const { playId } = await audio.play('phone', [{ file: file('a.mp3') }], {}, { onEnded }, 'play');
    gw.answer = async () => {
      throw new RpError('CAPABILITY_FAILED', 'offline', { reason: 'device-offline' });
    };
    await audio.stop(playId);
    expect(gw.calls.at(-1)).toMatchObject({ method: 'stop', args: { playId } });
    gw.event('audio-ended', { playId, reason: 'stopped' });
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('passes the phone\'s refusal on, forgets the play, and stops a play that answered too late', async () => {
    const gw = new FakeGateway();
    const audio = new PhoneAudio({ gateway: () => gw, logger: silent });
    gw.answer = async (method) => {
      if (method === 'stop') return { stopped: 1 };
      throw new RpError('CAPABILITY_FAILED', 'Plug in headphones', { reason: 'headphones' });
    };
    await expect(audio.play('phone', [{ file: file('a.mp3') }], {}, {}, 'play')).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'headphones' } });
    expect(gw.withdrawn).toEqual(['offer:1']);
    gw.answer = async (method) => {
      if (method === 'stop') return { stopped: 1 };
      throw new RpError('SANDBOX_TIMEOUT', 'late');
    };
    await expect(audio.play('phone', [{ file: file('a.mp3') }], {}, {}, 'play')).rejects.toMatchObject({ code: 'SANDBOX_TIMEOUT' });
    await new Promise((r) => setTimeout(r, 0));
    expect(gw.calls.at(-1)).toMatchObject({ method: 'stop' });
  });

  it('fails without a gateway, a paired phone or the file', async () => {
    await expect(new PhoneAudio({ gateway: () => undefined, logger: silent }).play('phone', [{ file: file('a.mp3') }], {}, {}, 'play')).rejects.toMatchObject({
      details: { reason: 'device-offline' },
    });
    const gw = new FakeGateway();
    gw.devices = [];
    await expect(new PhoneAudio({ gateway: () => gw, logger: silent }).play('phone', [{ file: file('a.mp3') }], {}, {}, 'play')).rejects.toMatchObject({ details: { reason: 'no-device' } });
    await expect(new PhoneAudio({ gateway: () => new FakeGateway(), logger: silent }).play('phone', [{ file: file('nope.mp3') }], {}, {}, 'play')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('clamps options and knows audio MIME types', () => {
    expect(phoneOptions({ volume: -1, loop: true, fadeInMs: 0, fadeOutMs: 99_999, durationMs: 1000.4, crossfadeMs: 500 }, 'play')).toEqual({ volume: 0, loop: true, fadeOutMs: 30_000, durationMs: 1000 });
    expect(phoneOptions({ crossfadeMs: 99_999, durationMs: 5 }, 'playlist')).toEqual({ crossfadeMs: 12_000 });
    expect(audioMime('x/Y.MP3')).toBe('audio/mpeg');
    expect(audioMime('x.txt')).toBeUndefined();
    expect(deviceOption('desktop')).toBeUndefined();
    expect(deviceOption(' phone ')).toBe('phone');
    expect(() => deviceOption(3)).toThrow(/device/);
    expect([phoneCloseReason('ended'), phoneCloseReason('stopped'), phoneCloseReason('timeout'), phoneCloseReason('error'), phoneCloseReason('headphones')]).toEqual(['ended', 'api', 'timeout', 'error', 'api']);
  });
});

/** `PhoneAudioPort` that records calls and lets the test raise the phone's events. */
class FakePhonePort implements PhoneAudioPort {
  readonly plays: Array<{ device: string; files: string[]; options: PhonePlayOptions; kind: string; playId: string; listener: PhonePlayListener }> = [];
  readonly stops: string[] = [];
  refuse: RpError | undefined;
  async play(device: string, tracks: PhoneTrack[], options: PhonePlayOptions, listener: PhonePlayListener, kind: 'play' | 'playlist') {
    if (this.refuse) throw this.refuse;
    const playId = `p${this.plays.length + 1}`;
    this.plays.push({ device, files: tracks.map((t) => t.file), options, kind, playId, listener });
    listener.onStart?.({ playId, device: 'Pixel 9' });
    listener.onTrack?.(0);
    return { playId, device: 'Pixel 9', deviceId: 'dev-1' };
  }
  async stop(playId: string) {
    this.stops.push(playId);
  }
}

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'c', sessionId: 's', packRoot: '', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };

function manager(phone?: PhoneAudioPort) {
  const events: HostEvent[] = [];
  const pack = { root, manifest: { id: 'com.x.p', mediaRoot: 'media' }, assets: [] } as unknown as LoadedPack;
  const audioWindow = { sent: [] as unknown[], whenReady: async () => undefined, send(c: unknown) { this.sent.push(c); }, onReport: () => () => undefined, onClosed: () => undefined, isDestroyed: () => false };
  const media = new MediaManager({
    backend: () => ({}) as DisplayBackend,
    audioWindow: () => audioWindow as unknown as OverlayWindowLike,
    packs: { getLoaded: () => pack },
    homes: new HomeAssetRoots(userData),
    settings: async () => ({ media: { maxConcurrent: { image: 0, video: 0, audio: 1 }, maxQueued: { image: 0, video: 0, audio: 0 } } }) as unknown as AppSettings,
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    emit: (e) => events.push(e),
    ...(phone ? { phone } : {}),
  });
  return { media, events, audioWindow };
}

describe('sdk.media with device', () => {
  it('plays one sound on the phone: handle and events carry device, close stops it there', async () => {
    const phone = new FakePhonePort();
    const { media, events, audioWindow } = manager(phone);
    const h = await media.playAudio(ctx, 'media/audio/a.mp3', { device: 'phone', volume: 0.4, loop: true, durationMs: 60_000, fadeOutMs: 5000 });
    expect(h).toMatchObject({ kind: 'audio', asset: 'media/audio/a.mp3', state: 'open', device: 'Pixel 9' });
    expect(audioWindow.sent).toEqual([]);
    expect(phone.plays[0]).toMatchObject({ device: 'phone', files: [file('a.mp3')], kind: 'play', options: { volume: 0.4, loop: true, durationMs: 60_000, fadeOutMs: 5000 } });
    expect(media.list(`${ctx.packId}/${ctx.characterId}`)).toEqual([expect.objectContaining({ id: h.id, device: 'Pixel 9' })]);
    // The desktop's audio cap of one does not count phone audio.
    await media.playAudio(ctx, 'media/audio/b.ogg', {});
    expect(audioWindow.sent).toHaveLength(1);

    await media.close(h.id);
    expect(phone.stops).toEqual(['p1']);
    expect(events.find((e) => e.name === 'media-closed')).toMatchObject({ data: { mediaId: h.id, reason: 'api', device: 'Pixel 9', characterRef: 'com.x.p/c' } });
    await media.close(h.id);
    expect(phone.stops).toEqual(['p1']);
  });

  it('reports how the phone ended it, including unplugged headphones', async () => {
    const phone = new FakePhonePort();
    const { media, events } = manager(phone);
    const a = await media.playAudio(ctx, 'media/audio/a.mp3', { device: 'phone' });
    const b = await media.playAudio(ctx, 'media/audio/b.ogg', { device: 'Pixel 9' });
    phone.plays[0]!.listener.onEnded!('ended');
    phone.plays[1]!.listener.onEnded!('headphones');
    const closed = events.filter((e) => e.name === 'media-closed').map((e) => e.data);
    expect(closed).toEqual([
      expect.objectContaining({ mediaId: a.id, reason: 'ended', device: 'Pixel 9' }),
      expect.objectContaining({ mediaId: b.id, reason: 'api', cause: 'headphones' }),
    ]);
    expect(media.list()).toEqual([]);
    expect(phone.stops).toEqual([]);
  });

  it('plays a playlist on the phone as one item with media-track per track and one end', async () => {
    const phone = new FakePhonePort();
    const { media, events } = manager(phone);
    const pl = await media.playPlaylist(ctx, ['media/audio/a.mp3', 'media/audio/b.ogg'], { device: 'phone', crossfadeMs: 2000, loop: true, volume: 0.5 });
    expect(pl).toMatchObject({ count: 2, device: 'Pixel 9' });
    expect(phone.plays[0]).toMatchObject({ kind: 'playlist', files: [file('a.mp3'), file('b.ogg')], options: { crossfadeMs: 2000, loop: true, volume: 0.5 } });
    phone.plays[0]!.listener.onTrack!(1);
    const tracks = events.filter((e) => e.name === 'media-track').map((e) => e.data);
    expect(tracks).toEqual([
      { playlistId: pl.id, index: 0, asset: 'media/audio/a.mp3', mediaId: pl.mediaId, count: 2, device: 'Pixel 9', packId: 'com.x.p', characterRef: 'com.x.p/c' },
      { playlistId: pl.id, index: 1, asset: 'media/audio/b.ogg', mediaId: pl.mediaId, count: 2, device: 'Pixel 9', packId: 'com.x.p', characterRef: 'com.x.p/c' },
    ]);
    phone.plays[0]!.listener.onEnded!('error');
    expect(events.find((e) => e.name === 'media-playlist-ended')!.data).toMatchObject({ playlistId: pl.id, reason: 'error', device: 'Pixel 9' });
  });

  it('stopPlaylist, a new playlist and closeAll stop phone audio too', async () => {
    const phone = new FakePhonePort();
    const { media, events } = manager(phone);
    const first = await media.playPlaylist(ctx, ['media/audio/a.mp3'], { device: 'phone' });
    expect(await media.stopPlaylist('com.x.p/c', 'other')).toBe(false);
    await media.playPlaylist(ctx, ['media/audio/b.ogg'], { device: 'phone' });
    expect(phone.stops).toEqual(['p1']);
    expect(events.find((e) => e.name === 'media-playlist-ended')!.data).toMatchObject({ playlistId: first.id, reason: 'stopped' });
    expect(await media.stopPlaylist('com.x.p/c')).toBe(true);
    expect(phone.stops).toEqual(['p1', 'p2']);
    await media.playAudio(ctx, 'media/audio/a.mp3', { device: 'phone' });
    await media.closeAll();
    expect(phone.stops).toEqual(['p1', 'p2', 'p3']);
  });

  it('passes a refusal on and keeps nothing; fails without a phone companion', async () => {
    const phone = new FakePhonePort();
    phone.refuse = new RpError('CAPABILITY_FAILED', 'Silent mode', { reason: 'silent' });
    const { media } = manager(phone);
    await expect(media.playAudio(ctx, 'media/audio/a.mp3', { device: 'phone' })).rejects.toMatchObject({ details: { reason: 'silent' } });
    expect(media.list()).toEqual([]);
    await expect(manager().media.playAudio(ctx, 'media/audio/a.mp3', { device: 'phone' })).rejects.toMatchObject({ details: { reason: 'no-device' } });
  });
});

describe('sdk.voice.speak with device', () => {
  function voice(templates: Partial<AppSettings['commandTemplates']>, phone?: FakePhonePort) {
    const settings = async (): Promise<AppSettings> => ({ ...defaultSettings(), commandTemplates: { ...defaultSettings().commandTemplates, ...templates } });
    const commands = new CommandRunner({ settings, logger: { warn: () => undefined, debug: () => undefined, info: () => undefined, error: () => undefined } as never, platform: 'linux', env: { PATH: '' } });
    vi.spyOn(commands, 'runTemplate').mockImplementation((async (_tpl: unknown, vars: Record<string, string>) => {
      if (vars.file) fs.writeFileSync(vars.file, 'RIFF');
      return { code: 0, stdout: '', stderr: '' };
    }) as never);
    const win = { whenReady: async () => undefined, send: vi.fn(), onReport: () => () => undefined, isDestroyed: () => false, runScript: async () => true };
    const h = new VoiceHandler({
      commands,
      audioWindow: () => win as unknown as OverlayWindowLike,
      ttsDir: path.join(userData, 'tts'),
      logger: silent,
      ...(phone ? { phone } : {}),
    });
    return { h, win };
  }

  it('synthesises here, plays the file on the phone, deletes it, and stop() stops it there', async () => {
    const phone = new FakePhonePort();
    const { h, win } = voice({ tts: { command: 'say {text} -o {file}' } }, phone);
    const r = await h.invoke('speak', ['Good girl.', { device: 'phone' }], ctx);
    expect(r).toEqual({ device: 'Pixel 9' });
    expect(win.send).not.toHaveBeenCalled();
    expect(phone.plays[0]).toMatchObject({ device: 'phone', kind: 'play' });
    expect(fs.existsSync(phone.plays[0]!.files[0]!)).toBe(false);
    await h.invoke('stop', [], ctx);
    expect(phone.stops).toEqual(['p1']);
  });

  it('refuses a tts command without {file}, and works only with a phone companion', async () => {
    await expect(voice({ tts: { command: 'say {text}' } }, new FakePhonePort()).h.invoke('speak', ['Hi', { device: 'phone' }], ctx)).rejects.toMatchObject({ details: { reason: 'no-tts-file' } });
    await expect(voice({ tts: { command: 'say {text} -o {file}' } }).h.invoke('speak', ['Hi', { device: 'phone' }], ctx)).rejects.toMatchObject({ details: { reason: 'no-device' } });
  });
});
