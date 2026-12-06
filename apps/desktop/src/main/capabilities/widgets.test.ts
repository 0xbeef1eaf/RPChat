import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext, LoadedPack, MediaCommand, MonitorInfo, OverlayUpdate } from '@rp/shared';
import type { DisplayBackend, OverlayHandle, OverlaySpec } from '../display/backend.js';
import { WIDGET_HTML_MAX, WidgetsHandler, parseNavigateArgs, substituteAssetPlaceholders } from './widgets.js';

const MONITOR: MonitorInfo = { id: 'm0', name: 'Main', index: 0, primary: true, x: 0, y: 0, width: 1920, height: 1080, scale: 1, hasCursor: true };

class FakeHandle implements OverlayHandle {
  readonly sent: MediaCommand[] = [];
  readonly updates: OverlayUpdate[] = [];
  closed = false;
  constructor(readonly id: string) {}
  async update(patch: OverlayUpdate): Promise<void> {
    this.updates.push(patch);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  async send(command: MediaCommand): Promise<void> {
    this.sent.push(command);
  }
  readonly listeners = new Map<string, Array<(detail?: unknown) => void>>();
  on(event: string, listener: (detail?: unknown) => void): () => void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return () => this.listeners.set(event, (this.listeners.get(event) ?? []).filter((l) => l !== listener));
  }
  fire(event: string, detail?: unknown): void {
    for (const l of [...(this.listeners.get(event) ?? [])]) l(detail);
  }
}

function fakeBackend(pageAssetUrl?: (url: string) => string): DisplayBackend & { specs: OverlaySpec[]; handles: FakeHandle[] } {
  const specs: OverlaySpec[] = [];
  const handles: FakeHandle[] = [];
  return {
    name: 'fake',
    specs,
    handles,
    info: () => ({ name: 'fake', platform: 'linux', windowSystem: 'x11', supports: { layers: ['top'], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true } }),
    monitors: async () => [MONITOR],
    createOverlay: async (spec) => {
      specs.push(spec);
      const h = new FakeHandle(spec.id);
      handles.push(h);
      return h;
    },
    closeAll: async () => undefined,
    dispose: async () => undefined,
    ...(pageAssetUrl ? { pageAssetUrl } : {}),
  };
}

const PACK = {
  root: '/nonexistent/packs/com.x.p',
  manifest: { id: 'com.x.p', mediaRoot: 'media' },
  assets: [
    { path: 'media/images/a.png', kind: 'image', mime: 'image/png', bytes: 10, tags: [] },
    { path: 'media/images/cards/b.png', kind: 'image', mime: 'image/png', bytes: 10, tags: ['card'] },
  ],
} as unknown as LoadedPack;

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'c', sessionId: 's', packRoot: PACK.root, trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };

function make(pageAssetUrl?: (url: string) => string) {
  const backend = fakeBackend(pageAssetUrl);
  const events: unknown[] = [];
  const handler = new WidgetsHandler({ backend: () => backend, emit: (e) => events.push(e), defaultLayer: async () => 'top', packs: { getLoaded: () => PACK } });
  return { backend, handler, events };
}

describe('substituteAssetPlaceholders', () => {
  it('replaces every placeholder, resolving each distinct path once, and leaves other braces alone', () => {
    const seen: string[] = [];
    const out = substituteAssetPlaceholders('<img src="{{asset:media/a.png}}"> {{ asset: media/b.png }} url({{asset:media/a.png}}) {{nope}} {x}', (p) => {
      seen.push(p);
      return `u:${p}`;
    });
    expect(out).toBe('<img src="u:media/a.png"> u:media/b.png url(u:media/a.png) {{nope}} {x}');
    expect(seen).toEqual(['media/a.png', 'media/b.png']);
  });

  it('propagates what the resolver throws', () => {
    expect(() =>
      substituteAssetPlaceholders('{{asset:media/x.png}}', (p) => {
        throw new Error(`bad ${p}`);
      }),
    ).toThrow('bad media/x.png');
  });
});

describe('WidgetsHandler asset placeholders', () => {
  it('shows widget HTML with rp-asset URLs for pack assets (media-root-relative paths too)', async () => {
    const { backend, handler } = make();
    const info = await handler.invoke('show', [{ id: 'game', html: '<img src="{{asset:media/images/a.png}}"><i style="background:url({{asset:images/cards/b.png}})">', width: 200, height: 100 }], ctx);
    expect(info).toEqual({ id: 'game' });
    expect(backend.specs[0]?.widget?.html).toBe('<img src="rp-asset://com.x.p/media/images/a.png"><i style="background:url(rp-asset://com.x.p/media/images/cards/b.png)">');
  });

  it('substitutes again on update and on re-show of the same id', async () => {
    const { backend, handler } = make();
    await handler.invoke('show', [{ id: 'game', html: '<p>one</p>' }], ctx);
    await handler.invoke('update', ['game', { html: '<img src="{{asset:media/images/a.png}}">', postMessage: { go: 1 } }], ctx);
    expect(backend.handles[0]?.sent.at(-1)).toMatchObject({ type: 'widget-update', html: '<img src="rp-asset://com.x.p/media/images/a.png">', postMessage: { go: 1 } });
    await handler.invoke('show', [{ id: 'game', html: '{{asset:media/images/cards/b.png}}' }], ctx);
    expect(backend.handles[0]?.sent.at(-1)).toMatchObject({ type: 'widget-update', html: 'rp-asset://com.x.p/media/images/cards/b.png' });
    expect(backend.handles).toHaveLength(1);
  });

  it('uses the backend page URL when the backend cannot load rp-asset:// (native helper views)', async () => {
    const { backend, handler } = make((url) => url.replace('rp-asset://', 'http://127.0.0.1:1/t/tok/asset/'));
    await handler.invoke('show', [{ id: 'w', html: '<img src="{{asset:media/images/a.png}}">' }], ctx);
    expect(backend.specs[0]?.widget?.html).toBe('<img src="http://127.0.0.1:1/t/tok/asset/com.x.p/media/images/a.png">');
  });

  it('rejects a placeholder that is not a pack asset, naming it, and shows nothing', async () => {
    const { backend, handler } = make();
    await expect(handler.invoke('show', [{ id: 'w', html: '<img src="{{asset:media/images/missing.png}}">' }], ctx)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
      message: expect.stringContaining('{{asset:media/images/missing.png}}'),
    });
    await expect(handler.invoke('show', [{ id: 'w', html: '{{asset:../../etc/passwd}}' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('{{asset:../../etc/passwd}}') });
    expect(backend.specs).toHaveLength(0);
    // a bad update leaves the widget as it was
    await handler.invoke('show', [{ id: 'w', html: '<p>fine</p>' }], ctx);
    await expect(handler.invoke('update', ['w', { html: '{{asset:nope.png}}' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(backend.handles[0]?.sent).toHaveLength(0);
    expect(await handler.invoke('list', [], ctx)).toEqual([{ id: 'w' }]);
  });
});

describe('WidgetsHandler across a restart', () => {
  it('remembers the HTML as the character wrote it, with its placement, and shows it again under the same id', async () => {
    const first = make();
    await first.handler.invoke('show', [{ id: 'game', html: '<p>one</p>', title: 'Game', width: 200, height: 100, position: 'bottom-left' }], ctx);
    await first.handler.invoke('update', ['game', { html: '<img src="{{asset:media/images/a.png}}">' }], ctx);
    const records = first.handler.snapshot();
    expect(records).toEqual([{ id: 'game', packId: 'com.x.p', characterId: 'c', html: '<img src="{{asset:media/images/a.png}}">', title: 'Game', width: 200, height: 100, overlay: { position: 'bottom-left' } }]);

    const second = make();
    const owns = (packId: string, characterId: string) => packId === 'com.x.p' && characterId === 'c';
    expect(await second.handler.restore([...records, { ...records[0]!, id: 'other', characterId: 'gone' }], owns)).toBe(1);
    expect(second.backend.specs[0]).toMatchObject({ id: 'widget-game', widget: { id: 'game', title: 'Game', width: 200, height: 100, html: '<img src="rp-asset://com.x.p/media/images/a.png">' } });
    expect(await second.handler.invoke('list', [], ctx)).toEqual([{ id: 'game', title: 'Game' }]);
  });

  it('resizes a widget on update, keeps the size for a restart, and does not touch the page for a size alone', async () => {
    const { handler, backend } = make();
    await handler.invoke('show', [{ id: 'deck', html: '<b>x</b>', width: 300, height: 200 }], ctx);
    await handler.invoke('update', ['deck', { width: 480, height: 9000 }], ctx);
    expect(backend.handles[0]?.updates).toEqual([{ width: 480, height: 4096 }]);
    expect(backend.handles[0]?.sent).toEqual([]);
    await handler.invoke('update', ['deck', { height: 10, html: '<i>y</i>' }], ctx);
    expect(backend.handles[0]?.updates.at(-1)).toEqual({ width: 480, height: 64 });
    expect(backend.handles[0]?.sent.at(-1)).toMatchObject({ type: 'widget-update', html: '<i>y</i>' });
    expect(handler.snapshot()[0]).toMatchObject({ width: 480, height: 64 });
    // an invalid html leaves the size alone
    await expect(handler.invoke('update', ['deck', { width: 100, html: '{{asset:nope.png}}' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(backend.handles[0]?.updates).toHaveLength(2);
  });
});

describe('WidgetsHandler overlay widgets (window: false)', () => {
  it('opens a bare overlay with the placement it was given and remembers that for a restart', async () => {
    const { handler, backend } = make();
    await handler.invoke('show', [{ id: 'spiral', html: '<b>x</b>', window: false, width: 200, height: 200, x: 300, y: 400, clickThrough: true, opacity: 0.4, layer: 'overlay' }], ctx);
    const spec = backend.specs[0]!;
    expect(spec.widget).toMatchObject({ id: 'spiral', window: false, width: 200, height: 200 });
    expect(spec.widget?.fullscreen).toBeUndefined();
    expect(spec.options).toMatchObject({ x: 300, y: 400, clickThrough: true, opacity: 0.4, layer: 'overlay', width: 200, height: 200 });
    expect(handler.snapshot()[0]?.overlay).toMatchObject({ window: false, x: 300, y: 400, clickThrough: true });
  });

  it('covers the whole monitor with fullscreen: true or width/height "fill"', async () => {
    for (const extra of [{ fullscreen: true }, { width: 'fill' }, { height: 'fill', width: 10 }]) {
      const { handler, backend } = make();
      await handler.invoke('show', [{ id: 'wash', html: '<i></i>', window: false, position: 'bottom-right', x: 5, ...extra }], ctx);
      const spec = backend.specs[0]!;
      expect(spec.widget).toMatchObject({ window: false, fullscreen: true, width: 1920, height: 1080 });
      expect(spec.options).toMatchObject({ anchor: 'top-left', marginPx: 0, width: 1920, height: 1080 });
      expect(spec.options.x).toBeUndefined();
      expect(handler.snapshot()[0]?.overlay).toMatchObject({ window: false, fullscreen: true });
      // a later launch brings it back as the same full-monitor overlay
      const again = make();
      await again.handler.restore(handler.snapshot(), () => true);
      expect(again.backend.specs[0]?.widget).toMatchObject({ window: false, fullscreen: true, width: 1920, height: 1080 });
    }
  });

  it('refuses fullscreen for a window, and a non-boolean window', async () => {
    const { handler } = make();
    await expect(handler.invoke('show', [{ html: 'x', fullscreen: true }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('show', [{ html: 'x', window: 'no' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('replaces the surface when the same id comes back as the other kind, and updates in place otherwise', async () => {
    const { handler, backend } = make();
    await handler.invoke('show', [{ id: 'w', html: '<b>1</b>' }], ctx);
    await handler.invoke('show', [{ id: 'w', html: '<b>2</b>' }], ctx);
    expect(backend.specs).toHaveLength(1);
    expect(backend.handles[0]?.sent.at(-1)).toMatchObject({ type: 'widget-update', html: '<b>2</b>' });
    await handler.invoke('show', [{ id: 'w', html: '<b>3</b>', window: false }], ctx);
    expect(backend.handles[0]?.closed).toBe(true);
    expect(backend.specs).toHaveLength(2);
    expect(backend.specs[1]?.widget).toMatchObject({ window: false, html: '<b>3</b>' });
    expect(await handler.invoke('list', [], ctx)).toEqual([{ id: 'w' }]);
  });
});

describe('WidgetsHandler.ask', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with the first submit message and closes the form; other messages stay events', async () => {
    const { handler, backend, events } = make();
    const answer = handler.invoke('ask', [{ id: 'intake', title: 'Intake', html: '<form></form>', width: 400, height: 300 }], ctx);
    await vi.waitFor(() => expect(backend.handles).toHaveLength(1));
    expect(backend.specs[0]?.widget).toMatchObject({ id: 'intake', title: 'Intake', width: 400, height: 300 });
    expect(backend.specs[0]?.widget?.window).toBeUndefined();
    expect(handler.snapshot()).toEqual([]); // an open form is not restored after a restart
    backend.handles[0]!.fire('widget-message', { kind: 'progress', step: 1 });
    backend.handles[0]!.fire('widget-message', { kind: 'submit', name: 'B', tea: true });
    backend.handles[0]!.fire('widget-message', { kind: 'submit', name: 'late' });
    await expect(answer).resolves.toEqual({ kind: 'submit', name: 'B', tea: true });
    expect(backend.handles[0]?.closed).toBe(true);
    expect(await handler.invoke('list', [], ctx)).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ name: 'widget-message', data: expect.objectContaining({ widgetId: 'intake', message: { kind: 'progress', step: 1 } }) })]);
  });

  it('resolves null on timeout and closes the form', async () => {
    vi.useFakeTimers();
    const { handler, backend } = make();
    const answer = handler.invoke('ask', [{ html: '<form></form>', timeoutMs: 2000 }], ctx);
    await vi.advanceTimersByTimeAsync(0);
    expect(backend.handles).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(answer).resolves.toBeNull();
    expect(backend.handles[0]?.closed).toBe(true);
  });

  it('resolves null when the pack closes the form, or the surface goes away', async () => {
    const { handler, backend } = make();
    const first = handler.invoke('ask', [{ id: 'f', html: '<form></form>' }], ctx);
    await vi.waitFor(() => expect(backend.handles).toHaveLength(1));
    await handler.invoke('close', ['f'], ctx);
    await expect(first).resolves.toBeNull();

    const second = handler.invoke('ask', [{ id: 'g', html: '<form></form>' }], ctx);
    await vi.waitFor(() => expect(backend.handles).toHaveLength(2));
    backend.handles[1]!.fire('closed');
    await expect(second).resolves.toBeNull();
  });

  it('rejects a bad timeout and a bad placeholder without leaving anything open', async () => {
    const { handler, backend } = make();
    await expect(handler.invoke('ask', [{ html: 'x', timeoutMs: -1 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('ask', [{ html: '{{asset:nope.png}}' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(backend.specs).toHaveLength(0);
  });
});

describe('WidgetsHandler.navigate', () => {
  it('checks its arguments', () => {
    expect(parseNavigateArgs({ html: '<p>2</p>' })).toEqual({ html: '<p>2</p>', transition: 'fade' });
    expect(parseNavigateArgs({ html: '<p>2</p>', transition: 'slide', title: 'Step 2' })).toEqual({ html: '<p>2</p>', transition: 'slide', title: 'Step 2' });
    expect(parseNavigateArgs({ html: 'x', transition: 'none' }).transition).toBe('none');
    for (const bad of [undefined, 'html', { html: '' }, { html: 'x', transition: 'zoom' }, { html: 'x', title: 3 }, { html: 'x'.repeat(WIDGET_HTML_MAX + 1) }]) {
      expect(() => parseNavigateArgs(bad), JSON.stringify(bad)?.slice(0, 40)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
  });

  it('swaps the page in the same surface with a transition, keeps messages flowing, and remembers the page for a restart', async () => {
    const { handler, backend, events } = make();
    await handler.invoke('show', [{ id: 'wizard', title: 'Contract', html: '<p>1</p>', width: 300, height: 200 }], ctx);
    await handler.invoke('navigate', ['wizard', { html: '<img src="{{asset:media/images/a.png}}">', transition: 'slide', title: 'Step 2' }], ctx);
    expect(backend.handles).toHaveLength(1);
    expect(backend.handles[0]?.updates).toEqual([]);
    expect(backend.handles[0]?.sent.at(-1)).toEqual({ type: 'widget-update', id: 'widget-wizard', html: '<img src="rp-asset://com.x.p/media/images/a.png">', transition: 'slide', title: 'Step 2' });
    backend.handles[0]?.fire('widget-message', { step: 2 });
    expect(events.at(-1)).toMatchObject({ name: 'widget-message', data: { widgetId: 'wizard', message: { step: 2 } } });
    expect(handler.snapshot()[0]).toMatchObject({ html: '<img src="{{asset:media/images/a.png}}">', title: 'Step 2', width: 300, height: 200 });
    expect(await handler.invoke('list', [], ctx)).toEqual([{ id: 'wizard', title: 'Step 2' }]);
    await expect(handler.invoke('navigate', ['nope', { html: 'x' }], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(handler.invoke('navigate', ['wizard', { html: '{{asset:nope.png}}' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('navigate', ['wizard', { html: 'x' }], { ...ctx, characterId: 'other' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
