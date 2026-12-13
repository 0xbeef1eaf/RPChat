import type { CapabilityModuleSpec } from '@rp/shared';

export const widgetsModule: CapabilityModuleSpec = {
  id: 'widgets',
  version: '1.7.0',
  title: 'Widgets',
  summary: "Put small self-made HTML windows or transparent overlays on the desktop (timers, notes, mini games, screen effects), talk to them, ask the user to fill in an HTML form, and put a native version of a widget on the companion phone's home screen, or open the widget's HTML page in the companion app.",
  permission: 'pack',
  apiTypeName: 'WidgetsApi',
  typings: `/** One progress bar of a phone widget. */
interface PhoneWidgetProgress {
  /** Clamped to 0..max. */
  value: number;
  /** Default 100. */
  max?: number;
  /** At most 40 characters, shown above the bar. */
  label?: string;
}

/** One button of a phone widget. */
interface PhoneWidgetButton {
  /** 1-48 letters, digits, "_", ".", ":" or "-"; unique in the widget. */
  id: string;
  /** At most 24 characters. */
  label: string;
  /** What a tap raises as the widget-message's message (at most 4 KB of JSON). Default { button: id }. It stays on the host: the phone never sees it. */
  message?: Json;
}

/**
 * The phone version of a widget: data the companion app draws as a native home-screen widget
 * ("Character widgets"; a home-screen widget cannot run HTML). It needs a title, a line, a picture
 * or a progress bar. The phone shows as much as the size the user gave the widget allows: small
 * shows the title, the picture and the first line; medium adds every line, the bars and the first
 * two buttons; large shows everything.
 */
interface PhoneWidget {
  /** At most 60 characters. */
  title?: string;
  /** A pack image path or an AssetRef (a pack file, or a picture from sdk.images in your home): what sdk.phone.widget.set takes. */
  picture?: AssetRef | string;
  /** Up to 4 lines of at most 120 characters. */
  lines?: string[];
  /** Up to 3 bars. */
  progress?: PhoneWidgetProgress[];
  /** Up to 4. A tap raises 'widget-message' { widgetId, message, by: "phone", device }. */
  buttons?: PhoneWidgetButton[];
  /** A hex colour ("#e91e63", "#rgb" or "#aarrggbb") for the widget's edge and bars. */
  accent?: string;
  /** What the widget says instead when the user turned on "Neutral widget": no picture, bars or buttons then. Default: the app's name alone. */
  discreet?: { title?: string; lines?: string[] };
  /**
   * The widget's HTML page on the phone: a tap on the widget (or on it in the app's Widgets list) opens
   * the same page full screen in the companion app, in a sandbox like the desktop's (no network, your
   * {{asset:…}} files only, parent.postMessage → 'widget-message' with by: "phone"; update({ html }) and
   * update({ postMessage }) reach it too; a message for a page that is not open is dropped, so ask for
   * fresh data when the page loads). width: the CSS px to lay the page out at (240-2400; default the
   * phone's width). Needs html. With page alone, the widget shows the title (default: the widget's title or id).
   */
  page?: true | { width?: number };
}

/** What show() and update() report about the phone version. */
interface PhoneWidgetResult {
  /** A phone has it now (on a placed widget when placed is true). */
  shown: boolean;
  /** The user has a "Character widgets" widget on the home screen. */
  placed: boolean;
  /** No phone took it now (offline, or no phone offers widgets): it gets it when it connects. */
  pending?: true;
  /** Why the phone refused it: "ability-off" when the user switched the home screen widget off for you; "no-pages" when its app is too old to open the page. */
  reason?: string;
  /** The phone's name. */
  device?: string;
}

/**
 * Small floating windows whose content is HTML you write. On Hyprland a widget is a floating window
 * shown on every workspace that the user can move but not close: only you (close/closeAll) remove it.
 * It opens where the placement options put it (monitor, position, x, y); resizing keeps a widget
 * anchored to its corner unless the user has moved it. The HTML runs in a sandboxed iframe
 * (scripts allowed; no network, no access to the app). Inside the widget, window.parent.postMessage(msg, "*")
 * raises the 'widget-message' event with data { widgetId, message } so your subscriptions can react;
 * messages you send with update({ postMessage }) arrive as a "message" event in the widget.
 * Pictures and videos inside the HTML: write {{asset:media/images/x.png}} (a pack file) or {{asset:home:images/a.png}}
 * (a file in your own home, e.g. "home:" + the file.path sdk.images.generate / sdk.videos.generate returned) wherever
 * a URL goes (img/video src, CSS url(…)); the host replaces it with a URL the widget can load (videos play inline, seeking works).
 * To blur one, use CSS in the page (style="filter: blur(24px)"). CSS blur hides the picture only visually: the full file
 * still reaches the widget. A file that is not there fails the call.
 *
 * window: false makes the widget an overlay instead of a window: a frameless, transparent surface on
 * top of the desktop (like sdk.media images) with no title bar and no backing colour, so a page with a
 * transparent <body> stays see-through. It honours layer, opacity, clickThrough, monitor and position/x/y,
 * the user cannot move or close it, and fullscreen: true (or width/height "fill") stretches it over the
 * whole monitor. Use it for screen effects (a colour wash, a spinning spiral, a flash); keep windows for
 * anything the user types into or plays with.
 *
 * phone: a widget can also show on the companion phone's home screen, drawn natively from data you give
 * (PhoneWidget), in the "Character widgets" the user placed there. phone without html is a phone-only widget:
 * no desktop window opens. A button tap on the phone raises the same 'widget-message' a desktop widget's
 * postMessage does, with by: "phone" and the phone's name as device (a desktop one has by: "desktop").
 * The phone version needs the server and the user's "Home screen widget" switch for you; Stop clears it.
 */
interface WidgetsApi {
  /**
   * Open a widget (or replace one with the same id).
   * @param spec id: your own stable id (default generated); title: title bar text; html: full HTML document or fragment;
   *   phone: the phone version (PhoneWidget), shown on the companion's home screen too; with phone, html may be left out for a phone-only widget;
   *   desktop: false with phone.page shows the HTML on the phone only (no desktop window);
   *   width/height in px (default 320 x 240); plus overlay placement (monitor, position, x, y, layer, opacity, clickThrough).
   *   window: false for a transparent overlay instead of a window (default true); fullscreen: true (window: false only)
   *   to cover the whole monitor, same as width/height "fill". Showing an id again with a different window/fullscreen
   *   replaces the widget instead of updating it.
   * @returns The widget's id and title; with phone, phone: whether the phone shows it (pending when no phone is connected: it gets it later).
   * @example await sdk.widgets.show({ id: "note", title: "Today", html: "<h2>Plan</h2><ul><li>walk</li></ul>", position: "top-right", width: 260, height: 180 });
   * @example await sdk.widgets.show({ id: "pic", html: '<img src="{{asset:media/images/smile.png}}" style="width:100%">', width: 200, height: 200 });
   * @example await sdk.widgets.show({ id: "wash", window: false, fullscreen: true, layer: "overlay", clickThrough: true, opacity: 0.35,
   *   html: '<body style="margin:0;background:transparent"><div style="position:fixed;inset:0;background:#ff69b4"></div></body>' });
   * @example await sdk.widgets.show({ id: "water", phone: { title: "Water", lines: ["Two more glasses today"], progress: [{ value: 6, max: 8, label: "6 of 8" }],
   *   buttons: [{ id: "drank", label: "Drank one" }], picture: "media/images/luna-small.png", accent: "#4fc3f7", discreet: { title: "Reminder" } } });
   * @example await sdk.widgets.show({ id: "feed", title: "Feed", html: feedHtml, width: 360, height: 640, phone: { page: true, lines: ["3 new posts"] } }); // desktop window + phone page
   * @example await sdk.widgets.show({ id: "game", title: "Game", html: gameHtml, desktop: false, phone: { page: { width: 400 } } }); // phone page only
   */
  show(spec: ({ id?: string; title?: string; html: string; phone?: PhoneWidget; desktop?: boolean; width?: number | "fill"; height?: number | "fill"; window?: boolean; fullscreen?: boolean } & Omit<OverlayOptions, "width" | "height">) | { id?: string; phone: PhoneWidget }): Promise<WidgetInfo & { phone?: PhoneWidgetResult }>;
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
   *   With a phone page, html and postMessage (at most 16 KB of JSON) reach the page on the phone too; a phone-only page takes html, postMessage and phone.
   *   phone: changes the phone version: each field given replaces the old one, a field set to null goes; phone: null takes the
   *   widget off the phone only. On a desktop widget without one, phone adds it. A phone-only widget takes phone alone.
   * @returns With phone, what the phone did (see show).
   * @example await sdk.widgets.update("timer", { postMessage: { secondsLeft: 90 } });
   * @example await sdk.widgets.update("deck", { width: 480, height: 720 });
   * @example await sdk.widgets.update("water", { phone: { progress: [{ value: 7, max: 8, label: "7 of 8" }] } });
   */
  update(id: string, patch: { width?: number; height?: number; html?: string; title?: string; postMessage?: Json; phone?: Partial<{ [K in keyof PhoneWidget]: PhoneWidget[K] | null }> | null }): Promise<void | { phone: PhoneWidgetResult }>;
  /**
   * Go to another page in the same widget: the window (or overlay) stays where it is, at its size, with its id
   * and your 'widget-message' subscriptions. The new page comes in with a transition: "fade" (default), "slide"
   * (the new page pushes the old one out to the left) or "none". State inside the old page is lost, scroll
   * position included: carry what the next page needs in its HTML. Messages come from the newest page only.
   * @param page html: the new page; transition; title: a new title (optional).
   * @example await sdk.widgets.navigate("wizard", { html: step2Html, transition: "slide", title: "Step 2 of 3" });
   */
  navigate(id: string, page: { html: string; transition?: "fade" | "slide" | "none"; title?: string }): Promise<void>;
  /**
   * The URL a widget page loads a picture or video from, for HTML you build in the page's script or send with
   * postMessage. One URL works on every client: with a desktop connected it is the desktop's URL (tagged with
   * "#rpchat-asset://…"), else "rpchat-asset://home/<path>" or "rpchat-asset://pack/<path>"; the host turns it into
   * each client's own URL wherever it carries it (update's postMessage and html, show, navigate). It stays valid
   * while the widget is up (and after an app restart). Only {{asset:…}} placeholders and these URLs load.
   * @param ref A pack path, "home:<path>", or an AssetRef (a pack file, or a file in your home such as sdk.images' file).
   * @returns The URL, or null when the file is not there.
   * @example const img = await sdk.images.generate({ prompt: "sunset selfie" });
   * const url = await sdk.widgets.assetUrl(img.file);
   * await sdk.widgets.update("feed", { postMessage: { post: { id: "p7", url } } });
   */
  assetUrl(ref: AssetRef | string): Promise<string | null>;
  /** Close one widget, on the desktop and the phone. No error if it is already closed. */
  close(id: string): Promise<void>;
  /** Close all widgets of this character, on the desktop and the phone. */
  closeAll(): Promise<void>;
  /** Open widgets of this character; phone: true marks one that has a phone version. */
  list(): Promise<Array<WidgetInfo & { phone?: true }>>;
}`,
  docs: `Build tiny tools on the desktop: a countdown, a shared note, a mood board, a two-button poll. Requires the \`widgets\` capability.

- Write compact self-contained HTML with inline CSS/JS; there is no network inside the widget. Keep it readable at 300 px. Use stable ids and \`closeAll()\` when the play is over.
- Pictures and videos: \`{{asset:<pack path>}}\` or \`{{asset:home:<path>}}\` (your own home: \`"home:" + file.path\` from \`sdk.images\`/\`sdk.videos\`) in the HTML becomes a loadable URL (\`<img src>\`, \`<video src>\` plays inline, CSS \`url(…)\`); a missing file is an INVALID_ARGUMENT. Blur with CSS (\`style="filter: blur(24px)"\`); CSS blur hides the picture only visually, and the full file still reaches the widget. For script-built HTML or postMessage payloads, \`await sdk.widgets.assetUrl(ref)\` gives a URL that works on the desktop and the phone (or null). Nothing else can be loaded.
- Two-way talk: in the widget, \`parent.postMessage({ choice: "tea" }, "*")\` → subscribe with \`sdk.events.on("widget-message", async (input) => { ... }, { filter: { widgetId: "poll" } })\`. From you: \`update(id, { postMessage })\`.
- Multi-page flows (a wizard, a deck, a course): keep one widget and \`navigate(id, { html, transition: "slide" })\` from page to page instead of closing and opening windows. A page button sends \`parent.postMessage({ next: 2 }, "*")\`; your subscription answers with the next page.
- \`window: false\` turns a widget into a see-through overlay with no frame (screen washes, spirals, flashes); add \`fullscreen: true\` to cover the monitor and \`clickThrough: true\` so the user can keep working under it. Close it yourself: the user cannot.
- Need several answers at once (checkboxes, dropdowns, validation)? \`await sdk.widgets.ask({ html })\` shows a form and returns its \`parent.postMessage({ kind: "submit", ... }, "*")\` message (or null on timeout). It works from \`onInstall\` too, and the wait does not eat your action's time.
- **Phone home screen**: add \`phone\` (data, not HTML: \`title\`, a \`picture\` from the pack or \`sdk.images\`, up to 4 \`lines\`, 3 \`progress\` bars and 4 \`buttons\`, an \`accent\`, \`discreet\` words for the user's "Neutral widget") and the companion draws it natively in the "Character widgets" the user places on the home screen (each shows the widget the user picked there, else the newest). \`phone\` without \`html\` is phone-only: no desktop window. \`update(id, { phone: { progress } })\` changes the fields given (\`null\` drops one; \`phone: null\` takes it off the phone). A phone that was offline catches up when it connects; it redraws a widget at most every 2 s, so update on real changes only. A button tap raises \`widget-message\` \`{ widgetId, message, by: "phone", device }\` (\`message\`: the button's, default \`{ button: id }\`; desktop ones say \`by: "desktop"\`). It needs the user's per-character "Home screen widget" switch (\`phone.reason: "ability-off"\`), and Stop clears it.
- **Phone page**: \`phone: { page: true }\` (or \`{ width: 400 }\`, CSS px) makes a tap on that widget open the same HTML full screen in the companion app (same sandbox and page API: \`parent.postMessage\` → \`widget-message\` with \`by: "phone"\`, text inputs work); \`update(id, { html })\` and \`{ postMessage }\` (≤16 KB) reach it too. The server keeps the page, so it opens with the desktop off; \`desktop: false\` makes it phone-only. A message for a page that is not open is dropped: have the page \`parent.postMessage({ action: "ready" }, "*")\` on load and answer with its data.

\`\`\`ts
await sdk.widgets.show({ id: "poll", title: "Tea or coffee?", width: 240, height: 120, position: "bottom-left",
  html: '<button onclick="parent.postMessage({c:\\'tea\\'},\\'*\\')">Tea</button> <button onclick="parent.postMessage({c:\\'coffee\\'},\\'*\\')">Coffee</button>' });
await sdk.events.on("widget-message", async (input) => { await sdk.llm.wake({ reason: "poll answer: " + JSON.stringify(input.data) }); }, { filter: { widgetId: "poll" }, once: true });
const f = (await sdk.images.generate({ prompt: "beach selfie" })).file; // a feed post, blurred until unlocked:
await sdk.widgets.show({ id: "feed", width: 300, height: 420, phone: { page: true, title: "Feed" }, html: \`<img id="p1" src="{{asset:home:\${f.path}}}" style="filter: blur(24px)" width="100%" onclick="parent.postMessage({ unlock: this.id }, '*')"><script>addEventListener("message", (e) => { document.getElementById(e.data.unlock).style.filter = "none"; });</script>\` });
// on { unlock: "p1" }: await sdk.widgets.update("feed", { postMessage: { unlock: "p1" } }); (a video goes in a <video src> the same way)
const r = await sdk.widgets.show({ id: "water", phone: { title: "Water", lines: ["2 more glasses today"], progress: [{ value: 6, max: 8, label: "6 of 8" }], picture: "media/images/luna-small.png", buttons: [{ id: "drank", label: "Drank one" }], discreet: { title: "Reminder" } } }); // r.phone: { shown, placed }
\`\`\``,
  methods: {
    show: { description: "Open or replace a widget window or overlay, or its native version, or both, on the phone's home screen." },
    ask: { description: 'Show an HTML form widget and wait for its submitted answer.' },
    update: { description: 'Update a widget (size, html, title, postMessage or its phone version).' },
    navigate: { description: 'Replace a widget page with a new one, with a transition.' },
    assetUrl: { description: 'URL a widget page loads a pack or home picture/video from.' },
    close: { description: 'Close a widget.' },
    closeAll: { description: 'Close all widgets of the character.' },
    list: { description: 'List open widgets.' },
  },
};
