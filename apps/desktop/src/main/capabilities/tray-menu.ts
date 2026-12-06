/**
 * The characters' own items in the app's tray menu (`sdk.ui.tray.setMenu`).
 *
 * Each character has one short list, shown under its name between the app's items and Quit.
 * Picking an item raises `tray-action` for that character alone. The lists are kept in a small
 * JSON file so they are back after a restart, and dropped when the character is reset or its pack
 * is uninstalled. A list whose pack is no longer installed is not shown.
 *
 * A character with open `sdk.todo` items also gets its count in its heading ("Velvet: 3 to do"),
 * even without items of its own. Counts are not saved: the to-do store sets them again on start.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HostEvent } from '@rp/shared';
import { RpError, parseCharacterRef } from '@rp/shared';

export interface TrayItem {
  id: string;
  label: string;
  enabled: boolean;
}

export interface TraySection {
  characterRef: string;
  /** The character's display name when the list was set: the heading above its items. */
  name: string;
  items: TrayItem[];
  /** Open `sdk.todo` items, shown in the heading. Absent when there are none. */
  todo?: number;
}

/** The heading of a character's section: its name, with its open to-do count when it has one. */
export function trayHeading(section: Pick<TraySection, 'name' | 'todo'>): string {
  return section.todo ? `${section.name}: ${section.todo} to do` : section.name;
}

export const TRAY_ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
export const TRAY_ITEMS_MAX = 8;
export const TRAY_LABEL_MAX = 40;

/** Pure: the `setMenu` items checked and tidied. An empty array clears the character's items. */
export function parseTrayItems(value: unknown): TrayItem[] {
  if (!Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', 'items must be an array of { id, label, enabled? }');
  if (value.length > TRAY_ITEMS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${TRAY_ITEMS_MAX} tray items per character`);
  const seen = new Set<string>();
  return value.map((raw) => {
    const item = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = item['id'];
    if (typeof id !== 'string' || !TRAY_ITEM_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', 'each tray item needs an id of 1-48 letters, digits or _ . : -');
    if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `tray item id "${id}" is used twice`);
    seen.add(id);
    const label = typeof item['label'] === 'string' ? item['label'].replace(/\s+/g, ' ').trim() : '';
    if (!label) throw new RpError('INVALID_ARGUMENT', `tray item "${id}" needs a label`);
    return { id, label: label.length > TRAY_LABEL_MAX ? `${label.slice(0, TRAY_LABEL_MAX - 1)}…` : label, enabled: item['enabled'] !== false };
  });
}

/** One line of the finished tray menu. */
export type TrayEntry<AppId extends string = string> =
  | { kind: 'app'; id: AppId; label: string }
  | { kind: 'separator' }
  | { kind: 'header'; label: string }
  | { kind: 'character'; characterRef: string; id: string; label: string; enabled: boolean };

/**
 * Pure: the app's own menu with each character's items inserted before Quit (or at the end when
 * there is no Quit): a separator, the character's name as a greyed heading, then its items.
 * Characters are sorted by name so the menu does not reshuffle as lists are set.
 */
export function mergeTrayMenu<AppId extends string>(
  base: Array<{ id: AppId; label: string } | { type: 'separator' }>,
  sections: TraySection[],
): Array<TrayEntry<AppId>> {
  const entries: Array<TrayEntry<AppId>> = base.map((item) => ('type' in item ? { kind: 'separator' } : { kind: 'app', id: item.id, label: item.label }));
  const quit = entries.findIndex((e) => e.kind === 'app' && e.id === 'quit');
  const at = quit > 0 && entries[quit - 1]!.kind === 'separator' ? quit - 1 : quit >= 0 ? quit : entries.length;
  const added: Array<TrayEntry<AppId>> = [];
  for (const section of [...sections].filter((s) => s.items.length > 0 || s.todo).sort((a, b) => a.name.localeCompare(b.name) || a.characterRef.localeCompare(b.characterRef))) {
    added.push({ kind: 'separator' }, { kind: 'header', label: trayHeading(section) });
    for (const item of section.items) added.push({ kind: 'character', characterRef: section.characterRef, ...item });
  }
  entries.splice(at, 0, ...added);
  return entries;
}

export interface TrayMenuStoreDeps {
  file: string;
  /** Whether the character's pack is installed; other lists are kept but not shown. */
  alive(characterRef: string): boolean;
  emit(event: HostEvent): void;
  logger: { warn(message: string, ...rest: unknown[]): void };
}

export class TrayMenuStore {
  private sectionsByRef: Map<string, TraySection> | undefined;
  /** Open to-do counts per character, with the name to show when it has no items. */
  private readonly todoCounts = new Map<string, { name: string; open: number }>();
  private readonly listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  /** Whether the app has a tray icon right now (set by `index.ts`); `setMenu` reports it. */
  trayShown = false;

  constructor(private readonly deps: TrayMenuStoreDeps) {}

  /** Read the saved lists (once, before the tray is first built). */
  async load(): Promise<void> {
    if (this.sectionsByRef) return;
    const map = new Map<string, TraySection>();
    try {
      const parsed = JSON.parse(await fs.readFile(this.deps.file, 'utf8')) as unknown;
      if (Array.isArray(parsed)) {
        for (const raw of parsed as Array<Partial<TraySection>>) {
          if (typeof raw?.characterRef !== 'string' || typeof raw.name !== 'string') continue;
          try {
            map.set(raw.characterRef, { characterRef: raw.characterRef, name: raw.name, items: parseTrayItems(raw.items) });
          } catch {
            // A list that no longer passes the checks is dropped.
          }
        }
      }
    } catch {
      // No file yet, or unreadable: start empty.
    }
    this.sectionsByRef ??= map;
  }

  /** The lists to show, for characters whose pack is installed. */
  sections(): TraySection[] {
    const out: TraySection[] = [];
    for (const s of this.sectionsByRef?.values() ?? []) {
      const todo = this.todoCounts.get(s.characterRef)?.open;
      out.push(todo ? { ...s, todo } : s);
    }
    for (const [characterRef, c] of this.todoCounts) {
      if (c.open > 0 && !this.sectionsByRef?.has(characterRef)) out.push({ characterRef, name: c.name, items: [], todo: c.open });
    }
    return out.filter((s) => (s.items.length > 0 || s.todo) && this.deps.alive(s.characterRef));
  }

  /** A character's open `sdk.todo` count (0 hides it). Not saved; tells the tray to rebuild when it changed. */
  setTodoCount(characterRef: string, name: string, open: number): void {
    const old = this.todoCounts.get(characterRef);
    if ((old?.open ?? 0) === open && (open === 0 || old?.name === name)) return;
    if (open > 0) this.todoCounts.set(characterRef, { name, open });
    else this.todoCounts.delete(characterRef);
    this.notify();
  }

  /** Replace one character's items (an empty list removes them). */
  async set(characterRef: string, name: string, items: TrayItem[]): Promise<void> {
    await this.load();
    if (items.length === 0) this.sectionsByRef!.delete(characterRef);
    else this.sectionsByRef!.set(characterRef, { characterRef, name, items });
    await this.changed();
  }

  /** A character was reset: its items go. */
  async clearOwner(characterRef: string): Promise<void> {
    await this.load();
    if (this.sectionsByRef!.delete(characterRef)) await this.changed();
  }

  /** A pack was uninstalled: its characters' items go. Returns how many lists were removed. */
  async clearPack(packId: string): Promise<number> {
    await this.load();
    let removed = 0;
    for (const ref of [...this.sectionsByRef!.keys()]) {
      if (parseCharacterRef(ref).packId === packId && this.sectionsByRef!.delete(ref)) removed++;
    }
    if (removed > 0) await this.changed();
    return removed;
  }

  /** The user picked a character's item: `tray-action` goes to that character only. */
  activate(characterRef: string, id: string): void {
    const item = this.sectionsByRef?.get(characterRef)?.items.find((i) => i.id === id);
    if (!item || !item.enabled) return;
    this.deps.emit({ name: 'tray-action', data: { characterRef, id, label: item.label }, at: new Date().toISOString() });
  }

  /** Called whenever the lists change; returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (err) {
        this.deps.logger.warn('[tray] a menu listener failed', err);
      }
    }
  }

  private async changed(): Promise<void> {
    this.notify();
    const snapshot = JSON.stringify([...this.sectionsByRef!.values()], null, 2);
    const write = this.chain.then(async () => {
      await fs.mkdir(path.dirname(this.deps.file), { recursive: true });
      await fs.writeFile(this.deps.file, snapshot);
    });
    this.chain = write.catch((err: unknown) => this.deps.logger.warn('[tray] could not save the tray menu', err));
    await this.chain;
  }
}
