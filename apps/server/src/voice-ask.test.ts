import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { signCapture, signingKeyPairFromSeed, toBase64Url } from '@rp/companion-protocol';
import type { ActionContext, HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayDevice } from './gateway.js';
import type { CompletedUpload } from './uploads.js';
import { VoiceAskService } from './voice-ask.js';
import { ServerVoiceHandler } from './voice.js';

const logger = { info: () => undefined, warn: () => undefined };
const key = signingKeyPairFromSeed(new Uint8Array(32).fill(7));
const flush = () => new Promise((r) => setImmediate(r));

type Speech = { available: boolean; transcribe: (file: string) => Promise<{ text: string; language: string | null; durationMs: number }> };

function setup(dir: string, speech?: Speech) {
  const devices: GatewayDevice[] = [];
  const calls: Array<{ device: string; module: string; method: string; body: unknown }> = [];
  const uploads = new Map<string, CompletedUpload>();
  let reply: (module: string, method: string, body: unknown) => Promise<unknown> = async () => null;
  const gw = {
    deviceList: () => devices,
    call: (device: string, module: string, method: string, body: unknown) => {
      calls.push({ device, module, method, body });
      return reply(module, method, body);
    },
    registry: { get: (id: string) => (id === 'ph' ? { id: 'ph', name: 'Pixel', signingKey: toBase64Url(key.publicKey) } : undefined) },
    uploads: {
      take: (id: string) => {
        const u = uploads.get(id);
        uploads.delete(id);
        return u;
      },
    },
  };
  const presence = {
    pick: (ability: string, device?: string) => {
      expect(ability).toBe('voice-ask');
      const d = devices.find((x) => x.id === device || x.kind === device) ?? devices[0];
      if (!d) throw new RpError('CAPABILITY_FAILED', 'none', { reason: 'no-device' } as never);
      return { id: d.id, name: d.name, kind: d.kind, online: d.online };
    },
  };
  const events: HostEvent[] = [];
  const home = path.join(dir, 'home');
  const make = () =>
    new VoiceAskService({
      dir,
      gateway: () => gw as never,
      presence: presence as never,
      homeDir: () => home,
      emit: (e) => events.push(e),
      ...(speech ? { speech } : {}),
      characterName: () => 'Luna',
      logger,
    });
  /** A finished `voice` upload of the phone and its signed proof, as `record.take` answers. */
  const phoneAnswer = (bytes = 'm4a-bytes', mime = 'audio/mp4') => {
    const file = path.join(dir, `upload-${uploads.size}.bin`);
    fs.writeFileSync(file, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = `up-${uploads.size}-xyz`;
    uploads.set(id, { id, deviceId: 'ph', purpose: 'voice', mime, size: bytes.length, sha256, filePath: file, completedAt: Date.now() });
    return { upload: id, proof: signCapture({ sha256, takenAt: Date.now(), deviceId: 'ph' }, key), durationMs: 4200 };
  };
  return { devices, calls, events, home, make, phoneAnswer, setReply: (fn: typeof reply) => (reply = fn) };
}

const phone = (online = true): GatewayDevice => ({ id: 'ph', name: 'Pixel', kind: 'phone', online, lastSeen: null, abilities: ['record'] });
const desktop = (): GatewayDevice => ({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['ui', 'recorder'] });
const transcript = (text: string): Speech => ({ available: true, transcribe: async () => ({ text, language: 'en', durationMs: 4000 }) });

describe('VoiceAskService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-ask-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records on the phone, checks the proof, saves it under companion/ and sends the transcript', async () => {
    const files: string[] = [];
    const t = setup(dir, { available: true, transcribe: async (f) => (files.push(f), { text: '  Goodnight, Luna.  ', language: 'en', durationMs: 4000 }) });
    t.devices.push(phone());
    t.setReply(async () => t.phoneAnswer());
    const svc = t.make();
    const r = svc.ask('p/c', 's1', { id: 'night', reason: 'Say goodnight', maxSeconds: 15 });
    expect(r).toMatchObject({ device: 'ph', online: true });
    await vi.waitFor(() => expect(t.events).toHaveLength(1));
    expect(t.calls[0]).toMatchObject({ device: 'ph', module: 'record', method: 'take', body: { reason: 'Say goodnight', maxSeconds: 15, characterRef: 'p/c' } });
    expect((t.calls[0]!.body as { waitMs: number }).waitMs).toBeGreaterThan(0);
    const e = t.events[0]!;
    expect(e.name).toBe('voice-recorded');
    const data = e.data as Record<string, unknown> & { asset: { path: string; mime: string } };
    expect(data).toMatchObject({ characterRef: 'p/c', id: 'night', requestId: r.requestId, device: 'ph', text: 'Goodnight, Luna.', language: 'en', durationMs: 4200, capture: { device: 'Pixel', verified: true } });
    expect(data.transcribeError).toBeUndefined();
    expect(data.asset).toMatchObject({ source: 'home', mime: 'audio/mp4', kind: 'audio' });
    expect(data.asset.path).toMatch(/^companion\/.*\.m4a$/);
    expect(files).toEqual([path.join(t.home, ...data.asset.path.split('/'))]);
    expect(fs.readFileSync(files[0]!, 'utf8')).toBe('m4a-bytes');
    expect(svc.pending('p/c')).toEqual([]);
  });

  it('refuses a phone recording whose proof does not match, and keeps the ask open', async () => {
    const t = setup(dir, transcript('hi'));
    t.devices.push(phone());
    t.setReply(async () => ({ ...t.phoneAnswer(), proof: t.phoneAnswer('other bytes').proof }));
    const svc = t.make();
    svc.ask('p/c', 's1', { id: 'a', reason: 'r' });
    await flush();
    await flush();
    expect(t.events).toEqual([]);
    expect(svc.pending('p/c')).toHaveLength(1);
  });

  it('declines when the user cancels on the phone', async () => {
    const t = setup(dir);
    t.devices.push(phone());
    t.setReply(async () => {
      throw new RpError('CAPABILITY_FAILED', 'no', { reason: 'cancelled' } as never);
    });
    const svc = t.make();
    const r = svc.ask('p/c', 's1', { id: 'x', reason: 'r' });
    await vi.waitFor(() => expect(t.events).toHaveLength(1));
    expect(t.events[0]).toMatchObject({ name: 'voice-declined', data: { characterRef: 'p/c', id: 'x', requestId: r.requestId, device: 'ph' } });
    expect(svc.pending('p/c')).toEqual([]);
  });

  it('keeps an ask for an offline phone across a restart and delivers it when the phone is back', async () => {
    const t = setup(dir, transcript('back'));
    t.devices.push(phone(false));
    expect(t.make().ask('p/c', 's1', { id: 'later', reason: 'r' })).toMatchObject({ online: false });
    await flush();
    expect(t.calls).toEqual([]);
    const svc = t.make(); // restart
    expect(svc.pending('p/c')).toMatchObject([{ id: 'later', target: 'ph', maxSeconds: 30 }]);
    expect(fs.existsSync(path.join(dir, 'voice-asks.json'))).toBe(true);
    t.devices[0]!.online = true;
    t.setReply(async () => t.phoneAnswer());
    svc.deviceReady('ph');
    await vi.waitFor(() => expect(t.events.map((e) => e.name)).toEqual(['voice-recorded']));
  });

  it('stays open when the phone drops mid-ask, and expires in the end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t = setup(dir);
    t.devices.push(phone());
    t.setReply(async () => {
      throw new RpError('CAPABILITY_FAILED', 'gone', { reason: 'device-offline' } as never);
    });
    const svc = t.make();
    const r = svc.ask('p/c', 's1', { id: 'a', reason: 'r', expiresInMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(svc.pending('p/c')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(t.events).toEqual([expect.objectContaining({ name: 'voice-expired', data: { characterRef: 'p/c', id: 'a', requestId: r.requestId } })]);
    expect(svc.pending('p/c')).toEqual([]);
  });

  it('asks on a desktop with Record / Not now; Record opens its recorder and transcribes the wav', async () => {
    const t = setup(dir, transcript('Here you go'));
    t.devices.push(desktop());
    const svc = t.make();
    const r = svc.ask('p/c', 's1', { id: 'd', reason: 'Tell me about your day', maxSeconds: 60 });
    await flush();
    expect(t.calls[0]).toMatchObject({ device: 'pc', module: 'ui', method: 'notify' });
    const actions = ((t.calls[0]!.body as { args: Json[] }).args[2] as { actions: Array<{ id: string; label: string }> }).actions;
    expect(actions.map((a) => a.label)).toEqual(['Record', 'Not now']);
    svc.deviceReady('pc'); // shown once only
    await flush();
    expect(t.calls).toHaveLength(1);

    const rel = 'companion/2026-12-11T09-00-00-000Z-abcd1234.wav';
    t.setReply(async () => {
      fs.mkdirSync(path.join(t.home, 'companion'), { recursive: true });
      fs.writeFileSync(path.join(t.home, ...rel.split('/')), 'RIFF');
      return { source: 'home', path: rel, kind: 'audio', mime: 'audio/wav', durationMs: 5100 };
    });
    expect(await svc.onNotifyAction(actions[0]!.id)).toBe(true);
    expect(t.calls[1]).toMatchObject({ device: 'pc', module: 'recorder', method: 'record', body: { args: [{ reason: 'Tell me about your day', maxSeconds: 60, who: 'Luna' }] } });
    expect(t.events).toHaveLength(1);
    expect(t.events[0]).toMatchObject({
      name: 'voice-recorded',
      data: { id: 'd', requestId: r.requestId, device: 'pc', text: 'Here you go', durationMs: 5100, asset: { source: 'home', path: rel, mime: 'audio/wav' } },
    });
    expect((t.events[0]!.data as { capture?: unknown }).capture).toBeUndefined();
    expect(svc.pending('p/c')).toEqual([]);
  });

  it('declines on "Not now", on a cancelled recording window, and ignores other actions', async () => {
    const t = setup(dir);
    t.devices.push(desktop());
    const svc = t.make();
    const a = svc.ask('p/c', 's1', { id: 'a', reason: 'r' });
    const b = svc.ask('p/c', 's1', { id: 'b', reason: 'r' });
    expect(await svc.onNotifyAction(`voice-decline:${a.requestId}`)).toBe(true);
    t.setReply(async (module) => (module === 'recorder' ? { cancelled: true } : null));
    expect(await svc.onNotifyAction(`voice-record:${b.requestId}`)).toBe(true);
    expect(t.events.map((e) => [e.name, (e.data as { id: string }).id])).toEqual([
      ['voice-declined', 'a'],
      ['voice-declined', 'b'],
    ]);
    expect(await svc.onNotifyAction('camera-take:whatever')).toBe(false);
  });

  it('still sends voice-recorded without a speech engine, or when transcription fails', async () => {
    for (const speech of [undefined, { available: false, transcribe: async () => ({ text: 'x', language: null, durationMs: 0 }) }, { available: true, transcribe: async () => Promise.reject(new Error('decoder broke')) }] as Array<Speech | undefined>) {
      const sub = fs.mkdtempSync(path.join(dir, 's-'));
      const t = setup(sub, speech);
      t.devices.push(phone());
      t.setReply(async () => t.phoneAnswer());
      t.make().ask('p/c', 's1', { id: 'a', reason: 'r' });
      await vi.waitFor(() => expect(t.events).toHaveLength(1));
      const data = t.events[0]!.data as { text: string; transcribeError?: string };
      expect(t.events[0]!.name).toBe('voice-recorded');
      expect(data.text).toBe('');
      expect(data.transcribeError).toMatch(speech?.available ? /decoder broke/ : /no speech engine/);
    }
  });

  it('validates asks, keeps ids unique, caps open asks at 10, and keeps them apart from camera asks', () => {
    const t = setup(dir);
    t.devices.push(phone(false));
    const svc = t.make();
    expect(() => svc.ask('p/c', 's1', { reason: 'r' })).toThrow(/id is required/);
    expect(() => svc.ask('p/c', 's1', { id: 'a' })).toThrow(/reason is required/);
    expect(() => svc.ask('p/c', 's1', { id: 'a', reason: 'x'.repeat(201) })).toThrow(/at most 200/);
    expect(() => svc.ask('p/c', 's1', { id: 'a', reason: 'r', maxSeconds: 0 })).toThrow(/maxSeconds must be 1..120/);
    expect(() => svc.ask('p/c', 's1', { id: 'a', reason: 'r', maxSeconds: 121 })).toThrow(/maxSeconds/);
    svc.ask('p/c', 's1', { id: 'a', reason: 'r', expiresInMs: 1 });
    expect(Date.parse(svc.pending('p/c')[0]!.expiresAt) - Date.parse(svc.pending('p/c')[0]!.createdAt)).toBe(60_000);
    expect(() => svc.ask('p/c', 's1', { id: 'a', reason: 'r' })).toThrow(/already open/);
    for (let i = 1; i < 10; i++) svc.ask('p/c', 's1', { id: `n${i}`, reason: 'r' });
    expect(() => svc.ask('p/c', 's1', { id: 'eleventh', reason: 'r' })).toThrow(/at most 10 voice requests/);
    svc.ask('p/other', 's2', { id: 'a', reason: 'r' }); // another character has its own
    expect(svc.cancel('p/other', 'zzz')).toBe(false);
    expect(svc.cancel('p/c', 'a')).toBe(true);
    expect(svc.pending('p/c')).toHaveLength(9);
    expect(fs.existsSync(path.join(dir, 'camera-asks.json'))).toBe(false);
  });

  it('is sdk.voice.ask / pending / cancel through ServerVoiceHandler', async () => {
    const t = setup(dir);
    t.devices.push(phone(false));
    const handler = new ServerVoiceHandler({ character: () => undefined, files: { packRoot: () => undefined, homeDir: () => t.home }, media: { moduleId: 'media', invoke: async () => null }, asks: t.make() });
    const ctx: ActionContext = { packId: 'p', characterId: 'c', sessionId: 's1', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } };
    const r = (await handler.invoke('ask', [{ id: 'a', reason: 'r', maxSeconds: 10 }], ctx)) as { requestId: string };
    expect(await handler.invoke('pending', [], ctx)).toEqual([expect.objectContaining({ requestId: r.requestId, id: 'a', maxSeconds: 10, device: 'ph', asked: 'auto' })]);
    expect(await handler.invoke('cancel', ['a'], ctx)).toBe(true);
    const without = new ServerVoiceHandler({ character: () => undefined, files: { packRoot: () => undefined, homeDir: () => t.home }, media: { moduleId: 'media', invoke: async () => null } });
    await expect(without.invoke('ask', [{ id: 'a', reason: 'r' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
  });

  describe('record (awaited)', () => {
    const ctx = (trigger: ActionContext['trigger'] = { kind: 'sandbox', runId: 'r' }): ActionContext => ({ packId: 'p', characterId: 'c', sessionId: 's1', packRoot: '/x', trigger });

    it('resolves with the transcribed recording, and voice-recorded still fires', async () => {
      const t = setup(dir, transcript('please'));
      t.devices.push(phone());
      t.setReply(async () => t.phoneAnswer());
      const svc = t.make();
      const r = await svc.record('p/c', 's1', { reason: 'Say the magic word', maxSeconds: 10 }, ctx());
      expect(r).toMatchObject({ text: 'please', durationMs: 4200, device: 'ph', asset: { source: 'home', mime: 'audio/mp4' }, capture: { verified: true } });
      expect(t.calls[0]).toMatchObject({ module: 'record', method: 'take', body: { maxSeconds: 10 } });
      expect(t.events.map((e) => [e.name, (e.data as { id: string }).id.startsWith('record:')])).toEqual([['voice-recorded', true]]);
      expect(svc.pending('p/c')).toEqual([]);
    });

    it('resolves { declined } when the user cancels, and { expired } on cancel', async () => {
      const t = setup(dir);
      t.devices.push(phone());
      t.setReply(async () => {
        throw new RpError('CAPABILITY_FAILED', 'no', { reason: 'cancelled' } as never);
      });
      const svc = t.make();
      expect(await svc.record('p/c', 's1', { reason: 'r' }, ctx())).toEqual({ declined: true });
      expect(t.events.map((e) => e.name)).toEqual(['voice-declined']);
      t.devices[0]!.online = false;
      const q = svc.record('p/c', 's1', { reason: 'r' }, ctx());
      expect(svc.cancel('p/c', svc.pending('p/c')[0]!.id)).toBe(true);
      expect(await q).toEqual({ expired: true });
    });

    it('resolves { expired } after timeoutMs (5 minutes by default) and withdraws the ask', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const t = setup(dir);
      t.devices.push(phone(false));
      const svc = t.make();
      let out: unknown;
      void svc.record('p/c', 's1', { reason: 'r' }, ctx()).then((r) => (out = r));
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2);
      expect(out).toEqual({ expired: true });
      expect(t.events.map((e) => e.name)).toEqual(['voice-expired']);
      expect(svc.pending('p/c')).toEqual([]);
      expect(() => svc.record('p/c', 's1', { reason: 'r', timeoutMs: 'soon' }, ctx())).toThrow(/timeoutMs must be a number/);
    });

    it("goes to the event trigger's device by default, through sdk.voice.record", async () => {
      const t = setup(dir);
      t.devices.push({ ...desktop(), online: false }, phone(false));
      const svc = t.make();
      const handler = new ServerVoiceHandler({ character: () => undefined, files: { packRoot: () => undefined, homeDir: () => t.home }, media: { moduleId: 'media', invoke: async () => null }, asks: svc });
      const trig = { kind: 'event', subscriptionId: 'sub', event: 'todo-ticked', device: 'ph' } as const;
      const p = handler.invoke('record', [{ reason: 'r' }], ctx(trig));
      void handler.invoke('record', [{ reason: 'r', device: 'pc' }], ctx(trig));
      void handler.invoke('record', [{ reason: 'r' }], ctx());
      expect(svc.pending('p/c').map((a) => [a.device, a.target])).toEqual([
        ['ph', 'ph'],
        ['pc', 'pc'],
        ['auto', 'pc'],
      ]);
      svc.cancel('p/c', svc.pending('p/c')[0]!.id);
      expect(await p).toEqual({ expired: true });
    });
  });
});
