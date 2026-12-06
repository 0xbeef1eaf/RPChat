import { describe, expect, it } from 'vitest';
import { applyWidgetCommand, drainWidgetOutbox, MAX_WIDGET_MESSAGE_BYTES, nextWidgetFrames, settleWidgetFrames, validateWidgetMessage, type WidgetEntry, type WidgetFrame } from './widget';

const spec = { id: 'w1', title: 'Clock', html: '<b>hi</b>', width: 200, height: 100 };

describe('widget page reducer', () => {
  it('show adds, re-show replaces and bumps the revision', () => {
    let list: WidgetEntry[] = applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: { opacity: 0.8 } });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'w1', revision: 0, outbox: [], options: { opacity: 0.8 } });
    list = applyWidgetCommand(list, { type: 'widget-show', id: 'w1', widget: { ...spec, html: '<i>x</i>' }, options: {} });
    expect(list).toHaveLength(1);
    expect(list[0]?.revision).toBe(1);
    expect(list[0]?.widget.html).toBe('<i>x</i>');
  });

  it('show remembers whether the widget has a window of its own', () => {
    expect(applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: {} })[0]?.windowed).toBe(false);
    const list = applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: {}, windowed: true });
    expect(list[0]?.windowed).toBe(true);
    expect(applyWidgetCommand(list, { type: 'widget-update', id: 'w1', title: 'Timer' })[0]?.windowed).toBe(true);
  });

  it('show remembers a bare overlay widget (window: false)', () => {
    expect(applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: {} })[0]?.bare).toBe(false);
    const list = applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: { ...spec, window: false }, options: { clickThrough: true }, bare: true });
    expect(list[0]).toMatchObject({ bare: true, windowed: false });
    expect(applyWidgetCommand(list, { type: 'widget-update', id: 'w1', postMessage: 1 })[0]?.bare).toBe(true);
  });

  it('update merges html/title, reloads only when html changes, queues postMessage', () => {
    let list = applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: {} });
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', title: 'Timer' });
    expect(list[0]).toMatchObject({ revision: 0, widget: { title: 'Timer', html: spec.html } });
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', html: '<p>new</p>', postMessage: { tick: 1 } });
    expect(list[0]?.revision).toBe(1);
    expect(list[0]?.outbox).toEqual([{ seq: 1, message: { tick: 1 } }]);
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', postMessage: 'second' });
    expect(list[0]?.outbox.map((m) => m.seq)).toEqual([1, 2]);
    list = drainWidgetOutbox(list, 'w1', 1);
    expect(list[0]?.outbox).toEqual([{ seq: 2, message: 'second' }]);
    expect(applyWidgetCommand(list, { type: 'widget-update', id: 'nope', html: 'x' })).toBe(list);
  });
});

describe('validateWidgetMessage', () => {
  it('accepts plain JSON', () => {
    expect(validateWidgetMessage({ a: [1, 'two', null, { b: true }] })).toEqual({ ok: true, message: { a: [1, 'two', null, { b: true }] } });
    expect(validateWidgetMessage('hello')).toEqual({ ok: true, message: 'hello' });
    expect(validateWidgetMessage(0)).toEqual({ ok: true, message: 0 });
  });

  it('rejects functions, cycles, non-finite numbers, undefined and oversized payloads', () => {
    expect(validateWidgetMessage({ f: () => 1 }).ok).toBe(false);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(validateWidgetMessage(cyc).ok).toBe(false);
    expect(validateWidgetMessage({ n: Number.POSITIVE_INFINITY }).ok).toBe(false);
    expect(validateWidgetMessage(undefined).ok).toBe(false);
    expect(validateWidgetMessage('x'.repeat(MAX_WIDGET_MESSAGE_BYTES + 1)).ok).toBe(false);
  });
});

describe('widget navigation', () => {
  it('a navigation reloads the page with its transition, even with the same HTML; a plain update has none', () => {
    let list: WidgetEntry[] = applyWidgetCommand([], { type: 'widget-show', id: 'w1', widget: spec, options: {} });
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', html: spec.html, transition: 'slide' });
    expect(list[0]).toMatchObject({ revision: 1, transition: 'slide' });
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', html: '<p>3</p>' });
    expect(list[0]?.revision).toBe(2);
    expect(list[0]?.transition).toBeUndefined();
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', html: '<p>4</p>', transition: 'none' });
    expect(list[0]?.revision).toBe(3);
    expect(list[0]?.transition).toBeUndefined();
    list = applyWidgetCommand(list, { type: 'widget-update', id: 'w1', html: '<p>4</p>' });
    expect(list[0]?.revision).toBe(3);
  });

  it('keeps the old page while the new one comes in, then drops it', () => {
    const start: WidgetFrame[] = [{ revision: 0, html: 'a', phase: 'shown', transition: 'none' }];
    expect(nextWidgetFrames(start, 0, 'a', 'fade')).toBe(start);
    const fading = nextWidgetFrames(start, 1, 'b', 'fade');
    expect(fading).toEqual([
      { revision: 0, html: 'a', phase: 'leave', transition: 'fade' },
      { revision: 1, html: 'b', phase: 'enter', transition: 'fade' },
    ]);
    // a second navigation mid-transition: the page that was coming in leaves, the oldest goes at once
    const again = nextWidgetFrames(fading, 2, 'c', 'slide');
    expect(again.map((f) => [f.revision, f.phase])).toEqual([
      [1, 'leave'],
      [2, 'enter'],
    ]);
    expect(settleWidgetFrames(again, 1)).toBe(again);
    expect(settleWidgetFrames(again, 2)).toEqual([{ revision: 2, html: 'c', phase: 'shown', transition: 'none' }]);
    expect(nextWidgetFrames(start, 1, 'b', undefined)).toEqual([{ revision: 1, html: 'b', phase: 'shown', transition: 'none' }]);
    expect(nextWidgetFrames(start, 1, 'b', 'none')).toEqual([{ revision: 1, html: 'b', phase: 'shown', transition: 'none' }]);
  });
});
