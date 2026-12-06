# Display backends, overlays and external commands (desktop main process)

This spec extends `docs/spec/desktop.md`. It covers how media overlays honour
`OverlayOptions` (`layer`, `monitor` — default `random` for media overlays (avatar and widgets default to `primary`), one of the connected monitors drawn per window —, `position`/`x`/`y` — default position `random`: a spot drawn once per overlay so the whole window stays on the monitor, re-clamped when the content size arrives; the helper receives `randomX`/`randomY` and applies the same formula —, `width`/`height` — media overlays with neither are drawn a random box, one fraction in [5%, 50%] of the monitor's width and height (`RANDOM_SIZE_MIN_FRACTION`/`RANDOM_SIZE_MAX_FRACTION`, `randomSizeFraction`/`randomSizeBox` in placement.ts, `randomSize: true` passed by the media capability only): `width` is the box width and `maxHeight` its height; the page (`fitMedia`, media/fit.ts) scales the image/video up or down to fill the width and shrinks it if the cap bites, keeping the aspect ratio, and reports the fitted size so the window ends content-sized; backends open the window at the full box height first so the page is never squeezed; an update that sets `width` or `height` drops the cap —, `opacity`,
`clickThrough`), how the app runs on **Hyprland** (Wayland), and how the
`wallpaper`, `browser` and `input` modules execute user-configured command
templates. Contracts: `@rp/shared/media.ts` (`OverlayOptions`, `OverlayUpdate`,
`MonitorInfo`, `DisplayBackendInfo`, `MediaCommand`), `@rp/shared/settings.ts`
(`displayBackend`, `commandTemplates`, `maxInputLockMs`, `wallpaperRestoreFile`).

## 1. Display backend abstraction (revised: the backend owns overlay lifecycle)

```ts
// apps/desktop/src/main/display/backend.ts
export interface OverlaySpec {
  id: string;
  kind: 'image' | 'video' | 'fullscreen';   // 'fullscreen': sdk.media.overlay's screen-filling, click-through surface
  /** Absolute file path of the asset (for backends that read files themselves). */
  file: string;
  /** rp-asset:// URL (Electron windows) — backends that need http get one from LoopbackServer. */
  assetUrl: string;
  packId: string; asset: string;
  options: ResolvedOverlayOptions;
  /** Page-level options forwarded to media.html (caption, durationMs, volume, loop, muted, closeOnEnd). */
  page: ShowImageOptions | PlayVideoOptions;
  fullscreen?: FullscreenOverlayOptions;   // 'fullscreen' overlays: { media: 'image' | 'video'; opacity; volume?; loop?; muted? } for the page
}
export interface ResolvedOverlayOptions {
  monitor: MonitorInfo; layer: OverlayLayer; opacity: number; clickThrough: boolean;
  anchor: MediaPosition; marginPx: number; x?: number; y?: number;   // x/y resolved to logical px on the monitor
  randomSeed?: { x: number; y: number };                              // anchor 'random': fractions of the free space, drawn once per overlay
  width: number; height?: number;
  maxHeight?: number;                                                 // media with no size: the random box's height; the page fits the content into width×maxHeight, the window stays content-sized
}
export interface OverlayHandle {
  readonly id: string;
  update(patch: OverlayUpdate): Promise<void>;         // placement/layer/opacity/clickThrough/size; also forwards the visual subset to the page
  close(): Promise<void>;
  on(event: 'ended' | 'closed' | 'error' | 'content-size', listener: (detail?: unknown) => void): () => void;
}
export interface DisplayBackend {
  readonly name: string;
  /** True when the backend decodes image/video files directly (e.g. GStreamer in rp-media-gpui), bypassing VideoCompat. */
  readonly nativeMediaDecode?: boolean;
  info(): DisplayBackendInfo;
  monitors(): Promise<MonitorInfo[]>;
  createOverlay(spec: OverlaySpec): Promise<OverlayHandle>;
  closeAll(): Promise<void>;
  dispose(): Promise<void>;
  pageAssetUrl?(assetUrl: string): string;
}
export function resolveOverlayOptions(opts: OverlayOptions, monitors: MonitorInfo[], defaults: { layer: OverlayLayer }): ResolvedOverlayOptions;  // pure, unit-tested
export async function selectBackend(setting: AppSettings['displayBackend'], ctx: { env, findHelper(): string | undefined, findMediaHelper?(): string | undefined, logger }): Promise<DisplayBackend>;
```

The media capability handler no longer touches windows: it resolves the asset, builds an `OverlaySpec`,
calls `backend.createOverlay`, tracks `MediaItem`s and handles `durationMs`/`closeOnEnd`. Audio never
creates an overlay: it plays in one hidden Electron window regardless of backend.

Backends in v1: `electron` (generic, base for every platform) and `hyprland` (composed of the
`wlr-layer-shell` HTML helper `rp-overlay-wlr` with a `hyprland-ipc` emulation fallback), wrapped on
Linux by `GpuiMediaBackend` (§1.3, `docs/spec/media-gpui.md`) when `rp-media-gpui` is available so
`image`, `video` and `fullscreen` overlays decode directly onto GPU surfaces while HTML overlays
(`widget`, `avatar`, `draw`) delegate to the underlying backend. Future backends (`kde`, `gnome`,
`windows`, `macos`) implement the same interface; they are NOT built now. `selectBackend('auto')`:
`HYPRLAND_INSTANCE_SIGNATURE` set → `hyprland`, else `electron` (with `GpuiMediaBackend` layered in
front for `sdk.media` when `rp-media-gpui` passes its startup probe).

### 1.0 Loopback media server (`apps/desktop/src/main/loopback.ts`)

Web-view helper backends (`rp-overlay-wlr` for widgets, avatars, screen draw, and fallback media)
render `media.html` in their own web view, which cannot use `rp-asset://` (`GpuiMediaBackend` reads
`OverlaySpec.file` directly from disk and never touches `LoopbackServer` or `media.html`). `LoopbackServer`
(Node `http`, bound to `127.0.0.1`, random port, random 32-byte token in every path) serves:
`/t/<token>/media.html` (+ its built JS/CSS from `out/renderer`, or proxies `ELECTRON_RENDERER_URL` in dev),
and `/t/<token>/asset/<packId>/<path>` with the same pack-root guard and Range support as the protocol
handler (share the code). Started lazily by the first native backend; `MediaCommand` URLs for native
backends are rewritten from `rp-asset://` to the loopback URL. Unit-test the path guard and range logic
(already required) plus the URL rewrite.

`media.html` runs in two transports (renderer agent implements): Electron (`window.rp`) or helper mode,
detected by `window.__rpHelper === true` / absence of `window.rp`: the initial `MediaCommand` is read from
`location.hash` (`#cmd=<base64url JSON>`), later commands arrive through `window.__rpMediaCommand(cmdJson)`
(the helper runs it via the `js` op), and reports are posted with
`window.webkit.messageHandlers.rp.postMessage(JSON.stringify(event))`.

### 1.1 `electron` backend (default: Windows, macOS, X11, generic Wayland)

- monitors: `screen.getAllDisplays()` (`workArea`, `scaleFactor`, `label` as name, `screen.getPrimaryDisplay()`, `screen.getCursorScreenPoint()` → `hasCursor`).
- layer: `top`/`overlay` → `setAlwaysOnTop(true, 'screen-saver')` (macOS: `'floating'` for `top`, `'screen-saver'` for `overlay`); `bottom`/`background` → `setAlwaysOnTop(false)` + on Windows/X11 attempt to lower the window (`win.blur()` + `setFocusable(false)`); report `supports.layers = ['top','overlay']` on Wayland-without-Hyprland, `['bottom','top','overlay']` elsewhere.
- clickThrough: `setIgnoreMouseEvents(true, { forward: true })` + `setFocusable(false)`.
- exactPosition: `true` except when `windowSystem === 'wayland'` (compositors ignore `setBounds` position) → `false`; in that case still set size and let the compositor place it.

### 1.2 `hyprland` backend (Linux, Hyprland ≥ 0.40)

Two tiers, chosen at startup:

1. **`wlr-layer-shell` tier** (preferred): the Rust helper described in `docs/spec/overlay-helper.md`
   is spawned once (`HelperProcess`: spawn, `hello`, JSON-lines reader, request/response by `seq`,
   restart with backoff on crash, `quit` on dispose). `createOverlay` → `show` with the loopback URL,
   `OverlayHandle.update` → `update` (+ `js` for the visual subset), `close` → `close`. Every later command
   passes through `pageCommand` first, which rewrites the asset URL it carries — `avatar-set`'s next
   expression frame above all, since the helper's WebKit views cannot fetch `rp-asset://`. Helper `message`
   events map to `content-size` / `ended` / `error` / `closed`. `info()` reports all four layers,
   opacity, clickThrough, exactPosition, monitorSelection true. Monitors come from the helper
   (`monitors` op) merged with Hyprland IPC names where the helper lacks connector names (match by geometry).
2. **`hyprland-ipc` tier** (fallback when the helper binary is missing or fails `hello`): Electron
   windows manipulated through Hyprland IPC as below; `info().supports.layers = ['top','overlay']` and
   `bottom`/`background` are emulated with `alterzorder bottom` (still above tiled windows — say so in
   the log and in `DisplayBackendInfo.name = 'hyprland-ipc'`).

Detect with `HYPRLAND_INSTANCE_SIGNATURE`. Talk to Hyprland over its IPC socket `${XDG_RUNTIME_DIR}/hypr/${HYPRLAND_INSTANCE_SIGNATURE}/.socket.sock` (request/response, same syntax as `hyprctl`, prefix `j/` for JSON) with a fallback to spawning `hyprctl` when the socket is unavailable. Implement `hyprctl(cmd: string): Promise<string>` and `hyprctlJson<T>(cmd)`. Subscribe to the event socket `.socket2.sock` for `openwindow`/`closewindow`/`monitoradded`/`monitorremoved` (best effort; ignore errors).

Window identification: each overlay `BrowserWindow` gets a unique title `rp-overlay:<uuid>`; look up its address with `j/clients` (match `title`), retrying briefly after creation. All manipulation uses `dispatch … ,address:0x…`:

| option | Hyprland command(s) |
|---|---|
| float + placement | `dispatch setfloating address:0x…`; `dispatch movewindowpixel exact X Y,address:0x…`; `dispatch resizewindowpixel exact W H,address:0x…` (X/Y are global logical coordinates from `j/monitors`) |
| layer `overlay`/`top` | `dispatch pin address:0x…` (visible on all workspaces) + `dispatch alterzorder top,address:0x…` |
| layer `bottom`/`background` | `dispatch alterzorder bottom,address:0x…` (below other floating windows; tiled windows still cover it — document this limitation; `pin` only for `background` so it follows workspaces like a wallpaper) |
| opacity | `dispatch setprop address:0x… alpha <v>` and `alphaoverride 1`, then `alphainactive <v>` and `alphainactiveoverride 1` — an overlay is shown `nofocus`, so without the inactive pair `decoration:inactive_opacity` (or an `opacity <active> <inactive>` rule) dims it (fall back to legacy `setprop address:0x… alpha <v> lock` and `alphainactive <v> lock` when the dispatcher form returns an error); plus CSS opacity |
| click-through | `dispatch setprop address:0x… nofocus 1` (never takes focus) + Electron `setIgnoreMouseEvents(true)`; report `supports.clickThrough = true` |
| chrome | `setprop noborder 1`, `noshadow 1`, `noblur 1`, `nodim 1`, `norounding 1`, `noanim 1` |
| monitor | `dispatch movewindow mon:<name>,address:…` before placement when the target monitor differs |

Also register once at startup permanent window rules so Hyprland never tiles or animates overlays even before the address lookup lands: `keyword windowrule float,title:^(rp-overlay:.*)$`, then `noinitialfocus`, `pin`, `noborder`, `noshadow`, `norounding`, `noblur`, `nodim`, `noanim`, `nomaxsize` for the same matcher, plus `keyword layerrule noanim,^(rp-overlay.*)$` for the helper's surfaces. Batch with `[[BATCH]]` where supported. The keyword is `windowrule` from Hyprland 0.45 on and `windowrulev2` below it (`j/version` → `tag`; an unreadable version is assumed current). Everything is set over IPC — the app never writes to the user's Hyprland config. Dynamic rules are dropped by `hyprctl reload`, so the `configreloaded` event re-registers them.

#### 1.2.2 Lua-config sessions (`display/hypr-lua.ts`)

From 0.5x a Hyprland whose config is Lua (`hyprland.lua`) refuses the legacy command set: `keyword …` answers `keyword can't work with non-legacy parsers. Use eval.` and a legacy `dispatch setfloating address:0x…` comes back as a Lua syntax error (`return hl.dispatch(setfloating address:0x…)`). Both answers mean the same thing, so `isLuaParserResponse` treats either as the signal to speak Lua from then on — the dialect is never guessed from the version or from files on disk. Everything then goes through `eval <lua>`:

| purpose | legacy | Lua |
| --- | --- | --- |
| rules | `keyword windowrule float,title:…` | `hl.window_rule({ name = "rpchat-overlays", match = { title = "^(rp-overlay:.*)$" }, float = true, … })`, `hl.layer_rule({ match = { namespace = … }, no_anim = true })` |
| float / pin | `dispatch setfloating`, `dispatch pin` (set) | `hl.dsp.window.float/pin` are **toggles**: guard with `if not w.floating`, `if w.pinned ~= <wanted>` |
| geometry | `resizewindowpixel exact`, `movewindowpixel exact`, `movewindow mon:` | `hl.dsp.window.resize({ x, y, window })` then `move({ x, y, monitor, window })` — absolute layout coordinates |
| chrome | `setprop noborder/norounding/nodim 1` | rule fields `border_size = 0`, `rounding = 0`, `decorate = false`, `no_anim`, `no_blur`, `no_dim`, `no_shadow`, `no_max_size`, `no_initial_focus`, `suppress_event = "maximize"` |
| opacity | `setprop alpha <v>` + `alphaoverride 1`, and the same pair for `alphainactive` | `set_prop({ window = w, prop = "opacity", value = <v> })` + `opacity_override`, and the same for `opacity_inactive` |
| click-through | `setprop nofocus 1` | `set_prop({ window = w, prop = "no_focus", value = 1 })` — `value` takes a number or string, **never** a Lua boolean |

One `eval` carries the whole placement (window lookup by `x.address`, then the dispatches), so a placement is one round trip and Lua reports each failed line in the answer. Rule handles are kept in the Lua global `__rp_overlay_rules`: re-registering disables the previous ones (no duplicates after a reload) and `dispose()` disables them, so an IPC-only session leaves nothing behind. Z-order among overlays follows `pin` (a pinned window draws above unpinned floating ones); `bring_to_top` is sent for `top`/`overlay` as a best effort and `bottom`/`background` stay emulated, as `info()` already reports.

The window commands of `sdk.desktop` (`capabilities/desktop.ts`) speak the same two dialects and learn theirs the same way: the first legacy `dispatch …` answered with a Lua syntax error switches that handler to `eval` for good, and the operation is re-sent whole — the answer comes from the parser, so nothing had been applied.

| purpose | legacy | Lua |
| --- | --- | --- |
| `focusWindow` | `dispatch focuswindow address:0x…` | `hl.dsp.focus({ window = w })` — focus is a top-level dispatcher |
| `closeWindow` | `dispatch closewindow address:0x…` | `hl.dsp.window.close({ window = w })` |
| `moveWindow` | `movetoworkspacesilent`, `movewindow mon:`, `resizewindowpixel exact`, `movewindowpixel exact` | one `eval`: `window.move({ workspace, follow = false })` (`follow = false` *is* the silent move), `move({ monitor })`, `resize({ x = w, y = h })`, `move({ x, y })` |
| `workspace` | `dispatch workspace <target>` | `hl.dsp.focus({ workspace = "<target>" })` — the `hl.dsp.workspace` namespace moves and renames workspaces, it does not switch to one |

Each of those snippets resolves the address into `w` first and returns when it is gone, exactly as the placement does — a dispatcher whose `window` does not resolve falls back to the **active** window, so a stale address would close or move whatever the user is looking at.

monitors: `j/monitors` → `MonitorInfo` (name, id, `x`,`y`,`width/scale`,`height/scale` minus `reserved`, `focused` → `hasCursor`, primary = index 0 / `focused` if none is marked), `j/cursorpos` for the cursor.

`info()`: `{ name: 'hyprland', platform: 'linux', windowSystem: 'wayland', supports: { layers: ['background','bottom','top','overlay'], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true } }`.

Electron under Wayland: in `main/index.ts` before `app.ready`: `app.commandLine.appendSwitch('ozone-platform-hint', 'auto')`, `app.commandLine.appendSwitch('enable-features', 'WaylandWindowDecorations')`, and when `HYPRLAND_INSTANCE_SIGNATURE` or `WAYLAND_DISPLAY` is set, prefer `ozone-platform=wayland`; keep the main window with `frame: true`. `windowSystem` detection: `WAYLAND_DISPLAY` and `XDG_SESSION_TYPE`.

Because no Hyprland session exists in CI, the backend must be built so that all command construction is pure and unit-tested (`buildCommands(opts, address) → string[]`), with the IPC transport injected (fake transport in tests that records commands and answers `j/clients`, `j/monitors`, `j/cursorpos` from fixtures). Include a fixture from real `hyprctl -j monitors`/`clients` output shapes.

#### 1.2.3 Floating the windows `sdk.ui` opens (`display/hypr-float.ts`)

A question (`sdk.ui.confirm`/`choose`/`ask`, and a permission request) is asked in a window of its own — a dialog, sized by its content and gone as soon as it is answered. Hyprland would tile it, reflowing everything the user has open around a box that lives for a few seconds, so each prompt window gets a float rule of its own: unlike an overlay it wears the character's name in its title bar, so it cannot share the `rp-overlay:` matcher. `HyprFloater.floatWindow(title)` is called with the title the window is about to open with and the window is only shown once it resolves, so the rule is in place before the surface maps and the dialog is never tiled, not even for a frame.

| purpose | legacy | Lua |
| --- | --- | --- |
| float one prompt window | `keyword windowrule float,title:^(<title>)$` | `hl.window_rule({ name = "rpchat-prompt-<n>", match = { title = "^(<title>)$" }, float = true })`, its handle appended to `__rp_float_rules` |

The title is a regex to Hyprland: escape its specials, and match a comma (which separates the fields of a rule and cannot be escaped) with `.`. One rule per distinct title, registered at most once — `configreloaded` drops the dynamic rules, so it also clears that memory. The dialect is learned exactly as in §1.2.2 (a `keyword` refusal switches this session to `eval` for good) and `dispose()` disables the Lua handles. Nothing here may hold a question up: a transport that fails or never answers is a debug line and the window is shown regardless after `DEFAULT_RULE_TIMEOUT_MS`. Built only under `HYPRLAND_INSTANCE_SIGNATURE`, and independent of which of the two tiers above drives the overlays — a prompt window is an ordinary Electron window either way.

### 1.3 `GpuiMediaBackend` (`rp-media-gpui`, Wayland layer-shell & X11 popup)

Full crate and wire-protocol specification: `docs/spec/media-gpui.md`.

`GpuiMediaBackend` is a composite `DisplayBackend` that routes `OverlaySpec`s by `kind`:

- **`image`, `video`, `fullscreen`** (`sdk.media.showImage`, `sdk.media.playVideo`,
  `sdk.media.overlay`) go to the Rust + GPUI helper `rp-media-gpui` (`native/media-gpui/`), which
  opens Wayland `wlr-layer-shell` (`zwlr_layer_surface_v1`) surfaces via GPUI's
  `WindowKind::LayerShell` or X11 frameless transparent `override_redirect` popups via
  `WindowKind::PopUp` (with `x11rb` XShape empty input rectangles for `clickThrough`).
- **`avatar`, `widget`, `draw`** (`sdk.avatar`, `sdk.widgets`, `sdk.screen.draw`) require HTML/CSS,
  sandboxed `allow-scripts` iframes, or full-viewport SVG and delegate straight to the wrapped HTML
  `DisplayBackend` (`rp-overlay-wlr` on Wayland/Hyprland, `ElectronBackend` elsewhere).

Binary lookup checks `process.env.RP_MEDIA_HELPER`, then bundled `resources/bin/rp-media-gpui`
(`process.resourcesPath` when packaged, `apps/desktop/resources/bin/rp-media-gpui` in dev), then
`rp-media-gpui` on `PATH`. At startup `hello` opens and tears down a 16×16 GPU + layer-shell/popup
probe window before replying `ready`; if the binary is missing or the probe fails (broken Vulkan/GL
driver, missing `zwlr_layer_shell_v1`), `selectBackend` keeps the unwrapped HTML backend, and if an
individual `show` fails or the helper exits unexpectedly, media overlays fall back to the HTML
backend as well.

Because `rp-media-gpui` reads `OverlaySpec.file` directly from disk, decodes still/animated images
with `image` and plays video/audio pipelines with GStreamer (`playbin` + BGRA `appsink` +
`autoaudiosink` with `fakesink` fallback), natural dimensions are known on decode/preroll *before*
the surface maps (no initial placeholder size and no DOM `ResizeObserver` `content-size` round trip),
uploaded video `RenderImage`s are evicted on every frame replacement via `cx.drop_image(...)`,
`fullscreen` overlays tile one `Arc<RenderImage>` across each monitor in a single GPU pass using the
same `tileLayout` geometry, and `GpuiMediaBackend.nativeMediaDecode` is `true` — instructing
`MediaManager` to bypass `VideoCompat` MP4 pre-transcoding (`docs/spec/desktop.md`).

## 2. Command templates (`wallpaper`, `browser`, `input`)

`apps/desktop/src/main/commands.ts`:

```ts
export function tokenize(commandLine: string): string[];                  // POSIX-ish: whitespace split, '…' and "…" quoting, backslash escapes; pure, tested
export function substitute(tokens: string[], vars: Record<string, string>): string[];   // replaces {name} inside tokens; unknown placeholders → ''; never re-tokenises
export function shellQuote(value: string, platform: NodeJS.Platform): string;
export function runTemplate(tpl: CommandTemplate, vars: Record<string,string>, opts?: { timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  // shell:false → spawn(argv[0], argv.slice(1)); shell:true → spawn(sh -c line | cmd.exe /d /s /c line) with values shell-quoted before substitution
export function defaultTemplates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): CommandTemplates;
```

Platform defaults (used when a template's `command` is empty):

| template | linux (Hyprland detected) | linux (other) | win32 | darwin |
|---|---|---|---|---|
| wallpaper | `swww img {file}` if `swww` on PATH, else `hyprctl hyprpaper wallpaper "{monitor},{file}"` if `hyprpaper` on PATH, else empty | `gsettings set org.gnome.desktop.background picture-uri "file://{file}"` if `gsettings` on PATH, else `feh --bg-fill {file}` if `feh`, else empty | PowerShell one-liner via `shell:true` setting `SystemParametersInfo` (write the standard `Add-Type` snippet) | `osascript -e 'tell application "System Events" to set picture of every desktop to "{file}"'` |
| browser | `xdg-open {url}` | `xdg-open {url}` | `cmd /c start "" {url}` (shell) | `open {url}` |

"Not configured" (empty after defaults) → handler throws `RpError('CAPABILITY_FAILED', 'No <label> command is configured for sdk.<module>.<method>; set one in Settings → Commands → <label> (platform default: …)')` — built by `notConfigured(name)` from `COMMAND_TEMPLATE_INFO` in `@rp/shared`, which the Settings page uses for the same "used by" text. A configured command whose executable is missing (spawn `ENOENT`) fails with `The <name> command needs "<file>", which is not installed or not on PATH; install it or set another command in Settings → Commands → <label>`; a non-zero exit with `<label> command ("<command>") exited with <code>: <stderr>; check it in Settings → Commands → <label>` (`commandFailed`). Never return an empty/`null` result where the docs of the method do not say so.

Handlers (`apps/desktop/src/main/capabilities/{wallpaper,browser,input}.ts`):
- `wallpaper.set(asset, { monitor? })`: arg 0 is a pack-root-relative asset path already validated by core; resolve to an absolute file via `resolveAssetPath(packRoot, path)`; `{file}` = absolute path, `{monitor}` = resolved monitor name or ''. Remember `current` in memory. `restore()` runs the template with `settings.wallpaperRestoreFile` (must exist) → true; empty → false.
- `browser.open(url, { newWindow? })`: validate `^https?://` via `new URL`; `{url}` substitution; when `newWindow` and the template contains `{newWindow}` substitute `--new-window` else ''. Never fall back to `shell.openExternal` silently — if no template, use `shell.openExternal` only when the platform default is empty (it never is).
- `input.lock(durationMs, { reason, devices })`: clamp to `[1000, settings.maxInputLockMs]` and forward to the `rpchatd` daemon, which clamps again against the root-owned policy and unlocks by itself; `unlock()` and `status()` likewise; `limits()` answers `{ minLockMs, maxLockMs }` from settings alone (`null` when unlimited), without the daemon. No command templates are involved (superseded by `docs/spec/system.md`): without a connected daemon every `sdk.input` method throws `CAPABILITY_FAILED`. Core audits the capability call; the handler adds a `logger.info`.

All three templates are editable in **Settings → Commands** (renderer): command, `shell` toggle, timeout, a "Test" button that runs the template with sample values (`{file}` = the app's bundled sample image, `{url}` = `https://example.com`, `{seconds}` = 3), showing exit code/stdout/stderr. Add to `IpcApi.settings`: `testCommand(name: keyof CommandTemplates, tpl: CommandTemplate): Promise<{ code: number; stdout: string; stderr: string }>`.

## 3. Sandbox ↔ core notes

- Core normalises the asset argument (arg 0) for `media.showImage/playVideo/playAudio` **and** `wallpaper.set` to a validated pack-root-relative path before dispatching to host handlers.
- `media.update(handle, changes)` reaches the host handler with `(id: string, changes: OverlayUpdate)` (core unwraps a `MediaHandle` object to its `id`, as it does for `close`).
- `display.monitors()` / `display.backend()` are host handlers backed by the active `DisplayBackend`.

## 4. Media window additions

- Renderer applies `options.opacity` as CSS opacity on the item and stops treating clicks as "close" when `options.clickThrough` is true, or when an image has a `durationMs` — it closes itself, and a click on it is more likely the user carrying on with their work (`closesOnClick`). An explicit `ShowImageOptions.closeOnClick` overrides both defaults: `false` keeps an image up after a click (a target the character reacts to), `true` lets a timed image go on a hit (whack-a-mole).
- Clicks and closes are reported with their cause: every click on an image/video item (not click-through, not audio) is a `MediaWindowEvent` `{ type: 'clicked'; id }` whether or not it also closes the item, and `{ type: 'closed'; id; reason }` carries a `MediaCloseReason` — `click` (the user dismissed it: click, Escape, the audio stop button), `timeout` (`durationMs`), `ended` (playback finished and `closeOnEnd`), `api` (a `close`/`close-all` command), `error`. Backends forward both as `OverlayHandle` events (`clicked`, and `closed` with detail `{ reason }`; a backend's own close is `api`), and the media capability turns them into the host events `media-clicked` / `media-closed` (`docs/spec/living.md` §3.3).
- After rendering an item the media window reports its content size: `MediaWindowEvent` gains `{ type: 'content-size'; id; width; height }` (added to `@rp/shared/media.ts`); main uses it to size the window when no explicit `width`/`height` was given, then re-applies placement.
- `update` command: `{ type: 'update'; id; options: OverlayUpdate }` — the renderer applies only `opacity`/`width`/`height`/`clickThrough` visually; everything else is handled by the backend.
- Full-screen overlays (`sdk.media.overlay`, §1 `kind: 'fullscreen'`): the media capability resolves the target screens itself (`overlayScreens`: every monitor for `monitor: 'all'`, the default, else the selected one; the screen under the cursor, else the primary, leads so it is the one that plays a video's sound) and opens one overlay per screen with `layer: 'overlay'`, `clickThrough: true`, `anchor: 'top-left'`, `x`/`y` 0 and the monitor's `width`/`height` — so backends need no new placement path, and the window is never waiting on a content size. The first screen's overlay carries the item's id, the others `<id>#<n>`; all of them are one `MediaItem`, so `close()` takes the overlay off every screen and reports `media-closed` once, and one screen's overlay closing takes the rest with it. Page side: `MediaCommand` gains `{ type: 'show-fullscreen'; id; url; options: FullscreenOverlayOptions }`, which `FullscreenView` renders full-bleed — the media is fitted into the screen keeping its aspect ratio and copies repeat outwards from the centred one (`tileLayout`/`tilePositions`, `media/tile.ts`; CSS `background-repeat` for images, one `<video>` painted into every tile of a canvas for video, so the copies cannot drift apart). `update` on such an item is narrowed to `opacity` (`fullscreenUpdate`): it stays on its screens, at their size, click-through.

## 5. Widgets and pack images (`{{asset:…}}` placeholders)

A widget's HTML runs in a `sandbox="allow-scripts"` srcdoc iframe with a null origin and no network, so it cannot name a pack file itself. Instead the HTML may contain **asset placeholders**, `{{asset:<pack-relative path>}}` (whitespace around the path tolerated), wherever a URL goes — `<img src="{{asset:media/images/a.png}}">`, `url({{asset:…}})` in CSS. The widgets capability (`apps/desktop/src/main/capabilities/widgets.ts`) substitutes them on `show` and on `update` with `html` (`renderHtml`, built on the pure `substituteAssetPlaceholders(html, resolve)`):

- every path goes through core's `resolvePackAsset` (pack-root-relative first, then `<mediaRoot>/<path>`; no `..`, no absolute paths, no symlink escape) — a path that is not an asset of the character's pack fails the whole call with `INVALID_ARGUMENT` naming the placeholder (`Widget placeholder {{asset:media/x.png}} is not a pack asset: …`), and nothing is shown or changed;
- the URL is `assetUrl(packId, path)` (`rp-asset://<packId>/<path>`) for Electron windows; a backend that renders `media.html` in its own web view rewrites it through `DisplayBackend.pageAssetUrl(url)` — the `hyprland` helper backend maps it to the loopback server's `/t/<token>/asset/<packId>/<path>` route (`LoopbackServer.rewriteAssetUrl`), exactly as it does for image overlays;
- the substituted HTML is what reaches the page (`WidgetSpec.html`); `{{…}}` that is not an asset placeholder is left alone, so widget scripts can use their own braces.

The headful smoke (`scripts/headful-smoke.sh`, `verify widget`) shows a widget whose `<img>` is the teal card through a placeholder and checks the captured pixels of the widget window, proving the sandboxed iframe loads `rp-asset://` images in the Electron media window (the custom scheme is registered `standard` + `secure`, and the media window's CSP allows `img-src rp-asset:`). Should a platform refuse the scheme from a null-origin frame, `pageAssetUrl` is the switch: return the loopback URL there and nothing else changes.

## 6. Overlay widgets (`window: false`) and forms (`widgets.ask`)

By default a widget is a window of its own (on Hyprland: class `rp-widget`, floated and pinned by window rules; see `overlay-helper.md`). `sdk.widgets.show({ window: false })` asks for the older kind of surface instead: the same frameless, transparent overlay that media uses (a layer-shell surface on the helper backend, a frameless transparent window on Electron), so screen effects — a colour wash, a spiral, a subliminal flash — are borderless, on top and optionally click-through.

- `WidgetSpec.window === false` is the switch. The helper backend's `isWindowedWidget(spec)` (`kind === 'widget' && widget.window !== false`) decides between `show` with `window: true` (+ Hyprland rules and placement) and a plain layer surface placed by `helperPlacement` like any overlay; `update({ width, height })` on an overlay widget goes through the helper's `update` op, not Hyprland.
- `showCommand` adds `bare: true` to the `widget-show` command; the page (`WidgetEntry.bare`, `WidgetView`) then renders the iframe edge to edge (`.widget-page.bare`, `position: fixed; inset: 0`) with no title bar, no close button and a transparent backing (`color-scheme: normal` on the iframe, so Chromium does not paint an opaque canvas behind a transparent page). Escape does not dismiss it: only the character (`close`/`closeAll`) or the app closes it. `opacity` and `clickThrough` apply as for the card widget.
- `fullscreen: true`, or `width`/`height` `"fill"`, covers the selected monitor: the capability overrides the resolved placement with the monitor's size, `anchor: 'top-left'`, `marginPx: 0` and no `x`/`y`, as `sdk.media.overlay` does. It is refused for a window widget (`INVALID_ARGUMENT`).
- `WidgetRecord.overlay` keeps `window: false` / `fullscreen: true`, so a restart restores the same surface. Showing an existing id with a different `window`/`fullscreen` closes the old surface and opens a new one; with the same kind it updates in place as before.

`sdk.widgets.ask(spec)` is a blocking form: it shows a widget (any `show` spec; a window by default) and resolves with the first message whose `kind` is `"submit"` (the whole message object), then closes the widget. It resolves `null` on timeout (`timeoutMs`, default 5 min, clamped to 1 s – 9 min, under the sandbox's 10-minute host-call cut-off) or when the widget closes first (`close`, `closeAll`, a replacing `ask` with the same id, the app). Submit messages of a form never become `widget-message` events (a late second submit is dropped); any other message still does. It does not depend on event routing or a chat session, so it works from `onInstall`. The run's own `timeoutMs`/`cpuMs` budgets do not tick while it waits (`RunClock` pauses during a pending host call, docs/spec/sandbox.md).

## 7. Multi-page widgets (`widgets.navigate`)

`sdk.widgets.navigate(id, { html, transition?, title? })` (widgets 1.4) puts a new page in an open widget. The surface stays: same window or overlay, place, size, id, `WidgetRecord` (its `html` and `title` follow the new page, so a restart shows the page the widget was on) and event subscriptions. `parseNavigateArgs` checks the argument (`html` required and at most 256 KiB, `transition` `"fade"` (default) / `"slide"` / `"none"`, `title` optional); placeholders resolve as for `show`.

- The capability sends `widget-update` with `html`, `transition` and an optional `title`. In `applyWidgetCommand` a `widget-update` that carries a `transition` always bumps the revision, even with the same HTML; a plain `update` with new HTML still swaps at once.
- `WidgetView` keeps a short list of frames (`nextWidgetFrames` / `settleWidgetFrames` in `media/widget.ts`). A new revision with a transition keeps the old iframe as the leaving frame and lays the new one over it (both absolutely positioned in `.widget-stage`); the CSS classes `widget-fade-enter/leave` (220 ms) and `widget-slide-enter/leave` (280 ms, the new page in from the right, the old out to the left) animate them, and a timer drops the leaving frame afterwards. A navigation in the middle of another drops the oldest frame at once. `prefers-reduced-motion` shortens the animations to 1 ms.
- Only the newest frame holds the frame ref, so page-to-pack messages (`widget-message`) come from the page being navigated to, and `update({ postMessage })` goes to it. The leaving frame gets no pointer events.
- State inside the old page, its scroll position included, does not carry over: it is a different document. A pack that wants it carries it in the next page's HTML.

