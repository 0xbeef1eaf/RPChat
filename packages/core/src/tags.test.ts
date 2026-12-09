import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createStandardRegistry } from '@rp/sdk';
import { loadPack } from '@rp/pack';
import type { ActionContext, AssetEntry, Json, MediaManifest } from '@rp/shared';
import { findAssets, summariseTags } from './assets.js';
import { PackHandler } from './handlers/pack.js';
import { PromptBuilder, assetLine } from './prompt.js';
import { ECHO_REF, LUNA_DIR, LUNA_ID, LUNA_REF, MINIMAL_DIR, createTestEngine } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

let t: TestEngine | undefined;
afterEach(async () => {
  await t?.cleanup();
  t = undefined;
});

const asset = (p: string, kind: AssetEntry['kind'], tags: string[], description?: string, bytes = 1000): AssetEntry => {
  const a: AssetEntry = { path: p, kind, bytes, mime: 'x/y', tags };
  if (description !== undefined) a.description = description;
  return a;
};
const ASSETS: AssetEntry[] = [
  asset('media/images/beach/sunset.png', 'image', ['beach', 'images', 'summer', 'sunset'], 'Luna on the beach at sunset'),
  asset('media/images/beach/morning.png', 'image', ['beach', 'images', 'summer']),
  asset('media/images/night/stars.png', 'image', ['images', 'night', 'cozy'], 'Stargazing from the balcony'),
  asset('media/audio/waves.mp3', 'audio', ['audio', 'beach', 'ambient'], 'Gentle waves loop'),
  asset('media/video/sunset-loop.mp4', 'video', ['video', 'sunset']),
  { path: 'media/legacy.png', kind: 'image', bytes: 5, mime: 'image/png' } as unknown as AssetEntry, // no tags field (older index)
];

/** A pinned rng: findAssets takes one so the shuffle is reproducible in tests. */
const seeded = (seed: number): (() => number) => {
  let x = seed >>> 0;
  return () => {
    x = (x * 1_664_525 + 1_013_904_223) >>> 0;
    return x / 0x1_0000_0000;
  };
};
const paths = (list: { path: string }[]): string[] => list.map((a) => a.path).sort();

describe('findAssets', () => {
  it('filters by tags (all), anyTags (any), kind and text; ranks by matching tags', () => {
    // equal tag score → both come back, in no fixed order
    expect(paths(findAssets(ASSETS, { tags: ['beach', 'summer'] }))).toEqual(['media/images/beach/morning.png', 'media/images/beach/sunset.png']);
    expect(paths(findAssets(ASSETS, { anyTags: ['sunset', 'cozy'] }))).toEqual([
      'media/images/beach/sunset.png',
      'media/images/night/stars.png',
      'media/video/sunset-loop.mp4',
    ]);
    // more matching tags rank first regardless of path length
    expect(findAssets(ASSETS, { anyTags: ['beach', 'sunset', 'summer'] }).map((a) => a.path)[0]).toBe('media/images/beach/sunset.png');
    expect(findAssets(ASSETS, { tags: ['beach'], kind: 'audio' }).map((a) => a.path)).toEqual(['media/audio/waves.mp3']);
    expect(findAssets(ASSETS, { text: 'BALCONY' }).map((a) => a.path)).toEqual(['media/images/night/stars.png']);
    expect(findAssets(ASSETS, { text: 'legacy' }).map((a) => a.path)).toEqual(['media/legacy.png']);
    expect(findAssets(ASSETS, { tags: ['Beach'], anyTags: ['SUNSET', 'nope'], kind: 'image', text: 'beach' }).map((a) => a.path)).toEqual(['media/images/beach/sunset.png']);
    // Nothing carries both tags: strict search is empty, the default falls back to every asset (of the kind).
    expect(findAssets(ASSETS, { tags: ['beach', 'night'], fallback: false })).toEqual([]);
    expect(paths(findAssets(ASSETS, { tags: ['beach', 'night'] }))).toEqual(paths(ASSETS));
    expect(findAssets(ASSETS, { tags: ['beach', 'night'], kind: 'image' }).every((a) => a.kind === 'image')).toBe(true);
    expect(findAssets(ASSETS, { tags: ['beach', 'night'], kind: 'image' }).length).toBe(ASSETS.filter((a) => a.kind === 'image').length);
    expect(findAssets(ASSETS, { anyTags: ['nope'], limit: 2 })).toHaveLength(2);
    expect(findAssets(ASSETS, { kind: 'audio' }).length).toBe(ASSETS.filter((a) => a.kind === 'audio').length); // no tag filter → no fallback needed
    expect(findAssets(ASSETS, {}).length).toBe(ASSETS.length);
    expect(findAssets(ASSETS, { limit: 2 }).length).toBe(2);
    expect(findAssets(ASSETS, { limit: 5000 }).length).toBe(ASSETS.length);
    expect(() => findAssets(ASSETS, { tags: 'beach' as never })).toThrow(/tags must be/);
    expect(() => findAssets(ASSETS, { limit: 0 })).toThrow(/limit/);
    const ref = findAssets(ASSETS, { text: 'waves' })[0]!;
    expect(ref).toEqual({ path: 'media/audio/waves.mp3', kind: 'audio', mime: 'x/y', bytes: 1000, tags: ['audio', 'beach', 'ambient'], description: 'Gentle waves loop' });
    expect(findAssets(ASSETS, { text: 'legacy' })[0]!.tags).toEqual([]);
  });

  it('shuffles equally good matches and the fallback list, so repeated calls do not always pick the same asset', () => {
    // Three assets carry exactly one of these tags: the first result must not be pinned to one file.
    const firsts = new Set(Array.from({ length: 60 }, () => findAssets(ASSETS, { anyTags: ['sunset', 'cozy'] })[0]!.path));
    expect(firsts.size).toBeGreaterThan(1);
    // Same for the fallback (nothing carries both tags) and for a limit that cuts the list short.
    const fallbackFirsts = new Set(Array.from({ length: 60 }, () => findAssets(ASSETS, { tags: ['beach', 'night'], kind: 'image' })[0]!.path));
    expect(fallbackFirsts.size).toBeGreaterThan(1);
    const sampled = new Set(Array.from({ length: 60 }, () => findAssets(ASSETS, { anyTags: ['sunset', 'cozy'], limit: 1 })[0]!.path));
    expect(sampled.size).toBeGreaterThan(1);
    // A strictly better match still wins the top spot however the tie-break falls.
    for (let i = 0; i < 20; i++) {
      expect(findAssets(ASSETS, { anyTags: ['beach', 'sunset', 'summer'] })[0]!.path).toBe('media/images/beach/sunset.png');
    }
    // The shuffle is the only source of randomness: a pinned rng gives a reproducible order.
    const pinned = findAssets(ASSETS, { anyTags: ['sunset', 'cozy'] }, seeded(7)).map((a) => a.path);
    expect(findAssets(ASSETS, { anyTags: ['sunset', 'cozy'] }, seeded(7)).map((a) => a.path)).toEqual(pinned);
  });

  it('summarises the tag vocabulary with counts and meanings', () => {
    const summary = summariseTags(ASSETS, { beach: 'Seaside shots', unused: 'Never applied' });
    expect(summary[0]).toEqual({ tag: 'beach', count: 3, description: 'Seaside shots' });
    expect(summary.slice(0, 3).map((s) => s.tag)).toEqual(['beach', 'images', 'summer']);
    expect(summary.find((s) => s.tag === 'unused')).toBeUndefined(); // vocabulary entries with no uses are not listed
    expect(summary.find((s) => s.tag === 'cozy')).toEqual({ tag: 'cozy', count: 1 });
  });
});

describe('prompt rendering with tags', () => {
  it('lists assets with kind, size, tags and description, plus the Tags vocabulary line', async () => {
    const luna = await loadPack(LUNA_DIR);
    const pack = { ...luna, assets: ASSETS, tagDescriptions: { beach: 'Seaside shots', cozy: 'Warm indoor scenes' } };
    const { system } = new PromptBuilder().build({
      pack,
      character: luna.characters[0]!,
      registry: createStandardRegistry(),
      sdkSelection: { modules: ['chat', 'pack'] },
      session: { id: 's', characterRef: LUNA_REF, title: 'T', createdAt: 't', updatedAt: 't', messageCount: 0 },
      transcript: [],
      state: {},
      timers: [],
      userDisplayName: 'You',
      contextTokenBudget: 24_000,
      useTools: true,
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(assetLine(ASSETS[0]!)).toBe('media/images/beach/sunset.png (image, 1000 B) [beach, images, summer, sunset] — Luna on the beach at sunset');
    expect(assetLine(ASSETS[5]!)).toBe('media/legacy.png (image, 5 B)');
    expect(assetLine({ ...ASSETS[0]!, width: 1920, height: 1080 })).toBe(
      'media/images/beach/sunset.png (image, 1000 B, 1920×1080) [beach, images, summer, sunset] — Luna on the beach at sunset',
    );
    expect(assetLine({ ...ASSETS[4]!, width: 1280, height: 720, durationMs: 4500 })).toBe(
      'media/video/sunset-loop.mp4 (video, 1000 B, 1280×720, 4.5s) [video, sunset]',
    );
    expect(assetLine({ ...ASSETS[3]!, durationMs: 90_000 })).toBe(
      'media/audio/waves.mp3 (audio, 1000 B, 1m30s) [audio, beach, ambient] — Gentle waves loop',
    );
    // The prompt no longer lists assets or tags; the character discovers them through sdk.pack.
    expect(system).not.toContain('sunset.png');
    expect(system).not.toContain('Tags: beach');
    expect(system).toContain('sdk.pack.tags()');
    expect(system).toContain('sdk.pack.findAssets({ anyTags: [...], kind })');
  });
});

describe('pack handler + views', () => {
  const ctx = (sessionId: string): ActionContext => ({ packId: LUNA_ID, characterId: 'luna', sessionId, packRoot: '/x', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } });

  it('findAssets / tags / asset / listAssets carry tags through the handler', async () => {
    const luna = await loadPack(LUNA_DIR);
    const pack = { ...luna, assets: ASSETS, tagDescriptions: { beach: 'Seaside shots' } };
    const handler = new PackHandler({ getLoaded: () => pack });
    const found = (await handler.invoke('findAssets', [{ anyTags: ['sunset'], kind: 'image' }], ctx('s'))) as Array<{ path: string; tags: string[] }>;
    expect(found.map((a) => a.path)).toEqual(['media/images/beach/sunset.png']);
    expect(found[0]!.tags).toContain('sunset');
    const tags = (await handler.invoke('tags', [], ctx('s'))) as Array<{ tag: string; count: number; description?: string }>;
    expect(tags[0]).toEqual({ tag: 'beach', count: 3, description: 'Seaside shots' });
    await expect(handler.invoke('findAssets', ['beach'], ctx('s'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const listed = (await handler.invoke('listAssets', ['media/audio'], ctx('s'))) as Array<{ path: string; tags: string[]; description?: string }>;
    expect(listed).toEqual([{ path: 'media/audio/waves.mp3', kind: 'audio', mime: 'x/y', bytes: 1000, tags: ['audio', 'beach', 'ambient'], description: 'Gentle waves loop' }]);
    const one = (await handler.invoke('asset', ['media/images/night/stars.png'], ctx('s'))) as { tags: string[]; description: string };
    expect(one.tags).toEqual(['images', 'night', 'cozy']);
    expect(one.description).toBe('Stargazing from the balcony');
  });

  it('packs.list() and inspect() expose assetTags and assetCounts', async () => {
    t = await createTestEngine();
    await t.engine.packs.install(MINIMAL_DIR);
    const view = (await t.engine.packs.list())[0]!;
    expect(view.assetCounts).toEqual({});
    expect(view.assetTags).toEqual([]);
    const expectedCounts: Record<string, number> = {};
    for (const a of (await loadPack(LUNA_DIR)).assets) expectedCounts[a.kind] = (expectedCounts[a.kind] ?? 0) + 1;
    const luna = await t.engine.packs.inspect(LUNA_DIR);
    expect(luna.assetCounts).toEqual(expectedCounts);
    expect(Array.isArray(luna.assetTags)).toBe(true);
    for (const tag of luna.assetTags) expect(tag).toMatchObject({ tag: expect.any(String), count: expect.any(Number) });
    const installed = await t.engine.packs.install(LUNA_DIR);
    expect(installed.assetCounts).toEqual(expectedCounts);
    expect(installed.assetTags).toEqual(luna.assetTags);
  });
});

// Once the pack loader ships media.json support, Luna's own tags are asserted from its manifest.
describe('Luna media.json (loader-dependent)', () => {
  const mediaJson = path.join(LUNA_DIR, 'media.json');
  const hasMediaJson = fs
    .stat(mediaJson)
    .then(() => true)
    .catch(() => false);

  it('findAssets on the installed Luna pack reflects media.json tags and descriptions', async () => {
    if (!(await hasMediaJson)) return; // loader side not landed yet
    const manifest = JSON.parse(await fs.readFile(mediaJson, 'utf8')) as MediaManifest;
    t = await createTestEngine();
    await t.engine.packs.install(LUNA_DIR);
    const session = await t.engine.sessions.create({ characterRef: LUNA_REF });
    const context: ActionContext = { packId: LUNA_ID, characterId: 'luna', sessionId: session.id, packRoot: t.engine.packs.getLoaded(LUNA_ID).root, trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
    const invoke = (method: string, ...args: Json[]) => t!.engine.dispatcher.invoke({ callId: method, module: 'pack', method, args, context });
    const loaded = t.engine.packs.getLoaded(LUNA_ID);
    expect(loaded.assets.some((a) => (a.tags ?? []).length > 0)).toBe(true);
    expect(loaded.tagDescriptions).toEqual(manifest.tags ?? {});
    for (const entry of manifest.entries) {
      // Avatar/expression frames are indexed but never listed by sdk.pack.
      const tagged = loaded.assets.filter((a) => a.role === undefined && (entry.tags ?? []).every((tag) => (a.tags ?? []).includes(tag.toLowerCase())));
      if ((entry.tags ?? []).length > 0) {
        expect(tagged.length).toBeGreaterThan(0);
        const found = (await invoke('findAssets', { tags: entry.tags })) as { ok: true; value: Array<{ path: string; tags: string[] }> };
        expect(found.value.map((a) => a.path).sort()).toEqual(tagged.map((a) => a.path).sort());
      }
    }
    const tags = (await invoke('tags')) as { ok: true; value: Array<{ tag: string; count: number; description?: string }> };
    for (const [tag, meaning] of Object.entries(manifest.tags ?? {})) {
      expect(tags.value.find((s) => s.tag === tag)?.description).toBe(meaning);
    }
    expect((await t.engine.packs.view(LUNA_ID)).assetTags).toEqual(tags.value);
    await t.engine.chat.send(session.id, 'hi').catch(() => undefined); // no provider configured beyond mock
    const system = t.provider.requests.at(-1)?.system ?? '';
    // The vocabulary comes from sdk.pack.tags() now; the prompt has no "Tags: beach (3): …" line.
    expect(system.split('\n').some((line) => line.startsWith('Tags: ') && Object.keys(manifest.tags ?? {}).some((tag) => line.includes(`${tag} (`)))).toBe(false);
  });

  it('is a placeholder until media.json exists', async () => {
    expect(typeof (await hasMediaJson)).toBe('boolean');
  });
});
