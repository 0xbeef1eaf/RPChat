# Writing packs for rpchat

A **pack** is a directory (or an `.rppack` zip of that directory) that ships
**exactly one character**, its media, optional pre-written behaviour scripts and
the character's function library. Two characters means two packs. This
directory contains three reference packs:

- [`luna/`](./luna) — a complete companion character with an avatar, two images,
  a generated chime and two behaviour scripts. Requests `media` and `ui`.
- [`makima/`](./makima) — uses every pack feature: avatar expressions, wallpapers,
  four behaviour scripts, `media.json`, and a shipped function library
  (`characters/makima/lib/glance.ts`).
- [`minimal/`](./minimal) — the smallest valid pack: one character, no media,
  no behaviours. Used by the test-suite.

`scripts/generate-media.mjs` regenerates the tiny media files (run it with Node).

## 1. Layout

```
my-pack/
├── pack.json                     required
├── README.md                     optional, shown in the app's pack view
├── characters/
│   └── luna/                     exactly one character directory per pack
│       ├── character.json        required
│       ├── persona.md            the character's system prompt body
│       ├── avatar.png            optional
│       ├── lib/                  optional, the function library (see §8)
│       │   └── cheer.ts          one function per file
│       └── scripts/
│           ├── on-session-start.ts
│           └── on-timer.ts
├── media.json                    optional, tags + descriptions for the media (see §5)
└── media/                        optional; `mediaRoot` in pack.json, default "media"
    ├── images/…  video/…  audio/…
```

Every path in the manifests is relative (to the pack root in `pack.json`, to
the character directory in `character.json`), uses forward slashes, and must
not contain `..` segments or be absolute. The loader rejects anything else,
including symlinks that point outside the pack.

## 2. `pack.json`

```jsonc
{
  "formatVersion": 1,
  "id": "com.example.luna",          // reverse-DNS: /^[a-z0-9]+(\.[a-z0-9-]+)+$/
  "name": "Luna",
  "version": "1.0.0",                // semver
  "description": "…",
  "author": { "name": "…", "url": "…", "email": "…" },
  "license": "CC-BY-4.0",
  "homepage": "https://…",
  "tags": ["companion"],
  "characters": ["characters/luna"],  // the one directory containing character.json (exactly one)
  "mediaRoot": "media",               // optional, default "media"; the directory may be absent
  "minAppVersion": "0.1.0"
}
```

Rules enforced by `@rp/pack`:

- `formatVersion` must be `1`.
- `id` is reverse-DNS, lower-case; `version` and `minAppVersion` are semver.
- `characters` lists exactly one directory with a `character.json`. A pack has
  one character; a second `characters/<x>/character.json` on disk is reported
  as a problem even when the manifest does not list it.
- There is no `capabilities` key: permissions are set in the app, not by the
  pack (see §6). A `capabilities` key from older packs is accepted but ignored,
  with the warning `pack.json: "capabilities" is ignored; permissions are set in
  the app under Settings → Permissions`.

## 3. `character.json`

```jsonc
{
  "id": "luna",                       // /^[a-z0-9][a-z0-9-_]*$/, unique in the pack
  "name": "Luna",
  "tagline": "…",
  "avatar": "avatar.png",             // must exist; an image, or a .webm animation
  "persona": "persona.md",            // must exist; injected verbatim into the system prompt
  "greeting": "…",                    // first assistant message in a new session
  "exampleDialogue": [{ "user": "…", "character": "…" }],
  "behaviours": { "onSessionStart": "scripts/on-session-start.ts" },
  "modelHints": { "temperature": 0.9, "maxTokens": 800, "model": "…" }
}
```

### Animated avatars

`avatar`, and any expression in `avatarSet.expressions`, may be a `.webm` instead
of an image. It plays muted on an endless loop wherever the avatar appears, and
is started again if anything pauses it: the
`sdk.avatar` overlay on the desktop, the chat, the sidebar and the pack list.
Encode it as VP9 (or VP8) with an alpha channel and the character stays cut out
against whatever is behind it:

```sh
ffmpeg -i idle-%04d.png -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf 32 -an idle.webm
```

Keep it short and small: it loops for as long as the avatar is up, and it sizes
itself the way an image does (drawn at `avatarSet.size` wide, keeping its own
aspect ratio). Other video formats are not accepted for avatars.

### Writing `persona.md`

The persona is the heart of the character. It is placed in the system prompt
right after the engine rules, so write it as instructions to the model: who the
character is, how they talk, what they care about, and — because rpchat
characters can *act* — when they should use their abilities and when they
should just talk. `luna/characters/luna/persona.md` is a worked example.

## 4. Media and assets

Assets are addressed by path relative to `mediaRoot` in SDK calls
(`sdk.media.showImage("images/luna-smile.png")`) and the app serves them to its
own windows over `rp-asset://<packId>/<relative>`. The model is told which
files exist, grouped by kind. Kind is decided by extension:

| kind  | extensions                                  |
|-------|---------------------------------------------|
| image | png jpg jpeg gif webp avif svg bmp          |
| video | mp4 webm mkv mov m4v                        |
| audio | mp3 wav ogg m4a flac aac opus               |
| text  | txt md json csv                             |
| other | everything else                             |

A video's extension does not promise its contents play: the overlay is Chromium, so an HEVC or
ProRes `.mov` (what phones record and editors export) is converted to H.264 the first time it is
played, which needs `ffmpeg` on the machine. Shipping H.264/AAC or WebM plays everywhere with no
conversion at all.

Dotfiles, `node_modules` and symlinks are not indexed and are not packed.

Every indexed asset also carries **tags**. Folder names become tags
automatically (`media/images/outfits/summer/x.png` → `outfits`, `summer`), so a
sensible directory layout already lets the character pick media by meaning;
`media.json` adds explicit tags and descriptions on top.

## 5. Describing media with `media.json`

An optional `media.json` at the pack root tells the character what each piece
of media *is*, so it can choose "a happy portrait" rather than guessing from a
file name:

```jsonc
{
  "folderTags": true,                 // default true: folder names become tags
  "tags": {                           // vocabulary: tag → short meaning, shown to the model
    "portrait": "A picture of Luna herself",
    "happy": "Cheerful mood; good for cheering someone up"
  },
  "entries": [
    { "match": "media/images/luna-*.png", "tags": ["portrait"] },
    { "match": "media/images/luna-smile.png", "tags": ["smile", "happy"],
      "description": "Luna grinning in warm light." },
    { "match": "media/audio", "tags": ["sound"] }
  ]
}
```

- `match` is a pack-relative path or glob: `*` matches within one path
  segment, `**` matches across segments, `?` matches one character, and a bare
  directory (no wildcards) matches everything under it.
- Tags are lower-case `[a-z0-9][a-z0-9_-]*`, at most 32 characters, at most 20
  per asset; they are trimmed, lower-cased and deduplicated for you.
- An asset gets the union of its folder tags and the tags of **every** entry
  that matches it. When several matching entries set a `description`, the last
  one wins. Descriptions are at most 200 characters.
- Folder tags skip the kind folders (`media`, `images`, `image`, `video`,
  `videos`, `audio`, `sounds`, `text`, `other`, `characters`) and the media root's own name;
  every other directory segment counts. Set `folderTags: false` to opt out.
- `validatePack` warns about entries that match no asset and vocabulary tags
  no asset uses; neither stops the pack from loading.
- An entry can set `bpm` (beats per minute, 20 to 400) for music. When
  several matching entries set one, the last one wins. It shows up as `bpm` on
  the assets `sdk.pack.listAssets()` and `findAssets()` return, and in
  `sdk.media.analyze(asset)`. Nothing measures the tempo for you: if you want
  drills timed to a song, write its bpm here.

```jsonc
{
  "entries": [
    { "match": "media/audio/dance", "tags": ["dance"], "bpm": 120 },
    { "match": "media/audio/dance/slow-burn.mp3", "bpm": 92 }
  ]
}
```

A character can then play the songs as a playlist and keep time:

```ts
const songs = await sdk.pack.findAssets({ tags: ["dance"] });
await sdk.media.playPlaylist(songs, { crossfadeMs: 3000 });
// each new song raises "media-track" { index, asset, mediaId }; look up its bpm in songs[index]
```

In the sandbox, `sdk.pack.listAssets()` returns each asset with its tags and
description, and `sdk.pack.tags()` summarises the vocabulary with counts.

### Wallpapers

There is no special wallpaper file type. Put full-screen images under
`media/images/wallpapers/` (the folder name becomes the `wallpaper` tag
automatically) or tag them in `media.json`, add a description that says what
scene or mood they suit, and request the `wallpaper` capability in `pack.json`.
Characters then choose with `sdk.pack.findAssets({ tags: ["wallpaper"] })` and
apply with `sdk.wallpaper.set(asset)`. The user's wallpaper command (Settings →
Commands; auto-detected for swww/hyprpaper, GNOME, macOS and Windows) does the
actual switch, and `sdk.wallpaper.restore()` puts back the file the user chose
as their default in Settings.

```jsonc
// media.json
{
  "tags": { "wallpaper": "Full-screen scene meant to be set as the desktop background" },
  "entries": [
    { "match": "media/images/wallpapers/**", "tags": ["wallpaper"] },
    { "match": "media/images/wallpapers/night-harbour.png", "tags": ["night", "calm"], "description": "Harbour lights at night; use for late, quiet moments" }
  ]
}
```

## 6. Capabilities and permissions

The SDK is made of modules, each with a permission level. Permissions are
**app-wide and per function**: the user switches any SDK function — or a whole
module at once — on or off under Settings → Permissions, for every character.
Everything is on until they say otherwise. Packs neither request nor are granted
anything: there is nothing to declare in `pack.json` or `character.json`. (A
`capabilities` key from older packs is accepted, ignored and reported as a
loader warning.) `sdk.lib` is outside all of this — it is not a module but the
character's own function library (§8), so it is always available.

The level says how much ceremony a call needs, not whether it is allowed:

| level     | meaning                                                                                  |
|-----------|------------------------------------------------------------------------------------------|
| `trusted` | effects stay inside the app's own data (`chat`, `state`, `pack`, `timers`, …); never confirmed |
| `pack`    | reaches outside the app (`media`, `ui`, `crypto`, `system`, …); used without asking       |
| `prompt`  | as `pack`, plus a confirmation dialog on every call (no built-in module uses it)          |

Write the character so it copes with a function being off — a user may well keep
`crypto.decrypt` and drop `crypto.encrypt`. The call fails with
`PERMISSION_DENIED` naming Settings → Permissions, and the function is absent
from the SDK reference the model sees, so a character that reads its own
reference will not reach for it in the first place.

You can also choose what that reference **describes**: `promptFunctions` in
`character.json` (Pack editor → Character → "SDK in the prompt") lists the
modules and `module.function` names your character's prompt should carry. It
trims the prompt, not the pack — your behaviour scripts and `lib` functions
still call everything the user allows, so you can keep `sdk.wallpaper` out of
the character's reference and still set the wallpaper from a `lib` function. It
cannot widen anything: the user's permissions always have the last word.

`promptFunctions` is about the SDK only; your own library has `promptLibrary`:
an array of `lib` function names to list under `<library>` (omit it to list every
export not marked `@internal`). Unlisted functions still work from every action,
the model's own included — unlike `@internal`, which also keeps model-written
code from calling them — so a large library can show the model a short menu.

## 7. Behaviour hooks

A character may bind TypeScript (or JavaScript) files to hooks. They run in the
same sandbox and with the same permissions as code the model writes:

| hook             | when                                                                  | `input`                                         | return value                                   |
|------------------|-----------------------------------------------------------------------|-------------------------------------------------|------------------------------------------------|
| `onInstall`      | once, right after the user installed the pack                         | `null`                                          | ignored                                        |
| `onSessionStart` | when a new chat session starts, before the first model turn           | `null`                                          | ignored (use `sdk.llm.wake` to open)           |
| `onUserMessage`  | after each user message, before the model turn                        | `{ text, source? }` — `source` `{ kind, channel, photos? }` only for a message sent from the companion phone (`kind: 'companion'`), absent when typed in the app | `{ skipLlm: true }` (or `suppressReply: true`) to fully script the reply; `{ turnNote }`, `{ promptLibrary }`, `{ replyTo }` to shape it (below) |
| `onTimer`        | when a timer scheduled with `sdk.timers.schedule` fires               | `{ timer: { id, payload, label?, late?, scheduledAt?, missed? } }` (`late` and the rest only when it fired late) | ignored                                        |
| `onEvent`        | when a host event fires that no `sdk.events.on` subscription handled  | `{ event, data }`                               | ignored                                        |
| `onSessionEnd`   | when the session is closed                                            | `null`                                          | ignored                                        |

Each script sees the hook's input as a constant named `input`.

Messages the user sent while your character was still answering are delivered
together: `onUserMessage` runs once for each of them, in the order they were
sent, and the single reply that follows is skipped only if every one of them
returned `{ skipLlm: true }`.

`onUserMessage` can also shape the reply without scripting it:

- `{ turnNote: "Answer as Daddi, one or two lines." }` adds a short note to the
  model's context for this reply only. It is never shown to the user.
- `{ promptLibrary: ["send", "quietOrder"] }` lists only those of your `lib`
  functions in the prompt for this reply (`null` lists all of them). Use
  `sdk.llm.setPromptLibrary` to change the list for the whole session.
- `{ replyTo: "messaging" | "auto" }` also sends the reply to the user's
  paired phone, like `sdk.llm.wake`'s option of the same name.

In a batch, the notes are kept in order, the last `promptLibrary` wins, and
`replyTo` goes to the thread if any message asked for it.

If no `onTimer` script exists, a firing timer instead wakes the model with a
system message describing the timer payload.

A script is the **body of an async function**: a global `sdk` object and
`console` are in scope, top-level `await` and `return` are allowed, and there
are no imports. The same is true of the code the model writes.

## 8. Function library (`lib/`)

`characters/<id>/lib/` is the character's `lib`: a small TypeScript project
you ship with the pack. Its functions are available in every action, timer
handler and event handler as `lib.<name>(...)` (`sdk.lib` is that same object,
so `sdk.lib.<name>(...)` works too). Every `.ts` file in it, sub-folders
included, is an ES module: each named export lands on `lib` under its own name,
and whatever a file does not export is private to it. The JSDoc summary of an
export is its line in the character's prompt, next to its parameters (never its
body):

```ts
// characters/makima/lib/glance.ts
/** show a random portrait of Makima for five seconds and return its path */
export const glance = async () => {
  const portraits = await sdk.pack.findAssets({ tags: ["portrait"], kind: "image" });
  if (portraits.length === 0) return null;
  const pick = portraits[Math.floor(Math.random() * portraits.length)];
  await sdk.media.showImage(pick, { durationMs: 5000, position: "bottom-right" });
  return pick.path;
};
```

Files import each other by relative path (`import { roll } from "./dice"`);
nothing outside `lib/` can be imported, and `sdk` and `lib` are globals, not
imports. An export name is a JavaScript identifier (at most 64 characters, no
reserved words) used by one file only, and `export default` has no name to be
called by, so use named exports. An export another file needs but the character
should not call gets an `@internal` tag (`/** @internal Roll a die. */`): the
other library functions, the behaviour hooks, event handlers and timers call it
as usual, while it is left out of the prompt and refused to the code the
character writes itself. The library is fixed: the character cannot add to it.

Library functions are the right place for anything that outlives one action:
the Makima pack ships six desktop **mini games** (`memoryGame`, `simonSays`,
`writeLines`, `whackAMole`, `reactionTest`, `slidingPuzzle`) built on
`sdk.widgets` and `sdk.media`. They show the pattern for long-running,
event-driven library code (see `makima/README.md`, "Mini games"):

- a starter takes its options — including callbacks **by library-function
  name**, `{ onLose: "punish", onWin?: "reward" }` — stores everything it needs
  in `sdk.state.session` (key `game`) and subscribes `sdk.events.on` handlers;
- handlers run later in a fresh isolate, so they close over nothing: they read
  the record back from session state and call `lib.gameLost(info)` /
  `lib.endGame(info)`, which invoke `lib[onLose]` / `lib[onWin]` with
  `{ game, event | result, attempt, mistakes, …details }`;
- pack images inside widget HTML use `{{asset:media/images/x.png}}` placeholders,
  which the host turns into loadable URLs; clicks on images shown with
  `sdk.media.showImage` arrive as `media-clicked` / `media-closed` events.

The whole folder is bundled when the pack loads, and its top-level statements
run once at the start of every run — keep them cheap, and do not call `lib`
from them. A handler a library function hands to `sdk.events.on` is stored as
its own source alone, so let it call `lib.<name>(...)` rather than a private
helper. If the folder does not build (a syntax error, an import that does not
resolve), the character has no library functions until it does; the reason is
a loader warning, and the pack still installs. A default export or a name
another file already exports is a warning too, and only that export is left
out. The caps — 50 public functions, 128 KiB in total — are advisory warnings.
Anything in `lib/` that is not a `.ts` file (a README, say), `.d.ts` files and
dotfiles are ignored. The pack editor's **Scripts** tab edits this folder.

### Moving a library from the old format

Before PR #97 a library was one function per file: `lib/<name>.ts` held an
optional first-line `// <description>` (or `// @internal <description>`), then
either a bare function expression or a module with exactly one export, and the
**file name** was the function's name. The character could also add and remove
functions itself with `lib.register` / `lib.unregister`. None of that is read
any more: an old-format file builds, but it exports nothing, so it adds nothing
to `lib`, and the loader warns about it:

```
warning: characters/luna/lib/cheer.ts: this file exports nothing and no other file imports it, so it adds nothing to lib: …
```

That warning (in the editor's **Check & publish** tab, or from `validatePack`)
lists every file still to convert. Converting is mechanical: the file name
becomes the export name, and the first-line comment becomes JSDoc.

**A bare function expression** — the common case:

```ts
// before: lib/cheer.ts
// show a picture for a mood
async (mood: string) => {
  const pic = (await sdk.pack.findAssets({ anyTags: [mood], kind: "image" }))[0];
  if (pic) await sdk.media.showImage(pic, { durationMs: 6000 });
  return Boolean(pic);
}
```

```ts
// after: lib/cheer.ts
/** show a picture for a mood */
export const cheer = async (mood: string) => {
  const pic = (await sdk.pack.findAssets({ anyTags: [mood], kind: "image" }))[0];
  if (pic) await sdk.media.showImage(pic, { durationMs: 6000 });
  return Boolean(pic);
};
```

That is: turn the `// …` first line into `/** … */`, put
`export const <file name> = ` in front of the function, and end it with `;`.
`export async function cheer(mood: string) { … }` works just as well. The JSDoc
must sit directly above the `export`: other comments that were above the
function go above the JSDoc or inside the function, since a `// note` between
the two hides the description.

**An `// @internal` helper** keeps its tag, now inside the JSDoc:
`// @internal pick a picture` becomes `/** @internal pick a picture */`.

**A module with one export.** Drop the description line into a JSDoc on the
export, and name the export after the file — before, the file name won whatever
the export was called:

```ts
// before: lib/greet.ts
// greet someone loudly
function shout(text: string) { return `${text.toUpperCase()}!`; }
export default async (name: string) => shout(`hi ${name}`);
```

```ts
// after: lib/greet.ts
function shout(text: string) { return `${text.toUpperCase()}!`; }

/** greet someone loudly */
export const greet = async (name: string) => shout(`hi ${name}`);
```

`export default` is refused now, and an `export function hello()` in
`greet.ts` used to be `lib.greet` but is now `lib.hello`: rename the export, or
change the callers.

**Calls to `lib.register` / `lib.unregister`** have nowhere to go: `lib.register`
is now just a name a library function could have, so a call fails with
`lib.register is not a function`. Take them out of behaviour scripts, and out of
any persona text that tells the character to save its own functions; ship
those functions in `lib/` instead.

**Functions a character saved itself** were written into the installed copy of
the pack, `<userData>/packs/<packId>/<version>/characters/<id>/lib/`, never
into your source folder, and they are in the old format. Copy any worth keeping
into the pack's own `lib/`, convert them as above, and reinstall — an install
replaces that folder, so they go once you do.

Once everything loads, take what the new format allows, at your own pace:

- **Split helpers back into the files that use them.** A helper that was its
  own `@internal` file only so that two functions could share it can be
  imported directly (`import { pick } from "./pick"`); one used by a single file
  can live there unexported, and then it is not on `lib` at all.
- **Group related functions** in one file, or in a sub-folder
  (`lib/games/simon.ts`): the file name no longer has to be the function name.
- **Keep calling siblings through `lib.<name>(...)`** wherever a handler is
  handed to `sdk.events.on` or `sdk.timers.runLater`: such a handler is stored
  as its own source, without the imports of the file it came from.
- **`register` and `unregister`** are ordinary function names now.

`examples/packs/makima/characters/makima/lib/` is a converted library: each
file is its old function, now `export const <name> = …`.

## 9. SDK usage example

```ts
// Show a picture, remember it, and set a reminder — the body of one action.
const pic = sdk.pack.asset("images/luna-smile.png");
await sdk.media.showImage(pic, { durationMs: 8000, position: "bottom-right" });

const shown = ((await sdk.state.get("timesShownSmile")) as number | null) ?? 0;
await sdk.state.set("timesShownSmile", shown + 1);

await sdk.timers.schedule(
  15 * 60 * 1000,
  { reason: "check whether they took a break" },
  { label: "Break check" },
);

await sdk.ui.notify("Luna", "I'll check in on you in 15 minutes.");
return { shown: shown + 1 };
```

Standard modules (v1):

| module   | permission | methods                                                                                          |
|----------|------------|--------------------------------------------------------------------------------------------------|
| `chat`   | trusted    | `emote(text)`, `history(limit)`, `setStatus(text)`                                              |
| `state`  | trusted    | `get/set/delete/keys` (per character, persistent), `session.get/set/delete/keys`                 |
| `pack`   | trusted    | `asset(path)`, `listAssets(prefix?)`, `tags()`, `readText(path)`, `info()`                       |
| `timers` | trusted    | `schedule(delayMs, payload, opts?)`, `cancel(id)`, `list()`                                      |
| `media`  | pack       | `showImage(asset, opts?)`, `playVideo(asset, opts?)`, `playAudio(asset, opts?)`, `overlay(asset, opts?)` (whole-screen, click-through), `close(id)`, `closeAll()`, `list()`, `playPlaylist(assets, { crossfadeMs, loop, volume })`, `stopPlaylist()`, `analyze(asset)` (length and bpm), `control({ action, value? })` (the user's own player), `openUri(uri)` (Spotify and music-service links only) |
| `ui`     | pack       | `notify(title, body?, { urgency?, actions? })` (buttons raise `notify-action`), `confirm(question)`, `choose(question, options[])`, `tray.setMenu(items)` (your items in the tray menu; a pick raises `tray-action`) |
| `messaging` | pack    | `notify(text, { buttons?, threadId?, attach? })` (the user's phone, else a desktop notification; a tap on a phone button raises `message-button`, no model turn), `send("phone" \| "desktop", text, opts?)`, `channels()` |
| `webcam` | pack       | `takeImage()`, `takeVideo(seconds)` — saved under `webcam/` in the character home, returned as a `source: 'home'` AssetRef that `sdk.media` can show; `motion({ durationMs })` — how much the picture moves, per second, measured on the device |
| `vision` | pack       | `look(asset, { question?, answer?, frames? })` — what a vision model sees in an image or video (a pack asset, a webcam capture, a photo in the home folder), optionally as a typed `answer`; `meta(asset)` — EXIF time, GPS and camera, read locally |
| `crypto` | pack       | `encrypt(path)`, `decrypt(path)` — one of the user's own files, in place, under a key the app manages |
| `todo`   | pack       | `add({ id?, title, notes?, due?, steps?, proof?, locked?, discreetTitle?, snooze? })`, `update(id, patch)`, `complete(id)`, `remove(id)`, `list({ open? })` — a to-do list for the user, shown under your name in the app, counted in the tray and synced to their phone (with a set timer for workout steps); their ticks, snoozes and "can't do it" come back as `todo-done`, `todo-snoozed`, `todo-declined` and `todo-opened` events |
| `toys`   | pack       | `list()`, `vibrate({ strength, durationMs, device? })`, `pattern(steps, { device?, repeat? })`, `stop(device?)`, `status()` — the user's Bluetooth toys paired with their phone companion app; off until enabled on the phone; their caps on strength and run time always win |
| `phone`  | pack       | `capture({ kind?, seconds?, facing?, overlay?, timeoutMs?, device? })` — ask the user for a photo or clip from the companion phone's own camera, signed by the phone and checked; saved under `companion/` in your home |
| `system` | pack       | `openExternal(url)`, `exec(command, args?)`, `readFile(path)`, `writeFile(path, text)`, `clipboardWrite(text)` |

`lib` is not a module: `sdk.lib` is your character's own library (§8).

Every run is limited (wall-clock timeout, CPU budget, memory, number of host
calls, log and result size), so keep scripts short and never loop forever.

## 10. Sharing a pack

Package a directory with `packDirectory(dir, "my-pack.rppack")` from `@rp/pack`
(the app exposes this in its packs view). The archive is a plain zip with
paths relative to the pack root; the app validates every entry before
extracting and refuses archives with absolute paths or `..` segments.
Installed packs live in `<userData>/packs/<packId>/<version>/`.

While you work on a pack, `rpchat --install-pack <dir|.rppack>` reinstalls it
into the running app (a relative path is taken from where you run it): the
same install as Packs → Install, over the installed version and with
`onInstall` run again, ending in a "Reinstalled <pack> <version>" toast. A new
pack, or one whose characters changed, shows the Install dialog first; errors
show as they do in the packs view. With no app running it starts the app and
then installs. It is allowed exactly when Packs → Install is: a policy that
freezes the pack store refuses it with the same message.
