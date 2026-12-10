# Browser extension: characters in your browser

With the **rpchat browser bridge** extension installed, a character that has the `browser`
capability can list your tabs, open pages, read them, click links, fill in fields, scroll,
take screenshots and react when a page finishes loading — in your real browser, with your
real logins. Since `sdk.browser` 2.1 it can also keep pages from opening for a while, restyle
or swap the pictures on a page, set your home page, use your bookmarks and history, and run a
script in a page (each of those switchable in Settings → Browser; see
[What else a character can do](#what-else-a-character-can-do-sdkbrowser-21)). A closed browser
is no obstacle: when a character reaches for the browser and nothing is connected, rpchat starts
it for them (see [Starting the browser](#starting-the-browser)). Without the extension
*installed*, `sdk.browser.open(url)` still works (it runs the browser command from Settings →
Commands) and every other `sdk.browser` method fails with `CAPABILITY_FAILED` ("The browser
extension is not connected …"), so nothing breaks when it is absent.

Supported browsers: every Chromium-based one that accepts Manifest V3 extensions and, for the
policy install, managed policies on Linux — Chromium, Google Chrome, Brave, Microsoft Edge,
Vivaldi, Opera. Firefox is not supported (different extension platform).

## How it works

```
 ┌──────────────── rpchat (Electron main) ────────────────┐         ┌──────── browser ────────┐
 │ loopback http server on 127.0.0.1:<bridgePort>          │         │ rpchat browser bridge  │
 │   GET /extension/update.xml   Omaha update manifest     │◄── poll ┤   (MV3 service worker)  │
 │   GET /extension/rpchat.crx  CRX3 signed with your key │         │                         │
 │   GET /extension/id           the extension id          │         │  ws://127.0.0.1:<port>/ │
 │   WS  /bridge  ◄── Origin: chrome-extension://<id> ─────┼─────────┤    bridge, reconnecting │
 │ BrowserBridge: hello → trust prompt → request/response  │         │  chrome.tabs / scripting│
 │ sdk.browser handler ── allowlist ── request(op, args)   │         │  (content injected per  │
 │ 'browser-navigated' host event ← tab-updated(complete)  │         │   call, never resident) │
 └──────────────────────────────────────────────────────────┘         └─────────────────────────┘
```

- The app's loopback server (`apps/desktop/src/main/loopback.ts`) binds the port from
  **Settings → Browser** (`settings.browser.bridgePort`, default **47821**). When that port is
  taken it falls back to an ephemeral one, logs a warning, and the Settings tab shows the
  mismatch — the extension cannot find the app until the port is fixed.
- The extension (`apps/browser-extension/`, package `@rp/browser-extension`) keeps one
  WebSocket to `ws://127.0.0.1:<port>/bridge`, reconnecting with exponential backoff (1 s → 30 s)
  and a 30 s `chrome.alarms` tick that wakes the service worker when Chrome has put it to
  sleep. The port comes from managed policy (`chrome.storage.managed`, delivered by the
  policy's `3rdparty` block and declared in `schema.json`), else the extension's popup
  (`chrome.storage.local`), else the default.
- Protocol: the app sends `{ id, op, args }`, the extension answers `{ id, ok: true, value }` or
  `{ id, ok: false, error: { code, message } }`, and pushes `{ event: 'tab-updated' |
  'tab-activated' | 'tab-removed' | 'page-message', data }` (`page-message` since extension 0.3.0,
  see "Messages back from the page" below). The first frame after connecting is
  `{ hello: { version, browser, extensionId } }`. Requests time out after 15 s (`page.eval` gets its own timeout plus 5 s).
- Ops: `tabs.list/open/activate/close/navigate/back/forward/reload`,
  `page.read/query/click/type/scroll/screenshot/find`, and (2.1) `page.imageEffect`,
  `page.clearImageEffects`, `page.eval`, `rules.block/unblock/list/clear`, `home.set/get`,
  `bookmarks.list/search/add/remove`, `history.search/visits/recent`, and (extension 0.4.0)
  `net.fetch` (see "Reading a site without a tab" below). Page ops inject a
  self-contained function with `chrome.scripting.executeScript` for that one call; there are no
  persistent content scripts. Internal pages (`chrome://…`, the Web Store) are listed without URL
  or title and can never be read or scripted.
- `sdk.browser` (`packages/sdk/src/modules/browser.ts`, v2) maps 1:1 onto those ops; the host
  handler (`apps/desktop/src/main/capabilities/browser.ts`) applies the web allowlist and
  routes to the bridge. `tab-updated` with `status: 'complete'` becomes the
  **`browser-navigated`** host event (`{ tabId, url, title }`, filter `{ url?, title? }`
  substrings) for `sdk.events.on`.
- Pack assets for pages (`sdk.browser` 2.4): `assetUrl(asset)` / `assetUrls(assets)` (at most 100)
  return the loopback URL of an existing pack asset (`http://127.0.0.1:<port>/t/<token>/asset/<pack>/<path>`,
  the same route `imageEffect`'s `replaceWith` uses) for `<img src>` / CSS `url()` in injected pages.
  They need no extension and no tab: the URL works in any tab while the app runs. Paths resolve like
  every other asset argument (`media/` prefix optional, must exist; `NOT_FOUND` / `PATH_ESCAPE`
  otherwise); home and remote files are refused. A strict `img-src` CSP refuses them, as it does
  `replaceWith`. (No `maxWidth` resizing: the original file is served.)

## What else a character can do (`sdk.browser` 2.1+)

Every method below needs the extension, passes the web allowlist for any URL it takes, and is
audited like the rest. Settings → Browser → **What characters may do** switches page blocking,
JavaScript injection and history access off individually; a switched-off call fails with
`CAPABILITY_FAILED` and a message naming the setting.

### Blocking pages for a while

`sdk.browser.block(patterns | { deny } | { allow }, { durationMs, redirect?, reason? })` →
`{ id, mode, expiresAt }`, `unblock(id)`, `blocks()`, `clearBlocks()`. Patterns: `example.com`
(the host and every subdomain), `*.example.com` (the same), `example.com/path*` (a path prefix),
`example.com/exact` (that path; `*` inside a path matches anything).

A **denylist** (an array, or `{ deny }`) turns each pattern into one dynamic
`declarativeNetRequest` rule (`regexFilter`, `main_frame` only, any port). An **allowlist**
(`{ allow }`) instead installs one catch-all rule (`^https?://`, `main_frame`) that redirects
every top-level navigation, and one higher-priority `allow` rule per pattern — plus one each for
`127.0.0.1`, `localhost` and `0.0.0.0`, which an allowlist may name but never has to. Either way
only top-level navigations are judged: a page the user may open loads every asset, frame and
request it likes, wherever from — `{ allow: ["google.com"] }` opens google.com with all of its
own resources. The extension's own traffic and the app's pages are never touched.

Priorities keep the two composable: a denylist rule (3) outranks an allowlist's `allow` (2),
which outranks its catch-all (1), so a character can still shut one site inside an allowlist.
Two allowlists cannot be in place at once — each one's `allow` rules would override the other's
catch-all, widening both, and DNR cannot intersect them — so installing one lifts the allowlist
already in place and returns its id as `replacedAllowlist`: a second call restates the whole list
rather than adding to it. Denylists are unaffected, and re-using an id still replaces that block.
A block's `redirect` must be reachable under its own rule: off the patterns for a denylist, on
them for an allowlist. Without `redirect` the rule sends the navigation to the extension's `blocked.html`
("This page is unavailable right now — blocked by *character* until *time*", the reason, and an
"Ask in rpchat" hint); with `redirect` it goes to that URL instead. Tabs already showing a
newly blocked page are moved the same way. The rule table lives in `chrome.storage.local`
(dynamic DNR rules persist on their own) and a `chrome.alarms` alarm removes expired rules; the
list and the popup's counter are refreshed from it.

- `durationMs` is optional and uncapped: with it the block expires at `expiresAt`; without it the
  block stays until `unblock()`/`clearBlocks()` or the user presses **Clear all blocks** in
  Settings → Browser (or switches blocking off).
- `127.0.0.1`, `localhost`, `*.localhost`, `chrome://…` and every other browser scheme are
  protected (the app's own media pages, assets and the extension update URL) —
  `PERMISSION_DENIED` in the app, and refused again by the extension.
- Settings → Browser lists the active blocks (who, until when, redirect, reason) with **Clear
  all blocks**; `browser.allowBlocking` (policy: `browser.allowBlocking`) switches the feature
  off ("Blocking pages is disabled in Settings → Browser"). Unblocking and listing keep working
  while it is off so the user can clean up.

### Image effects

`sdk.browser.imageEffect(tabId, effect, { selector?, replaceWith?, durationMs? })` →
`{ applied, replaced, total }` and `clearImageEffects(tabId)`. `effect` is a preset — `blur`
(`blur(6px)`), `grayscale`, `sepia`, `invert`, `hue` (`hue-rotate(180deg)`), `pixelate`, `none` —
or `{ css: "<filter value>" }` (a plain `filter` value; braces, `url()` and markup are rejected).
The extension injects or updates one `<style data-rp-effect>` element applying `filter` to
`img, picture, video` (or `selector`). `pixelate` is approximate: CSS has no pixelation filter,
so it combines `image-rendering: pixelated` with `blur(1px) contrast(2)`. `replaceWith` swaps
every matching `<img>`'s `src` (and drops `srcset`, also on `<picture>` sources) for an http(s)
URL or a pack asset (`AssetRef` or a pack-relative path, served through the app's loopback
asset route as `http://127.0.0.1:<port>/t/<token>/asset/<pack>/<path>`); originals are kept in
`data-rp-original-src` / `data-rp-original-srcset` and restored by `clearImageEffects` or when
`durationMs` runs out (an in-page timer). Nothing persists across navigations.

Caveat: a site with a strict `Content-Security-Policy` `img-src` refuses the replacement image
(the browser shows a broken picture; `replaced` still counts the swapped elements) — use a
filter there, or `clearImageEffects`.

### Home page

`sdk.browser.setHomePage(url | null)`, `homePage()`. The extension overrides the browser's
new-tab page (`chrome_url_overrides.newtab` → `newtab.html`): when a home page is stored in
`chrome.storage.local.homePage` and it is http(s), the page does `location.replace(url)`;
otherwise it shows a plain "rpchat" page. The value lives in `settings.browser.homePage` and is
pushed to the extension every time one connects, so it survives extension re-installs.

**Only a character sets it.** There is no field for it in Settings → Browser (which shows the
current one, read-only), no `browser.homePage` policy key, and the managed policy carries no
`HomepageLocation`: the home page is something a character does in the conversation and can undo
there — ask yours to change or clear it — rather than a setting an administrator pins or a user
fills in. Switching the extension's new-tab override off (`chrome://extensions`) also ends it, and
so does removing the extension.

### Bookmarks

`sdk.browser.bookmarks({ folder? })` (the tree flattened to `{ id, title, url?, parentId, path }`,
folders included, at most 500), `searchBookmarks(query)`, `addBookmark(url, title, { folder? })`,
`removeBookmark(idOrUrl)`. `folder` is the title of an existing folder or a path such as
`Work/Reading`; missing segments are created under "Other bookmarks". Removing by URL removes
every bookmark of that URL; folders are never removed. Permission: `bookmarks`.

### JavaScript in a page

`sdk.browser.eval(tabId, code, { world?, timeoutMs? })` → `{ value, world, fallback? }`, marked
*dangerous*. `code` is the body of an async function; the awaited return value comes back
JSON-serialised (64 KiB cap; non-serialisable results are an error). The extension injects a
fixed wrapper (`new Function('return (async () => {' + code + '})()')`) with
`chrome.scripting.executeScript`. Timeout default 10 s, max 60 s. `settings.browser.allowEval`
(policy: `browser.allowEval`) switches it off ("JavaScript injection is disabled in Settings →
Browser").

Two worlds, and a finding: `world: "isolated"` (the default) asks for the content-script world
(`world: 'ISOLATED'`) — it sees the DOM but not the page's own JavaScript variables. In
Manifest V3, though, the extension's own CSP (`script-src 'self'`, not relaxable) applies to
content scripts as well, so `new Function` is refused there ("Refused to evaluate a string as
JavaScript because 'unsafe-eval' is not an allowed source"), and `executeScript` serialises
`func` from its real source (an overridden `toString` is ignored), so there is no other way to
run dynamic code in that world. Verified against Chromium 141 by the smoke. The extension
therefore falls back to the main world on that refusal, remembers it for the worker's lifetime,
and reports `world: "main"` plus `fallback: "The isolated world refuses eval (extension CSP);
ran in the main world"`. `world: "main"` runs as the page itself (`world: 'MAIN'`) and can read
page globals — but a page CSP without `unsafe-eval` refuses it, and the error then says "the
page's Content Security Policy forbids eval in the main world". In practice: expect `eval` to
run in the main world; on strict-CSP sites use the fixed helpers (`read`, `query`, `click`, …).

#### Messages back from the page

Code `eval` injects (and anything it leaves behind — an `onclick`, a timer) can answer later with
`window.__rpchat.post(message)`, which raises the **`browser-message`** host event
`{ tabId, url, message }` for the character that ran the `eval`, and only for it (filters:
`{ kind }` matches `message.kind` exactly, `{ url }` is a substring; never debounced). The path:

1. The app opens a channel per `eval` call: a random nonce, remembered with the tab and the
   character (the last 500 are kept), sent as `page.eval`'s `nonce` argument.
2. With a nonce the extension first injects a relay into the tab's **isolated** world
   (`pageInstallRelay`, a plain `func` — the extension CSP only refuses `new Function`, not
   injected functions), once per document: a `message` listener that forwards
   `{ __rpchat: 1, nonce, message }` window messages from the same window to the service worker
   with `chrome.runtime.sendMessage`. Then `pageEval` defines `window.__rpchat` in whichever world
   the code runs in; `post` JSON-round-trips the message (non-JSON throws, over 16 KiB throws)
   and `window.postMessage`s it, which every world's listeners see.
3. The worker (`BridgeOps.pageMessage`) checks the sender is its own content script in a tab,
   the size (16 KiB) and the rate (20 per tab per 10 s), and pushes
   `{ event: 'page-message', data: { tabId, url, nonce, message } }`.
4. The app (`BrowserHandler.handleBridgeEvent`) drops unknown nonces, a nonce from a different
   tab, oversized messages and anything over the same per-tab rate, and emits `browser-message`
   with `data.characterRef`, which scopes its dispatch to that character.

The channel ends when the page navigates (the relay and `window.__rpchat` go with the document);
a later `eval` in the same tab opens a new one. Trust: in the main world the page sees
`window.__rpchat` and the window messages, so it can post or forge messages of its own. A message
is something the page claims — fine for "the user finished the quiz", not for anything that
must not be spoofed. An older extension ignores `nonce` (no `window.__rpchat`); an older app sends
none (the extension defines nothing extra).

### Reading a site without a tab

`sdk.browser.fetchAs(origin, path?, { accept?, maxBytes? })` (2.5, extension 0.4.0) reads a page of
a site the user is signed in to, with no tab open. The extension's service worker makes a `GET`
with `credentials: 'include'`, so the browser sends its own cookies for that site (the
`<all_urls>` host permission lets them through). It returns `{ status, contentType, body, url,
truncated }`; the body is text, capped at `maxBytes` (default 256 KiB, max 1 MiB).

- Only `GET`. The only header a pack can set is `Accept`. No cookies or other headers can be added.
- `origin` is a site (`https://example.com`; a bare host means https), and `path` starts with `/`
  and stays on it. Loopback hosts are refused. The web allowlist applies as for every other URL.
- **The user approves each site per pack.** The first call for a site shows a yes/no question in
  the character's name. A yes is kept in `settings.browser.fetchOrigins` (`{ packId, origin,
  approvedAt }`) and listed under Settings → Browser → **Sites read with your sign-in**, where
  **Remove** takes it back. A no fails the call with `PERMISSION_DENIED` and is not asked again
  until rpchat restarts. Calls that arrive together share one question.
- **Wildcards.** In the same list the user can add sites ahead of time, for one pack or for every
  pack (`packId: "*"`), and use patterns: `*.example.com` covers every subdomain of example.com
  (not example.com itself, as in the web allowlist). Patterns are normalised by
  `normaliseFetchPattern` (`@rp/shared`): `*` alone covers every website (any scheme http/https and
  port, never this computer); otherwise no paths, no `*.com`, nothing on this
  computer. A pack never asks for a pattern; its question is always about the one site it reads.
- **Policy.** A policy that sets `settings.browser.fetchOrigins` replaces the list outright: a pack
  reads only the sites on it, a site not on it fails with `PERMISSION_DENIED` without a question,
  and Settings → Browser shows the list as managed, with no Add or Remove.
- When the site redirects to another site (a sign-in page, usually), the body is withheld:
  `body` is empty and `redirectedTo` names the other site.
- An extension older than 0.4.0 has no `net.fetch`; the call fails with a message saying so.

### History

`sdk.browser.history({ text?, since?, until?, limit? })` (`since`/`until`: ISO date-time or a
number of milliseconds ago; default the last 7 days, limit default 100, max 500),
`historyVisits(url)` → `[{ visitTime, transition }]`, `recentHistory(limit?)`. This reads the
whole profile's history through `chrome.history` (permission `history`), which is why
`settings.browser.allowHistory` (policy: `browser.allowHistory`) exists: off → "Browser history
access is disabled in Settings → Browser".

## Installing the extension

### Through the browser policy (recommended, Linux)

**Settings → Browser → Install browser policy…** asks `rpchatd` to write it when the
[system integration](system-integration.md) is installed (`browser-policy-install`, no password
prompt), and otherwise runs the bundled installer with `pkexec`:

```sh
install.sh --browser-only --browser-extension <id> --browser-update-url http://127.0.0.1:<port>/extension/update.xml --browser-port <port> --user <you>
```

It writes `rpchat-<user>.json` into the managed-policy directory of every Chromium-based browser
that looks installed (binary on `PATH` or its `/etc` config directory present); Chromium and
Chrome always get one:

| Browser | Policy file |
|---|---|
| Chromium | `/etc/chromium/policies/managed/rpchat-<user>.json` |
| Google Chrome | `/etc/opt/chrome/policies/managed/rpchat-<user>.json` |
| Brave | `/etc/brave/policies/managed/rpchat-<user>.json` |
| Microsoft Edge | `/etc/opt/edge/policies/managed/rpchat-<user>.json` |
| Vivaldi | `/etc/vivaldi/policies/managed/rpchat-<user>.json` |
| Opera | `/etc/opera/policies/managed/rpchat-<user>.json` |

### One file per user, still owned by root

The extension id comes from that user's signing key and the port from their settings, so the
policy is one user's — but Chromium on Linux reads policies only from the root-owned directories
above, and applies every file it finds there to whoever is running the browser. The installer
therefore writes **one file per user, restricted to that user**:

- `0600`, owned by `root:root`, plus a POSIX ACL granting the user read access
  (`setfacl -m u:<user>:r`). Where ACLs are unavailable (no `setfacl`, or a filesystem without
  them) it falls back to `0640 root:<the user's group>` and says so — everyone in that group then
  gets the policy.
- Chromium **skips a policy file it cannot read** and loads the rest, so another user's browser
  never sees this one and is free to have its own (their own rpchat, their own id and port).
- Root ownership is what it always was: the user cannot edit or delete their own policy, and
  neither can anything running as them — characters included. Settings → Browser → *Remove
  policy* deletes it through `rpchatd` (or `install.sh --remove-browser-policy` with a password);
  on a machine with a policy file the daemon refuses, and only an administrator can.
- A machine-wide `rpchat.json` from an older version applied to everyone who used that browser;
  installing a per-user policy deletes it wherever it is found.
- A user name that does not fit a policy file name (anything outside `A-Za-z0-9._-`, such as
  `CORP\\alice`) gives `rpchat-uid-<uid>.json` instead.

### Through rpchatd, or the installer

With the [system integration](system-integration.md) installed, the app asks the daemon
(`browser-policy-install` / `browser-policy-remove`, `native/rpchatd/src/browser_policy.rs`). It
writes the same bytes as the installer, with the same ownership, mode and ACL, so either one sees
the other's file as up to date. What keeps a root daemon writing into `/etc` on a user's behalf
in bounds:

- The user is the socket peer (`SO_PEERCRED`), never a field: nobody can write or remove another
  user's file. The content is fixed — an `[a-p]{32}` id, the loopback update URL, a port.
- Extra directories (`settings.browser.extraPolicyDirs`) must be under `/etc` and end in
  `/policies/managed`, and every directory on the way that exists must be a real directory (no
  symlink) that only root can write to.
- On a machine with a policy file (sealed, local, or present but broken), removal is refused, and
  so is replacing an installed file with one for a different extension id — that would uninstall
  the extension the managed setup relies on. A first install, or a new port, is fine.
- The unit's `ProtectSystem=full` keeps `/etc` read-only except for the browsers' own `/etc`
  directories (`ReadWritePaths`). `install.sh` creates the Chromium and Chrome ones before the
  service starts. Anything else — an extra directory, a browser whose `/etc` directory appeared
  after the daemon started — comes back `skipped` and the report incomplete.

The app falls back to the installer through `pkexec` when there is no daemon, when the daemon is
older than these ops, when it refuses, or when its report is incomplete; the output pane shows the
daemon's part first. The file is root-owned either way.

The file itself (`apps/desktop/src/main/browser/policy.ts` builds the same JSON):

```json
{
  "ExtensionInstallForcelist": ["<id>;http://127.0.0.1:47821/extension/update.xml"],
  "ExtensionSettings": { "<id>": { "installation_mode": "force_installed", "update_url": "http://127.0.0.1:47821/extension/update.xml", "override_update_url": true } },
  "ExtensionInstallSources": ["http://127.0.0.1:47821/*"],
  "LoopbackNetworkAllowedForUrls": ["*"],
  "LocalNetworkAccessAllowedForUrls": ["*"],
  "3rdparty": { "extensions": { "<id>": { "policy": { "port": 47821 } } } }
}
```

`ExtensionSettings` sets `override_update_url: true` alongside `ExtensionInstallForcelist`: Chromium only uses the forcelist's update URL for the initial install and otherwise checks `manifest.json`'s `update_url` on later updates, so `override_update_url` ensures both background update checks and `chrome.runtime.requestUpdateCheck()` keep polling the app's loopback update URL (even across port changes or for older installed copies that lacked a manifest `update_url`). The packed CRX also stamps `update_url` into its `manifest.json` at pack time, and when an older installed policy file for the same extension id and port is found at startup, the app quietly refreshes it through `rpchatd` (never running `pkexec`).

`LoopbackNetworkAllowedForUrls` allows Chromium's Loopback Network permission (`settings/content/loopbackNetwork`) so pages can load pack assets from `127.0.0.1` without local-network prompts; `LocalNetworkAccessAllowedForUrls` is included alongside it as the broader fallback for older Chromium builds before the permission split.

The `3rdparty` block lands in the extension's `chrome.storage.managed` as written (Chromium
passes the JSON through and checks it against the extension's `schema.json`); the nested
`policy` object is the layout Chrome documents for the Windows registry and macOS plist, and
the extension also accepts a flat `{ "port": n }`. Verified against Chromium 141 on Linux:
both shapes arrive one to three seconds after the extension starts, and the extension
reconnects when they do.

The browser polls the update URL (at start and every few hours; `chrome://policy` → *Reload
policies* and `chrome://extensions` → *Update* hurry it along), downloads the CRX **from the
app on this computer**, installs it as a force-installed extension the user cannot remove,
and the extension connects. The app must be running for the download to succeed; a browser
started while rpchat is closed retries later. `chrome://policy` shows the policy and any
error; `chrome://extensions` shows the extension as "Installed by your administrator".

**Updating right away (0.4.0 and later).** The app does not wait for the browser's own check.
When an extension connects with an older version than the one the app serves, the bridge sends
it `extension.update`; the extension calls `chrome.runtime.requestUpdateCheck()`, the browser
fetches the new CRX from the update URL, and `runtime.onUpdateAvailable` makes the service worker
reload onto it at once (it reconnects a few seconds later). Settings → Browser shows the
connected and bundled versions and has an *Update now* button that does the same by hand.
`IpcApi.browser.updateExtension()` reports `current`, `update_available`, `no_update`,
`throttled` (the browser checked moments ago and will retry on its own), `unsupported` (a copy
from before 0.4.0, which has no `extension.update`: it still updates on the browser's schedule,
or by hand from `chrome://extensions`), `not-connected` or `failed`.

The file says nothing else — in particular no home page: that is a character's to set through
`sdk.browser.setHomePage`, which the extension applies as its new-tab override.

**Extra policy directories.** Chromium forks whose managed-policy directory is not in the table
(Helium, ungoogled-chromium derivatives, distribution builds with their own name) can be added
under Settings → Browser → **Extra policy directories** (one per line; stored in
`settings.browser.extraPolicyDirs`, passed to the installer as repeatable
`--browser-policy-dir <dir>` flags on install *and* remove). Each must be an absolute path ending
in `/policies/managed`. To find a browser's directory, open `chrome://policy` in it (the page
names the platform policy path when a policy is loaded) or watch it look for the directory:
`strace -f -e trace=openat <browser> 2>&1 | grep policies/managed`.

**Remove policy** (`install.sh --remove-browser-policy [--browser-policy-dir <dir>]… [--user <name>]`)
deletes that user's `rpchat-<user>.json` files and any machine-wide `rpchat.json`, leaving other
users' policies in place; browsers uninstall the extension at their next policy refresh.
`--browser-all-users` removes every user's, which is what `install.sh --uninstall` does. The `.deb` post-install never writes this
policy: the extension id is derived from a per-user key (below), so it has to be done from
the app for the user in question. `--dry-run` prints every file it would write.

Caveats:

- **Google Chrome on Windows and macOS** only honours `ExtensionInstallForcelist` entries
  that come from the Chrome Web Store; off-store update URLs are ignored there. Linux Chrome
  and every Chromium build (Chromium, Brave, Edge, Vivaldi, Opera, …) accept this policy. On
  Windows/macOS use *Load unpacked* below.
- **Flatpak / Snap browsers** read policies from inside their sandbox
  (`~/.var/app/<app-id>/config/<browser>/policies/managed/` for Flatpak, e.g.
  `~/.var/app/org.chromium.Chromium/config/chromium/policies/managed/`), which the installer
  does not touch. Copy the JSON there yourself (the Settings tab shows the id and update
  URL), or load the extension unpacked. Sandboxed browsers can reach `127.0.0.1`. Those paths are
  inside one user's home, so they are per user by construction — and writable by that user, so they
  are not tamper-proof the way the root-owned files are.
- The **id is per user and per machine**: it comes from `<userData>/extension-key.pem`
  (an RSA-2048 key generated on first use, `0600`, never logged). Deleting that file changes
  the id, so the policy has to be installed again.

### Load unpacked (developers, Windows/macOS Chrome)

`chrome://extensions` → *Developer mode* → *Load unpacked* → pick the folder shown under
**Settings → Browser → Developers** (`<resources>/extension`, a copy of
`apps/browser-extension/dist`; a *Copy* button is next to it). An unpacked extension gets an
id derived from its path, not from the key, so it differs from the policy id — that is fine:
the first time it connects rpchat asks you to allow it. Set the port in the extension's
popup when it is not the default.

### The first connection

When an extension whose id is not yet in **Settings → Browser → Allowed extensions** says
hello, rpchat opens a question window: *"Browser extension `<id>` (`<browser>`) wants to
connect to rpchat — Allow?"*. *Yes* stores the id in `settings.browser.trustedExtensionIds`
and the extension is connected from then on, across restarts. *No* (or closing the window)
refuses it for the rest of this app run without asking again; Settings → Browser lists such
refused ids and lets you allow them, or add any id by hand. *Remove* forgets an id and drops
its live connection. One connection per id is kept — a newer one replaces the old — and
requests go to the most recently connected extension.

A policy that sets `settings.browser.trustedExtensionIds` makes that list exact: an id not on it is
turned away without a question, and Settings → Browser shows the list as managed, with no Allow or
Remove.

### Starting the browser

The extension only exists while a browser runs it, so with every window closed there is nothing
for rpchat to talk to. Rather than fail, the `sdk.browser` handler starts the browser itself: it
runs your **browser command** (Settings → Commands, `xdg-open {url}` by default) on the app's own
`http://127.0.0.1:<port>/extension/start` page — a short page saying why your browser just
appeared — and waits up to 20 s for the extension to say hello, then carries the call out. Several
calls arriving together share one launch, and after a launch that brought no extension the next
minute of calls fails outright instead of opening more windows. When it does fail the character is
told: *"rpchat started the browser, but the extension did not connect within 20 s …"*.

The browser command is *launched*, not run to completion: it is watched only long enough to catch
a failure (half a second), and then left alone. With no browser running yet, the command either
becomes the browser or hands it the pipes it was given, so waiting for it to finish would mean
waiting for you to quit your browser — and every later `sdk.browser` call would queue behind that
first one. A command that does exit badly in that first half second is still reported with its
exit code and output, as a failing command template always is. The same goes for the **Test**
button on the browser and launch-app rows of Settings → Commands, and for `sdk.desktop.launch`
through a launch-app command.

Switch it off with **Start the browser when a character needs it** in Settings → Browser →
*What characters may do* (`settings.browser.autoLaunch`, also pinnable from the machine policy as
`browser.autoLaunch`); then a call with no browser open fails as it did before, with "The browser
extension is not connected …". Either way, this only wakes a browser for a character that already
has the `browser` capability — it is not a way around the permission.

## What a character can and cannot do

Can (unless you switched `browser`, or the single function named, off under Settings → Permissions; with no browser running, the first call starts one):

- see every open tab's URL and title (`tabs()`), open new tabs or windows, switch between
  tabs, close tabs, navigate, go back/forward, reload;
- read the visible text of an `http(s)` page (capped, default 20 000 characters), find text,
  enumerate elements by CSS selector, click them, type into inputs/textareas/selects/
  contenteditables (with a real form submit when asked), scroll;
- take a PNG screenshot of the visible part of a tab (the tab is brought to the front first);
- get `browser-navigated` events when a tab finishes loading;
- (2.1) block pages for a while — or (2.2) allow only a few —, restyle or swap a page's pictures, set the home page, list,
  search, add and remove bookmarks, read the history, and run a script in a page — each
  described above, and each of blocking, scripting and history switchable off in Settings →
  Browser;
- (2.5) read pages of a site with your sign-in, without a tab (`fetchAs`), once you allowed that
  site for its pack.

Cannot:

- open or navigate to anything but `http://` and `https://` URLs (checked in the app *and* in
  the extension — no `javascript:`, `data:`, `file:`, `chrome://`);
- open or navigate to hosts outside `settings.web.allowlist` when you set one (Settings →
  Integrations → Web access; empty = any host) — `PERMISSION_DENIED`;
- read, script or capture internal pages (`chrome://…`, the Web Store);
- run JavaScript in pages while `Run JavaScript in pages` is off in Settings → Browser (with it
  on, `eval` is a *dangerous* method: audited, and refused by the page's CSP in the main world);
  every other page op only injects the fixed, self-contained helpers with the arguments above;
- read a site with your sign-in (`fetchAs`) that you did not allow for its pack, send anything
  but a `GET`, or set cookies or headers other than `Accept`;
- block the app's own pages, `localhost` or browser pages, block for longer than the cap in
  Settings → Browser, or block anything while blocking is switched off;
- reach the extension when it is not installed, refused, or does not connect within 20 s of
  rpchat starting the browser for it — nor from another machine (the bridge and the update URL
  are bound to `127.0.0.1`);
- act once you switched it off: `browser` is a pack-level capability (on for every character
  unless switched off under Settings → Permissions, whole or one function at a time) and
  `openTab`, `navigate`, `close`, `click`, `type` and `screenshot` are marked *dangerous* in the
  SDK, so they are shown as such in the permissions UI and the audit log records every call.

Things worth knowing: clicks and typing land in your real session (logged-in accounts,
forms). The SDK docs tell the model not to submit, buy, post or send anything the user did
not ask for in the conversation, and to say what it opened — but the switch is the control;
it applies to every installed character, so switch `browser` off under Settings → Permissions
unless you trust the packs you run — or keep the reading functions and switch off just `click`,
`type` and `openTab` — and keep the web allowlist tight when in doubt.

## Security model

1. **Origin check.** The loopback server only upgrades `/bridge` for requests whose `Origin`
   is `chrome-extension://<32 letters a–p>`; anything else gets `403`. Web pages cannot open
   the bridge (their origin is `http(s)://…`), and the hello frame's `extensionId` must match
   the origin or the connection is dropped.
2. **User approval per extension id**, stored in settings; refusals stick for the app run.
3. **Allowlist and URL policy** on every URL the character opens or navigates to, enforced in
   the app before anything reaches the extension, and again by the extension.
4. **Loopback only.** The bridge, the update manifest and the CRX are served on `127.0.0.1`
   without authentication (Chromium's policy fetcher cannot present a token) — they expose
   the extension package and its id, nothing else, and only to processes on this machine.
5. **Signed package.** The CRX is signed with your key, so the id in the policy can only be
   satisfied by a package this app built; the key never leaves `<userData>`.
6. **One user per policy file.** The managed policy is root-owned (no user, and nothing running
   as them, can change what their browser is told to install) and readable only by the user it was
   written for, so one user's extension id and bridge port never reach another user's browser.
7. **Least privilege in the extension.** Permissions: `tabs`, `scripting`, `activeTab`,
   `storage`, `alarms`, `declarativeNetRequest` (page blocks), `bookmarks`, `history`, host
   permission `<all_urls>` (needed to read pages the character is sent to and to capture tabs).
   No persistent content scripts, no cookies/downloads permissions, no remote code; the only
   web-accessible resource is `blocked.html`, the page blocked navigations are sent to.

## How the package is built

`pnpm --filter @rp/browser-extension build` bundles `src/background.ts`, `src/popup.ts`,
`src/newtab.ts` and `src/blocked.ts` with esbuild into `dist/` next to `manifest.json`,
`schema.json`, `popup.html`, `newtab.html` and `blocked.html`; the
desktop build (`apps/desktop/scripts/build-extension.mjs`, run by `pnpm --filter @rp/desktop
build`) copies `dist/` to `apps/desktop/resources/extension/` (git-ignored, shipped by
electron-builder as `resources/extension`). The manifest has no `key` field: the packaged
id comes from the CRX signature, an unpacked copy gets a path-derived id.

At run time `apps/desktop/src/main/browser/crx.ts` zips that folder deterministically
(sorted names, fixed timestamps; `fflate`) and writes a **CRX3** file by hand:

```
"Cr24" | uint32le 3 | uint32le headerLen | CrxFileHeader | zip
CrxFileHeader      = field 2 (AsymmetricKeyProof: field 1 public_key, field 2 signature)
                   + field 10000 signed_header_data (= SignedData: field 1 crx_id, 16 bytes)
signature          = RSA-PKCS1-v1_5/SHA-256 over
                     "CRX3 SignedData\0" + uint32le(len(signed_header_data)) + signed_header_data + zip
extension id       = SHA-256(SPKI DER of the public key)[0..16] as hex, digits mapped 0→a … f→p
crx_id             = the same 16 bytes
```

The package is re-signed when the bundled manifest's `version` changes; `update.xml` reports
that version so browsers pick updates up. `GET /extension/id` returns the id as text.

## Testing

- Unit: `apps/browser-extension/src/*.test.ts` (protocol, URL policy, backoff, text
  normalisation, every op against a fake `chrome` — including the DNR rule table, expiry,
  bookmarks, history and eval; `rules.test.ts` for pattern → `regexFilter` conversion and
  expiry, `bookmarks.test.ts` for folder path resolution, `effects.test.ts` for the effect CSS), `apps/desktop/src/main/browser/*.test.ts`
  (CRX3 layout and signature, pinned id derivation for a fixed key, policy JSON/XML, the
  bridge over a fake socket: origin rejection, hello/trust flow, request/response, error
  mapping, timeout, disconnect, event forwarding) and
  `apps/desktop/src/main/capabilities/browser.test.ts` (allowlist, argument validation,
  not-connected errors).
- End to end: `pnpm test:browser` (`scripts/browser-smoke.sh`) builds the extension and the
  app, starts the app on Xvfb with `RP_MOCK_LLM=1 RP_SMOKE=1 RP_SMOKE_BROWSER=1` (the bridge
  auto-trusts in smoke mode), launches Chromium through `playwright-core` with
  `--load-extension`, points the extension at the app's port, and lets the mock model run a
  turn that opens the loopback smoke page, reads it, queries and finds, types, scrolls,
  screenshots and clicks the link — then checks the `browser-navigated` event reached both a
  host subscriber and the character's own `sdk.events` handler. A second turn exercises the 2.1
  capabilities: block `smoke.test/smoke/page2*` (Chromium maps `smoke.test` onto 127.0.0.1 with
  `--host-resolver-rules`, since 127.0.0.1 itself is protected), open it and land on the blocked
  page, unblock and open it for real; then an allowlist (`{ allow: ["nothing.invalid"] }`) — the
  `smoke.test` page lands on the blocked page, the app's own 127.0.0.1 page opens without being
  listed and still loads a `smoke.test` image (top-level navigations only), a second allowlist
  that also names `smoke.test` replaces the first (one block left, and the page opens), and
  lifting it leaves `smoke.test` open; `grayscale` + a pack-asset `replaceWith` on the smoke page
  with the computed style and `src` read back through `eval`; set the home page (the launcher
  then opens `chrome://newtab` and the app waits for the `browser-navigated` event on it); add,
  search, list and remove a bookmark; `eval` in the isolated world (`document.title`, plus a
  `new Function` probe) and the main world (`location.href`); `history` / `historyVisits` for
  the smoke page — `[smoke] verify browser capabilities: PASS` lists each. A second phase
  repeats this
  with the **policy path**: the installer writes the managed policy (root or passwordless sudo;
  `RP_SMOKE_POLICY=auto|1|0`), Chromium starts without `--load-extension`, force-installs the
  app-signed CRX from the loopback update URL, receives its port from the `3rdparty` block and
  connects — which is what proves the CRX3 packing against a real browser. The policy files
  are removed afterwards. CI runs both phases after the headful smoke. Needs a Chromium for
  playwright-core (`PLAYWRIGHT_BROWSERS_PATH`, `RP_CHROMIUM_BIN` or `pnpm --filter @rp/desktop
  exec playwright-core install chromium`).
