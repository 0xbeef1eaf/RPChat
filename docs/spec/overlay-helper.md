# rp-overlay-wlr — native wlr-layer-shell overlay helper (Rust)

Location: `native/overlay-wlr/` (Cargo crate `rp-overlay-wlr`, binary of the same name).
Purpose: give the desktop app **real** layer-shell overlays on Wayland compositors that
implement `wlr-layer-shell-unstable-v1` (Hyprland first; also Sway, river, KDE Plasma).
Electron cannot create layer surfaces, so the app spawns this helper and drives it over
stdin/stdout. The helper renders the app's own `media.html` in a WebKitGTK web view inside
a GTK3 window that gtk-layer-shell turns into a layer surface. One helper process hosts
many overlays.

Stack: Rust 2021, crates `gtk` 0.18, `gdk` 0.18, `gtk-layer-shell` 0.8, `webkit2gtk` 2.0
(feature `v2_40`), `serde`/`serde_json`, `glib`. System libs: gtk+-3.0, gtk-layer-shell-0,
webkit2gtk-4.1 (Arch: `gtk3 gtk-layer-shell webkit2gtk-4.1`; Debian/Ubuntu:
`libgtk-3-0 libgtk-layer-shell0 libwebkit2gtk-4.1-0`). All are installed in this build
environment (pkg-config finds them), so the crate must compile here with `cargo build --release`.

WebKit plays media through **GStreamer**, not Chromium, so an overlay video needs the base plugin
set installed on the user's machine: without `gst-plugins-good` there is no MP4/Matroska demuxer
(`isomp4`, `matroska`) and no `autodetect` sink, and a page with a `<video>` takes the whole
WebKitWebProcess down a few seconds after it loads — the overlay shows an empty player and then
closes. `gst-libav` supplies the H.264/AAC decoders (Arch: `gst-plugins-good gst-plugins-base
gst-libav`; Debian/Ubuntu: `gstreamer1.0-plugins-good gstreamer1.0-plugins-base gstreamer1.0-libav`).
Nothing in the pack format's video support (`docs/spec/pack.md`) can be played on this backend
without them.
No display is available here, so runtime is verified only through the protocol layer
(pure Rust, unit-tested) and a `--self-test` flag that exercises parsing/planning without GTK.

## Process protocol (JSON Lines, UTF-8, one object per line)

stdin → helper (requests). Every request may carry `"seq": n`; responses echo it.

| op | fields | reply |
|---|---|---|
| `hello` | `version: 1` | `{ ev: "ready", version, features: { layers: [...4], opacity, clickThrough, exactPosition: true, video: true } }` |
| `monitors` | – | `{ ev: "monitors", monitors: [MonitorInfo] }` — GDK monitors: `id` = `"<index>"`, `name` = model or connector when available, geometry = **work area** in logical px, `scale`, `primary` (index 0 or GDK primary), `hasCursor` from the pointer device position |
| `show` | `id, url, layer, anchor, marginPx, x?, y?, monitor?, width, height?, maxHeight?, contentPadding? (default 24, added to a page-reported content height), opacity, clickThrough, keyboard? (default false), window? (default false), title?, namespace?` | `{ ev: "shown", id }` after the window is mapped; the page size is fixed to `width`×`height` (height default `maxHeight`, else 320, until the page reports `content-size`, see below) |
| `update` | `id, patch: { layer?, anchor?, marginPx?, x?, y?, monitor?, width?, height?, maxHeight?, opacity?, clickThrough?, title? (window mode) }` | `{ ev: "updated", id }` |
| `js` | `id, script` | `{ ev: "js-done", id }` — runs the script in that overlay's web view (used to forward `MediaCommand`s to the page) |
| `close` | `id` | `{ ev: "closed", id }` |
| `closeAll` | – | one `closed` per overlay |
| `quit` | – | exits 0 |

helper → app (events): `ready`, `monitors`, `shown`, `updated`, `js-done`, `closed`,
`{ ev: "message", id, payload }` (a JSON value posted by the page through
`window.webkit.messageHandlers.rp.postMessage(JSON.stringify(payload))`), `{ ev: "error", id?, message }`,
`{ ev: "log", level, message }`.

Field semantics
- `layer`: `background | bottom | top | overlay` → `gtk_layer_set_layer`.
- `anchor`: `center | top-left | top-right | bottom-left | bottom-right`; with `x`/`y` present the
  anchor is forced to top-left and `margin_left = x`, `margin_top = y` (fractions 0..1 are resolved
  against the monitor work area in the helper); presets set the two matching edges and `marginPx` on both.
  `center` anchors nothing (compositor centres it).
- `monitor`: `{ index?: number, name?: string, x?: number, y?: number }` → `gtk_layer_set_monitor` with the
  GDK monitor matching index, else name, else the one whose geometry contains `(x, y)`, else default.
- `opacity`: `gtk_widget_set_opacity` on the window.
- `clickThrough`: empty input shape on the window (`gtk_widget_input_shape_combine_region` with an empty
  `cairo::Region`); false restores the full shape.
- `window`: an ordinary application window (xdg toplevel) instead of a layer-shell surface. The app
  uses it for widgets. Every such window has the app id (Hyprland `class`) `rp-widget` and is mapped
  under the title `rp-widget:<id>`, which Hyprland keeps as its `initial_title`; the `title` given
  (default "Widget") replaces it 500 ms after mapping, and `update` with `patch.title` changes it. The
  app floats and pins these windows with a Hyprland window rule on the class, places each one where
  the widget's placement options put it (resolved against Hyprland's work area) with a per-widget rule
  on its initial title (`monitor` + monitor-local `move`, applied as it maps), and resizes them with a
  Hyprland dispatcher found by the initial title — re-anchoring a window the user has not moved, so a
  corner-anchored widget keeps its corner (display/widget-windows.ts): Hyprland ignores a
  floating window's own resize, so `update` width/height do nothing here. Layer, anchor, margins,
  monitor, opacity, click-through and `content-size` are ignored. It opens at `width`×`height`, has no
  close button, an opaque background, takes focus like any window, and refuses
  the compositor's close request (`delete-event` is stopped), so the user's close keybind does
  nothing: only the app's `close` removes it. It gets no synthetic activation click (the page fills
  the window edge to edge, so (1, 1) would land on the widget).
- `keyboard`: the page takes typed input on a layer-shell overlay (widgets now use `window` instead). While the overlay is not
  click-through its keyboard mode is `OnDemand`: the compositor focuses it when the user clicks into it
  and takes focus back when they click elsewhere, so showing one never steals focus. Every other overlay
  (and a click-through widget) stays `None`: media never takes keyboard focus.
- `namespace` (default `rp-overlay`) → `gtk_layer_set_namespace`, so users can target it with Hyprland
  `layerrule`s. Exclusive zone is always 0.
- Window: `set_app_paintable(true)`, RGBA visual when available, decorated false, web view background
  transparent (`WebView::set_background_color` with alpha 0), `WebSettings`: media playback without user
  gesture, no developer extras, `enable_javascript`. The `UserContentManager` registers script message
  handler `rp` and injects a user script at document start defining `window.__rpHelper = true`.
- Playback activation: on `load-changed` (`Committed` and again on `Finished`) the helper delivers a
  synthetic button press and release to the web view at (1, 1). WebKit will not start a `<video>` until
  the page has seen a pointer event — `media-playback-requires-user-gesture: false` above does *not* lift
  that, and `<audio>` is unaffected, which is why sound always worked and video did not: `play()` rejected
  with `NotAllowedError`, the page reported it, and the app closed the overlay on the first error. The
  events go to the widget, never the compositor, so a click-through surface stays click-through, and (1, 1)
  is the stage's padding, so no item's click handler runs and no `media-clicked` is reported.
- Page events: when a `message` payload is `{ type: "content-size", width, height }` and no explicit height
  was given, the helper resizes the window to that size (clamped to the monitor) and re-applies margins.

## Code layout

```
native/overlay-wlr/
├── Cargo.toml
├── src/main.rs        // arg parsing (--self-test, --log-level), GTK init, stdin reader thread → glib channel, dispatcher
├── src/protocol.rs    // serde types for requests/events; unit tests for parsing every op and rejecting bad ones
├── src/plan.rs        // pure: OverlayPlan (anchors, margins, size, monitor selection given a monitor list) from a Show/Update — unit-tested, no GTK
├── src/overlay.rs     // GTK window + layer-shell + webview management (one struct per overlay), applies OverlayPlan
└── src/monitors.rs    // GDK → MonitorInfo (behind a trait so plan tests use fixtures)
```

Build: `cargo build --release` produces `target/release/rp-overlay-wlr`. Add a root pnpm script
`"build:native": "cargo build --release --manifest-path native/overlay-wlr/Cargo.toml"`. The desktop app
looks for the binary at `process.env.RP_OVERLAY_HELPER`, then `resources/bin/rp-overlay-wlr` next to the
app (`process.resourcesPath` when packaged, `apps/desktop/resources/bin` in dev), then `PATH`.
Not found → the app falls back to the `hyprland-ipc` emulation and logs why.

Tests: `cargo test` (protocol + plan), and `cargo run -- --self-test` which parses a sample conversation
from stdin and prints the plans without touching GTK; exits 0.

The app spawns the helper with `GDK_BACKEND=wayland` (GTK would pick X11 when `DISPLAY` is also set,
and there is no layer shell there) and `WEBKIT_DISABLE_DMABUF_RENDERER=1`. The second one is a
workaround, not a preference: WebKitGTK's DMA-BUF renderer paints the layer surface through a GL
context, Mesa then negotiates explicit sync (`wp_linux_drm_syncobj_v1`) on that surface, and the
GTK3 + gtk-layer-shell commit path commits a frame with no acquire point. The compositor answers
`wp_linux_drm_syncobj_surface_v1` error 4 ("Missing acquire timeline") and GDK aborts the client
(`Error 71 (Protocol error)`, exit 1) on the *first* `show` — after `hello` has already succeeded, so
`createHyprlandBackend` has committed to the helper tier and never falls back: every overlay dies and
nothing is drawn. Reproduced on Hyprland 0.56.2 / Mesa 26.2.1 / WebKitGTK 2.52.6 / gtk-layer-shell
0.10.1. The SHM transport keeps accelerated compositing inside the page and costs a CPU blit per
frame, negligible at overlay sizes. An explicit `WEBKIT_DISABLE_DMABUF_RENDERER` in the environment
wins, so `=0` restores the DMA-BUF path once GTK3/Mesa fix the commit.

## Verified against a nested compositor

`pnpm test:wlr` (`scripts/wlr-smoke.sh`) runs Sway headless (software rendered, real
wlr-layer-shell), starts the app on Xvfb with `displayBackend=hyprland` and the helper pointed at
Sway through `RP_OVERLAY_WAYLAND_DISPLAY`, drives the mock turn and verifies from `grim` captures
that the image and the playing video are rendered as layer surfaces at the requested anchors.
Findings from that run, valid for Hyprland too: `top`/`overlay`/`bottom` behave as documented;
a `background` surface is stacked with the wallpaper client (swaybg, hyprpaper, swww) and ends up
underneath it, so use `bottom` for ambient art that must stay visible behind windows.
