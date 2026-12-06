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
