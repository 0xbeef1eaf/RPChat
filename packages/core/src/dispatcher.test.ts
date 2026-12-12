import { describe, expect, it } from 'vitest';
import { createStandardRegistry } from '@rp/sdk';
import type { ActionContext, AuditEntry, CapabilityHandler, Json, LoadedPack } from '@rp/shared';
import { RpError } from '@rp/shared';
import { loadPack } from '@rp/pack';
import { CapabilityDispatcher } from './dispatcher.js';
import type { PermissionVerdict } from './services/permissions.js';
import { LUNA_DIR, LUNA_ID } from './test/helpers.js';

const context: ActionContext = {
  packId: 'com.example.p',
  characterId: 'c',
  sessionId: 's',
  packRoot: '/nowhere',
  trigger: { kind: 'llm', actionId: 'a', messageId: 'm' },
};

function setup(verdict: PermissionVerdict, handler?: CapabilityHandler, packs?: { tryGetLoaded(packId: string): LoadedPack | undefined }) {
  const audit: Array<Omit<AuditEntry, 'id' | 'at'>> = [];
  const dispatcher = new CapabilityDispatcher({
    registry: createStandardRegistry(),
    handlers: handler ? [handler] : [],
    ...(packs ? { packs } : {}),
    permissions: {
      isAllowed: async () => verdict,
      prompt: async () => 'deny',
      buildRequest: (ctx, module, method, args, callId) => ({
        requestId: 'r',
        call: { callId, module, method, args },
        context: { packId: ctx.packId, characterId: ctx.characterId, sessionId: ctx.sessionId },
        description: 'd',
        dangerous: false,
      }),
    },
    audit: { record: async (entry) => { audit.push(entry); return { id: 'x', at: 't', ...entry }; } },
  });
  return { dispatcher, audit };
}

describe('CapabilityDispatcher', () => {
  it('cleans results to JSON and turns undefined into null', async () => {
    const handler: CapabilityHandler = { moduleId: 'ui', invoke: async (method) => (method === 'notify' ? undefined : ({ a: undefined, b: 1, d: new Date(0) } as unknown as Json)) };
    const { dispatcher, audit } = setup('allow', handler);
    expect(await dispatcher.invoke({ callId: '1', module: 'ui', method: 'notify', args: ['t'], context })).toEqual({ ok: true, value: null });
    expect(await dispatcher.invoke({ callId: '2', module: 'ui', method: 'confirm', args: ['q'], context })).toEqual({ ok: true, value: { b: 1, d: '1970-01-01T00:00:00.000Z' } });
    expect(audit.map((a) => a.outcome)).toEqual(['allowed', 'allowed']);
    expect(audit[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('wraps handler failures and reports unknown modules/methods', async () => {
    const handler: CapabilityHandler = {
      moduleId: 'ui',
      invoke: async (method) => {
        if (method === 'notify') throw new Error('boom');
        throw new RpError('NOT_FOUND', 'nope');
      },
    };
    const { dispatcher, audit } = setup('allow', handler);
    expect(await dispatcher.invoke({ callId: '1', module: 'ui', method: 'notify', args: [], context })).toMatchObject({ ok: false, error: { code: 'CAPABILITY_FAILED', message: 'boom' } });
    expect(await dispatcher.invoke({ callId: '2', module: 'ui', method: 'confirm', args: [], context })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await dispatcher.invoke({ callId: '3', module: 'nope', method: 'x', args: [], context })).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(await dispatcher.invoke({ callId: '4', module: 'media', method: 'list', args: [], context })).toMatchObject({ ok: false, error: { code: 'CAPABILITY_UNKNOWN' } });
    expect(audit.map((a) => a.outcome)).toEqual(['failed', 'failed', 'denied', 'denied']);
  });

  it('rejects prompt-level calls the user declines', async () => {
    const calls: string[] = [];
    const { dispatcher, audit } = setup('prompt', { moduleId: 'system', invoke: async (m) => { calls.push(m); return null; } });
    expect(await dispatcher.invoke({ callId: '1', module: 'system', method: 'exec', args: ['rm'], context })).toMatchObject({ ok: false, error: { code: 'PERMISSION_PROMPT_REJECTED' } });
    expect(calls).toEqual([]);
    expect(audit[0]).toMatchObject({ outcome: 'denied', module: 'system', method: 'exec', args: ['rm'] });
  });

  it('audits a library call the sandbox reports, without checking anything', async () => {
    // lib.<name> runs inside the isolate: there is no handler, no permission and nothing to
    // return — the dispatcher only has to get it into the log.
    const { dispatcher, audit } = setup('deny');
    dispatcher.recordLibCall({ context, name: 'cheer', args: ['happy', 'x'.repeat(5000)], outcome: 'allowed', durationMs: 7 });
    dispatcher.recordLibCall({
      context,
      name: 'pick',
      args: [],
      outcome: 'denied',
      error: { code: 'PERMISSION_DENIED', message: 'lib.pick is an internal helper' },
      durationMs: 0,
    });
    await Promise.resolve();
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ module: 'lib', method: 'cheer', outcome: 'allowed', durationMs: 7, sessionId: 's', characterRef: 'com.example.p/c' });
    expect((audit[0]!.args[1] as string).length).toBeLessThan(1100);
    expect(audit[1]).toMatchObject({ module: 'lib', method: 'pick', outcome: 'denied', error: { code: 'PERMISSION_DENIED' } });
  });

  it('shortens huge string arguments in the audit log', async () => {
    const { dispatcher, audit } = setup('allow', { moduleId: 'system', invoke: async () => null });
    await dispatcher.invoke({ callId: '1', module: 'system', method: 'writeFile', args: ['/f', 'x'.repeat(5000)], context });
    expect((audit[0]!.args[1] as string).length).toBeLessThan(1100);
  });

  it('never audits the value of secrets.set, though the handler gets it', async () => {
    const seen: unknown[][] = [];
    const { dispatcher, audit } = setup('allow', { moduleId: 'secrets', invoke: async (_m, args) => { seen.push(args); return null; } });
    await dispatcher.invoke({ callId: '1', module: 'secrets', method: 'set', args: ['tok', 'very-secret-value'], context });
    expect(seen[0]).toEqual(['tok', 'very-secret-value']);
    expect(audit[0]!.args).toEqual(['tok', '[redacted]']);
    expect(JSON.stringify(audit)).not.toContain('very-secret-value');
  });

  it('normalises wallpaper.set assets like media.showImage', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher, audit } = setup('allow', { moduleId: 'wallpaper', invoke: async (_m, args) => { calls.push(args); return { asset: args[0] }; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };

    expect(await dispatcher.invoke({ callId: '1', module: 'wallpaper', method: 'set', args: ['images/luna-wave.png', { monitor: 'primary' }], context: ctx })).toEqual({ ok: true, value: { asset: 'media/images/luna-wave.png' } });
    expect(calls[0]).toEqual(['media/images/luna-wave.png', { monitor: 'primary' }]);
    expect(await dispatcher.invoke({ callId: '2', module: 'wallpaper', method: 'set', args: [{ path: 'media/images/luna-smile.png', kind: 'image', mime: 'image/png', bytes: 1 }], context: ctx })).toMatchObject({ ok: true });
    expect(calls[1]).toEqual(['media/images/luna-smile.png']);
    expect(await dispatcher.invoke({ callId: '3', module: 'wallpaper', method: 'set', args: ['audio/chime.wav'], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '4', module: 'wallpaper', method: 'set', args: ['../outside.png'], context: ctx })).toMatchObject({ ok: false, error: { code: 'PATH_ESCAPE' } });
    expect(await dispatcher.invoke({ callId: '5', module: 'wallpaper', method: 'set', args: ['images/missing.png'], context: ctx })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    // restore/current take no asset and pass through untouched
    expect(await dispatcher.invoke({ callId: '6', module: 'wallpaper', method: 'restore', args: [], context: ctx })).toMatchObject({ ok: true });
    expect(calls).toHaveLength(3);
    expect(audit.map((a) => a.outcome)).toEqual(['allowed', 'allowed', 'failed', 'failed', 'failed', 'allowed']);
    expect(audit[0]!.args).toEqual(['media/images/luna-wave.png', { monitor: 'primary' }]);
  });

  it('lets media.overlay take an image or a video, but not audio', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'media', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };

    expect(await dispatcher.invoke({ callId: '1', module: 'media', method: 'overlay', args: ['images/luna-wave.png', { opacity: 0.2 }], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '2', module: 'media', method: 'overlay', args: ['video/testcard.webm'], context: ctx })).toMatchObject({ ok: true });
    expect(calls).toEqual([['media/images/luna-wave.png', { opacity: 0.2 }], ['media/video/testcard.webm']]);
    const audio = await dispatcher.invoke({ callId: '3', module: 'media', method: 'overlay', args: ['audio/chime.wav'], context: ctx });
    expect(audio).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('needs an image or video asset') } });
    // The single-kind methods still name the one kind they take.
    const wrong = await dispatcher.invoke({ callId: '4', module: 'media', method: 'playVideo', args: ['images/luna-wave.png'], context: ctx });
    expect(wrong).toMatchObject({ ok: false, error: { message: expect.stringContaining('needs a video asset') } });
    expect(calls).toHaveLength(2);
  });

  it('normalises every asset of media.playPlaylist, audio only, and the asset of media.analyze', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'media', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };
    const ref = { path: 'media/audio/chime.wav', kind: 'audio', mime: 'audio/wav', bytes: 1, tags: [] };

    expect(await dispatcher.invoke({ callId: '1', module: 'media', method: 'playPlaylist', args: [['audio/chime.wav', ref as unknown as Json, 'home:a.mp3'], { loop: true }], context: ctx })).toMatchObject({ ok: true });
    expect(calls).toEqual([[['media/audio/chime.wav', 'media/audio/chime.wav', 'home:a.mp3'], { loop: true }]]);
    const image = await dispatcher.invoke({ callId: '2', module: 'media', method: 'playPlaylist', args: [['audio/chime.wav', 'images/luna-wave.png']], context: ctx });
    expect(image).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('needs an audio asset') } });
    expect(await dispatcher.invoke({ callId: '3', module: 'media', method: 'playPlaylist', args: [[]], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '4', module: 'media', method: 'playPlaylist', args: ['audio/chime.wav'], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '5', module: 'media', method: 'analyze', args: ['video/testcard.webm'], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '6', module: 'media', method: 'analyze', args: ['images/luna-wave.png'], context: ctx })).toMatchObject({ ok: false });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(['media/video/testcard.webm']);
  });

  it('passes a character-home ref (an sdk.webcam capture) to sdk.media as a home: path, by ref or by string', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'media', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };
    const shot = { source: 'home', path: 'webcam/2026-09-15T12-30-00-123Z-abcdef01.jpg', kind: 'image', mime: 'image/jpeg', bytes: 10 };

    expect(await dispatcher.invoke({ callId: '1', module: 'media', method: 'showImage', args: [shot as unknown as Json], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '2', module: 'media', method: 'playAudio', args: ['home:clips/hello.mp3'], context: ctx })).toMatchObject({ ok: true });
    // The handler is told where the file lives; the pack is never consulted for it.
    expect(calls).toEqual([[`home:${shot.path}`], ['home:clips/hello.mp3']]);
    // The kind still has to match the method, and it comes from the extension.
    const wrong = await dispatcher.invoke({ callId: '3', module: 'media', method: 'playVideo', args: [shot as unknown as Json], context: ctx });
    expect(wrong).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('needs a video asset') } });
    // ".." never leaves the home either.
    const escape = await dispatcher.invoke({ callId: '4', module: 'media', method: 'showImage', args: ['home:../../secrets.png'], context: ctx });
    expect(escape).toMatchObject({ ok: false, error: { code: 'PATH_ESCAPE' } });
    expect(calls).toHaveLength(2);
  });

  it('lets sdk.vision take pack, home and plain home paths, images and videos only', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'vision', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };
    const clip = { source: 'home', path: 'webcam/clip.mp4', kind: 'video', mime: 'video/mp4', bytes: 10 };

    expect(await dispatcher.invoke({ callId: '1', module: 'vision', method: 'look', args: ['images/luna-wave.png', { question: 'q' }], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '2', module: 'vision', method: 'look', args: [clip as unknown as Json], context: ctx })).toMatchObject({ ok: true });
    // A plain path the pack does not have is a file the user dropped into the character home.
    expect(await dispatcher.invoke({ callId: '3', module: 'vision', method: 'look', args: ['public-proof/IMG_1.jpg'], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '4', module: 'vision', method: 'meta', args: ['public-proof/IMG_1.jpg'], context: ctx })).toMatchObject({ ok: true });
    expect(calls).toEqual([['media/images/luna-wave.png', { question: 'q' }], ['home:webcam/clip.mp4'], ['home:public-proof/IMG_1.jpg'], ['home:public-proof/IMG_1.jpg']]);
    // meta reads images only; neither takes audio, and the fallback never escapes the home.
    expect(await dispatcher.invoke({ callId: '5', module: 'vision', method: 'meta', args: [clip as unknown as Json], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '6', module: 'vision', method: 'look', args: ['audio/chime.wav'], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '7', module: 'vision', method: 'look', args: ['../../etc/x.png'], context: ctx })).toMatchObject({ ok: false, error: { code: 'PATH_ESCAPE' } });
    expect(calls).toHaveLength(4);
  });

  it('normalises sdk.messaging attach items like media assets, and refuses bad ones before the handler runs', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'messaging', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };
    const note = { source: 'home', path: 'voice/abc.wav' };
    const attach = ['images/luna-wave.png', note, 'companion/photo.jpg'] as unknown as Json;
    expect(await dispatcher.invoke({ callId: '1', module: 'messaging', method: 'notify', args: ['Hi', { attach, buttons: [] }], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '2', module: 'messaging', method: 'send', args: ['tg', 'Hi', { attach: ['audio/chime.wav'] }], context: ctx })).toMatchObject({ ok: true });
    expect(await dispatcher.invoke({ callId: '3', module: 'messaging', method: 'notify', args: ['Hi'], context: ctx })).toMatchObject({ ok: true });
    expect(calls).toEqual([
      ['Hi', { attach: ['media/images/luna-wave.png', 'home:voice/abc.wav', 'home:companion/photo.jpg'], buttons: [] }],
      ['tg', 'Hi', { attach: ['media/audio/chime.wav'] }],
      ['Hi'],
    ]);
    const bad = async (attachArg: unknown) =>
      expect(await dispatcher.invoke({ callId: 'x', module: 'messaging', method: 'notify', args: ['Hi', { attach: attachArg as Json }], context: ctx })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    await bad(['images/luna-wave.png', 'images/luna-wave.png', 'images/luna-wave.png', 'images/luna-wave.png', 'images/luna-wave.png']);
    await bad('images/luna-wave.png');
    await bad(['notes/readme.txt']);
    await bad([{ source: 'pack', path: 'images/nope.png' }]);
    expect(calls).toHaveLength(3);
  });

  it('refuses a character-home ref for sdk.wallpaper.set, which takes pack assets only', async () => {
    const luna = await loadPack(LUNA_DIR);
    const packs = { tryGetLoaded: (id: string) => (id === LUNA_ID ? luna : undefined) };
    const calls: Json[][] = [];
    const { dispatcher } = setup('allow', { moduleId: 'wallpaper', invoke: async (_m, args) => { calls.push(args); return null; } }, packs);
    const ctx = { ...context, packId: LUNA_ID, packRoot: luna.root };
    const shot = { source: 'home', path: 'webcam/2026-09-15T12-30-00-123Z-abcdef01.jpg', kind: 'image', mime: 'image/jpeg', bytes: 10 };

    const result = await dispatcher.invoke({ callId: '1', module: 'wallpaper', method: 'set', args: [shot as unknown as Json], context: ctx });
    // Named for what it is, rather than reported as a pack file that does not exist.
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', message: expect.stringContaining('is a file in the character home') } });
    expect(calls).toEqual([]);
  });

  it('unwraps MediaHandle objects to ids for media.update and media.close, passing the changes through', async () => {
    const calls: Array<[string, Json[]]> = [];
    const { dispatcher } = setup('allow', { moduleId: 'media', invoke: async (m, args) => { calls.push([m, args]); return null; } });
    const handle = { id: 'm42', kind: 'image', asset: 'media/images/x.png' };
    const changes = { monitor: 'cursor', layer: 'background', opacity: 0.5, x: 0.1, y: 0.2 };
    expect(await dispatcher.invoke({ callId: '1', module: 'media', method: 'update', args: [handle, changes], context })).toEqual({ ok: true, value: null });
    expect(await dispatcher.invoke({ callId: '2', module: 'media', method: 'update', args: ['m43', changes], context })).toEqual({ ok: true, value: null });
    expect(await dispatcher.invoke({ callId: '3', module: 'media', method: 'close', args: [handle], context })).toEqual({ ok: true, value: null });
    expect(calls).toEqual([
      ['update', ['m42', changes]],
      ['update', ['m43', changes]],
      ['close', ['m42']],
    ]);
    expect(await dispatcher.invoke({ callId: '4', module: 'media', method: 'update', args: [{ kind: 'image' }, changes], context })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(await dispatcher.invoke({ callId: '5', module: 'media', method: 'close', args: [7], context })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT' } });
    expect(calls).toHaveLength(3);
  });
});
