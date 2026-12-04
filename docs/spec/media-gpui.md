# rp-media-gpui — GPU-accelerated native media overlay player (Rust + GPUI)

Location: `native/media-gpui/` (Cargo crate `rp-media-gpui`, binary of the same name).
Purpose: render **image, video and full-screen tiled media overlays** (`sdk.media.showImage`,
`sdk.media.playVideo`, and `sdk.media.overlay`) directly on the GPU without spinning up a browser
window or web view per item. The desktop main process drives a single long-lived `rp-media-gpui`
child process over stdin/stdout through `GpuiMediaBackend` (`docs/spec/overlay.md` §1.3). HTML-based
overlays (`sdk.widgets` sandboxed iframes, `sdk.avatar`, `sdk.screen.draw`) stay on
`rp-overlay-wlr` (`docs/spec/overlay-helper.md`) or `ElectronBackend`, which also serve as the
automatic fallback for `sdk.media` when `rp-media-gpui` is unavailable or fails its startup GPU
probe.

Stack: Rust 2024, crates `gpui` (`gpui-ce` 0.3 + `gpui_ce_platform` 0.3, `gpui_wgpu` Vulkan/GL
renderer), `gstreamer` / `gstreamer-app` / `gstreamer-video` 0.25 (`playbin` + BGRA `appsink` +
`autoaudiosink` with `fakesink` fallback on headless machines), `image` 0.25 (still and animated
PNG, JPEG, GIF, WebP, BMP, ICO, TIFF), `x11rb` (XShape input masks on X11), `serde` / `serde_json`.
Runtime video decoding relies on the standard GStreamer plugin set (`gst-plugins-base`,
`gst-plugins-good`, `gst-plugins-bad`, `gst-libav`; Debian/Ubuntu: `gstreamer1.0-plugins-base
gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav`).

## Windowing modes (`--backend auto|wayland|x11`)

One binary supports both Linux display servers, selected by `--backend` (`auto` prefers Wayland when
`WAYLAND_DISPLAY` — or `RP_OVERLAY_WAYLAND_DISPLAY` — is set and falls back to X11 under `DISPLAY`):

- **Wayland (`wayland`)**: real `wlr-layer-shell` (`zwlr_layer_surface_v1`) surfaces created via
  GPUI's `WindowKind::LayerShell` with `LayerShellOptions` (`namespace`, `layer`, `anchor`,
  CSS-order `margin`, `exclusive_zone: 0`, and `KeyboardInteractivity::None`),
  `LinuxWindowBackground::Transparent`, and `window.set_input_region(Some(&[]))` when `clickThrough`
  is `true` (`None` restores the full surface input region when `false`).
- **X11 (`x11`)**: frameless transparent `override_redirect` notification popups
  (`WindowKind::PopUp`) placed at exact monitor bounds (`x`, `y`, `width`, `height`), with `x11rb`
  XShape (`SK::INPUT`) setting an empty input rectangle list when `clickThrough` is `true` and
  clearing the mask when `false`.

Overlays never take keyboard focus on either backend.

## Direct file playback, pre-map sizing and `VideoCompat` bypass

- **Disk-direct loading**: `rp-media-gpui` reads `OverlaySpec.file` straight from disk (pack assets,
  `home:<path>` character files, and cached `remote:<path>` downloads are all resolved and
  path-guarded to local files by `MediaManager.locate` before reaching the backend). Neither
  `media.html`, `rp-asset://`, nor `LoopbackServer` is touched for `image`, `video` or `fullscreen`
  overlays.
- **Pre-map natural sizing**: natural media dimensions `(naturalWidth, naturalHeight)` are read on
  image decode (the first frame for animated GIF/WebP/APNG) or GStreamer preroll (`Paused` state
  caps negotiation) *before* the window is opened and mapped. The helper applies the same
  aspect-preserving `fitMedia` box calculation as the renderer (`width` × optional `height` /
  `maxHeight`, plus caption bar height when an image carries `caption`), so the surface maps once at
  its final content-fitted geometry — no initial 320 px placeholder window, no DOM `ResizeObserver`
  relayout, and no post-map jump on `random` or bottom/right anchors.
- **`VideoCompat` bypass (`nativeMediaDecode`)**: because GStreamer (`gst-libav`) demuxes MP4,
  QuickTime, Matroska and WebM and decodes HEVC, ProRes, H.264, VP8/VP9, AV1, AC-3, ALAC, AAC and
  Opus directly, `GpuiMediaBackend` reports `nativeMediaDecode: true` and `MediaManager` skips
  `VideoCompat` (`ffprobe` + `ffmpeg` pre-transcoding into `<userData>/video-cache`).
- **Headless-safe audio**: `playbin` attaches `autoaudiosink` when an audio server is reachable and
  falls back automatically to `fakesink` on headless machines (CI, Xvfb, nested Sway) so video
  preroll and frame clocking never block or error for lack of a sound card. `volume` (`0..1`),
  `muted`, `loop` (seamless/flush seek on `EOS`) and `closeOnEnd` are controlled directly on the
  pipeline.

## Sprite atlas lifecycle and full-screen tiling

- **Bounded atlas memory**: GPUI retains uploaded `RenderImage` textures in its `gpui_wgpu` sprite
  atlas until explicitly dropped. Video samples pulled from the BGRA `appsink` (and animated image
  frames) are uploaded as packed BGRA `RenderImage`s and the previous frame's `Arc<RenderImage>` is
  evicted immediately on replacement and on overlay teardown via `cx.drop_image(...)`, keeping GPU
  atlas occupancy constant regardless of clip length or frame rate.
- **Single-pass full-screen tiling**: for `sdk.media.overlay` (`kind: "fullscreen"`), the helper
  computes the exact `tileLayout` grid (`apps/desktop/src/renderer/media/tile.ts`: aspect-fitted
  central tile stepped outwards to cover the monitor) and draws every tile across the screen from a
  single shared `Arc<RenderImage>` in one GPU pass per frame. Multi-monitor `overlay()` calls open
  one surface per screen with sound enabled only on the lead monitor.

## Process protocol (JSON Lines, UTF-8, one object per line)

stdin → helper (requests). Every request may carry `"seq": n`; its reply echoes `seq`. Failed
requests reply `{ "ev": "error", "id"?, "message", "seq"? }` without terminating the helper.

| op | fields | reply |
|---|---|---|
| `hello` | `version: 1` | Opens and destroys a 16×16 GPU + layer-shell/popup probe window first, then replies `{ ev: "ready", version: 1, backend: "wayland" \| "x11", features: { layers: [...], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true, video: true, nativeMediaDecode: true } }` |
| `monitors` | – | `{ ev: "monitors", monitors: [MonitorInfo] }` — connected outputs in logical px (`id`, `name`, `index`, `primary`, `x`, `y`, `width`, `height`, `scale`, `hasCursor`) |
| `show` | `id, kind ("image" \| "video" \| "fullscreen"), file, layer?, anchor?, marginPx?, x?, y?, randomX?, randomY?, monitor?, width?, height?, maxHeight?, opacity?, clickThrough?, namespace?, caption?, durationMs?, closeOnClick?, volume?, loop?, muted?, closeOnEnd?, media? ("image" \| "video")` | Decodes/prerolls `file`, computes fitted geometry, maps the surface, and replies `{ ev: "shown", id, width, height }` |
| `update` | `id, patch: { layer?, anchor?, marginPx?, x?, y?, randomX?, randomY?, monitor?, width?, height?, maxHeight?, opacity?, clickThrough? }` | `{ ev: "updated", id }` |
| `snapshot` | `id` | `{ ev: "snapshot", id, width, height, ... }` — live BGRA pixel statistics from the current resident `RenderImage` (dimensions, frame count, non-transparent pixel count, average BGRA channels) for headful smoke verification |
| `close` | `id` | Evicts the resident `RenderImage`, stops any pipeline, destroys the window, and replies `{ ev: "closed", id }` |
| `closeAll` | – | Closes every open overlay (`closed` per overlay) |
| `quit` | – | Closes all overlays and exits `0` |

helper → app (asynchronous events): `ready`, `monitors`, `shown`, `updated`, `snapshot`,
`{ ev: "clicked", id }` (pointer press on a non-click-through overlay),
`{ ev: "ended", id }` (non-looping video reached `EOS`),
`{ ev: "content-size", id, width, height }`,
`{ ev: "closed", id, reason? }` (`click` \| `timeout` \| `ended` \| `api` \| `error`),
`{ ev: "error", id?, message }`, `{ ev: "log", level, message }`.

### Startup GPU & surface probe (`hello`)

Unlike a passive version handshake, `hello` creates and tears down a tiny 16×16 transparent probe
window (`WindowKind::LayerShell` on Wayland, `WindowKind::PopUp` on X11) through `gpui_wgpu` before
emitting `ready`. If Vulkan/GL driver initialisation fails, wgpu cannot acquire a compatible
surface, or the Wayland compositor lacks `zwlr_layer_shell_v1` (or hits an explicit-sync protocol
mismatch), `hello` fails immediately at startup rather than on the first character action — letting
`@rp/desktop` fall back cleanly to `rp-overlay-wlr` or `ElectronBackend`.

## CLI, lookup order and tests

```
rp-media-gpui [--backend auto|wayland|x11] [--log-level error|warn|info|debug]
rp-media-gpui --self-test [--log-level ...]
rp-media-gpui --help | --version
```

The desktop app locates the binary in order:

1. `process.env.RP_MEDIA_HELPER` (explicit path to `rp-media-gpui`),
2. `resources/bin/rp-media-gpui` next to the app (`process.resourcesPath` when packaged,
   `apps/desktop/resources/bin/rp-media-gpui` in dev),
3. `rp-media-gpui` on `PATH`.

When none is found or `hello` fails, `GpuiMediaBackend` steps aside and all `sdk.media` overlays
use the active HTML `DisplayBackend` (`rp-overlay-wlr` or `ElectronBackend`).

Build & verification:

- `cargo build --release --manifest-path native/media-gpui/Cargo.toml` builds
  `target/release/rp-media-gpui`.
- `cargo test --manifest-path native/media-gpui/Cargo.toml` unit-tests protocol serialisation,
  `fitMedia` / `tileLayout` / `OverlayPlan` geometry, still/animated image decoding, and GStreamer
  frame extraction.
- `rp-media-gpui --self-test` exercises protocol parsing, placement planning, image decode, and
  GStreamer preroll without a display server and exits `0`.
- Headful and nested-Wayland smoke suites (`scripts/headful-smoke.sh`, `scripts/wlr-smoke.sh`)
  verify live rendering both externally (`grim` / X11 capture) and via the `snapshot` op's BGRA
  pixel statistics.
