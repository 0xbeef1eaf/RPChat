/**
 * Which focused windows are rpchat's own (`window-changed` `own` / `kind`). Pure: the host hands in
 * what it knows about its windows and widgets, so a character no longer has to guess from titles
 * and classes ("rpchat", "electron", "rp-widget:"…).
 *
 * Media, avatars, `sdk.screen.draw` and the other overlays are layer-shell surfaces (or
 * non-focusable windows) that never take focus, so they never show up here.
 */
import type { ActiveWindow } from './presence.js';

/** Class (Wayland app id) of widget windows; mirrors `WIDGET_WINDOW_CLASS` in display/widget-windows.ts. */
const WIDGET_CLASS = 'rp-widget';
/** `initial_title` prefix of a widget window: `rp-widget:widget-<widget id>`. */
const WIDGET_INITIAL_TITLE_PREFIX = `${WIDGET_CLASS}:widget-`;

export type OwnWindowKind = 'chat' | 'dialog' | 'widget' | 'other';

export interface WindowOwnership {
  /** True for every window of this app: the chat window, its question dialogs and widget windows. */
  own: boolean;
  /** `chat`: the main window; `dialog`: a question/permission window it opened; `widget`: a character's widget window. */
  kind: OwnWindowKind;
  /** For a widget: its id (what `sdk.widgets` calls it) and the character that owns it. */
  widgetId?: string;
  characterId?: string;
  packId?: string;
}

export interface OwnWindowsView {
  /** pid of this app's main process (the one that owns every Electron window). */
  pid: number;
  /** The app's Electron windows now. */
  windows(): Array<{ title: string; role: 'main' | 'prompt' | 'other'; focused: boolean }>;
  /** The widgets on screen now. */
  widgets(): Array<{ id: string; title?: string; packId: string; characterId: string }>;
}

const OTHER: WindowOwnership = { own: false, kind: 'other' };

function widgetOwnership(w: { id: string; packId: string; characterId: string } | undefined, fallbackId?: string): WindowOwnership {
  if (w) return { own: true, kind: 'widget', widgetId: w.id, packId: w.packId, characterId: w.characterId };
  return { own: true, kind: 'widget', ...(fallbackId ? { widgetId: fallbackId } : {}) };
}

export function classifyWindow(win: ActiveWindow | null, view: OwnWindowsView): WindowOwnership {
  if (!win) return OTHER;
  const widgets = view.widgets();
  // A widget window: the helper maps it with class `rp-widget` and an initial title naming the widget.
  if (win.initialTitle?.startsWith(WIDGET_INITIAL_TITLE_PREFIX)) {
    const id = win.initialTitle.slice(WIDGET_INITIAL_TITLE_PREFIX.length);
    return widgetOwnership(widgets.find((w) => w.id === id), id);
  }
  if (win.class === WIDGET_CLASS || win.app === WIDGET_CLASS) {
    // No initial title (the event socket only says class and title): match the live widgets' titles.
    const byTitle = win.title.length > 0 ? widgets.filter((w) => w.title === win.title) : [];
    return widgetOwnership(byTitle.length === 1 ? byTitle[0] : undefined);
  }

  const windows = view.windows();
  const ours = win.pid !== undefined && win.pid === view.pid;
  const byTitle = win.title.length > 0 ? windows.find((w) => w.title === win.title) : undefined;
  if (byTitle && byTitle.role !== 'other') return { own: true, kind: byTitle.role === 'main' ? 'chat' : 'dialog' };
  if (ours || byTitle) {
    // An Electron overlay window (the non-Hyprland display backend) showing a widget.
    const widget = win.title.length > 0 ? widgets.filter((w) => w.title === win.title) : [];
    if (widget.length === 1) return widgetOwnership(widget[0]);
    if (byTitle) return { own: true, kind: 'other' };
    // Our process, but a title we do not know (the page renamed itself): go by Electron's focus.
    const focused = windows.find((w) => w.focused);
    return { own: true, kind: !focused || focused.role === 'main' ? 'chat' : focused.role === 'prompt' ? 'dialog' : 'other' };
  }
  return OTHER;
}
