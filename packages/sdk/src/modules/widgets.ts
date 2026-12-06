import type { CapabilityModuleSpec } from '@rp/shared';

export const widgetsModule: CapabilityModuleSpec = {
  id: 'widgets',
  version: '1.4.0',
  title: 'Widgets',
  summary: 'Put small self-made HTML windows or transparent overlays on the desktop (timers, notes, mini games, screen effects), talk to them, and ask the user to fill in an HTML form.',
  permission: 'pack',
  apiTypeName: 'WidgetsApi',
  typings: `/**
 * Small floating windows whose content is HTML you write. On Hyprland a widget is a floating window
 * shown on every workspace that the user can move but not close: only you (close/closeAll) remove it.
 * It opens where the placement options put it (monitor, position, x, y); resizing keeps a widget
 * anchored to its corner unless the user has moved it. The HTML runs in a sandboxed iframe
 * (scripts allowed; no network, no access to the app). Inside the widget, window.parent.postMessage(msg, "*")
 * raises the 'widget-message' event with data { widgetId, message } so your subscriptions can react;
 * messages you send with update({ postMessage }) arrive as a "message" event in the widget.
 * Pack images inside the HTML: write {{asset:media/images/x.png}} wherever a URL goes (img src, CSS url(…));
 * the host replaces every placeholder with a URL the widget can load. A path that is not a pack asset fails the call.
 *
 * window: false makes the widget an overlay instead of a window: a frameless, transparent surface on
 * top of the desktop (like sdk.media images) with no title bar and no backing colour, so a page with a
 * transparent <body> stays see-through. It honours layer, opacity, clickThrough, monitor and position/x/y,
 * the user cannot move or close it, and fullscreen: true (or width/height "fill") stretches it over the
 * whole monitor. Use it for screen effects (a colour wash, a spinning spiral, a flash); keep windows for
 * anything the user types into or plays with.
 */
interface WidgetsApi {
  /**
   * Open a widget (or replace one with the same id).
   * @param spec id: your own stable id (default generated); title: title bar text; html: full HTML document or fragment;
   *   width/height in px (default 320 x 240); plus overlay placement (monitor, position, x, y, layer, opacity, clickThrough).
   *   window: false for a transparent overlay instead of a window (default true); fullscreen: true (window: false only)
   *   to cover the whole monitor, same as width/height "fill". Showing an id again with a different window/fullscreen
   *   replaces the widget instead of updating it.
   * @returns The widget's id and title.
   * @example await sdk.widgets.show({ id: "note", title: "Today", html: "<h2>Plan</h2><ul><li>walk</li></ul>", position: "top-right", width: 260, height: 180 });
   * @example await sdk.widgets.show({ id: "pic", html: '<img src="{{asset:media/images/smile.png}}" style="width:100%">', width: 200, height: 200 });
   * @example await sdk.widgets.show({ id: "wash", window: false, fullscreen: true, layer: "overlay", clickThrough: true, opacity: 0.35,
   *   html: '<body style="margin:0;background:transparent"><div style="position:fixed;inset:0;background:#ff69b4"></div></body>' });
   */
  show(spec: { id?: string; title?: string; html: string; width?: number | "fill"; height?: number | "fill"; window?: boolean; fullscreen?: boolean } & Omit<OverlayOptions, "width" | "height">): Promise<WidgetInfo>;
  /**
   * Show an HTML form as a widget window and wait for the user's answer. The form answers with
   * parent.postMessage({ kind: "submit", ...fields }, "*"); that whole message is returned and the widget closes.
   * Other messages still raise 'widget-message' as usual. Works from any action, onInstall included
   * (no chat session needed). The time spent waiting on the user does not count against your action's
   * time budget. Use it for multi-field input sdk.ui cannot do: checkboxes, dropdowns, validation, several fields at once.
   * @param spec Same as show() (id, title, html, width, height, placement, window), plus timeoutMs:
   *   how long to wait, default 300000 (5 min), at most 540000 (9 min).
   * @returns The submit message, or null on timeout or when the widget was closed before an answer (by you, the app or a replacement).
   * @example const a = await sdk.widgets.ask({ title: "About you", width: 360, height: 300, html:
   *   '<form onsubmit="event.preventDefault(); parent.postMessage({ kind: \\'submit\\', name: this.n.value, tea: this.t.checked }, \\'*\\')">' +
   *   '<input name="n" required placeholder="Name"> <label><input type="checkbox" name="t"> Tea?</label> <button>Done</button></form>' });
   * if (a) await sdk.state.set("profile", { name: a.name, tea: a.tea });
   */
  ask(spec: { id?: string; title?: string; html: string; width?: number; height?: number; window?: boolean; timeoutMs?: number } & Omit<OverlayOptions, "width" | "height">): Promise<Record<string, Json> | null>;
  /**
   * Change an open widget: resize it, replace its HTML, retitle it, or post a message to its script.
   * @param id Widget id.
   * @param patch width/height: new size in px (64–4096); html: new content (state inside the old page is lost); title; postMessage: Json delivered to the widget's "message" event.
   * @example await sdk.widgets.update("timer", { postMessage: { secondsLeft: 90 } });
   * @example await sdk.widgets.update("deck", { width: 480, height: 720 });
   */
  update(id: string, patch: { width?: number; height?: number; html?: string; title?: string; postMessage?: Json }): Promise<void>;
  /**
   * Go to another page in the same widget: the window (or overlay) stays where it is, at its size, with its id
   * and your 'widget-message' subscriptions. The new page comes in with a transition: "fade" (default), "slide"
   * (the new page pushes the old one out to the left) or "none". State inside the old page is lost, scroll
   * position included: carry what the next page needs in its HTML. Messages come from the newest page only.
   * @param page html: the new page; transition; title: a new title (optional).
   * @example await sdk.widgets.navigate("wizard", { html: step2Html, transition: "slide", title: "Step 2 of 3" });
   */
  navigate(id: string, page: { html: string; transition?: "fade" | "slide" | "none"; title?: string }): Promise<void>;
  /** Close one widget. No error if it is already closed. */
  close(id: string): Promise<void>;
  /** Close all widgets of this character. */
  closeAll(): Promise<void>;
  /** Open widgets of this character. */
  list(): Promise<WidgetInfo[]>;
}`,
  docs: `Build tiny tools on the desktop: a countdown, a shared note, a mood board, a two-button poll. Requires the \`widgets\` capability.

- Write compact self-contained HTML with inline CSS/JS; there is no network inside the widget. Keep it readable at 300 px.
- Pack images: \`{{asset:<pack-relative path>}}\` in the HTML (\`<img src="{{asset:media/images/a.png}}">\`, \`url({{asset:…}})\` in CSS) becomes a loadable URL; the path must exist in the pack (INVALID_ARGUMENT names a bad one). Nothing else can be loaded.
- Two-way talk: in the widget, \`parent.postMessage({ choice: "tea" }, "*")\` → subscribe with \`sdk.events.on("widget-message", async (input) => { ... }, { filter: { widgetId: "poll" } })\`. From you: \`update(id, { postMessage })\`.
- Use stable ids and \`closeAll()\` when the play is over; do not leave stale windows around.
- Multi-page flows (a wizard, a deck, a course): keep one widget and \`navigate(id, { html, transition: "slide" })\` from page to page instead of closing and opening windows. A page button sends \`parent.postMessage({ next: 2 }, "*")\`; your subscription answers with the next page.
- \`window: false\` turns a widget into a see-through overlay with no frame (screen washes, spirals, flashes); add \`fullscreen: true\` to cover the monitor and \`clickThrough: true\` so the user can keep working under it. Close it yourself: the user cannot.
- Need several answers at once (checkboxes, dropdowns, validation)? \`await sdk.widgets.ask({ html })\` shows a form and returns its \`parent.postMessage({ kind: "submit", ... }, "*")\` message (or null on timeout). It works from \`onInstall\` too, and the wait does not eat your action's time.

\`\`\`ts
await sdk.widgets.show({ id: "poll", title: "Tea or coffee?", width: 240, height: 120, position: "bottom-left",
  html: '<button onclick="parent.postMessage({c:\\'tea\\'},\\'*\\')">Tea</button> <button onclick="parent.postMessage({c:\\'coffee\\'},\\'*\\')">Coffee</button>' });
await sdk.events.on("widget-message", async (input) => {
  await sdk.llm.wake({ reason: "poll answer: " + JSON.stringify(input.data) });
}, { filter: { widgetId: "poll" }, once: true });
\`\`\``,
  methods: {
    show: { description: 'Open or replace a widget window or overlay.' },
    ask: { description: 'Show an HTML form widget and wait for its submitted answer.' },
    update: { description: 'Update a widget (size, html, title or postMessage).' },
    navigate: { description: 'Replace a widget page with a new one, with a transition.' },
    close: { description: 'Close a widget.' },
    closeAll: { description: 'Close all widgets of the character.' },
    list: { description: 'List open widgets.' },
  },
};
