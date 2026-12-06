import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostEvent } from '@rp/shared';
import { trayMenuTemplate } from '../quit-guard.js';
import { TrayMenuStore, mergeTrayMenu, parseTrayItems } from './tray-menu.js';

describe('tray items', () => {
  it('checks and tidies the items', () => {
    expect(parseTrayItems([])).toEqual([]);
    expect(parseTrayItems([{ id: 'stop', label: ' I need\nto stop ' }, { id: 'task', label: 'Task', enabled: false }])).toEqual([
      { id: 'stop', label: 'I need to stop', enabled: true },
      { id: 'task', label: 'Task', enabled: false },
    ]);
    expect(parseTrayItems([{ id: 'a', label: 'x'.repeat(60) }])[0]!.label).toHaveLength(40);
    expect(() => parseTrayItems('nope')).toThrow();
    expect(() => parseTrayItems([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }])).toThrow(/twice/);
    expect(() => parseTrayItems([{ id: 'a', label: '' }])).toThrow(/label/);
    expect(() => parseTrayItems(Array.from({ length: 9 }, (_, i) => ({ id: `i${i}`, label: 'x' })))).toThrow(/at most 8/);
  });

  it('puts each character’s items under its name, before Quit, sorted by name', () => {
    const menu = mergeTrayMenu(trayMenuTemplate(true), [
      { characterRef: 'p/velvet', name: 'Velvet', items: [{ id: 'stop', label: 'I need to stop', enabled: true }] },
      { characterRef: 'p/empty', name: 'Aaa', items: [] },
      { characterRef: 'p/luna', name: 'Luna', items: [{ id: 'tea', label: 'Tea?', enabled: false }] },
    ]);
    expect(menu).toEqual([
      { kind: 'app', id: 'stop-toys', label: 'Stop all toys' },
      { kind: 'app', id: 'show', label: 'Show rpchat' },
      { kind: 'app', id: 'hide', label: 'Hide window' },
      { kind: 'app', id: 'check-updates', label: 'Check for updates…' },
      { kind: 'separator' },
      { kind: 'header', label: 'Luna' },
      { kind: 'character', characterRef: 'p/luna', id: 'tea', label: 'Tea?', enabled: false },
      { kind: 'separator' },
      { kind: 'header', label: 'Velvet' },
      { kind: 'character', characterRef: 'p/velvet', id: 'stop', label: 'I need to stop', enabled: true },
      { kind: 'separator' },
      { kind: 'app', id: 'quit', label: 'Quit' },
    ]);
  });

  it('appends at the end when quitting is not allowed', () => {
    const menu = mergeTrayMenu(trayMenuTemplate(false), [{ characterRef: 'p/luna', name: 'Luna', items: [{ id: 'tea', label: 'Tea?', enabled: true }] }]);
    expect(menu.slice(4).map((e) => e.kind)).toEqual(['separator', 'header', 'character']);
  });
});

describe('TrayMenuStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tray-menu-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = (events: HostEvent[] = [], alive = (_ref: string) => true) =>
    new TrayMenuStore({ file: path.join(dir, 'tray-menu.json'), alive, emit: (e) => events.push(e), logger: { warn: () => undefined } });

  it('keeps the items across a restart, tells listeners, and raises tray-action for enabled items only', async () => {
    const events: HostEvent[] = [];
    const a = store(events);
    let changes = 0;
    a.onChange(() => changes++);
    await a.set('p/luna', 'Luna', parseTrayItems([{ id: 'tea', label: 'Tea?' }, { id: 'off', label: 'Off', enabled: false }]));
    expect(changes).toBe(1);
    a.activate('p/luna', 'tea');
    a.activate('p/luna', 'off');
    a.activate('p/nova', 'tea');
    expect(events).toMatchObject([{ name: 'tray-action', data: { characterRef: 'p/luna', id: 'tea', label: 'Tea?' } }]);

    const b = store();
    await b.load();
    expect(b.sections()).toEqual([{ characterRef: 'p/luna', name: 'Luna', items: [{ id: 'tea', label: 'Tea?', enabled: true }, { id: 'off', label: 'Off', enabled: false }] }]);
  });

  it('clears on reset, on uninstall and with an empty list, and hides packs that are gone', async () => {
    const s = store([], (ref) => ref !== 'gone/x');
    const item = parseTrayItems([{ id: 'a', label: 'A' }]);
    await s.set('p/luna', 'Luna', item);
    await s.set('p/nova', 'Nova', item);
    await s.set('q/zed', 'Zed', item);
    await s.set('gone/x', 'X', item);
    expect(s.sections().map((x) => x.characterRef).sort()).toEqual(['p/luna', 'p/nova', 'q/zed']);
    await s.clearOwner('p/luna');
    expect(await s.clearPack('p')).toBe(1);
    await s.set('q/zed', 'Zed', []);
    expect(s.sections()).toEqual([]);
    const reloaded = store();
    await reloaded.load();
    expect(reloaded.sections().map((x) => x.characterRef)).toEqual(['gone/x']);
  });
});

describe('to-do counts in the tray', () => {
  it('puts "<name>: N to do" in the heading, with or without items, and drops it at 0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-tray-todo-'));
    try {
      const s = new TrayMenuStore({ file: path.join(dir, 'tray.json'), alive: (ref) => ref !== 'gone/x', emit: () => undefined, logger: { warn: () => undefined } });
      await s.load();
      let changes = 0;
      s.onChange(() => changes++);
      await s.set('p/luna', 'Luna', parseTrayItems([{ id: 'tea', label: 'Tea?' }]));
      s.setTodoCount('p/velvet', 'Velvet', 3);
      s.setTodoCount('p/luna', 'Luna', 1);
      s.setTodoCount('gone/x', 'X', 2);
      s.setTodoCount('p/velvet', 'Velvet', 3); // unchanged: no rebuild
      expect(changes).toBe(4);
      const menu = mergeTrayMenu(trayMenuTemplate(true), s.sections());
      expect(menu.filter((e) => e.kind === 'header').map((e) => (e as { label: string }).label)).toEqual(['Luna: 1 to do', 'Velvet: 3 to do']);
      s.setTodoCount('p/velvet', 'Velvet', 0);
      s.setTodoCount('p/luna', 'Luna', 0);
      expect(s.sections()).toEqual([{ characterRef: 'p/luna', name: 'Luna', items: [{ id: 'tea', label: 'Tea?', enabled: true }] }]);
      // Counts are not saved: the to-do store sets them again on start.
      s.setTodoCount('p/velvet', 'Velvet', 5);
      await s.set('p/luna', 'Luna', parseTrayItems([{ id: 'tea', label: 'Tea!' }]));
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'tray.json'), 'utf8'))).toEqual([{ characterRef: 'p/luna', name: 'Luna', items: [{ id: 'tea', label: 'Tea!', enabled: true }] }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
