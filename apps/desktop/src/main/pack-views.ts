/**
 * The thin desktop's copy of each server pack it has been asked to act for.
 *
 * Packs are installed on the server; the desktop's capability handlers (`avatar`, `media`,
 * `widgets`, `wallpaper`, …) still resolve characters, expressions and asset paths through
 * `packs.getLoaded()`, as they did when the engine ran in-process. This keeps the server's
 * `packs:clientView` (manifest, character definitions, asset index) per pack in memory and on disk
 * beside the pack's lazily fetched assets (`<assetCacheDir>/<packId>/`), so the handlers work at
 * startup before the server answers and while it is unreachable. A view is refreshed once per
 * connection; when the pack's version changed, its cached assets are dropped so stale files are
 * fetched again.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { joinRelative } from '@rp/pack';
import type { ClientPackView, LoadedCharacter, LoadedPack } from '@rp/shared';

export const PACK_VIEW_FILENAME = '.rp-pack-view.json';

export interface PackViewsDeps {
  /** `<userData>/asset-cache`: one directory per pack. */
  cacheDir: string;
  /** Fetch the server's view of a pack; undefined when it cannot be asked (not connected). */
  fetch(packId: string): Promise<ClientPackView | undefined>;
  logger: { warn(message: string, ...rest: unknown[]): void; debug(message: string, ...rest: unknown[]): void };
}

/** Pure: a cached view as the `LoadedPack` the handlers expect (no persona, scripts or library). */
export function loadedPackFromView(view: ClientPackView, root: string): LoadedPack {
  const characters: LoadedCharacter[] = view.characters.map((c) => ({
    dir: c.dir,
    definition: c.definition,
    personaText: '',
    behaviourSources: {},
    library: { files: {}, functions: {} } as unknown as LoadedCharacter['library'],
    ...(c.avatarPath ? { avatarPath: c.avatarPath } : {}),
  }));
  return {
    root,
    manifest: view.manifest,
    character: characters[0]!,
    characters,
    assets: view.assets,
    ...(view.tagDescriptions ? { tagDescriptions: view.tagDescriptions } : {}),
  };
}

/** Pure: pack-relative paths of a character's avatar images (its `avatarSet` expressions and card avatar). */
export function avatarFilesOf(pack: LoadedPack, characterId: string): string[] {
  const character = pack.characters.find((c) => c.definition.id === characterId);
  if (!character) return [];
  const out = new Set<string>();
  for (const rel of Object.values(character.definition.avatarSet?.expressions ?? {})) {
    try {
      out.add(joinRelative(character.dir, rel));
    } catch {
      /* an unsafe path is refused by the avatar handler too */
    }
  }
  if (character.avatarPath) out.add(character.avatarPath);
  return [...out];
}

export class PackViews {
  private readonly loaded = new Map<string, LoadedPack>();
  /** Packs whose view was fetched on the current connection. */
  private readonly fresh = new Set<string>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(private readonly deps: PackViewsDeps) {}

  rootFor(packId: string): string {
    return path.join(this.deps.cacheDir, packId);
  }

  /** The pack as last seen (memory, else the copy on disk), or undefined when never seen. */
  get(packId: string): LoadedPack | undefined {
    const hit = this.loaded.get(packId);
    if (hit) return hit;
    const view = this.readSaved(packId);
    if (!view) return undefined;
    const pack = loadedPackFromView(view, this.rootFor(packId));
    this.loaded.set(packId, pack);
    return pack;
  }

  /** A new connection: every pack is asked for again the next time it is needed. */
  markStale(): void {
    this.fresh.clear();
  }

  /** Make sure the pack's view is current for this connection. Never throws. */
  async ensure(packId: string): Promise<LoadedPack | undefined> {
    if (!this.fresh.has(packId)) {
      let run = this.inflight.get(packId);
      if (!run) {
        run = this.refresh(packId).finally(() => this.inflight.delete(packId));
        this.inflight.set(packId, run);
      }
      await run;
    }
    return this.get(packId);
  }

  private async refresh(packId: string): Promise<void> {
    let view: ClientPackView | undefined;
    try {
      view = await this.deps.fetch(packId);
    } catch (err) {
      // Not installed there (a call without a real pack id): do not ask again on every call.
      if ((err as { code?: unknown }).code === 'NOT_FOUND') this.fresh.add(packId);
      this.deps.logger.debug(`[packs] no view of ${packId} from the server: ${(err as Error).message}`);
      return;
    }
    if (!view || view.packId !== packId || !Array.isArray(view.characters)) return;
    this.fresh.add(packId);
    const previous = this.readSaved(packId);
    const root = this.rootFor(packId);
    if (previous && previous.manifest?.version !== view.manifest?.version) {
      this.deps.logger.debug(`[packs] ${packId} changed ${previous.manifest?.version} → ${view.manifest?.version}: dropping cached assets`);
      this.clearAssets(root);
    }
    try {
      fs.mkdirSync(root, { recursive: true });
      const file = path.join(root, PACK_VIEW_FILENAME);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(view));
      fs.renameSync(tmp, file);
    } catch (err) {
      this.deps.logger.warn(`[packs] could not save the view of ${packId}: ${(err as Error).message}`);
    }
    this.loaded.set(packId, loadedPackFromView(view, root));
  }

  private readSaved(packId: string): ClientPackView | undefined {
    try {
      const view = JSON.parse(fs.readFileSync(path.join(this.rootFor(packId), PACK_VIEW_FILENAME), 'utf8')) as ClientPackView;
      return view && view.packId === packId && Array.isArray(view.characters) ? view : undefined;
    } catch {
      return undefined;
    }
  }

  private clearAssets(root: string): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === PACK_VIEW_FILENAME) continue;
      try {
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
      } catch {
        /* a file in use stays; it is replaced when fetched again */
      }
    }
  }
}
