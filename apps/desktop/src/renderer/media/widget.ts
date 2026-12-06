/** Pure state and validation for the `widget` overlay page. */
import type { Json, MediaCommand, MediaItemId, OverlayOptions, WidgetSpec, WidgetTransition } from '@rp/shared';

export const MAX_WIDGET_MESSAGE_BYTES = 16 * 1024;

export interface WidgetEntry {
  id: MediaItemId;
  widget: WidgetSpec;
  options: OverlayOptions;
  /** Shown in a window of its own: fills it, no close button, Escape does not dismiss it. */
  windowed: boolean;
  /**
   * A bare overlay (`window: false`): the HTML fills the surface with no title bar, no close button
   * and no backing colour, so a transparent page stays transparent. Escape does not dismiss it.
   */
  bare: boolean;
  /** Bumped when `html` changes (or a page is navigated to) so the iframe reloads. */
  revision: number;
  /** How the page of the current revision comes in (`sdk.widgets.navigate`); absent: at once. */
  transition?: WidgetTransition;
  /** Messages queued for the iframe (delivered by the view, then acknowledged via `drainWidgetOutbox`). */
  outbox: Array<{ seq: number; message: Json }>;
  nextSeq: number;
}

export type WidgetCommand = Extract<MediaCommand, { type: 'widget-show' | 'widget-update' }>;

export function isWidgetCommand(command: MediaCommand): command is WidgetCommand {
  return command.type === 'widget-show' || command.type === 'widget-update';
}

export function applyWidgetCommand(list: WidgetEntry[], command: WidgetCommand): WidgetEntry[] {
  const idx = list.findIndex((w) => w.id === command.id);
  switch (command.type) {
    case 'widget-show': {
      const existing = idx === -1 ? null : list[idx]!;
      const entry: WidgetEntry = {
        id: command.id,
        widget: command.widget,
        options: command.options ?? {},
        windowed: command.windowed === true,
        bare: command.bare === true,
        revision: existing ? existing.revision + 1 : 0,
        outbox: [],
        nextSeq: existing ? existing.nextSeq : 1,
      };
      if (!existing) return [...list, entry];
      const next = list.slice();
      next[idx] = entry;
      return next;
    }
    case 'widget-update': {
      if (idx === -1) return list;
      const current = list[idx]!;
      // A navigation is a new page even when the HTML is the same; a plain update reloads only on new HTML.
      const navigated = command.transition !== undefined && command.html !== undefined;
      const htmlChanged = navigated || (command.html !== undefined && command.html !== current.widget.html);
      const { transition: _previous, ...rest } = current;
      const entry: WidgetEntry = {
        ...(htmlChanged ? rest : current),
        ...(htmlChanged && command.transition !== undefined && command.transition !== 'none' ? { transition: command.transition } : {}),
        widget: { ...current.widget, html: command.html ?? current.widget.html, title: command.title ?? current.widget.title },
        revision: htmlChanged ? current.revision + 1 : current.revision,
        outbox: command.postMessage !== undefined ? [...current.outbox, { seq: current.nextSeq, message: command.postMessage }] : current.outbox,
        nextSeq: command.postMessage !== undefined ? current.nextSeq + 1 : current.nextSeq,
      };
      const next = list.slice();
      next[idx] = entry;
      return next;
    }
    default:
      return list;
  }
}

/** Remove delivered outbox entries (all with `seq <= upToSeq`). */
export function drainWidgetOutbox(list: WidgetEntry[], id: MediaItemId, upToSeq: number): WidgetEntry[] {
  return list.map((w) => (w.id === id && w.outbox.length > 0 ? { ...w, outbox: w.outbox.filter((m) => m.seq > upToSeq) } : w));
}

/**
 * Validate a `postMessage` payload coming out of a widget iframe before it is
 * reported to main as a `widget-message`: must be plain JSON (no functions,
 * cycles, non-finite numbers, or DOM objects) and reasonably small.
 */
export function validateWidgetMessage(data: unknown): { ok: true; message: Json } | { ok: false; reason: string } {
  let text: string;
  try {
    text = JSON.stringify(data, (_k, v: unknown) => {
      if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw new Error('unsupported value');
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('non-finite number');
      return v;
    }) as string;
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'not serialisable' };
  }
  if (text === undefined) return { ok: false, reason: 'undefined message' };
  if (new TextEncoder().encode(text).byteLength > MAX_WIDGET_MESSAGE_BYTES) return { ok: false, reason: 'message too large' };
  return { ok: true, message: JSON.parse(text) as Json };
}

/** How long each transition runs, ms (media.css has the same numbers). */
export const WIDGET_TRANSITION_MS: Record<Exclude<WidgetTransition, 'none'>, number> = { fade: 220, slide: 280 };

/**
 * One iframe on a widget page. During a transition there are two: the page leaving and the page
 * coming in. Only the newest page talks to the pack (messages in and out).
 */
export interface WidgetFrame {
  revision: number;
  html: string;
  phase: 'shown' | 'enter' | 'leave';
  transition: WidgetTransition;
}

/**
 * The frames for a widget at `revision`. A new revision with a transition keeps the page on screen
 * as the leaving frame (any older leaving frame goes at once); without one the new page replaces it.
 * Same revision: the frames as they are (the same array, so React state does not churn).
 */
export function nextWidgetFrames(frames: readonly WidgetFrame[], revision: number, html: string, transition: WidgetTransition | undefined): WidgetFrame[] {
  const top = frames[frames.length - 1];
  if (top && top.revision === revision) return frames as WidgetFrame[];
  if (!top || transition === undefined || transition === 'none') return [{ revision, html, phase: 'shown', transition: 'none' }];
  return [
    { ...top, phase: 'leave', transition },
    { revision, html, phase: 'enter', transition },
  ];
}

/** The transition into `revision` is over: drop the leaving page, show the new one plainly. */
export function settleWidgetFrames(frames: readonly WidgetFrame[], revision: number): WidgetFrame[] {
  const top = frames[frames.length - 1];
  if (!top || top.revision !== revision || (frames.length === 1 && top.phase === 'shown')) return frames as WidgetFrame[];
  return [{ ...top, phase: 'shown', transition: 'none' }];
}
