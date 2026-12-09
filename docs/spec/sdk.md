# @rp/sdk — Capability registry, standard modules, typings/docs generation

Depends on: `@rp/shared` only. Pure TypeScript, no Node APIs beyond what tests need.

## Exports (`src/index.ts`)

```ts
export class CapabilityRegistry {
  register(spec: CapabilityModuleSpec): void;            // throws RpError('INVALID_ARGUMENT') on duplicate id / invalid spec
  get(id: string): CapabilityModuleSpec | undefined;
  list(): CapabilityModuleSpec[];                        // stable order: registration order
  has(id: string): boolean;
  /** Effective permission for a method (method override or module default). */
  permissionFor(module: string, method: string): PermissionLevel;   // throws CAPABILITY_UNKNOWN
  methodSpec(module: string, method: string): CapabilityMethodSpec;   // throws CAPABILITY_UNKNOWN
}
export function createStandardRegistry(): CapabilityRegistry;          // all v1 modules registered
export function validateModuleSpec(spec: CapabilityModuleSpec): string[]; // list of problems, [] = valid
// `methods` narrows a module to the given function names — permissions are per function, so this is
// how a switched-off call stops existing. Absent from the map = all of the module's methods; `[]` = the
// module is left out entirely.
type Selection = { modules?: string[]; methods?: Readonly<Record<string, readonly string[]>> };
export function generateSdkTypings(registry, options?: Selection): string;
export function generateSdkDocs(registry, options?: Selection & { deniedModules?: string[] }): string;
// Prompt reference generated from the type definitions: rules, then per module one entry per method —
// `- name(sig): ret — TSDoc summary`, every `@param`, `@returns`, the first `@example` — helper types on one
// line, one module example; shared preamble types only when referenced; unavailable modules and functions
// are not mentioned.
export function generateSdkIndex(registry, options?: Selection & { helperTypes?: boolean }): string;
export function describeSurface(registry, options?: Selection): SdkSurface;
export const SDK_PREAMBLE_TYPINGS: string;  // shared helper types (AssetRef, MediaHandle, ...)
export * as modules from './modules/index.js';   // chatModule, logModule, stateModule, packModule, timersModule, mediaModule, uiModule, systemModule
```

`options.modules` / `options.methods` filter to what is available — every SDK function the user has not switched off under Settings → Permissions, narrowed for the prompt by the character's `promptFunctions` (core builds both from `PermissionService`; see docs/spec/core.md). `generateSdkIndex` simply leaves a filtered-out function out of the index. The typings and the docs are one authored block per module and cannot drop a single method from their text, so they add a `Not available: <module>.<name>` line naming it instead — as does `sdk.help.module(id)`, in its `unavailable` field.

Permission levels (`CapabilityModuleSpec.permission`, per-method override in `methods[name].permission`) say how much ceremony a call needs, not whether it is allowed — that is the user's per-function policy (docs/spec/core.md), which every module answers to (`sdk.lib`, the character's own library and not a module, is outside it). `trusted` — effects stay inside the app's own data, never confirmed; `pack` — reaches outside the app, used without asking; `prompt` — as `pack`, plus a confirmation dialog on every call (remembered per session on `allow-session`; a handler may `preauthorize`). No built-in module uses `prompt`.

## Generated typings format

```ts
// ---- rpchat character SDK (generated) ----
<SDK_PREAMBLE_TYPINGS>
/** The SDK available to character code as the global `sdk`. */
declare const sdk: Sdk;
interface Sdk {
  /** <summary> (permission: pack) */
  media: MediaApi;
  ...
  /** Your function library: the same object as the global `lib`. */
  lib: LibApi;              // always, whatever modules are selected: not a module
}
declare const console: { log(...a: unknown[]): void; ... };   // captured into the action result
interface LibApi { [name: string]: (...args: any[]) => any }
declare const lib: LibApi;  // the character's function library (LIB_TYPINGS); defined at run time by CodeRunRequest.prelude, and the same object as sdk.lib
<each module's typings verbatim, separated by a `// ---- module: <id> vX.Y.Z ----` banner>
```

`validateModuleSpec` must check: id pattern, semver, `typings` contains `interface <apiTypeName>`, every key of `methods` appears as a member `name(` in the interface source, and every method-looking member in the interface (`^\s+(\w+)\s*[(<]` at the top nesting level of the interface body) is present in `methods`. Keep the check regex-based; do not pull in the TypeScript compiler at runtime. (A vitest test may use `typescript` transpile to assert the generated d.ts compiles with no diagnostics — do that.)

## Preamble helper types

```ts
/** Reference to a file inside the current pack, obtained from `sdk.pack.asset()`. */
interface AssetRef { readonly path: string; readonly kind: 'image'|'video'|'audio'|'text'|'other'; readonly mime: string; readonly bytes: number; readonly width?: number; readonly height?: number; readonly durationMs?: number }
type MediaPosition = 'center'|'top-left'|'top-right'|'bottom-left'|'bottom-right';
interface ShowImageOptions {...}  interface PlayVideoOptions {...}  interface PlayAudioOptions {...}  interface MediaOverlayOptions {...}   // mirror @rp/shared/media exactly
interface MediaHandle { readonly id: string; readonly kind: 'image'|'video'|'audio'; readonly asset: string }
interface HistoryMessage { role: 'user'|'assistant'; text: string; at: string }
interface TimerInfo { id: string; fireAt: string; payload: unknown; label?: string }
type Json = null|boolean|number|string|Json[]|{[k:string]:Json};
```

## Standard modules — exact method signatures (put these in `typings` with full TSDoc)

chat (trusted)
- `say(text: string, opts?: { buttons?: Array<{ id; label }>; threadId?: string | null }): Promise<{ messageId: string; threadId: string | null }>` — append an assistant message now, optionally with up to 8 buttons (a tap raises `message-button`, `kind: 'chat' | 'companion'`).
- `threads: { create, list, current, rename, archive, delete, summary }` — the character's side threads (child sessions; see living.md "Character threads"). Nested like `state.session`: dotted method names `threads.create` etc.
- `emote(text: string): Promise<void>` — append an italic action line ("*smiles*").
- `history(limit?: number): Promise<HistoryMessage[]>` — most recent messages, newest last, default 20, max 100.
- `setStatus(text: string | null): Promise<void>` — one-line status shown under the character name (e.g. "thinking about dinner").

log (trusted)
- `debug/info/warn/error(...args: unknown[]): void` — captured into the action result. `console.*` inside the sandbox maps here.

state (trusted)
- `get(key: string): Promise<Json | undefined>`, `set(key: string, value: Json): Promise<void>`, `delete(key: string): Promise<void>`, `keys(): Promise<string[]>`, `all(): Promise<Record<string, Json>>` — persistent per character (across sessions).
- `session: { get, set, delete, keys, all }` — same but per session. NOTE: nested object; the surface describes nested members with dotted method names `session.get` etc. The sandbox proxy must support one level of nesting: `SdkSurface.modules[].methods` may contain `"session.get"`.

pack (trusted)
- `asset(path: string): Promise<AssetRef>` — validate & describe a file; throws NOT_FOUND / PATH_ESCAPE.
- `listAssets(prefix?: string, kind?: AssetRef['kind']): Promise<AssetRef[]>` — like `findAssets`/`tags`, skips entries with a `role`: `'avatar'` (the character's avatar and expression frames) and `'voice'` (its `.qvoice` speaker profile); `asset(path)` still resolves them.
- `findAssets(query): Promise<AssetRef[]>` — ranked by the number of matching tags (desc) only; assets with the same score are shuffled on every call (Fisher-Yates before a stable sort), as is the `fallback` list, so a character taking `[0]` or a small `limit` does not keep landing on the same file. `findAssets(assets, query, rng?)` in `@rp/core` takes the rng for tests.
- `readText(path: string, maxBytes?: number): Promise<string>` — text assets only, default max 64 KiB.
- `info(): Promise<{ id: string; name: string; version: string; description?: string; characterId: string; characterName: string }>`

timers (trusted)
- `schedule(delayMs: number, payload: Json, opts?: { label?: string }): Promise<TimerInfo>` — min 1000 ms, max 7 days; fires an `onTimer` behaviour or wakes the LLM with the payload.
- `cancel(id: string): Promise<boolean>`
- `list(): Promise<TimerInfo[]>`

`lib` is not a module. `sdk.lib` is the `lib` global — the character's function library, the exports of its pack's `characters/<id>/lib/` folder (format: docs/spec/pack.md "Function library"; core: `LibraryService`, docs/spec/core.md). The sandbox bootstrap builds the library object from the prelude (`__rp_lib`, docs/spec/sandbox.md) and exposes it as `sdk.lib`, so `sdk.lib.cheer(1)` and `lib.cheer(1)` are the same call. Nothing on it crosses to the host — the functions run inside the isolate, though the sandbox reports each settled `lib.<name>(...)` afterwards for the action log (docs/spec/sandbox.md §3). Its members are only known per character, so `LibApi` is an open record (`LIB_TYPINGS`) and the prompt's `<library>` names them. The library is fixed: there is no `register`, `unregister`, `define` or `list`, and no `lib` entry in the registry (the engine refuses a plugin module with that id).

media (pack)
- `showImage(asset: AssetRef | string, options?: ShowImageOptions): Promise<MediaHandle>` — `ShowImageOptions` adds `closeOnClick?: boolean` (default true; false keeps the image up after a click; a timed image only closes on click when it is set to true). Clicks raise the `media-clicked` host event and every close `media-closed` `{ mediaId, asset, packId, kind, reason }` (`docs/spec/living.md` §3.3), so a character can build clickable things with `sdk.events.on`.
- `playVideo(asset: AssetRef | string, options?: PlayVideoOptions): Promise<MediaHandle>`
- `playAudio(asset: AssetRef | string, options?: PlayAudioOptions): Promise<MediaHandle>` — both take `durationMs?`: the main-process `MediaManager` closes the item after that long (reason `timeout`) even mid-playback; the page is not told. It does not change `loop` (default false), so `loop: true` with a `durationMs` fills exactly that time. Like any timed item, a restart brings it back with only the time it had left. With `device: "phone"` (or a device id or name) `playAudio` goes to `companion/phone-audio.ts` instead: the file is offered to that phone (`CompanionGateway.offerBlob`), the phone plays it with the `audio` ability under its own rules, and the item (handle `device`, events with `device`) is closed by the phone's `audio-ended`. `fadeOutMs` fades over the last part of the sound (on the phone, of `durationMs` when set). Phone items skip the desktop's caps and are not restored after a restart.
- `overlay(asset: AssetRef | string, options?: MediaOverlayOptions): Promise<MediaHandle>` — one image or video washed over whole screens. `MediaOverlayOptions { monitor?: MonitorSelector | 'all'; opacity?; durationMs?; volume?; loop?; muted? }` (mirrors `@rp/shared/media`): `monitor` defaults to `'all'` (one backend overlay per monitor, a single `MediaItem` and handle behind them), `opacity` to 0.25 — the docs tell the character to stay under 0.5 — and a video's `volume` to 0.5, played on one screen only (the others are muted copies). Placement, size, layer and click-through are not options: it always covers the screen on the `overlay` layer, click-through. The page keeps the aspect ratio: the media is fitted into the screen and copies repeat out from the centred one (`tileLayout`, `media/tile.ts`). `durationMs` closes it (and makes a video loop by default); `update()` on it only takes `opacity`.
- `close(handle: MediaHandle | string): Promise<void>` — also takes a still-queued item out of its queue.
- `closeAll(): Promise<void>`
- `list(): Promise<MediaHandle[]>` — open items first, then the queued ones.
- `playPlaylist(assets: Array<AssetRef | string>, options?: { crossfadeMs?; loop?; volume? }): Promise<{ id; count; mediaId? }>` — up to 200 audio assets (the dispatcher normalises each like a `playAudio` asset, `ASSET_LIST_ARG_METHODS`), played in order by `Playlist` (`capabilities/playlist.ts`) as ordinary audio items, so caps, queues, `close` and `closeAll` apply to each track. One playlist per character: a new one stops the old. A track that ends or fails moves on (a whole lap of failures ends the list with `error`); any other close of the current track stops it. `crossfadeMs` (0..12000) starts the next track that long before the current one ends, using the track's length from its headers (`capabilities/audio-duration.ts`); the audio page fades the new one in and the old one out (`AudioPageOptions.fadeInMs/fadeOutMs`, `fadedVolume`). A track shorter than twice the fade, or of unknown length, hands over at its end. Events: `media-track` `{ playlistId, index, asset, mediaId, count }` per track, `media-playlist-ended` `{ playlistId, reason: 'ended' | 'stopped' | 'error' }`. Playlist tracks do not loop, so they are not restored after a restart. With `device: "phone"` the phone plays the whole list itself (`audio.playlist`): one media item, `media-track` with that `mediaId` and `device` per track, `media-playlist-ended` with `device`.
- `stopPlaylist(playlist?: { id } | string): Promise<boolean>` — stops the character's playlist (only that one when an id is given) and its live tracks.
- `analyze(asset: AssetRef | string): Promise<{ asset; kind: 'audio' | 'video'; durationMs: number | null; bpm: number | null; width?: number; height?: number }>` — length (and video dimensions) from the file headers (`@rp/pack`'s `media-meta.ts`: WAV, FLAC, Ogg Vorbis/Opus/FLAC, MP3 Xing/VBRI or CBR estimate, ADTS AAC, MP4/M4A/MOV `mvhd`/`tkhd`, WebM/MKV EBML `Info`/`Tracks`), else `ffprobe` when on PATH; `bpm` only from the pack's `media.json`. No beat detection: it would need decoding and an onset/tempo estimator, and is neither cheap nor reliable enough to promise.
- `control(request: { action: 'play' | 'pause' | 'toggle' | 'next' | 'previous' | 'volume'; value? }): Promise<NowPlaying | null>` — runs the `mediaControl` command template (`{action}` is the playerctl verb, `toggle` → `play-pause`; `{value}` the volume 0..1 for `volume`, else empty and dropped; default `playerctl {action} {value}`), waits 300 ms and reads back the `nowPlaying` template. playerctl's "No players found" is `NOT_FOUND`; an unset template is `CAPABILITY_FAILED` naming Settings → Commands → Media control.
- `openUri(uri: string): Promise<void>` (dangerous) — `shell.openExternal` for a `spotify:` URI (`spotify:[A-Za-z0-9:._-]+`) or an https link (no credentials or port) to `MEDIA_URI_HOSTS` (`capabilities/media-control.ts`: Spotify, Apple Music, YouTube Music, SoundCloud, Tidal, Deezer, Amazon Music, Bandcamp). Anything else is `INVALID_ARGUMENT`; it is not a general opener.
- `MediaHandle { id; kind; asset; state: 'open' | 'queued' }`. `settings.media` caps how many items of each kind may run at once (`maxConcurrent`, `0` = no cap) and how many may wait (`maxQueued`, `0` = refuse rather than queue); the policy pins each number on its own. Over the cap a call **does not block and does not throw**: it returns a `queued` handle and the item opens by itself when one of its kind goes away, raising `media-started`. Only a full queue refuses, with `CAPABILITY_FAILED`. See `docs/spec/desktop.md` "Media limits and the queue".

ui (pack)
- `notify(title: string, body?: string, opts?: { urgency?: "low" | "normal" | "critical"; actions?: Array<{ id; label }> }): Promise<{ notificationId: string; actions: boolean }>` — OS notification; `low` is silent, `critical` stays until dismissed. Up to 3 `actions` (id `[A-Za-z0-9_.:-]{1,48}`, not `default`; label ≤ 32) become buttons; a click raises `notify-action` `{ characterRef, id, label, notificationId }` for that character only. `actions: false` in the result when the desktop cannot show buttons (the notification is shown without them). A notification with actions (desktop or phone) is also kept in the conversation (the `threadId`'s, else the calling session's, else the character's latest) as a card with the same buttons: a tap on it raises the same `notify-action` (`by: 'phone'` from the phone's chat), and the first answer from anywhere marks the card answered and removes its buttons.
- `tray.setMenu(items: Array<{ id; label; enabled? }>): Promise<{ shown: boolean }>` — the character's own items in the tray menu (≤ 8, label ≤ 40), under its name before Quit; a pick raises `tray-action` `{ characterRef, id, label }`. `[]` removes them; `shown` is whether a tray icon exists.
- `confirm(question: string): Promise<boolean>` — a window of its own, in front of the user; the user answers.
- `choose(question: string, options: string[]): Promise<string | null>`

browser (pack, v2.3.0; docs/browser-extension.md) — `open`, `openTab`, `close`, `navigate`, `click`, `type`, `screenshot`, `block`, `imageEffect`, `setHomePage`, `addBookmark`, `removeBookmark`, `eval` are `dangerous: true`
- `open(url: string, options?: { newWindow?: boolean }): Promise<BrowserTab | null>` — the extension when connected (returns the tab), else the browser command template (returns null).
- `status(): Promise<{ connected: boolean; browser?: string }>`
- `tabs(): Promise<BrowserTab[]>`, `openTab(url, { active?, newWindow? }): Promise<BrowserTab>`, `activate(tabId)`, `close(tabId)`, `navigate(tabId, url)`, `back/forward/reload(tabId)` — all `BrowserTab` (`{ id, windowId, url, title, active, index }`).
- `read(tabId?, { maxChars? }): Promise<{ url; title; text }>` (default cap 20 000 chars; tabId defaults to the active tab), `query(tabId, selector, { limit? }): Promise<BrowserElement[]>` (`{ index, tag, text, href?, value? }`), `click(tabId, selector, { index? })`, `type(tabId, selector, text, { submit? })`, `scroll(tabId, { y? | selector? })`, `screenshot(tabId?): Promise<{ dataUrl; url; title }>` (PNG data URL), `find(tabId, text): Promise<{ count; first? }>`.
- `block(patterns | { deny } | { allow }, { durationMs?, redirect?, reason? }): Promise<{ id; mode; expiresAt; patterns }>` (no duration = until lifted; a bare array or `{ deny }` names the pages kept shut, `{ allow }` the only ones that may open — top-level navigations only, so an allowed page's own assets always load; 127.0.0.1/localhost/browser pages refused in a denylist and always let through by an allowlist; one allowlist at a time — a new one lifts the last and returns its id as `replacedAllowlist`), `unblock(id)`, `blocks(): Promise<BrowserBlock[]>`, `clearBlocks()`.
- `imageEffect(tabId, effect, { selector?, replaceWith?: AssetRef | string, durationMs? }): Promise<{ applied; replaced; total }>` (`effect`: `blur | grayscale | sepia | invert | hue | pixelate | none | { css }`; pack assets are served through the loopback asset route), `clearImageEffects(tabId)`.
- `setHomePage(url | null)`, `homePage()` — the extension's new-tab override. Only a character sets it: no user setting, no policy key.
- `bookmarks({ folder? })`, `searchBookmarks(query)`, `addBookmark(url, title, { folder? })`, `removeBookmark(idOrUrl)` — `BrowserBookmark` = `{ id, title, url?, parentId, path }`.
- `eval(tabId, code, { world?: "isolated" | "main", timeoutMs? }): Promise<{ value; world; fallback? }>` — the code is an async function body; result JSON, 64 KiB cap. The isolated world refuses eval under the MV3 extension CSP, so the extension falls back to the main world and reports it (`fallback`); the main world is subject to the page's CSP.
- `history({ text?, since?, until?, limit? })`, `historyVisits(url)`, `recentHistory(limit?)` — `BrowserHistoryItem` = `{ url, title, lastVisitTime, visitCount }`.
- Only http(s) URLs; `settings.web.allowlist` applies to every URL opened, navigated to, bookmarked, redirected to or set as home page. Every method but `open`, `status` and `setHomePage`/`homePage` needs a connected extension — but not an open browser: with none connected the handler launches the browser command on the app's own `http://127.0.0.1:<port>/extension/start` page — launched, not awaited, since the command may not return until the browser is closed — and waits up to 20 s for the extension (`settings.browser.autoLaunch`, default true, policy key `browser.autoLaunch`). One launch serves every call waiting on it, and a launch that brought no extension is not retried for 60 s; then, and whenever `autoLaunch` is off, the call throws `CAPABILITY_FAILED`. `block`, `eval` and the history methods throw `CAPABILITY_FAILED` with a message naming the toggle when `settings.browser.allowBlocking` / `allowEval` / `allowHistory` is off.

system (pack; was `prompt` before per-call prompts were dropped) — every method `dangerous: true`
- `openExternal(url: string): Promise<void>` (http/https only)
- `exec(command: string, args?: string[], opts?: { timeoutMs?: number; cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }>`
- `readFile(path: string, maxBytes?: number): Promise<string>`
- `writeFile(path: string, text: string): Promise<void>`
- `clipboardWrite(text: string): Promise<void>`

widgets (pack; docs/spec/living.md §1) — `show`, `ask`, `update`, `close`, `closeAll`, `list`. `show({ window: false })` makes a bare transparent overlay instead of a window (`fullscreen: true` or width/height `"fill"` covers the monitor); `ask(spec)` shows a form widget and resolves with its first `{ kind: "submit" }` message or null (docs/spec/overlay.md §6). Widget HTML may embed pack images as `{{asset:<pack-relative path>}}` placeholders (img src, CSS url); the host substitutes the loadable URL and rejects a path that is not a pack asset with INVALID_ARGUMENT (docs/spec/overlay.md §5).

## Docs for the LLM

The prompt builder injects `generateSdkIndex` (not the full typings + docs); the `help` module (`sdk.help.modules()`, `sdk.help.module(id)`, trusted) returns an available module's complete `typings` and `docs` on demand. The first code fence of `docs` doubles as the module's example in the index, so keep it short and representative.

Each module's `docs` is 5–20 lines of markdown: purpose, when to use, 1–2 short code examples, pitfalls. `generateSdkDocs` prefixes a general section: code is the body of an async function, `sdk` is global, `await` every call, return small JSON, keep actions short, do not busy-loop, prefer one action per intention, denied modules list.

## Tests (vitest)

- registry registration, duplicate rejection, permissionFor with overrides
- validateModuleSpec catches a method missing from `methods` and vice versa
- generated typings compile (use `typescript` transpileModule / createProgram in-memory with `noEmit`, asserting zero semantic diagnostics; `typescript` as devDependency)
- describeSurface lists nested `session.get` for state
- filtering by available modules omits typings and lists denied ones in docs
