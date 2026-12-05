import { describe, expect, it } from 'vitest';
import type { HostEvent } from '@rp/shared';
import { PresenceProvider } from './presence.js';
import type { PresenceSample } from './presence.js';
import { parseHyprActiveWindow } from './samplers.js';
import { classifyWindow } from './window-owner.js';
import type { OwnWindowsView } from './window-owner.js';

const view: OwnWindowsView = {
  pid: 4242,
  windows: () => [
    { title: 'rpchat', role: 'main', focused: false },
    { title: 'Velvet asks', role: 'prompt', focused: true },
  ],
  widgets: () => [
    { id: 'deck', title: 'Training deck', packId: 'com.x.velvet', characterId: 'velvet' },
    { id: 'drill', title: 'Mantra', packId: 'com.x.velvet', characterId: 'velvet' },
  ],
};

describe('classifyWindow', () => {
  it('names a widget window by its initial title, or by its title when only the class is known', () => {
    expect(classifyWindow({ title: 'Renamed', app: 'rp-widget', class: 'rp-widget', initialTitle: 'rp-widget:widget-deck' }, view)).toEqual({
      own: true,
      kind: 'widget',
      widgetId: 'deck',
      packId: 'com.x.velvet',
      characterId: 'velvet',
    });
    expect(classifyWindow({ title: 'Mantra', app: 'rp-widget', class: 'rp-widget' }, view)).toMatchObject({ own: true, kind: 'widget', widgetId: 'drill' });
    expect(classifyWindow({ title: '???', app: 'rp-widget', class: 'rp-widget' }, view)).toEqual({ own: true, kind: 'widget' });
  });

  it('tells the chat window from a dialog by title, and falls back to Electron focus for our pid', () => {
    expect(classifyWindow({ title: 'rpchat', app: 'electron', class: 'electron' }, view)).toEqual({ own: true, kind: 'chat' });
    expect(classifyWindow({ title: 'Velvet asks', app: 'rpchat', class: 'rpchat' }, view)).toEqual({ own: true, kind: 'dialog' });
    expect(classifyWindow({ title: 'something new', app: 'rpchat', pid: 4242 }, view)).toEqual({ own: true, kind: 'dialog' });
  });

  it('leaves everything else foreign, including a lookalike title from another process', () => {
    expect(classifyWindow({ title: 'Firefox', app: 'firefox', pid: 1 }, view)).toEqual({ own: false, kind: 'other' });
    expect(classifyWindow({ title: 'rpchat (GitHub) — Firefox', app: 'firefox' }, view)).toEqual({ own: false, kind: 'other' });
    expect(classifyWindow(null, view)).toEqual({ own: false, kind: 'other' });
  });
});

describe('parseHyprActiveWindow', () => {
  it('keeps the pid, initial title and workspace', () => {
    const json = JSON.stringify({ class: 'rp-widget', title: 'Deck', initialTitle: 'rp-widget:widget-deck', pid: 99, workspace: { id: 3, name: '3' } });
    expect(parseHyprActiveWindow(json)).toEqual({ title: 'Deck', app: 'rp-widget', class: 'rp-widget', initialTitle: 'rp-widget:widget-deck', pid: 99, workspace: '3' });
  });
});

describe('window-changed ownership', () => {
  it('adds own/kind/widget ids and the workspace to window-changed', async () => {
    let clock = 0;
    let window: PresenceSample['activeWindow'] = { title: 'Firefox', app: 'firefox' };
    const sampler = { sample: async (): Promise<PresenceSample> => ({ idleMs: 0, appIdleMs: 0, screenLocked: null, onBattery: null, batteryPercent: null, activeWindow: window, nowPlaying: null }) };
    const provider = new PresenceProvider({ sampler, settings: async () => ({ pollMs: 1000, idleThresholdMs: 60_000, appIdleThresholdMs: 60_000 }), logger: { warn: () => undefined, debug: () => undefined }, now: () => new Date(Date.UTC(2026, 0, 1) + ++clock * 10_000) });
    const seen: HostEvent[] = [];
    provider.subscribe((e) => seen.push(e));
    await provider.tick();
    window = { title: 'Training deck', app: 'rp-widget', class: 'rp-widget', initialTitle: 'rp-widget:widget-deck', workspace: '2' };
    // no classifier yet: foreign
    await provider.tick();
    expect(seen.find((e) => e.name === 'window-changed')?.data).toMatchObject({ own: false, kind: 'other', workspace: '2' });
    provider.setWindowClassifier((w) => classifyWindow(w, view));
    provider.pushActiveWindow({ title: 'rpchat', app: 'electron' });
    provider.pushActiveWindow({ title: 'Training deck', app: 'rp-widget', class: 'rp-widget', initialTitle: 'rp-widget:widget-deck' });
    const changes = seen.filter((e) => e.name === 'window-changed').map((e) => e.data);
    expect(changes.slice(-2)).toEqual([
      { title: 'rpchat', app: 'electron', own: true, kind: 'chat' },
      { title: 'Training deck', app: 'rp-widget', class: 'rp-widget', own: true, kind: 'widget', widgetId: 'deck', packId: 'com.x.velvet', characterId: 'velvet' },
    ]);
    await provider.dispose();
  });
});
