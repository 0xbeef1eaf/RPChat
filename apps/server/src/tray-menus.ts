/**
 * The characters' tray menus (`sdk.ui.tray.setMenu`), kept on the server.
 *
 * The tray itself is drawn by a desktop client, but a character usually sets its menu once (on
 * install, at session start, when a count changes) — often while no desktop is connected, or before
 * the one that is connected has started. So the server remembers each character's latest list and
 * hands every list to a desktop when it connects; `setMenu` is forwarded live as well. Lists are
 * dropped when the character is reset or its pack is uninstalled.
 */
import * as path from 'node:path';
import type { Json } from '@rp/shared';
import { parseCharacterRef } from '@rp/shared';
import { readJsonFile, writeJsonFile } from './store.js';

export interface StoredTrayMenu {
  characterRef: string;
  /** The items exactly as the character passed them (the desktop checks and tidies them). */
  items: Json;
}

export class ServerTrayMenus {
  private readonly file: string;
  private readonly menus = new Map<string, StoredTrayMenu>();

  constructor(dir: string) {
    this.file = path.join(dir, 'tray-menus.json');
    const saved = readJsonFile<StoredTrayMenu[]>(this.file);
    if (Array.isArray(saved)) {
      for (const m of saved) {
        if (m && typeof m.characterRef === 'string' && Array.isArray(m.items) && m.items.length > 0) this.menus.set(m.characterRef, m);
      }
    }
  }

  /** Remember a character's list; an empty (or non-array) list forgets it. */
  set(characterRef: string, items: Json | undefined): void {
    if (Array.isArray(items) && items.length > 0) this.menus.set(characterRef, { characterRef, items });
    else if (!this.menus.delete(characterRef)) return;
    this.save();
  }

  list(): StoredTrayMenu[] {
    return [...this.menus.values()];
  }

  clearOwner(characterRef: string): void {
    if (this.menus.delete(characterRef)) this.save();
  }

  clearPack(packId: string): void {
    let removed = false;
    for (const ref of [...this.menus.keys()]) {
      if (parseCharacterRef(ref).packId === packId) removed = this.menus.delete(ref) || removed;
    }
    if (removed) this.save();
  }

  private save(): void {
    try {
      writeJsonFile(this.file, this.list());
    } catch {
      /* best effort: the next setMenu writes again */
    }
  }
}
