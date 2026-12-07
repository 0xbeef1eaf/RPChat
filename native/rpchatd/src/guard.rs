//! The session guard: AppArmor confinement of the listed users' login sessions, generated
//! from `policy.guard` (docs/system-integration.md "Session guard").
//!
//! Everything here is pure or goes through [`GuardHooks`] (files, `apparmor_parser`, socket
//! discovery) so it is unit-tested without AppArmor; `main.rs` supplies the real hooks.
//!
//! Verified AppArmor facts the profiles rely on (sources in the docs):
//! - `pam_apparmor` calls `change_hat()` into a hat named after the user, the primary group
//!   or `DEFAULT` (`order=`), inside the profile that confines the *login helper*. So the
//!   helper (`sddm-helper`, `login`, `sshd`) carries a profile whose `^<user>` hats send every
//!   exec into `rpchat-session` and whose `^DEFAULT` hat lets everyone else run unconfined.
//!   That profile must be in *enforce* mode: a hat that does not exist makes a complain-mode
//!   `change_hat()` build a learning profile, which deadlocks the kernel (see `render`).
//! - Filesystem-path unix sockets need **two** rules, and the file rule is the weaker half.
//!   A file rule mediates `open()` on the socket node — `bind` is its `mknod` (`w` = create) —
//!   and on a kernel without fine-grained AF_UNIX mediation that is also what `connect()` is
//!   checked against (`AA_MAY_CONNECT|AA_MAY_SEND|AA_MAY_RECEIVE` = `rw`). On a kernel that
//!   advertises `network_v9/af_unix` — which is every current one — `connect()` moves to the
//!   `unix` class instead, and a profile carrying a blanket `unix,` allows it **however the
//!   file rule reads**. The `unix (connect) peer=(label=rpchat-shell)` rule these profiles
//!   carry is the right rule and does nothing without [`APPARMOR_UNIX_CLASS`], which a kernel
//!   advertising only `network_v9/af_unix` does not have — that is the coarse "may use unix
//!   sockets" mediation, with no address and no peer. There is then **no way to deny
//!   `connect()` to a filesystem socket at all**. Measured on 7.2.6, inside a loaded `enforce`
//!   profile, servers and client correctly labelled: `deny <path> rw` → `open()` EACCES,
//!   `connect()` allowed; `deny /run/rpchat/** rwklx` → same; `deny unix (connect)
//!   peer=(label=rpchat-shell)` → allowed. So the socket cannot be closed and the thing that
//!   speaks to it is closed instead — see `TableEntry::clients` — while `render` reports the
//!   gap in its residual list rather than leaving it to be discovered with `awww query`.
//! - Explicit `deny` rules are enforced even in complain mode, so audit mode uses
//!   `audit <rule>` (allowed, logged as `apparmor="AUDIT"`) and enforce mode `audit deny`.
//! - Named exec transitions take globs (`/{,**} px -> rpchat-session`), and a more specific
//!   rule (`/opt/rpchat/current/rpchat px -> rpchat-app`) coexists with `/{,**} ix`
//!   (checked with `apparmor_parser -Q`, see the test at the bottom).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ipcguard::{IpcMediation, IpcOutcome, IpcPlan, IpcRequest};
use crate::policy::{CompositorIpc, GuardMode, GuardRules, GuardShell, PluginSources, PolicyFile};

/// Where the generated profiles go.
pub const DEFAULT_PROFILE_DIR: &str = "/etc/apparmor.d";
/// Where `user@<uid>.service.d` drop-ins go.
pub const DEFAULT_UNIT_DIR: &str = "/etc/systemd/system";
/// The drop-in file name, inside `user@<uid>.service.d/`.
pub const DROPIN_NAME: &str = "rpchat-guard.conf";
/// Cached engage state (`/etc/rpchat/guard-state.json`).
pub const DEFAULT_STATE_FILE: &str = "/etc/rpchat/guard-state.json";
/// The app the `rpchat-app` profile attaches to (the system install).
pub const DEFAULT_APP_EXEC: &str = "/opt/rpchat/current/rpchat";
/// AppArmor's securityfs mount: present iff the LSM is active.
pub const APPARMOR_FS: &str = "/sys/kernel/security/apparmor";
/// Present iff the kernel has the fine-grained `unix` mediation class — the one whose rules can
/// name a socket's peer. Without it a `unix (connect) peer=(label=…)` rule compiles, loads and
/// mediates nothing, which is why [`render`] reports the wallpaper IPC as unguarded rather than
/// pretending. `network_v9/af_unix` is *not* this: that is the coarse "may use unix sockets"
/// mediation, with no address and no peer.
pub const APPARMOR_UNIX_CLASS: &str = "/sys/kernel/security/apparmor/features/unix";
/// Profile names, in load order.
pub const PROFILE_NAMES: [&str; 6] = [
    "rpchat-session",
    "rpchat-app",
    "rpchat-shell",
    "rpchat-compositor",
    "rpchat-systemd-run",
    "rpchat-login",
];
/// Login helpers the guard attaches its hats to when `guard.loginHelpers` is absent (those
/// that exist on the box). Arch first, then Debian/Ubuntu spellings.
pub const KNOWN_LOGIN_HELPERS: [&str; 8] = [
    "/usr/lib/sddm/sddm-helper",
    "/usr/lib/x86_64-linux-gnu/sddm/sddm-helper",
    "/usr/libexec/sddm-helper",
    "/usr/bin/greetd",
    "/usr/sbin/greetd",
    "/usr/bin/login",
    "/usr/sbin/sshd",
    "/usr/bin/sshd",
];
/// PAM files that must carry the `pam_apparmor.so` session line (Arch, then Debian/Ubuntu).
pub const PAM_FILES: [&str; 2] = ["/etc/pam.d/system-login", "/etc/pam.d/common-session"];
/// One `guard-attempt` event per target at most this often.
pub const ATTEMPT_RATE_LIMIT: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// Shell and compositor table
// ---------------------------------------------------------------------------

/// What a table row describes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Owner {
    Shell,
    Compositor,
}

/// A desktop shell, wallpaper daemon or compositor the guard knows: where its binary lives,
/// its process name(s), the filesystem sockets it listens on and the files it persists to.
/// Socket and file globs use `@{run}` (`/run`) and `@{HOME}` (`/home/*/`, `/root/`) as defined
/// at the top of every generated profile; `[0-9]*` stands for the uid directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TableEntry {
    pub id: &'static str,
    pub owner: Owner,
    /// The binaries that *serve*: they transition into `rpchat-shell`.
    pub binaries: &'static [&'static str],
    /// Binaries of this row that are only ever clients — they exist to drive the daemon and
    /// nothing else, so a guarded session is denied them outright. Empty when the project ships
    /// one binary for both jobs (`noctalia` is the shell *and* `noctalia msg`), because a path
    /// rule cannot tell those apart and denying it would stop the shell from starting.
    pub clients: &'static [&'static str],
    pub comm: &'static [&'static str],
    pub sockets: &'static [&'static str],
    /// Config/state paths only the owner may write (the wallpaper persists here).
    pub files: &'static [&'static str],
}

/// Noctalia v5 (`src/ipc/ipc_service.cpp`: `$XDG_RUNTIME_DIR/noctalia-$WAYLAND_DISPLAY.sock`;
/// state `$XDG_STATE_HOME/noctalia/settings.toml`, config `$XDG_CONFIG_HOME/noctalia/*.toml`).
pub const NOCTALIA: TableEntry = TableEntry {
    id: "noctalia",
    owner: Owner::Shell,
    binaries: &["/usr/bin/noctalia", "/usr/local/bin/noctalia"],
    // `noctalia msg …` is the same binary as the shell, so it cannot be denied by path.
    clients: &[],
    comm: &["noctalia"],
    sockets: &["@{run}/user/[0-9]*/noctalia-*.sock"],
    // Only what actually carries the wallpaper, not the whole tree. Verified against a v5
    // install: `~/.local/state/noctalia/settings.toml` holds `[wallpaper] directory` and
    // `[wallpaper.default|last|monitors.<output>] path`; `~/.config/noctalia/settings.json`
    // holds the wallpaper options and `hooks.wallpaperChange`, a command run on every change.
    // Everything else under those directories — community-palettes/, community-templates/,
    // colorschemes/, colors.json, the caches and the history files — is data the shell fetches
    // through a child process, and that child lands in `rpchat-session` (the shell sends its
    // children back). Denying the whole tree therefore broke the shell's own palette and
    // template updates for no gain, so it is scoped to the files that matter.
    //
    // Plugins stay denied: they are QML/JS/sh executed *inside* the shell, which may write
    // settings.toml, so a writable plugin tree is only a slower way to set the wallpaper. The
    // cost is that plugin self-update stops working under enforce; the cost of the alternative
    // is the guard.
    //
    // That includes `~/.local/state/noctalia/plugins/sources/<name>/repo`, the `--no-checkout`
    // git repos of the plugin catalogues. Noctalia refreshes them in the background with `git`
    // as a child process — which lands in `rpchat-session`, so under enforce it is denied
    // (`.git/config.lock`). They are not harmless data like the palettes: installs and plugin
    // auto-update (`plugins.auto_update`) copy from those repos into `~/.config/noctalia/plugins/`,
    // so a session that may write them can plant a commit that the shell installs and runs.
    // `guard.noctaliaPluginSources: "allow"` trades that away on request: `render` swaps
    // [`NOCTALIA_PLUGIN_STATE`] for [`NOCTALIA_PLUGIN_STATE_BUT_SOURCES`], which keeps the rest
    // of the plugin state protected, and the residual list discloses it.
    files: &[
        "@{HOME}/.local/state/noctalia/settings.toml",
        "@{HOME}/.config/noctalia/settings.json",
        "@{HOME}/.config/noctalia/plugins/**",
        "@{HOME}/.config/noctalia/plugins.json",
        NOCTALIA_PLUGIN_STATE,
        "@{HOME}/.local/state/noctalia/plugin-cache/**",
    ],
};
/// Noctalia's plugin state, in both noctalia rows' `files`. `sources/` under it holds the plugin
/// catalogue checkouts that `guard.noctaliaPluginSources` may open up.
pub const NOCTALIA_PLUGIN_STATE: &str = "@{HOME}/.local/state/noctalia/plugins/**";

/// [`NOCTALIA_PLUGIN_STATE`] minus `plugins/sources/**`, for `guard.noctaliaPluginSources:
/// "allow"`. AppArmor has no "except" for a glob, and a deny rule always wins over an allow, so
/// the hole is made by never naming `sources/`: the files directly in `plugins/`, then every
/// subdirectory whose name differs from `sources` — at its first differing character
/// (`s[^o]*`), by being a strict prefix of it (`{s,…,source}`), or by being longer (`sources?*`).
///
/// A path under `plugins/sources/` cannot match any of these: at each position the bracket
/// excludes exactly the character `sources` has there. Whether `[^x]` may also match `/` does not
/// matter — that only adds subtrees of the prefix names, which are protected anyway. `plugins/*`
/// also covers a *file or symlink* named `sources`, so the directory cannot be swapped for a
/// link pointing elsewhere; `*` never matches `/`, so it does not reach inside the directory.
pub const NOCTALIA_PLUGIN_STATE_BUT_SOURCES: [&str; 10] = [
    "@{HOME}/.local/state/noctalia/plugins/*",
    "@{HOME}/.local/state/noctalia/plugins/[^s]*/**",
    "@{HOME}/.local/state/noctalia/plugins/s[^o]*/**",
    "@{HOME}/.local/state/noctalia/plugins/so[^u]*/**",
    "@{HOME}/.local/state/noctalia/plugins/sou[^r]*/**",
    "@{HOME}/.local/state/noctalia/plugins/sour[^c]*/**",
    "@{HOME}/.local/state/noctalia/plugins/sourc[^e]*/**",
    "@{HOME}/.local/state/noctalia/plugins/source[^s]*/**",
    "@{HOME}/.local/state/noctalia/plugins/sources?*/**",
    "@{HOME}/.local/state/noctalia/plugins/{s,so,sou,sour,sourc,source}/**",
];

/// Quickshell (Noctalia v4 and other shells): `$XDG_RUNTIME_DIR/quickshell/by-id/<id>/ipc.sock`
/// (`src/core/paths.cpp`, `src/ipc/ipc.cpp`).
pub const QUICKSHELL: TableEntry = TableEntry {
    id: "quickshell",
    owner: Owner::Shell,
    binaries: &["/usr/bin/quickshell", "/usr/bin/qs"],
    // `qs -c <config> ipc call …` — the shell binary again.
    clients: &[],
    comm: &["quickshell", "qs"],
    sockets: &["@{run}/user/[0-9]*/quickshell/**"],
    // Quickshell's own config is QML (code), so it stays whole; the noctalia half is scoped
    // the same way as the v5 row above.
    files: &[
        "@{HOME}/.config/quickshell/**",
        "@{HOME}/.local/state/quickshell/**",
        "@{HOME}/.local/state/noctalia/settings.toml",
        "@{HOME}/.config/noctalia/settings.json",
        "@{HOME}/.config/noctalia/plugins/**",
        "@{HOME}/.config/noctalia/plugins.json",
        NOCTALIA_PLUGIN_STATE,
    ],
};
/// hyprpaper: `$XDG_RUNTIME_DIR/hypr/<instance>/.hyprpaper.sock` (`hyprctl hyprpaper …`).
pub const HYPRPAPER: TableEntry = TableEntry {
    id: "hyprpaper",
    owner: Owner::Shell,
    binaries: &["/usr/bin/hyprpaper"],
    // Driven through `hyprctl hyprpaper …`, which is the compositor's client, not this row's.
    clients: &[],
    comm: &["hyprpaper"],
    sockets: &["@{run}/user/[0-9]*/hypr/*/.hyprpaper.sock"],
    files: &["@{HOME}/.config/hypr/hyprpaper.conf"],
};
/// swww / awww — one row, because they are the same project: swww was renamed to awww, whose
/// package declares `Provides: swww` and `Replaces: swww` but ships **no** swww-named binaries.
/// A row that matched only the old names would silently guard nothing: the daemon would run
/// unconfined while the wallpaper still worked and the audit log stayed empty, which is the one
/// failure of this guard that looks exactly like success.
///
/// Sockets: awww uses `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY-awww-daemon[.<namespace>].sock`
/// (verified against 0.12.1); swww used `$XDG_RUNTIME_DIR/swww-$WAYLAND_DISPLAY.sock`, and
/// `/tmp/swww/` before that. The current wallpaper is cached under `~/.cache/{swww,awww}/`.
pub const SWWW: TableEntry = TableEntry {
    id: "swww",
    owner: Owner::Shell,
    binaries: &["/usr/bin/swww-daemon", "/usr/bin/awww-daemon"],
    // The one row where the two jobs are separate binaries, so the client half can be taken
    // away: `awww img <path>` is the whole of the "set the wallpaper from a terminal" case.
    clients: &["/usr/bin/swww", "/usr/bin/awww"],
    comm: &["swww-daemon", "swww", "awww-daemon", "awww"],
    sockets: &[
        "@{run}/user/[0-9]*/swww-*.sock",
        "@{run}/user/[0-9]*/*-awww-daemon*.sock",
        "/tmp/swww/**",
    ],
    files: &["@{HOME}/.cache/swww/**", "@{HOME}/.cache/awww/**"],
};
/// Hyprland: `.socket.sock` (requests) and `.socket2.sock` (events) under
/// `$XDG_RUNTIME_DIR/hypr/<signature>/`.
pub const HYPRLAND: TableEntry = TableEntry {
    id: "hyprland",
    owner: Owner::Compositor,
    binaries: &["/usr/bin/Hyprland", "/usr/bin/hyprland"],
    clients: &[],
    comm: &["Hyprland", "hyprland"],
    sockets: &[
        "@{run}/user/[0-9]*/hypr/*/.socket.sock",
        "@{run}/user/[0-9]*/hypr/*/.socket2.sock",
    ],
    files: &[],
};
pub const SWAY: TableEntry = TableEntry {
    id: "sway",
    owner: Owner::Compositor,
    binaries: &["/usr/bin/sway"],
    clients: &[],
    comm: &["sway"],
    sockets: &["@{run}/user/[0-9]*/sway-ipc.*.sock"],
    files: &[],
};
pub const NIRI: TableEntry = TableEntry {
    id: "niri",
    owner: Owner::Compositor,
    binaries: &["/usr/bin/niri"],
    clients: &[],
    comm: &["niri"],
    sockets: &["@{run}/user/[0-9]*/niri.*.sock"],
    files: &[],
};
pub const SHELLS: [TableEntry; 4] = [NOCTALIA, QUICKSHELL, HYPRPAPER, SWWW];
pub const COMPOSITORS: [TableEntry; 3] = [HYPRLAND, SWAY, NIRI];

pub fn shell_entry(shell: GuardShell) -> Option<&'static TableEntry> {
    match shell {
        GuardShell::Noctalia => Some(&NOCTALIA),
        GuardShell::Quickshell => Some(&QUICKSHELL),
        GuardShell::Hyprpaper => Some(&HYPRPAPER),
        GuardShell::Swww | GuardShell::Awww => Some(&SWWW),
        GuardShell::Auto | GuardShell::None => None,
    }
}

/// The table row a process name belongs to, if any.
pub fn classify_comm(comm: &str) -> Option<&'static TableEntry> {
    SHELLS
        .iter()
        .chain(COMPOSITORS.iter())
        .find(|e| e.comm.contains(&comm))
}

// ---------------------------------------------------------------------------
// Plan: what the profiles are generated from
// ---------------------------------------------------------------------------

/// A listening filesystem socket a table process owns **right now**: the concrete path and the
/// pid that serves it.
///
/// This is discovery's raw output, and unlike [`DiscoveredSocket`] it is never cached. A path,
/// an inode and a pid are only true for as long as the process holding them lives, and the IPC
/// guard keys on exactly those — see `ipcguard.rs`. The generalised glob the AppArmor profiles
/// need is derived from it by [`resolve_context`].
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct ServedSocket {
    pub path: String,
    pub owner: Owner,
    /// Which table entry the owning process matched (`noctalia`, `hyprland`, …).
    pub entry: String,
    /// The process serving it, for its cgroup (the IPC guard's allow-list).
    pub pid: i32,
}

/// A socket found by discovery (or cached from an earlier run), already generalised.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct DiscoveredSocket {
    pub glob: String,
    pub owner: Owner,
    /// Which table entry the owning process matched (`noctalia`, `hyprland`, …).
    pub entry: String,
}

/// Everything besides the policy that the profile text depends on, resolved by the caller.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GuardContext {
    /// `app.users`.
    pub users: Vec<String>,
    /// The app binary (`rpchat-app` attaches to it).
    pub app_exec: String,
    /// Login helpers present on the box (or from the policy), absolute paths.
    pub login_helpers: Vec<String>,
    /// The resolved shell rows (a bar with its own IPC socket and a wallpaper daemon are
    /// commonly both present; each needs its socket guarded).
    pub shells: Vec<&'static TableEntry>,
    /// Compositors present on the box.
    pub compositors: Vec<&'static TableEntry>,
    /// `abi/4.0` when `/etc/apparmor.d/abi/4.0` exists, else `abi/3.0`, else none.
    pub abi: Option<String>,
    /// The kernel has [`APPARMOR_UNIX_CLASS`]. When it does not, the `unix` rules these profiles
    /// carry are inert and the wallpaper IPC is not actually guarded — said out loud in the
    /// residual list rather than left for someone to discover with `awww query`.
    pub unix_class: bool,
    /// Sockets discovered at runtime or cached.
    pub discovered: Vec<DiscoveredSocket>,
    /// The concrete sockets discovery found on this pass, for the IPC guard. Not cached.
    pub served: Vec<ServedSocket>,
    /// What the BPF LSM IPC guard managed to do on this pass; drives the residual lines about
    /// `connect()` mediation (see [`crate::ipcguard::residual`]).
    pub ipc: IpcOutcome,
    /// `app.users` that resolve to a uid, with it — the `user@<uid>.service` drop-ins.
    pub user_uids: Vec<(String, u32)>,
    pub daemon_version: String,
}

/// A `user@<uid>.service` drop-in that puts the user's whole systemd session into
/// `rpchat-session`.
///
/// Without it the guard reaches only what the login helper exec'd. `systemd --user` is started
/// by PID 1, so on a systemd-managed desktop (uwsm, GNOME, KDE) the compositor and every
/// terminal under it stay unconfined however well the hats work. `AppArmorProfile=` makes PID 1
/// do the transition instead, and everything the user manager starts inherits it.
///
/// The value is written with a **leading `-`**. Without it, a `user@<uid>.service` whose profile
/// is not loaded fails to start — which is every boot before `rpchatd` has engaged, and every
/// boot after someone unloads the profiles by hand. That failure mode is "this user cannot log
/// in at all", so the profile is optional by construction: `-` means apply it when it exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionDropin {
    pub user: String,
    pub uid: u32,
    pub text: String,
}

impl SessionDropin {
    /// `<unit_dir>/user@<uid>.service.d/rpchat-guard.conf`.
    pub fn path(&self, unit_dir: &Path) -> PathBuf {
        unit_dir
            .join(format!("user@{}.service.d", self.uid))
            .join(DROPIN_NAME)
    }
}

/// One generated profile file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileFile {
    pub name: &'static str,
    pub text: String,
}

impl ProfileFile {
    pub fn path(&self, dir: &Path) -> PathBuf {
        dir.join(self.name)
    }
}

/// The rendered plan: the files plus a hash identifying policy + context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardPlan {
    pub hash: String,
    pub files: Vec<ProfileFile>,
    /// `user@<uid>.service.d/rpchat-guard.conf`, one per listed user.
    pub dropins: Vec<SessionDropin>,
    pub residual: Vec<String>,
    pub shells: Vec<&'static str>,
    pub compositors: Vec<&'static str>,
}

fn quote_hat(name: &str) -> String {
    if name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
    {
        name.to_string()
    } else {
        format!("\"{}\"", name.replace('"', ""))
    }
}

/// `~/x` → `@{HOME}/x`; other paths as written.
pub fn normalise_glob(p: &str) -> String {
    if let Some(rest) = p.strip_prefix("~/") {
        format!("@{{HOME}}/{rest}")
    } else {
        p.to_string()
    }
}

/// Everything a permissive profile allows besides files: every mediation class the parser
/// knows, so nothing the session does trips over a missing rule.
const ALLOW_CLASSES: &str = "  capability,\n  network,\n  unix,\n  dbus,\n  signal,\n  ptrace,\n  mount,\n  umount,\n  pivot_root,\n  userns,\n  mqueue,\n  io_uring,\n  change_profile,\n";
/// The same, indented for a hat body.
const HAT_CLASSES: &str = "    capability,\n    network,\n    unix,\n    dbus,\n    signal,\n    ptrace,\n    mount,\n    umount,\n    pivot_root,\n    userns,\n    mqueue,\n    io_uring,\n    change_profile,\n";

fn header(hash: &str, version: &str, name: &str, abi: Option<&str>) -> String {
    let mut s = format!(
        "# {name} — generated by rpchatd {version} for the rpchat session guard; do not edit\n# rpchat-guard {hash}\n# Reloaded by rpchatd whenever /etc/rpchat/policy.json changes; `apparmor_parser -R` removes it.\n"
    );
    if let Some(abi) = abi {
        s.push_str(&format!("abi <{abi}>,\n"));
    }
    s.push_str("@{run}=/run /var/run\n@{HOME}=/home/*/ /root/\n\n");
    s
}

/// Everything the policy seal lives in. A guarded session may not go near any of it: the TOTP
/// secret is in `policy.seal`, and reading it is as good as owning the lock.
pub const SEALED_PATHS: [&str; 6] = [
    "/etc/rpchat/**",
    "/var/lib/rpchat/**",
    "/usr/local/libexec/rpchat/**",
    "/run/rpchat/**",
    "/etc/systemd/system/rpchatd.service",
    "/etc/systemd/system/rpchatd.service.d/**",
];

/// rpchat's own data: Electron's `userData` for the `@rp/desktop` app (`~/.config/@rp/desktop` —
/// characters, packs, settings, the conversation store, the crypto log), and the `@rp` directory
/// around it. `guard.protectAppData` lets the session read all of it and write none of it; only
/// `rpchat-app`, which is `file,` and so untouched by these rules, may change it.
///
/// `@{HOME}/.config/` is here for one permission only: without it, `mv ~/.config ~/c`, an edit
/// under `~/c/@rp/`, and `mv ~/c ~/.config` walks around every rule below it, because AppArmor
/// mediates the path a file has *now*. Creating things inside `~/.config` checks the new file's
/// path, not this one, so the rest of the session's config stays writable; what is lost is
/// renaming, removing or `chmod`ing the directory itself.
pub const APP_DATA_PATHS: [&str; 2] = ["@{HOME}/.config/", "@{HOME}/.config/@rp/**"];

/// The binaries that would put a shell outside this profile, or undo the lock from inside it.
///
/// `sudo` is deliberately **not** here: a `sudo` child is a child, so it stays in the profile and
/// gains nothing. `run0` and `machinectl` are different — they ask PID 1 (or the machine manager)
/// to start the shell, so it is born outside the confinement, which is exactly the hole `sudo`
/// does not open. `chattr` and the AppArmor tools are here because they undo the other two
/// layers. Both spellings of each path are listed: distributions disagree about `/usr/bin` and
/// `/usr/sbin`, and a rule for a path that does not exist costs nothing.
///
/// `systemd-run` is **not** here either, and it used to be. See [`SYSTEMD_RUN_BINARIES`]: only
/// its system-manager half is an escape, and denying the binary outright broke every
/// uwsm-launched desktop.
///
/// `bpftool` is here for the same reason `apparmor_parser` is: `bpftool link detach` or an
/// `rm` through a bpffs it can mount undoes the IPC guard (`ipcguard.rs`) exactly the way
/// `apparmor_parser -R` undoes the profiles.
pub const ESCAPE_BINARIES: [&str; 14] = [
    "/usr/bin/run0",
    "/bin/run0",
    "/usr/bin/machinectl",
    "/usr/bin/pkexec",
    "/bin/pkexec",
    "/usr/bin/chattr",
    "/usr/sbin/chattr",
    "/bin/chattr",
    "/usr/bin/apparmor_parser",
    "/usr/sbin/apparmor_parser",
    "/usr/bin/aa-teardown",
    "/usr/sbin/aa-teardown",
    "/usr/bin/bpftool",
    "/usr/sbin/bpftool",
];

/// `systemd-run`, which gets its own profile ([`SYSTEM_MANAGER_TRANSPORTS`]) rather than a deny.
///
/// It looks like `run0` and it is not. Which half runs the command decides:
///
/// - `systemd-run --user` asks `systemd --user` to start it — and the user manager is itself
///   confined, by the `user@<uid>.service.d` drop-in this guard writes. What it starts is exec'd
///   from inside `rpchat-session` and inherits it. Nothing is gained.
/// - `systemd-run --scope` does not ask anyone: it registers the scope over D-Bus, moves itself
///   into the new cgroup and `exec`s the command in its own process, so the command inherits
///   whatever confined `systemd-run`.
/// - `systemd-run` with neither flag asks the **system** manager, and PID 1 is unconfined. That
///   one is a real escape, and it is the one this profile takes away.
///
/// AppArmor cannot read argv, so the split is made by transport instead: the profile denies the
/// system bus and the system manager's private socket, which is how the system-manager half
/// talks and the other two halves never do.
///
/// The cost of getting this wrong was not theoretical. `uwsm app -- <shell>` — how a
/// systemd-managed Hyprland, sway or niri session starts everything, including the bar and the
/// wallpaper daemon — is `systemd-run --user --scope` underneath. Denying the binary meant the
/// shell never launched under `enforce`, while a wallpaper daemon started from XDG autostart
/// (a real unit, no `systemd-run`) came up fine: the desktop lost its bar and kept its
/// wallpaper, which reads as "the guard broke the shell" rather than "the guard blocked an
/// escape".
pub const SYSTEMD_RUN_BINARIES: [&str; 2] = ["/usr/bin/systemd-run", "/bin/systemd-run"];

/// How `systemd-run` reaches the **system** manager: the system bus and PID 1's private socket.
/// Denied inside `rpchat-systemd-run`, so `--user` and `--scope` work and the escape does not.
pub const SYSTEM_MANAGER_TRANSPORTS: [&str; 2] =
    ["@{run}/dbus/system_bus_socket", "@{run}/systemd/private"];

/// The `unix` class half of the wallpaper lock: what stops a client reaching the shell on a
/// kernel with fine-grained AF_UNIX mediation, where the file rule no longer covers `connect()`.
///
/// **By label, not by address.** `addr=` cannot name a filesystem socket at all — the parser
/// rejects one outright (`unix rule: invalid value for addr='/run/user/1000/extra.sock'`),
/// because the conditional exists for abstract names. What is left is the peer's profile, and
/// for these sockets that is exactly right: `rpchat-shell` serves its IPC sockets and nothing
/// else, so "may not connect to anything the shell serves" and "may not connect to the shell's
/// sockets" are the same sentence.
///
/// This is why the compositor half of the guard has no equivalent (see `render`'s residual
/// list): `rpchat-compositor` serves the Wayland display and the X11 sockets alongside its
/// control socket, so the same rule aimed at it would cut every graphical client in the session.
///
/// Only `connect` — not `send`/`receive`, which are matched against the peer of an *established*
/// connection and would cut the shell's replies to a client it legitimately accepted.
fn unix_connect_shell() -> String {
    "unix (connect) peer=(label=rpchat-shell)".to_string()
}

/// `audit <rule>` in audit mode (allowed, logged), `audit deny <rule>` in enforce mode.
fn guarded(mode: GuardMode, rule: &str) -> String {
    match mode {
        GuardMode::Enforce => format!("  audit deny {rule},\n"),
        _ => format!("  audit {rule},\n"),
    }
}

/// [`guarded`] for a rule whose permissions include exec, which the two modes have to spell
/// differently. An **allow** rule — what audit mode emits — must say how the exec transitions:
/// a bare `x` is a parse error (`Invalid perms, 'x' must be preceded by exec qualifier`). A
/// **deny** rule must not, because a denied exec has no transition to describe. So audit mode
/// allows the exec with `ix` and logs it, which is what audit mode means for every other rule
/// here too, and enforce mode denies it outright.
fn guarded_exec(mode: GuardMode, path: &str, perms: &str) -> String {
    match mode {
        GuardMode::Enforce => format!("  audit deny {path} {perms},\n"),
        _ => format!("  audit {path} {},\n", perms.replace('x', "ix")),
    }
}

fn flags(extra: &[&str]) -> String {
    let mut all = vec!["attach_disconnected"];
    all.extend_from_slice(extra);
    format!("flags=({})", all.join(","))
}

/// Render the profiles for `rules` in `ctx`. Pure. `rules.mode` must not be `Off`.
pub fn render(rules: &GuardRules, ctx: &GuardContext) -> GuardPlan {
    let mode = rules.mode;
    let audit = mode == GuardMode::Audit;
    let session_flags = if audit {
        flags(&["complain"])
    } else {
        flags(&[])
    };
    let abi = ctx.abi.as_deref();

    // --- what is guarded ---------------------------------------------------------------
    let mut deny_sockets: BTreeSet<String> = BTreeSet::new();
    let mut deny_files: BTreeSet<String> = BTreeSet::new();
    let mut shell_sockets: BTreeSet<String> = BTreeSet::new();
    let mut compositor_sockets: BTreeSet<String> = BTreeSet::new();
    if rules.wallpaper {
        for shell in &ctx.shells {
            for s in shell.sockets {
                shell_sockets.insert((*s).to_string());
            }
            for f in shell.files {
                if *f == NOCTALIA_PLUGIN_STATE
                    && rules.noctalia_plugin_sources == PluginSources::Allow
                {
                    deny_files.extend(
                        NOCTALIA_PLUGIN_STATE_BUT_SOURCES
                            .iter()
                            .map(|p| (*p).to_string()),
                    );
                } else {
                    deny_files.insert((*f).to_string());
                }
            }
        }
    }
    if rules.compositor_ipc != CompositorIpc::Allow {
        for c in &ctx.compositors {
            for s in c.sockets {
                compositor_sockets.insert((*s).to_string());
            }
        }
    }
    for d in &ctx.discovered {
        if never_guard(&d.glob) {
            continue;
        }
        match d.owner {
            Owner::Shell if rules.wallpaper && ctx.shells.iter().any(|s| s.id == d.entry) => {
                shell_sockets.insert(d.glob.clone());
            }
            Owner::Compositor if rules.compositor_ipc != CompositorIpc::Allow => {
                compositor_sockets.insert(d.glob.clone());
            }
            _ => {}
        }
    }
    for s in &rules.extra_deny_sockets {
        deny_sockets.insert(normalise_glob(s));
    }
    for p in &rules.extra_deny_paths {
        deny_files.insert(normalise_glob(p));
    }
    // Kept apart from `deny_files` until the profiles are written: the shell may keep its own
    // config writable, but it has no more business in rpchat's data than a terminal does.
    let mut deny_app_data: BTreeSet<String> = BTreeSet::new();
    if rules.protect_app_data {
        for p in APP_DATA_PATHS {
            deny_app_data.insert((*p).to_string());
        }
    }
    deny_files.extend(deny_app_data.iter().cloned());
    // A sealed policy: the session loses the directories the seal lives in outright — read as
    // well as write, because the secret is in there and reading it is enough to mint codes.
    let mut deny_all: BTreeSet<String> = BTreeSet::new();
    if rules.protect_policy {
        for p in SEALED_PATHS {
            deny_all.insert((*p).to_string());
        }
    }
    // `guard.allowBinaries` is the admin saying "this one leaves the confinement", so it wins
    // over every rule this function would otherwise write for the same path. It has to: two
    // exec rules for one path with different transitions is not a conflict AppArmor resolves,
    // it is `profile has merged rule with conflicting x modifiers` and the whole guard fails to
    // load — a policy the settings UI happily accepts, turning the guard off at the next login.
    // (A `deny` and a `ux` for one path do parse, but then the deny silently wins and the
    // escape hatch does nothing, which is the same trap wearing a quieter face.)
    let unconfined: BTreeSet<&str> = rules.allow_binaries.iter().map(String::as_str).collect();
    let mut deny_exec: BTreeSet<String> = BTreeSet::new();
    if rules.deny_escapes {
        for b in ESCAPE_BINARIES {
            if !unconfined.contains(b) {
                deny_exec.insert((*b).to_string());
            }
        }
    }
    deny_sockets.extend(shell_sockets.iter().cloned());
    deny_sockets.extend(compositor_sockets.iter().cloned());

    let shell_profile = rules.wallpaper && !ctx.shells.is_empty();
    let compositor_profile =
        rules.compositor_ipc != CompositorIpc::Allow && !ctx.compositors.is_empty();
    // `systemd-run` keeps working, in its own profile, whenever escapes are denied at all.
    let systemd_run_profile =
        rules.deny_escapes && SYSTEMD_RUN_BINARIES.iter().any(|b| !unconfined.contains(b));

    // --- exec transitions shared by session, shell and compositor -------------------
    let mut exits = String::new();
    let exit = |path: &str, rule: String, exits: &mut String| {
        if !unconfined.contains(path) {
            exits.push_str(&rule);
        }
    };
    exit(
        &ctx.app_exec,
        format!("  {} px -> rpchat-app,\n", ctx.app_exec),
        &mut exits,
    );
    if shell_profile {
        for b in ctx.shells.iter().flat_map(|s| s.binaries.iter()) {
            exit(b, format!("  {b} px -> rpchat-shell,\n"), &mut exits);
        }
    }
    if compositor_profile {
        for c in &ctx.compositors {
            for b in c.binaries {
                exit(b, format!("  {b} px -> rpchat-compositor,\n"), &mut exits);
            }
        }
    }
    if systemd_run_profile {
        for b in SYSTEMD_RUN_BINARIES {
            exit(b, format!("  {b} px -> rpchat-systemd-run,\n"), &mut exits);
        }
    }
    // The client half of a wallpaper daemon, taken away from every profile that is not the app —
    // but **only when `connect()` is not mediated at all**.
    //
    // It was the only lever left when the socket could not be closed: deny the thing that speaks
    // to it instead. A low wall by construction (see the residual list), and it has a cost that
    // is not theoretical — `awww-daemon` runs `/usr/bin/awww` through `sh` as part of its own
    // startup, so denying the path stops the wallpaper daemon restoring the wallpaper it had:
    //
    //     awww-daemon[1532]: sh: line 1: /usr/bin/awww: Permission denied
    //
    // Once `connect()` really is mediated — the BPF program of `ipcguard.rs`, or AppArmor's
    // `unix` class on a kernel that has one — the wall is somewhere better and this one is pure
    // cost. The daemon's own `awww` keeps working because it inherits the daemon's cgroup, which
    // is in the IPC guard's allow-list for exactly this reason; a terminal's `awww` is in a
    // different cgroup and is refused at `connect()` instead of at `exec`.
    let deny_clients = shell_profile
        && crate::ipcguard::effective_mediation(&ctx.ipc, ctx.unix_class) == IpcMediation::None;
    if deny_clients {
        for b in ctx.shells.iter().flat_map(|s| s.clients.iter()) {
            exit(b, guarded_exec(mode, b, "x"), &mut exits);
        }
    }
    for b in &rules.allow_binaries {
        exits.push_str(&format!("  {b} ux,\n"));
    }

    // --- the guarded rules (session; shell/compositor get the parts that apply) -------
    let mut guard_rules = String::new();
    for p in &deny_all {
        guard_rules.push_str(&guarded_exec(mode, p, "rwklx"));
    }
    for b in &deny_exec {
        guard_rules.push_str(&guarded_exec(mode, b, "x"));
    }
    for s in &deny_sockets {
        guard_rules.push_str(&guarded(mode, &format!("{s} rw")));
    }
    if shell_profile {
        guard_rules.push_str(&guarded(mode, &unix_connect_shell()));
    }
    for f in &deny_files {
        guard_rules.push_str(&guarded(mode, &format!("{f} wl")));
    }
    if rules.protect_app {
        guard_rules.push_str(&guarded(mode, "signal (send) peer=rpchat-app"));
        guard_rules.push_str(&guarded(mode, "ptrace (trace) peer=rpchat-app"));
    }

    // The same rules for a profile whose catch-all is `px -> rpchat-session` rather than `ix`.
    // Two differences, both forced by the parser: the sealed paths lose the `x` and the denied
    // binaries are dropped entirely, because an exec-shaped rule for a path the catch-all sends
    // through `px` is `conflicting x modifiers` and the profile does not load. Nothing is given
    // away — every exec from such a profile lands in rpchat-session, which denies both.
    let mut relay_rules = String::new();
    for p in &deny_all {
        relay_rules.push_str(&guarded(mode, &format!("{p} rwkl")));
    }
    for s in &deny_sockets {
        relay_rules.push_str(&guarded(mode, &format!("{s} rw")));
    }
    if shell_profile {
        relay_rules.push_str(&guarded(mode, &unix_connect_shell()));
    }
    for f in &deny_files {
        relay_rules.push_str(&guarded(mode, &format!("{f} wl")));
    }
    if rules.protect_app {
        relay_rules.push_str(&guarded(mode, "signal (send) peer=rpchat-app"));
        relay_rules.push_str(&guarded(mode, "ptrace (trace) peer=rpchat-app"));
    }

    let mut files = Vec::new();

    // rpchat-session: everything the user could do before, minus the guarded parts.
    let mut session = String::new();
    session.push_str(&format!(
        "profile rpchat-session {session_flags} {{\n{ALLOW_CLASSES}  /{{,**}} mrwlk,\n  /{{,**}} ix,\n"
    ));
    session.push_str(&exits);
    session.push_str(&guard_rules);
    session.push_str("}\n");
    files.push(ProfileFile {
        name: "rpchat-session",
        text: session,
    });

    // rpchat-app: everything; children inherit; the session cannot signal or trace it.
    let mut app = String::new();
    app.push_str(&format!(
        "profile rpchat-app {} {} {{\n{ALLOW_CLASSES}  file,\n",
        ctx.app_exec,
        flags(&[])
    ));
    if rules.protect_app {
        for peer in ["rpchat-session", "rpchat-shell", "rpchat-compositor"] {
            if peer == "rpchat-shell" && !shell_profile {
                continue;
            }
            if peer == "rpchat-compositor" && !compositor_profile {
                continue;
            }
            app.push_str(&guarded(mode, &format!("signal (receive) peer={peer}")));
            app.push_str(&guarded(mode, &format!("ptrace (tracedby) peer={peer}")));
        }
    }
    app.push_str("}\n");
    files.push(ProfileFile {
        name: "rpchat-app",
        text: app,
    });

    // rpchat-shell: serves its socket (w = bind) but cannot connect to it (needs r); keeps
    // its config/state writable; children go back to the session.
    if shell_profile {
        let mut shell = String::new();
        shell.push_str(&format!(
            "profile rpchat-shell {session_flags} {{\n{ALLOW_CLASSES}  /{{,**}} mrwlk,\n  /{{,**}} px -> rpchat-session,\n"
        ));
        shell.push_str(&exits);
        for s in &shell_sockets {
            shell.push_str(&guarded(mode, &format!("{s} r")));
        }
        // The shell may serve its socket and reach none of them, its own included — `accept` is
        // not `connect`, so this costs the server nothing and is what stops `<shell> msg` and a
        // bar driving a wallpaper daemon.
        shell.push_str(&guarded(mode, &unix_connect_shell()));
        if rules.compositor_ipc == CompositorIpc::Deny {
            for s in &compositor_sockets {
                shell.push_str(&guarded(mode, &format!("{s} rw")));
            }
        }
        for s in &rules.extra_deny_sockets {
            shell.push_str(&guarded(mode, &format!("{} rw", normalise_glob(s))));
        }
        for f in &deny_app_data {
            shell.push_str(&guarded(mode, &format!("{f} wl")));
        }
        if rules.protect_app {
            shell.push_str(&guarded(mode, "signal (send) peer=rpchat-app"));
            shell.push_str(&guarded(mode, "ptrace (trace) peer=rpchat-app"));
        }
        shell.push_str("}\n");
        files.push(ProfileFile {
            name: "rpchat-shell",
            text: shell,
        });
    }

    // rpchat-compositor: owns its sockets; every child (keybind exec, exec-once) returns to
    // the session confinement.
    if compositor_profile {
        let mut comp = String::new();
        comp.push_str(&format!(
            "profile rpchat-compositor {session_flags} {{\n{ALLOW_CLASSES}  /{{,**}} mrwlk,\n  /{{,**}} px -> rpchat-session,\n"
        ));
        comp.push_str(&exits);
        for s in &shell_sockets {
            comp.push_str(&guarded(mode, &format!("{s} rw")));
        }
        comp.push_str(&guarded(mode, &unix_connect_shell()));
        for f in &deny_files {
            comp.push_str(&guarded(mode, &format!("{f} wl")));
        }
        if rules.protect_app {
            comp.push_str(&guarded(mode, "signal (send) peer=rpchat-app"));
            comp.push_str(&guarded(mode, "ptrace (trace) peer=rpchat-app"));
        }
        comp.push_str("}\n");
        files.push(ProfileFile {
            name: "rpchat-compositor",
            text: comp,
        });
    }

    // rpchat-systemd-run: `systemd-run` itself, confined rather than denied. It keeps the
    // session's own guarded rules (it is still the session running it), sends whatever it
    // launches back through the same exec table — so `systemd-run --scope -- <shell>` still
    // lands the shell in rpchat-shell — and loses only the way to the *system* manager, which
    // is the half that would start something PID 1 owns and AppArmor does not confine.
    if systemd_run_profile {
        let mut sdrun = String::new();
        sdrun.push_str(&format!(
            "profile rpchat-systemd-run {session_flags} {{\n{ALLOW_CLASSES}  /{{,**}} mrwlk,\n  /{{,**}} px -> rpchat-session,\n"
        ));
        sdrun.push_str(&exits);
        sdrun.push_str(&relay_rules);
        for t in SYSTEM_MANAGER_TRANSPORTS {
            sdrun.push_str(&guarded(mode, &format!("{t} rw")));
        }
        // The socket rules are what actually bite; the dbus rule is the same denial spelled in
        // the class that mediates it, for the case where the bus lives somewhere else
        // (`DBUS_SYSTEM_BUS_ADDRESS`) and the path rules therefore miss.
        sdrun.push_str(&guarded(mode, "dbus bus=system"));
        sdrun.push_str("}\n");
        files.push(ProfileFile {
            name: "rpchat-systemd-run",
            text: sdrun,
        });
    }

    // rpchat-login: the vehicle for pam_apparmor's hats. Always ENFORCE, in both modes, and
    // never complain — the one place in this file where complain is the dangerous choice.
    // `order=user,group,default` makes pam_apparmor look for a hat named after the user first,
    // so every login by someone who is not in `app.users` is a miss. On a miss the kernel
    // returns -ENOENT in enforce mode (pam_apparmor then tries the group, then ^DEFAULT, which
    // is the design), but in *complain* mode it builds a learning profile instead —
    // `build_change_hat` -> `aa_new_learning_profile` — and that path self-deadlocks on the
    // AppArmor mutex the change_hat already holds (seen on 7.2.2: `login` wedged in D state,
    // unkillable, holding the policy mutex so every later apparmor_parser and even a read of
    // /sys/kernel/security/apparmor/profiles blocks; only a reboot clears it). The profile is
    // permissive by construction — `file,` plus every mediation class — so enforce costs it
    // nothing. The hats stay complain: they are entered by name, never built.
    let attach = match ctx.login_helpers.len() {
        0 => String::new(),
        1 => format!(" {}", ctx.login_helpers[0]),
        _ => format!(
            " /{{{}}}",
            ctx.login_helpers
                .iter()
                .map(|h| h.trim_start_matches('/'))
                .collect::<Vec<_>>()
                .join(",")
        ),
    };
    let mut login = String::new();
    login.push_str(&format!(
        "profile rpchat-login{attach} {} {{\n{ALLOW_CLASSES}  file,\n",
        flags(&[])
    ));
    for user in &ctx.users {
        login.push_str(&format!(
            "  ^{} {} {{\n{HAT_CLASSES}    /{{,**}} mrwlk,\n    /{{,**}} px -> rpchat-session,\n  }}\n",
            quote_hat(user),
            flags(&["complain"])
        ));
    }
    login.push_str(&format!(
        "  ^DEFAULT {} {{\n{HAT_CLASSES}    /{{,**}} mrwlk,\n    /{{,**}} ux,\n  }}\n}}\n",
        flags(&["complain"])
    ));
    files.push(ProfileFile {
        name: "rpchat-login",
        text: login,
    });

    // One drop-in per listed user, so `systemd --user` and everything under it starts confined.
    let dropins: Vec<SessionDropin> = ctx
        .user_uids
        .iter()
        .map(|(user, uid)| SessionDropin {
            user: user.clone(),
            uid: *uid,
            text: format!(
                "# rpchat session guard — generated by rpchatd {version} for {user}; do not edit\n                 # rpchat-guard drop-in. Removed by `rpchatd --guard-off` / `install.sh --no-guard`.\n                 # AppArmor confinement follows execve, and PID 1 starts this unit, not the login\n                 # helper the pam_apparmor hats hang off — without this the compositor and every\n                 # terminal under `systemd --user` run unconfined and the guard watches nothing.\n                 # The leading `-` keeps a missing profile from blocking the login entirely.\n                 [Service]\n                 AppArmorProfile=-rpchat-session\n",
                version = ctx.daemon_version,
                user = user,
            ),
        })
        .collect();

    // Hash over the bodies (policy + context), then prepend the header carrying it.
    let mut hasher = Sha256::new();
    for f in &files {
        hasher.update(f.name.as_bytes());
        hasher.update(b"\0");
        hasher.update(f.text.as_bytes());
        hasher.update(b"\0");
    }
    for d in &dropins {
        hasher.update(d.uid.to_le_bytes());
        hasher.update(d.text.as_bytes());
        hasher.update(b"\0");
    }
    hasher.update(mode.as_str().as_bytes());
    let hash = format!("{:x}", hasher.finalize());
    let hash = hash[..16].to_string();
    for f in &mut files {
        f.text = format!(
            "{}{}",
            header(&hash, &ctx.daemon_version, f.name, abi),
            f.text
        );
    }

    let mut residual = vec![
        "a user with root (sudo) can disable the guard: aa-disable / apparmor_parser -R, or guard.mode: off in the policy".to_string(),
        "logout, reboot and a switch to a virtual console stay possible; the app comes back at the next login".to_string(),
    ];
    if audit {
        residual.insert(0, "audit mode: nothing is blocked; attempts are logged and reported as guard-attempt events".to_string());
    }
    if ctx.login_helpers.is_empty() {
        residual.push("no login helper found (sddm-helper, greetd, login, sshd): sessions are not confined until guard.loginHelpers names one".to_string());
    }
    if rules.wallpaper && ctx.shells.is_empty() {
        residual.push(if rules.shells.contains(&GuardShell::None) {
            "guard.shell is none: wallpaper IPC and files are not guarded".to_string()
        } else {
            "no known shell found (noctalia, quickshell, hyprpaper, swww): wallpaper IPC and files are not guarded".to_string()
        });
    }
    if shell_profile && ctx.shells.len() > 1 {
        residual.push(format!(
            "{} share one rpchat-shell profile: each may serve its own socket but none may connect to any of them, so they cannot drive each other (a bar cannot set the wallpaper through a wallpaper daemon)",
            ctx.shells.iter().map(|s| s.id).collect::<Vec<_>>().join(" and ")
        ));
    }
    if rules.compositor_ipc != CompositorIpc::Allow && ctx.compositors.is_empty() {
        residual.push(
            "no known compositor found (Hyprland, sway, niri): compositor IPC is not guarded"
                .to_string(),
        );
    }
    if compositor_profile {
        residual.push("compositor plugins run inside the compositor and are not confined; only its child processes are".to_string());
        // Honest, because the alternative is a guard that reads stricter than it is.
        residual.push("on a kernel with fine-grained AF_UNIX mediation the compositor's control socket is only guarded against open(), not connect(): the file rule does not cover connect there, and the unix-class rule that would cannot name a socket by path — only by the peer's profile, which for the compositor also serves the Wayland display and the X11 sockets, so the session could not run with it".to_string());
    }
    if systemd_run_profile {
        residual.push("systemd-run keeps working for --user and --scope (what uwsm app uses to start the shell); only the system manager, which PID 1 owns and no profile confines, is out of reach".to_string());
    }
    residual.push(
        "the display sockets (Wayland, X11), the session bus and the audio sockets are never guarded: the session could not run without them".to_string(),
    );
    residual.push(
        "processes the character launches through rpchat run with the app's rights".to_string(),
    );
    if rules.protect_app_data {
        residual.push("rpchat's data is guarded at ~/.config/@rp only: an app started with RP_USER_DATA or XDG_CONFIG_HOME pointing elsewhere keeps its data there, unguarded. A checkout of the app (`pnpm dev`) is not rpchat-app, so it cannot write that directory either; neither can `rpchat-decrypt-all` record what it decrypted in the crypto log there".to_string());
    }
    residual.push(
        "sessions that were already open when the guard engaged are confined at their next login"
            .to_string(),
    );
    // Who actually mediates `connect()`, and what that leaves open. The AppArmor `unix` class
    // and the BPF LSM program are alternatives, so one function answers for both.
    residual.extend(crate::ipcguard::residual(
        &ctx.ipc,
        ctx.unix_class,
        shell_profile,
    ));
    // Per shell, not "none of them": one row with a separate client binary does not close the
    // hole another row leaves open.
    if deny_clients && ctx.shells.iter().any(|s| s.clients.is_empty()) {
        residual.push("this shell ships one binary for both the daemon and its client (`noctalia`, `qs`), so the client cannot be denied by path without stopping the shell from starting: `<shell> msg` from a terminal still reaches it".to_string());
    }
    if deny_clients {
        residual.push("a denied client binary is a low wall: copying it elsewhere, or a few lines that open the socket directly, still reaches the daemon. It stops the ordinary command, not a determined one. It also stops the wallpaper daemon's own startup, which runs its client to restore the wallpaper it had — the cost of having no way to mediate connect() on this kernel".to_string());
    }
    if shell_profile {
        residual.push("if the audit log shows the shell denied getattr on its own socket, the shell needs r too and `<shell> msg` from a terminal becomes the residual gap".to_string());
        residual.push("the shell's own helpers return to rpchat-session like any other child, so under enforce they may not write what the session may not: palettes, templates and colour schemes are left writable and keep updating, but plugin self-update does not, because a plugin is code the shell executes and could set the wallpaper from inside it".to_string());
    }
    // Disclosed whenever it is set and a noctalia row is guarded — the trade it makes is the
    // whole point of it being opt-in.
    if rules.wallpaper
        && rules.noctalia_plugin_sources == PluginSources::Allow
        && ctx
            .shells
            .iter()
            .any(|s| s.files.contains(&NOCTALIA_PLUGIN_STATE))
    {
        residual.push("guard.noctaliaPluginSources is allow, so the session may write noctalia's plugin catalogues (~/.local/state/noctalia/plugins/sources/): a session process can plant a plugin update there that auto-update will install, and a plugin is code the shell runs — the shell may write the wallpaper settings, so this weakens the wallpaper lock. The installed plugins, plugins.json and plugin-cache stay protected".to_string());
    }
    residual.push(
        "a link whose source is an unnamed inode (O_TMPFILE) is logged as a denied `l`: AppArmor cannot resolve the name, so no rule can match it. The kernel refuses that link for unprivileged callers anyway, so it is audit noise, not a blocked operation.".to_string(),
    );

    GuardPlan {
        hash,
        files,
        dropins,
        residual,
        shells: ctx.shells.iter().map(|s| s.id).collect(),
        compositors: ctx.compositors.iter().map(|c| c.id).collect(),
    }
}

// ---------------------------------------------------------------------------
// Audit log → attempts
// ---------------------------------------------------------------------------

/// What kind of guarded thing an audit line touched (`guard-attempt.kind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AttemptKind {
    Ipc,
    Config,
    Signal,
    Ptrace,
    Exec,
}

impl AttemptKind {
    pub fn as_str(self) -> &'static str {
        match self {
            AttemptKind::Ipc => "ipc",
            AttemptKind::Config => "config",
            AttemptKind::Signal => "signal",
            AttemptKind::Ptrace => "ptrace",
            AttemptKind::Exec => "exec",
        }
    }
}

/// One parsed AppArmor audit record about an `rpchat-*` profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardAttempt {
    pub kind: AttemptKind,
    /// The socket/file path, the peer profile (signal/ptrace) or the executable.
    pub target: String,
    /// The process name (`comm`).
    pub command: String,
    pub pid: u32,
    /// `apparmor="DENIED"`; `ALLOWED` (complain) and `AUDIT` (audit rule) are not blocked.
    pub blocked: bool,
    pub profile: String,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested: Option<String>,
}

/// Split an audit message into `key=value` / `key="value"` pairs (quoted values may hold spaces).
pub fn audit_fields(message: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let bytes = message.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i] == b' ' {
            i += 1;
        }
        let start = i;
        while i < bytes.len() && bytes[i] != b'=' && bytes[i] != b' ' {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        let key = &message[start..i];
        i += 1;
        let value;
        if i < bytes.len() && bytes[i] == b'"' {
            i += 1;
            let vs = i;
            while i < bytes.len() && bytes[i] != b'"' {
                i += 1;
            }
            value = &message[vs..i.min(bytes.len())];
            i += 1;
        } else {
            let vs = i;
            while i < bytes.len() && bytes[i] != b' ' {
                i += 1;
            }
            value = &message[vs..i];
        }
        if !key.is_empty() {
            out.insert(key.to_string(), value.to_string());
        }
    }
    out
}

/// Parse one kernel/audit message (`audit: type=1400 audit(…): apparmor="DENIED" …` or the
/// `AVC apparmor="DENIED" …` form journald stores from auditd). Only records about
/// `rpchat-*` profiles are attempts; everything else → `None`.
pub fn parse_audit_message(message: &str) -> Option<GuardAttempt> {
    let idx = message.find("apparmor=")?;
    let fields = audit_fields(&message[idx..]);
    let status = fields.get("apparmor")?;
    let blocked = match status.as_str() {
        "DENIED" => true,
        "ALLOWED" | "AUDIT" => false,
        _ => return None,
    };
    let profile = fields.get("profile")?.clone();
    if !profile.starts_with("rpchat-") {
        return None;
    }
    let operation = fields.get("operation").cloned().unwrap_or_default();
    let name = fields.get("name").cloned();
    let peer = fields.get("peer").cloned();
    let (kind, target) = match operation.as_str() {
        "signal" => (AttemptKind::Signal, peer.unwrap_or_default()),
        "ptrace" => (AttemptKind::Ptrace, peer.unwrap_or_default()),
        "exec" => (AttemptKind::Exec, name.unwrap_or_default()),
        "connect" | "bind" | "listen" | "accept" | "sendmsg" | "recvmsg" | "getsockname"
        | "getattr" => (AttemptKind::Ipc, name.unwrap_or_default()),
        _ => {
            let n = name.unwrap_or_default();
            if n.ends_with(".sock") || n.contains("/hypr/") || n.contains("/quickshell/") {
                (AttemptKind::Ipc, n)
            } else {
                (AttemptKind::Config, n)
            }
        }
    };
    if target.is_empty() {
        return None;
    }
    Some(GuardAttempt {
        kind,
        target,
        command: fields.get("comm").cloned().unwrap_or_default(),
        pid: fields.get("pid").and_then(|p| p.parse().ok()).unwrap_or(0),
        blocked,
        profile,
        operation,
        requested: fields
            .get("requested_mask")
            .or_else(|| fields.get("denied_mask"))
            .cloned(),
    })
}

/// `journalctl -o json` line → the `MESSAGE` text (a string, or an array of bytes when the
/// message was not valid UTF-8).
pub fn journal_message(line: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    match v.get("MESSAGE")? {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Array(bytes) => {
            let b: Vec<u8> = bytes
                .iter()
                .filter_map(|x| x.as_u64().map(|n| n as u8))
                .collect();
            Some(String::from_utf8_lossy(&b).into_owned())
        }
        _ => None,
    }
}

/// `/dev/kmsg` record (`prio,seq,ts,flags;message`) → the message text.
pub fn kmsg_message(record: &str) -> Option<String> {
    let (_, msg) = record.split_once(';')?;
    Some(msg.trim_end().to_string())
}

/// One event per target within [`ATTEMPT_RATE_LIMIT`].
#[derive(Debug, Default)]
pub struct AttemptLimiter {
    last: BTreeMap<String, Instant>,
}

impl AttemptLimiter {
    /// Whether an attempt on `target` should be reported now (and records it).
    pub fn allow(&mut self, target: &str, now: Instant) -> bool {
        if let Some(prev) = self.last.get(target) {
            if now.duration_since(*prev) < ATTEMPT_RATE_LIMIT {
                return false;
            }
        }
        self.last.insert(target.to_string(), now);
        if self.last.len() > 512 {
            let cutoff = now - ATTEMPT_RATE_LIMIT;
            self.last.retain(|_, t| *t >= cutoff);
        }
        true
    }
}

// ---------------------------------------------------------------------------
// Socket discovery (pure parts)
// ---------------------------------------------------------------------------

/// A listening filesystem socket from `/proc/net/unix`: inode and path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListeningSocket {
    pub inode: u64,
    pub path: String,
}

/// Listening (`__SO_ACCEPTCON`, flags `00010000`) path sockets in `/proc/net/unix`.
pub fn parse_proc_net_unix(text: &str) -> Vec<ListeningSocket> {
    let mut out = Vec::new();
    for line in text.lines().skip(1) {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 8 {
            continue;
        }
        let flags = u32::from_str_radix(cols[3], 16).unwrap_or(0);
        if flags & 0x0001_0000 == 0 {
            continue;
        }
        let Ok(inode) = cols[6].parse::<u64>() else {
            continue;
        };
        let path = cols[7];
        if !path.starts_with('/') {
            continue; // abstract (@…) or anonymous
        }
        out.push(ListeningSocket {
            inode,
            path: path.to_string(),
        });
    }
    out
}

/// The uid in a `/proc/<pid>/status` text (`Uid:` real uid).
pub fn parse_status_uid(text: &str) -> Option<u32> {
    text.lines()
        .find_map(|l| l.strip_prefix("Uid:"))
        .and_then(|rest| rest.split_whitespace().next())
        .and_then(|u| u.parse().ok())
}

/// `socket:[1234]` → 1234.
pub fn socket_inode(link: &str) -> Option<u64> {
    link.strip_prefix("socket:[")?
        .strip_suffix(']')?
        .parse()
        .ok()
}

/// Generalise a concrete socket path into a profile glob: `/run/user/<uid>` → `@{run}/user/[0-9]*`,
/// `/home/<name>` → `@{HOME}`, and every run of digits or of 4+ hex characters in a path
/// component (instance signatures, pids, display numbers) → `*`.
pub fn generalise_socket_path(path: &str) -> String {
    let mut components: Vec<String> = Vec::new();
    let mut rest = path;
    let mut prefix = String::new();
    if let Some(after) = rest.strip_prefix("/run/user/") {
        let uid_len = after.find('/').unwrap_or(after.len());
        if after[..uid_len].chars().all(|c| c.is_ascii_digit()) && uid_len > 0 {
            prefix = "@{run}/user/[0-9]*".to_string();
            rest = &after[uid_len..];
        }
    } else if let Some(after) = rest.strip_prefix("/home/") {
        let name_len = after.find('/').unwrap_or(after.len());
        if name_len > 0 {
            prefix = "@{HOME}".to_string();
            rest = &after[name_len..];
        }
    }
    for comp in rest.split('/').filter(|c| !c.is_empty()) {
        components.push(generalise_component(comp));
    }
    let mut out = prefix;
    for c in components {
        out.push('/');
        out.push_str(&c);
    }
    if out.is_empty() {
        path.to_string()
    } else {
        out
    }
}

fn generalise_component(comp: &str) -> String {
    let chars: Vec<char> = comp.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_hexdigit() {
            let start = i;
            let mut all_digits = true;
            while i < chars.len() && chars[i].is_ascii_hexdigit() {
                if !chars[i].is_ascii_digit() {
                    all_digits = false;
                }
                i += 1;
            }
            let run: String = chars[start..i].iter().collect();
            if all_digits || run.len() >= 4 {
                if !out.ends_with('*') {
                    out.push('*');
                }
            } else {
                out.push_str(&run);
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    // A component that is only stars and separators is just `*`.
    if !out.is_empty()
        && out.contains('*')
        && out
            .chars()
            .all(|c| c == '*' || c == '_' || c == '-' || c == '.')
    {
        return "*".to_string();
    }
    out
}

/// Socket globs the guard must never take away from the session, whoever listens on them.
/// Discovery finds every *listening* filesystem socket a table process owns, and a compositor
/// owns more than its control socket: Hyprland listens on the Wayland display socket and (for
/// XWayland) on `/tmp/.X11-unix/X<n>`. Guarding those cuts every client in the session off
/// from its display server — harmless in audit mode, fatal the moment the mode is `enforce`.
/// Patterns are matched against the *generalised* glob (see [`generalise_socket_path`]); `*`
/// here stands for one path component or part of one, so `@{run}/user/*/…` also matches the
/// `[0-9]*` that generalisation produces for the uid.
pub const NEVER_GUARD: [&str; 8] = [
    "@{run}/user/*/wayland-*",     // the Wayland display socket
    "/tmp/.X*-unix/*",             // X11 / XWayland
    "@{run}/user/*/X*-unix/*",     // the same under XDG_RUNTIME_DIR
    "@{run}/user/*/bus",           // the session bus
    "/run/dbus/system_bus_socket", // the system bus
    "@{run}/user/*/pipewire-*",    // audio/video
    "@{run}/user/*/pulse/*",       // audio
    "@{run}/user/*/systemd/*",     // the user manager's private socket
];

/// Does `candidate` match `pattern`, where the pattern's `*` stands for any run of characters
/// inside one path component? The candidate is compared literally, so a `*` or `[0-9]*` left
/// by generalisation is just text a pattern `*` can cover.
pub fn glob_match(pattern: &str, candidate: &str) -> bool {
    fn go(p: &[u8], c: &[u8]) -> bool {
        match p.first() {
            None => c.is_empty(),
            Some(b'*') => {
                // `*` eats zero or more characters, never crossing a path separator.
                let mut i = 0;
                loop {
                    if go(&p[1..], &c[i..]) {
                        return true;
                    }
                    if i == c.len() || c[i] == b'/' {
                        return false;
                    }
                    i += 1;
                }
            }
            Some(&ch) => !c.is_empty() && c[0] == ch && go(&p[1..], &c[1..]),
        }
    }
    go(pattern.as_bytes(), candidate.as_bytes())
}

/// A discovered socket the guard refuses to touch ([`NEVER_GUARD`]).
pub fn never_guard(glob: &str) -> bool {
    NEVER_GUARD.iter().any(|p| glob_match(p, glob))
}

// ---------------------------------------------------------------------------
// State file and status
// ---------------------------------------------------------------------------

/// `/etc/rpchat/guard-state.json`: what was engaged last, so a restart knows what to unload
/// and discovery results survive reboots (the shell is not running when the daemon starts).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardState {
    #[serde(default)]
    pub mode: GuardMode,
    #[serde(default)]
    pub hash: String,
    #[serde(default)]
    pub loaded: Vec<String>,
    #[serde(default)]
    pub users: Vec<String>,
    #[serde(default)]
    pub sockets: Vec<DiscoveredSocket>,
    /// What mediated `connect()` when the guard was last engaged, so `guard-status` can report
    /// it without loading anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_mediation: Option<IpcMediation>,
    /// uids that currently carry a `user@<uid>.service.d` drop-in.
    #[serde(default)]
    pub dropin_uids: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl GuardState {
    pub fn parse(text: &str) -> Option<GuardState> {
        serde_json::from_str(text).ok()
    }

    pub fn to_json(&self) -> String {
        let mut s = serde_json::to_string_pretty(self).unwrap_or_else(|_| "{}".into());
        s.push('\n');
        s
    }
}

/// `status.guard` / `guard-status` (`GuardInfo` in `@rp/shared`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardInfo {
    /// The AppArmor LSM is active (`/sys/kernel/security/apparmor` exists).
    pub available: bool,
    pub mode: GuardMode,
    pub loaded: Vec<String>,
    pub users: Vec<String>,
    pub residual: Vec<String>,
    /// Things that make the guard ineffective right now and how to fix them (e.g. a login
    /// helper that started before the profiles were loaded); empty when everything is in place.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pam_configured: Option<bool>,
    /// How `connect()` to the guarded sockets is mediated: AppArmor's `unix` class, the BPF LSM
    /// program, or nothing. `None` when the guard is not engaged, so there is nothing to say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_mediation: Option<IpcMediation>,
    /// How many socket nodes the BPF IPC guard is mediating right now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_targets: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compositor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

// ---------------------------------------------------------------------------
// Engage / disengage through hooks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParserOp {
    /// `apparmor_parser -Q -K` (syntax only).
    Check,
    /// `apparmor_parser -r -K` (load/replace).
    Replace,
    /// `apparmor_parser -R -K` (unload).
    Remove,
}

impl fmt::Display for ParserOp {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            ParserOp::Check => "check",
            ParserOp::Replace => "load",
            ParserOp::Remove => "unload",
        })
    }
}

pub type FileExists = Box<dyn Fn(&Path) -> bool + Send + Sync>;
pub type ReadFile = Box<dyn Fn(&Path) -> Option<String> + Send + Sync>;
pub type WriteFile = Box<dyn Fn(&Path, &str) -> io::Result<()> + Send + Sync>;
pub type RemoveFile = Box<dyn Fn(&Path) -> io::Result<()> + Send + Sync>;
pub type Parser = Box<dyn Fn(ParserOp, &[PathBuf]) -> Result<(), String> + Send + Sync>;
pub type Discover = Box<dyn Fn(&[String]) -> Vec<ServedSocket> + Send + Sync>;
/// Engage (or unload) the BPF LSM IPC guard. A hook because `apply` is unit-tested without any
/// privilege and loading a BPF program needs plenty; `main.rs` supplies the real one.
pub type IpcEngage = Box<dyn Fn(&IpcRequest) -> IpcOutcome + Send + Sync>;
/// The IPC guard's view of the machine: which sockets to mediate and which cgroups to allow,
/// resolved from the context. Also a hook, for the same reason — it stats and lists directories.
pub type IpcTargets = Box<dyn Fn(&GuardRules, &GuardContext) -> IpcPlan + Send + Sync>;
/// The cgroup directory of the rpchat app, so the IPC guard can let the character's own
/// `<shell> msg …` through. `None` until the app registers for keepalive.
pub type AppCgroup = Box<dyn Fn() -> Option<PathBuf> + Send + Sync>;
/// Login helpers (by executable path) that are running right now WITHOUT an AppArmor label:
/// `(pid, exe)` pairs. Such a helper was exec'd before the profiles were loaded and cannot enter
/// a hat, so every login it handles stays unconfined until it restarts.
pub type UnconfinedHelpers = Box<dyn Fn(&[String]) -> Vec<(u32, String)> + Send + Sync>;
/// A unix user name to its uid.
pub type UidOf = Box<dyn Fn(&str) -> Option<u32> + Send + Sync>;
/// `systemctl daemon-reload`, after a drop-in is written or removed.
pub type ReloadUnits = Box<dyn Fn() -> Result<(), String> + Send + Sync>;
/// `(pid, comm)` of the listed users' shell/compositor processes that carry no profile — the
/// session the guard is supposed to confine, running outside it (see [`session_warnings`]).
pub type UnconfinedSession = Box<dyn Fn(&[String]) -> Vec<(u32, String)> + Send + Sync>;

/// The OS-touching parts, injectable for tests.
pub struct GuardHooks {
    /// The AppArmor LSM is active.
    pub available: Box<dyn Fn() -> bool + Send + Sync>,
    /// `abi/4.0` / `abi/3.0` when those files exist under the profile dir.
    pub abi: Box<dyn Fn() -> Option<String> + Send + Sync>,
    pub file_exists: FileExists,
    pub read_file: ReadFile,
    pub write_file: WriteFile,
    pub remove_file: RemoveFile,
    pub parser: Parser,
    /// Listening sockets of the listed users' shell/compositor processes.
    pub discover: Discover,
    /// Which sockets the IPC guard should mediate, and the cgroups of the processes serving them.
    pub ipc_targets: IpcTargets,
    /// The app's cgroup, for the IPC guard's allow-list.
    pub app_cgroup: AppCgroup,
    /// Load/unload the BPF LSM IPC guard (see `ipcguard.rs`).
    pub ipc_engage: IpcEngage,
    /// Running login helpers that carry no profile (see `UnconfinedHelpers`).
    pub unconfined_helpers: UnconfinedHelpers,
    /// The listed users' session processes that carry no profile (see `UnconfinedSession`).
    pub unconfined_session: UnconfinedSession,
    pub uid_of: UidOf,
    pub reload_units: ReloadUnits,
    pub now: Box<dyn Fn() -> String + Send + Sync>,
}

/// Fixed locations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardPaths {
    pub profile_dir: PathBuf,
    pub state_file: PathBuf,
    pub app_exec: String,
    /// Where `user@<uid>.service.d/` drop-ins go (`/etc/systemd/system`).
    pub unit_dir: PathBuf,
    pub daemon_version: String,
}

impl Default for GuardPaths {
    fn default() -> Self {
        GuardPaths {
            profile_dir: PathBuf::from(DEFAULT_PROFILE_DIR),
            state_file: PathBuf::from(DEFAULT_STATE_FILE),
            app_exec: DEFAULT_APP_EXEC.to_string(),
            unit_dir: PathBuf::from(DEFAULT_UNIT_DIR),
            daemon_version: crate::VERSION.to_string(),
        }
    }
}

fn read_state(hooks: &GuardHooks, paths: &GuardPaths) -> GuardState {
    (hooks.read_file)(&paths.state_file)
        .and_then(|t| GuardState::parse(&t))
        .unwrap_or_default()
}

fn write_state(hooks: &GuardHooks, paths: &GuardPaths, state: &GuardState) -> Result<(), String> {
    (hooks.write_file)(&paths.state_file, &state.to_json())
        .map_err(|e| format!("cannot write {}: {e}", paths.state_file.display()))
}

/// The first of [`PAM_FILES`] that exists and how many uncommented `pam_apparmor.so` session
/// lines it carries; `None` when neither file exists.
pub fn pam_lines(hooks: &GuardHooks) -> Option<(&'static str, usize)> {
    for f in PAM_FILES {
        if let Some(text) = (hooks.read_file)(Path::new(f)) {
            let n = text
                .lines()
                .filter(|l| {
                    let l = l.trim();
                    !l.starts_with('#') && l.contains("pam_apparmor.so")
                })
                .count();
            return Some((f, n));
        }
    }
    None
}

/// Whether a PAM file carries the `pam_apparmor.so` session line: `Some(true/false)` from
/// the first of [`PAM_FILES`] that exists, `None` when neither does.
pub fn pam_configured(hooks: &GuardHooks) -> Option<bool> {
    pam_lines(hooks).map(|(_, n)| n > 0)
}

/// More than one `pam_apparmor.so` line hangs every login on this machine, so say so wherever
/// the guard reports its state. pam_apparmor enters the hat with a magic token and remembers
/// it; the second line calls `change_hat()` again with a different token, the kernel refuses
/// the switch and leaves the login process in a profile that permits nothing — it cannot even
/// write the failure to the terminal. `optional` does not help (the PAM return code is not
/// where the damage is) and neither does `audit` mode (complain softens rule violations, not a
/// failed `change_hat`).
pub fn pam_duplicate_warning(hooks: &GuardHooks) -> Option<String> {
    match pam_lines(hooks) {
        Some((file, n)) if n > 1 => Some(format!(
            "{file} has {n} pam_apparmor.so session lines: the second change_hat() fails and every login hangs with no message. Keep one (sudo install.sh --guard collapses them) before logging out."
        )),
        _ => None,
    }
}

/// Resolve the context: which helpers, shell and compositors exist; merge discovery with the
/// cached sockets.
pub fn resolve_context(
    rules: &GuardRules,
    users: &[String],
    hooks: &GuardHooks,
    paths: &GuardPaths,
    cached: &[DiscoveredSocket],
) -> GuardContext {
    let exists = |p: &str| (hooks.file_exists)(Path::new(p));
    let login_helpers = match &rules.login_helpers {
        Some(list) => list.clone(),
        None => KNOWN_LOGIN_HELPERS
            .iter()
            .filter(|h| exists(h))
            .map(|h| (*h).to_string())
            .collect(),
    };
    // `auto` takes every row whose binary is present, not just the first: a box with both a
    // shell and a separate wallpaper daemon needs both sockets guarded, and denying a socket
    // nobody serves costs nothing.
    let shells: Vec<&'static TableEntry> = if rules.shells.contains(&GuardShell::Auto) {
        SHELLS
            .iter()
            .filter(|s| s.binaries.iter().any(|b| exists(b)))
            .collect()
    } else {
        rules
            .shells
            .iter()
            .filter_map(|s| shell_entry(*s))
            .collect()
    };
    let compositors: Vec<&'static TableEntry> = COMPOSITORS
        .iter()
        .filter(|c| c.binaries.iter().any(|b| exists(b)))
        .collect();
    let served = (hooks.discover)(users);
    let mut discovered: BTreeSet<DiscoveredSocket> = cached.iter().cloned().collect();
    discovered.extend(served.iter().map(|s| DiscoveredSocket {
        glob: generalise_socket_path(&s.path),
        owner: s.owner,
        entry: s.entry.clone(),
    }));
    // Drop the session's lifelines before they reach the profiles or the state cache; an
    // older cache may still carry them (see NEVER_GUARD).
    discovered.retain(|d| !never_guard(&d.glob));
    let user_uids = users
        .iter()
        .filter_map(|u| (hooks.uid_of)(u).map(|uid| (u.clone(), uid)))
        .collect();
    GuardContext {
        users: users.to_vec(),
        user_uids,
        app_exec: paths.app_exec.clone(),
        login_helpers,
        shells,
        compositors,
        abi: (hooks.abi)(),
        unix_class: exists(APPARMOR_UNIX_CLASS),
        discovered: discovered.into_iter().collect(),
        served,
        // Filled in by `apply`, which is the only caller that may touch the kernel.
        ipc: IpcOutcome::default(),
        daemon_version: paths.daemon_version.clone(),
    }
}

/// Engage (or disengage, for `mode: off` / no policy) according to `policy`. Idempotent:
/// unchanged files are not rewritten; the profiles are (re)loaded on every call so a fresh
/// boot picks them up. Returns what `status.guard` reports.
pub fn apply(policy: Option<&PolicyFile>, hooks: &GuardHooks, paths: &GuardPaths) -> GuardInfo {
    let rules = policy.map(|p| p.guard_rules()).unwrap_or_default();
    let users: Vec<String> = policy.map(|p| p.app_rules().users).unwrap_or_default();
    let available = (hooks.available)();
    let mut state = read_state(hooks, paths);
    let mut info = GuardInfo {
        available,
        mode: rules.mode,
        users: users.clone(),
        pam_configured: pam_configured(hooks),
        ..GuardInfo::default()
    };

    if !rules.enabled() {
        // The BPF program first, and unconditionally: it is pinned, so a previous run's copy is
        // still attached even if this daemon never loaded it and the state file says nothing.
        (hooks.ipc_engage)(&IpcRequest::default());
        state.ipc_mediation = None;
        // Disengage whatever an earlier run loaded.
        if !state.loaded.is_empty() || state.mode != GuardMode::Off {
            let files: Vec<PathBuf> = PROFILE_NAMES
                .iter()
                .map(|n| paths.profile_dir.join(n))
                .filter(|p| (hooks.file_exists)(p))
                .collect();
            if !files.is_empty() && available {
                if let Err(e) = (hooks.parser)(ParserOp::Remove, &files) {
                    info.last_error = Some(format!("unload failed: {e}"));
                }
            }
            for f in &files {
                if let Err(e) = (hooks.remove_file)(f) {
                    info.last_error = Some(format!("cannot remove {}: {e}", f.display()));
                }
            }
            let mut removed = false;
            for uid in std::mem::take(&mut state.dropin_uids) {
                let path = SessionDropin {
                    user: String::new(),
                    uid,
                    text: String::new(),
                }
                .path(&paths.unit_dir);
                if (hooks.file_exists)(&path) && (hooks.remove_file)(&path).is_ok() {
                    removed = true;
                }
            }
            if removed {
                if let Err(e) = (hooks.reload_units)() {
                    info.last_error = Some(format!("systemctl daemon-reload failed: {e}"));
                }
            }
            state.mode = GuardMode::Off;
            state.loaded.clear();
            state.hash.clear();
            state.users.clear();
            state.applied_at = Some((hooks.now)());
            state.last_error = info.last_error.clone();
            if let Err(e) = write_state(hooks, paths, &state) {
                info.last_error = Some(e);
            }
        }
        info.applied_at = state.applied_at.clone();
        return info;
    }

    if !available {
        info.last_error = Some(format!(
            "AppArmor is not active ({APPARMOR_FS} is missing): boot with the apparmor LSM enabled"
        ));
        info.residual = vec!["unavailable: nothing is confined".to_string()];
        return info;
    }
    if users.is_empty() {
        info.last_error = Some("guard needs app.users: nobody to confine".to_string());
        return info;
    }

    let mut ctx = resolve_context(&rules, &users, hooks, paths, &state.sockets);
    // Before the profiles, because `render` reports what this managed to do: the residual list
    // has to say which mechanism is mediating `connect()`, and guessing is how the guard came to
    // claim a wallpaper lock it did not have. Failure here is never `lastError` — the AppArmor
    // half must still engage, and the desktop must still work.
    let plan = (hooks.ipc_targets)(&rules, &ctx);
    ctx.ipc = (hooks.ipc_engage)(&IpcRequest {
        mode: rules.mode,
        setting: rules.ipc_guard,
        allow_compositor: rules.ipc_allow_compositor,
        spared: plan.spared,
        targets: plan.targets,
        app_cgroup: (hooks.app_cgroup)(),
        server_cgroups: plan.server_cgroups,
    });
    let mediation = crate::ipcguard::effective_mediation(&ctx.ipc, ctx.unix_class);
    info.ipc_mediation = Some(mediation);
    info.ipc_targets = Some(ctx.ipc.targets);
    state.ipc_mediation = Some(mediation);
    let ctx = ctx;
    let plan = render(&rules, &ctx);
    info.residual = plan.residual.clone();
    info.shell = if plan.shells.is_empty() {
        None
    } else {
        Some(plan.shells.join(", "))
    };
    info.compositor = if plan.compositors.is_empty() {
        None
    } else {
        Some(plan.compositors.join(", "))
    };

    // Write changed files, remove stale ones (a profile the new plan no longer has).
    let mut written = Vec::new();
    let mut changed = false;
    for f in &plan.files {
        let path = f.path(&paths.profile_dir);
        if (hooks.read_file)(&path).as_deref() != Some(f.text.as_str()) {
            if let Err(e) = (hooks.write_file)(&path, &f.text) {
                info.last_error = Some(format!("cannot write {}: {e}", path.display()));
                state.last_error = info.last_error.clone();
                let _ = write_state(hooks, paths, &state);
                return info;
            }
            changed = true;
        }
        written.push(path);
    }
    let planned: BTreeSet<&str> = plan.files.iter().map(|f| f.name).collect();
    for stale in PROFILE_NAMES.iter().filter(|n| !planned.contains(*n)) {
        let path = paths.profile_dir.join(stale);
        if (hooks.file_exists)(&path) {
            let _ = (hooks.parser)(ParserOp::Remove, std::slice::from_ref(&path));
            let _ = (hooks.remove_file)(&path);
            changed = true;
        }
    }

    let result = (hooks.parser)(ParserOp::Check, &written)
        .map_err(|e| format!("profile check failed: {e}"))
        .and_then(|_| {
            (hooks.parser)(ParserOp::Replace, &written)
                .map_err(|e| format!("profile load failed: {e}"))
        });
    // The drop-ins go in whether or not the parser succeeded: they carry `-rpchat-session`,
    // so a drop-in without a loaded profile is a no-op rather than a login that fails.
    let mut dropin_touched = false;
    for d in &plan.dropins {
        let path = d.path(&paths.unit_dir);
        if (hooks.read_file)(&path).as_deref() != Some(d.text.as_str()) {
            match (hooks.write_file)(&path, &d.text) {
                Ok(()) => dropin_touched = true,
                Err(e) => {
                    info.last_error = Some(format!("cannot write {}: {e}", path.display()));
                }
            }
        }
    }
    let wanted: BTreeSet<u32> = plan.dropins.iter().map(|d| d.uid).collect();
    for uid in state.dropin_uids.iter().filter(|u| !wanted.contains(u)) {
        let path = SessionDropin {
            user: String::new(),
            uid: *uid,
            text: String::new(),
        }
        .path(&paths.unit_dir);
        if (hooks.file_exists)(&path) && (hooks.remove_file)(&path).is_ok() {
            dropin_touched = true;
        }
    }
    if dropin_touched {
        if let Err(e) = (hooks.reload_units)() {
            info.last_error = Some(format!("systemctl daemon-reload failed: {e}"));
        }
    }
    state.dropin_uids = wanted.into_iter().collect();

    match result {
        Ok(()) => {
            info.loaded = plan.files.iter().map(|f| f.name.to_string()).collect();
            info.warnings = helper_warnings(&(hooks.unconfined_helpers)(&ctx.login_helpers));
            info.warnings
                .extend(session_warnings(&(hooks.unconfined_session)(&users)));
            info.warnings.extend(pam_duplicate_warning(hooks));
            state.mode = rules.mode;
            state.hash = plan.hash.clone();
            state.loaded = info.loaded.clone();
            state.users = users.clone();
            state.sockets = ctx.discovered.clone();
            state.applied_at = Some((hooks.now)());
            state.last_error = None;
            let _ = changed;
        }
        Err(e) => {
            info.last_error = Some(e.clone());
            state.last_error = Some(e);
            state.applied_at = Some((hooks.now)());
        }
    }
    info.applied_at = state.applied_at.clone();
    if let Err(e) = write_state(hooks, paths, &state) {
        info.last_error = Some(e);
    }
    info
}

/// Warning lines for a session that is running outside the confinement the guard loaded for it.
///
/// AppArmor confinement follows `execve`, so it reaches only what the login helper itself
/// started. A systemd-managed desktop session does not qualify: `systemd --user` is started by
/// PID 1 through `user@<uid>.service`, never through the login helper, so `pam_apparmor`'s hat
/// never applies to it and everything it launches — the compositor, the shell, every terminal —
/// runs unconfined. The hats and the `rpchat-session` profile still load and still look right;
/// what breaks is that nothing meaningful ever enters them, and an empty audit log reads as
/// "nothing happened" instead of "nothing was watched". That is the case this reports, because
/// it is the one failure of the guard that is otherwise invisible.
pub fn session_warnings(unconfined: &[(u32, String)]) -> Vec<String> {
    if unconfined.is_empty() {
        return Vec::new();
    }
    let mut names: Vec<String> = unconfined
        .iter()
        .map(|(pid, comm)| format!("{comm} (pid {pid})"))
        .collect();
    names.sort();
    names.dedup();
    vec![format!(
        "the guard is loaded but the session is NOT confined: {} run unconfined. A systemd-managed session (uwsm, GNOME, KDE) starts the compositor from `systemd --user`, which PID 1 starts through user@<uid>.service — it never passes the login helper, so the hat never reaches it. Nothing is being watched and the audit log stays empty; enforce mode would block nothing either.",
        names.join(", ")
    )]
}

/// Warning lines for login helpers running without a profile: they were started before the
/// profiles were loaded, so the sessions they open cannot be confined until they restart.
pub fn helper_warnings(unconfined: &[(u32, String)]) -> Vec<String> {
    unconfined
        .iter()
        .map(|(pid, exe)| {
            let name = Path::new(exe)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| exe.clone());
            let unit = match name.as_str() {
                "greetd" => "greetd",
                "sddm-helper" => "sddm",
                "sshd" => "sshd",
                _ => "the login service",
            };
            format!(
                "{name} (pid {pid}) is running unconfined: it started before the profiles were loaded, so logins it opens are not guarded until it restarts (from a TTY: systemctl restart {unit}, or reboot); pam_apparmor then reports \"Operation not permitted\" changing to the hat"
            )
        })
        .collect()
}

/// `status.guard` without touching anything: from the state file and the LSM presence.
pub fn current_info(
    policy: Option<&PolicyFile>,
    hooks: &GuardHooks,
    paths: &GuardPaths,
) -> GuardInfo {
    let rules = policy.map(|p| p.guard_rules()).unwrap_or_default();
    let state = read_state(hooks, paths);
    let mut info = GuardInfo {
        available: (hooks.available)(),
        mode: state.mode,
        loaded: state.loaded.clone(),
        users: state.users.clone(),
        pam_configured: pam_configured(hooks),
        ipc_mediation: state.ipc_mediation,
        applied_at: state.applied_at.clone(),
        last_error: state.last_error.clone(),
        ..GuardInfo::default()
    };
    if rules.mode != state.mode {
        info.mode = rules.mode;
        info.residual.push(format!(
            "policy says {} but {} is engaged; guard-apply is pending",
            rules.mode.as_str(),
            state.mode.as_str()
        ));
    }
    if !info.loaded.is_empty() {
        let helpers = match &rules.login_helpers {
            Some(list) => list.clone(),
            None => KNOWN_LOGIN_HELPERS.iter().map(|s| s.to_string()).collect(),
        };
        info.warnings = helper_warnings(&(hooks.unconfined_helpers)(&helpers));
        info.warnings
            .extend(session_warnings(&(hooks.unconfined_session)(&info.users)));
    }
    info.warnings.extend(pam_duplicate_warning(hooks));
    info
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::policy::parse_policy;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    /// An in-memory OS: files, parser calls and discovery results.
    #[derive(Default)]
    pub struct FakeOs {
        pub files: Mutex<HashMap<PathBuf, String>>,
        pub existing: Mutex<Vec<String>>,
        pub parser_calls: Mutex<Vec<(ParserOp, Vec<PathBuf>)>>,
        pub parser_fail: Mutex<Option<ParserOp>>,
        pub discovered: Mutex<Vec<ServedSocket>>,
        /// What the fake `ipc_engage` hook reports back.
        pub ipc: Mutex<IpcOutcome>,
        pub unconfined_session: Mutex<Vec<(u32, String)>>,
        pub uids: Mutex<HashMap<String, u32>>,
        pub reloads: Mutex<u32>,
        pub available: Mutex<bool>,
    }

    impl FakeOs {
        pub fn hooks(self: &Arc<Self>) -> GuardHooks {
            let a = self.clone();
            let b = self.clone();
            let c = self.clone();
            let d = self.clone();
            let e = self.clone();
            let f = self.clone();
            let g = self.clone();
            let h = self.clone();
            let i = self.clone();
            let j = self.clone();
            let k = self.clone();
            let l = self.clone();
            GuardHooks {
                available: Box::new(move || *a.available.lock().unwrap()),
                abi: Box::new(|| Some("abi/4.0".into())),
                file_exists: Box::new(move |p| {
                    b.files.lock().unwrap().contains_key(p)
                        || b.existing.lock().unwrap().iter().any(|e| Path::new(e) == p)
                }),
                read_file: Box::new(move |p| c.files.lock().unwrap().get(p).cloned()),
                write_file: Box::new(move |p, t| {
                    d.files
                        .lock()
                        .unwrap()
                        .insert(p.to_path_buf(), t.to_string());
                    Ok(())
                }),
                remove_file: Box::new(move |p| {
                    e.files.lock().unwrap().remove(p);
                    Ok(())
                }),
                parser: Box::new(move |op, paths| {
                    f.parser_calls.lock().unwrap().push((op, paths.to_vec()));
                    if *f.parser_fail.lock().unwrap() == Some(op) {
                        return Err(format!("{op} exploded"));
                    }
                    Ok(())
                }),
                discover: Box::new(move |_| g.discovered.lock().unwrap().clone()),
                ipc_targets: Box::new(|_, _| IpcPlan::default()),
                app_cgroup: Box::new(|| None),
                ipc_engage: Box::new(move |_| l.ipc.lock().unwrap().clone()),
                unconfined_helpers: Box::new(move |_| Vec::new()),
                unconfined_session: Box::new(move |_| i.unconfined_session.lock().unwrap().clone()),
                uid_of: Box::new(move |name| {
                    j.uids.lock().unwrap().get(name).copied().or(Some(1000))
                }),
                reload_units: Box::new(move || {
                    *k.reloads.lock().unwrap() += 1;
                    Ok(())
                }),
                now: Box::new(move || {
                    let _ = &h;
                    "2026-09-14T12:00:00.000Z".to_string()
                }),
            }
        }
    }

    #[test]
    fn unconfined_login_helper_becomes_a_warning_with_the_restart_hint() {
        let w = helper_warnings(&[(962, "/usr/bin/greetd".to_string())]);
        assert_eq!(w.len(), 1);
        assert!(w[0].starts_with("greetd (pid 962) is running unconfined"));
        assert!(w[0].contains("systemctl restart greetd"));
        assert!(helper_warnings(&[]).is_empty());
    }

    fn paths(dir: &Path) -> GuardPaths {
        GuardPaths {
            profile_dir: dir.join("apparmor.d"),
            state_file: dir.join("guard-state.json"),
            app_exec: DEFAULT_APP_EXEC.to_string(),
            unit_dir: dir.join("systemd"),
            daemon_version: "9.9.9".into(),
        }
    }

    pub fn noctalia_hyprland_ctx(mode_users: &[&str]) -> GuardContext {
        GuardContext {
            users: mode_users.iter().map(|u| u.to_string()).collect(),
            app_exec: DEFAULT_APP_EXEC.to_string(),
            login_helpers: vec!["/usr/lib/sddm/sddm-helper".into(), "/usr/bin/login".into()],
            shells: vec![&NOCTALIA],
            compositors: vec![&HYPRLAND],
            abi: Some("abi/4.0".into()),
            unix_class: true,
            discovered: vec![DiscoveredSocket {
                glob: "@{run}/user/[0-9]*/noctalia-wayland-*.sock".into(),
                owner: Owner::Shell,
                entry: "noctalia".into(),
            }],
            served: Vec::new(),
            ipc: IpcOutcome::default(),
            user_uids: mode_users
                .iter()
                .enumerate()
                .map(|(n, u)| (u.to_string(), 1000 + n as u32))
                .collect(),
            daemon_version: "9.9.9".into(),
        }
    }

    fn rules(json: serde_json::Value) -> GuardRules {
        parse_policy(&json.to_string()).unwrap().guard_rules()
    }

    fn text_of<'a>(plan: &'a GuardPlan, name: &str) -> &'a str {
        &plan.files.iter().find(|f| f.name == name).unwrap().text
    }

    /// A small AppArmor glob matcher for the tests below: `**` crosses `/`, `*` and `?` do not,
    /// `{a,b}` alternates, and `[...]`/`[^...]` is one character. A negated class is allowed to
    /// match `/` here, which is the *more* generous reading — a rule that still misses a path
    /// under it misses it under the parser's reading too.
    fn aa_match(pattern: &str, path: &str) -> bool {
        fn expand(p: &str) -> Vec<String> {
            let Some(open) = p.find('{') else {
                return vec![p.to_string()];
            };
            let close = open + p[open..].find('}').unwrap();
            p[open + 1..close]
                .split(',')
                .flat_map(|alt| expand(&format!("{}{}{}", &p[..open], alt, &p[close + 1..])))
                .collect()
        }
        fn go(p: &[char], n: &[char]) -> bool {
            match p {
                [] => n.is_empty(),
                ['*', '*', rest @ ..] => (0..=n.len()).any(|i| go(rest, &n[i..])),
                ['*', rest @ ..] => (0..=n.len())
                    .take_while(|i| *i == 0 || n[i - 1] != '/')
                    .any(|i| go(rest, &n[i..])),
                ['?', rest @ ..] => !n.is_empty() && n[0] != '/' && go(rest, &n[1..]),
                ['[', rest @ ..] => {
                    let close = rest.iter().position(|c| *c == ']').unwrap();
                    let (neg, set) = match rest[0] {
                        '^' => (true, &rest[1..close]),
                        _ => (false, &rest[..close]),
                    };
                    !n.is_empty() && set.contains(&n[0]) != neg && go(&rest[close + 1..], &n[1..])
                }
                [c, rest @ ..] => !n.is_empty() && n[0] == *c && go(rest, &n[1..]),
            }
        }
        let n: Vec<char> = path.chars().collect();
        expand(&pattern.replace("@{HOME}/", "/home/u/"))
            .iter()
            .any(|p| go(&p.chars().collect::<Vec<_>>(), &n))
    }

    /// The paths a profile's `audit deny … wl` rules cover.
    fn denied_writes(profile: &str) -> Vec<String> {
        profile
            .lines()
            .filter_map(|l| l.trim().strip_prefix("audit deny "))
            .filter_map(|l| l.strip_suffix(" wl,"))
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn the_aa_matcher_reads_globs_like_apparmor() {
        assert!(aa_match("/a/**", "/a/b/c"));
        assert!(aa_match("/a/*", "/a/b"));
        assert!(!aa_match("/a/*", "/a/b/c"));
        assert!(aa_match("/a/{x,y}/**", "/a/y/z"));
        assert!(!aa_match("/a/[^s]*/**", "/a/s/z"));
        assert!(aa_match("/a/[^s]*/**", "/a/t/z"));
        assert!(!aa_match("/a/s?*/**", "/a/s/z"));
        assert!(aa_match("@{HOME}/x", "/home/u/x"));
    }

    /// `guard.noctaliaPluginSources: "allow"` opens exactly `plugins/sources/**`: git's lock file
    /// in a catalogue checkout becomes writable, and every other part of the plugin state —
    /// files directly in `plugins/`, any other subdirectory, names that merely start like
    /// `sources`, the installed plugins, `plugins.json`, `plugin-cache` — stays denied.
    #[test]
    fn noctalia_plugin_sources_allow_opens_only_the_catalogue_checkouts() {
        let lock = "/home/u/.local/state/noctalia/plugins/sources/community/repo/.git/config.lock";
        let official = "/home/u/.local/state/noctalia/plugins/sources/official/repo/.git/HEAD";
        let still_denied = [
            "/home/u/.local/state/noctalia/plugins/foo",
            "/home/u/.local/state/noctalia/plugins/sources",
            "/home/u/.local/state/noctalia/plugins/.hidden",
            "/home/u/.local/state/noctalia/plugins/other/x",
            "/home/u/.local/state/noctalia/plugins/other/deep/x",
            "/home/u/.local/state/noctalia/plugins/s/x",
            "/home/u/.local/state/noctalia/plugins/so/x",
            "/home/u/.local/state/noctalia/plugins/source/x",
            "/home/u/.local/state/noctalia/plugins/sourcez/x",
            "/home/u/.local/state/noctalia/plugins/sourcesx/x",
            "/home/u/.local/state/noctalia/plugins/sources2/repo/.git/config.lock",
            "/home/u/.local/state/noctalia/plugins/xsources/x",
            "/home/u/.local/state/noctalia/plugins/.sources/x",
            "/home/u/.local/state/noctalia/plugin-cache/x",
            "/home/u/.local/state/noctalia/settings.toml",
            "/home/u/.config/noctalia/plugins/evil/Main.qml",
            "/home/u/.config/noctalia/plugins.json",
            "/home/u/.config/noctalia/settings.json",
        ];
        let base =
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"}});
        let mut allow = base.clone();
        allow["guard"]["noctaliaPluginSources"] = "allow".into();
        let mut deny = base.clone();
        deny["guard"]["noctaliaPluginSources"] = "deny".into();

        for shell in [&NOCTALIA, &QUICKSHELL] {
            let mut ctx = noctalia_hyprland_ctx(&["work"]);
            ctx.shells = vec![shell];
            let default_plan = render(&rules(base.clone()), &ctx);
            // Unset and `deny` are byte-for-byte the behaviour before the switch existed.
            assert_eq!(
                default_plan.files,
                render(&rules(deny.clone()), &ctx).files,
                "{}",
                shell.id
            );
            let before = denied_writes(text_of(&default_plan, "rpchat-session"));
            assert!(
                before.iter().any(|r| r == NOCTALIA_PLUGIN_STATE),
                "{}",
                shell.id
            );
            assert!(before.iter().any(|r| aa_match(r, lock)), "{}", shell.id);

            let plan = render(&rules(allow.clone()), &ctx);
            for profile in ["rpchat-session", "rpchat-compositor"] {
                let after = denied_writes(text_of(&plan, profile));
                assert!(!after.iter().any(|r| r == NOCTALIA_PLUGIN_STATE));
                for p in [lock, official] {
                    let hit: Vec<_> = after.iter().filter(|r| aa_match(r, p)).collect();
                    assert!(
                        hit.is_empty(),
                        "{} {profile}: {p} denied by {hit:?}",
                        shell.id
                    );
                }
                for p in still_denied {
                    // Quickshell's row never listed plugin-cache; it is not this switch's to add.
                    if shell.id == "quickshell" && p.contains("plugin-cache") {
                        continue;
                    }
                    assert!(
                        after.iter().any(|r| aa_match(r, p)),
                        "{} {profile}: {p} is no longer denied",
                        shell.id
                    );
                }
            }
            assert!(
                plan.residual
                    .iter()
                    .any(|l| l.contains("guard.noctaliaPluginSources is allow")
                        && l.contains("auto-update will install")),
                "{}",
                shell.id
            );
            assert!(!default_plan
                .residual
                .iter()
                .any(|l| l.contains("noctaliaPluginSources")));
        }

        // A row that never listed the plugin state is untouched, and nothing is disclosed.
        let mut ctx = noctalia_hyprland_ctx(&["work"]);
        ctx.shells = vec![&SWWW];
        let plan = render(&rules(allow), &ctx);
        assert_eq!(plan.files, render(&rules(base), &ctx).files);
        assert!(!plan
            .residual
            .iter()
            .any(|l| l.contains("noctaliaPluginSources")));
    }

    #[test]
    fn a_sealed_policy_takes_the_seal_and_the_escape_hatches_away_from_the_session() {
        // No `lock` block: nothing changes, so an existing policy behaves exactly as before.
        let open = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"}}),
        );
        assert!(!open.protect_policy && !open.deny_escapes);
        let session = text_of(
            &render(&open, &noctalia_hyprland_ctx(&["work"])),
            "rpchat-session",
        )
        .to_string();
        assert!(!session.contains("/etc/rpchat/**"));
        assert!(!session.contains("run0"));

        let sealed = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"},"lock":{}}),
        );
        assert!(sealed.protect_policy && sealed.deny_escapes);
        let plan = render(&sealed, &noctalia_hyprland_ctx(&["work"]));
        let session = text_of(&plan, "rpchat-session");
        // Everywhere the seal lives, read as well as write: the secret is in there.
        for path in SEALED_PATHS {
            assert!(
                session.contains(&format!("  audit deny {path} rwklx,\n")),
                "{path} is not guarded:\n{session}"
            );
        }
        // The binaries that would start a shell outside this profile, or undo the lock.
        for binary in [
            "/usr/bin/run0",
            "/usr/bin/machinectl",
            "/usr/bin/pkexec",
            "/usr/bin/chattr",
            "/usr/sbin/apparmor_parser",
        ] {
            assert!(
                session.contains(&format!("  audit deny {binary} x,\n")),
                "{binary}:\n{session}"
            );
        }
        // `systemd-run` is confined instead of denied: see SYSTEMD_RUN_BINARIES.
        assert!(!session.contains("audit deny /usr/bin/systemd-run"));
        assert!(session.contains("  /usr/bin/systemd-run px -> rpchat-systemd-run,\n"));
        // `sudo` stays available on purpose: its children stay inside the profile, so it gains
        // nobody anything, and taking it away would break the machine for its administrator.
        assert!(!session.contains("audit deny /usr/bin/sudo"));
        // The same denials reach the shell and compositor profiles' parent, the session, not the
        // app: rpchat itself must still read its own policy.
        assert!(!text_of(&plan, "rpchat-app").contains("/etc/rpchat/**"));

        // `lock.denyEscapes: false` keeps the paths guarded but leaves the binaries alone.
        let softer = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"},"lock":{"denyEscapes":false}}),
        );
        let session = text_of(
            &render(&softer, &noctalia_hyprland_ctx(&["work"])),
            "rpchat-session",
        )
        .to_string();
        assert!(session.contains("audit deny /etc/rpchat/** rwklx,"));
        assert!(!session.contains("run0"));
        // Nothing is denied, so systemd-run needs no profile of its own either.
        assert!(!session.contains("rpchat-systemd-run"));
        assert!(render(&softer, &noctalia_hyprland_ctx(&["work"]))
            .files
            .iter()
            .all(|f| f.name != "rpchat-systemd-run"));
    }

    #[test]
    fn renders_the_noctalia_hyprland_sddm_case_in_audit_mode() {
        let r = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"audit","allowBinaries":["/usr/bin/hyprctl-safe"],"extraDenyPaths":["~/.config/hypr/hyprpaper.conf"]}}),
        );
        let plan = render(&r, &noctalia_hyprland_ctx(&["work"]));
        assert_eq!(
            plan.files.iter().map(|f| f.name).collect::<Vec<_>>(),
            vec![
                "rpchat-session",
                "rpchat-app",
                "rpchat-shell",
                "rpchat-compositor",
                "rpchat-login"
            ]
        );
        let session = text_of(&plan, "rpchat-session");
        assert!(session.contains("abi <abi/4.0>,"));
        assert!(session.contains("profile rpchat-session flags=(attach_disconnected,complain) {"));
        assert!(session.contains("  /{,**} ix,\n"));
        assert!(session.contains("  /opt/rpchat/current/rpchat px -> rpchat-app,\n"));
        assert!(session.contains("  /usr/bin/noctalia px -> rpchat-shell,\n"));
        assert!(session.contains("  /usr/bin/Hyprland px -> rpchat-compositor,\n"));
        assert!(session.contains("  /usr/bin/hyprctl-safe ux,\n"));
        // Audit mode: `audit` allow rules, never `deny` (deny is enforced even in complain mode).
        assert!(session.contains("  audit @{run}/user/[0-9]*/hypr/*/.socket.sock rw,\n"));
        assert!(session.contains("  audit @{run}/user/[0-9]*/hypr/*/.socket2.sock rw,\n"));
        assert!(session.contains("  audit @{run}/user/[0-9]*/noctalia-*.sock rw,\n"));
        assert!(
            session.contains("  audit @{run}/user/[0-9]*/noctalia-wayland-*.sock rw,\n"),
            "discovered socket"
        );
        // Scoped to the files that carry the wallpaper, so the shell's own palette and
        // template updates (fetched by a child, which lands in rpchat-session) keep working.
        assert!(session.contains("  audit @{HOME}/.config/noctalia/settings.json wl,\n"));
        assert!(session.contains("  audit @{HOME}/.local/state/noctalia/settings.toml wl,\n"));
        assert!(session.contains("  audit @{HOME}/.config/noctalia/plugins/** wl,\n"));
        assert!(
            !session.contains("community-palettes") && !session.contains("community-templates"),
            "palettes and templates must stay writable: {session}"
        );
        assert!(session.contains("  audit @{HOME}/.config/hypr/hyprpaper.conf wl,\n"));
        assert!(session.contains("  audit signal (send) peer=rpchat-app,\n"));
        assert!(session.contains("  audit ptrace (trace) peer=rpchat-app,\n"));
        assert!(!session.contains("deny"));
        let app = text_of(&plan, "rpchat-app");
        assert!(app.contains(
            "profile rpchat-app /opt/rpchat/current/rpchat flags=(attach_disconnected) {"
        ));
        assert!(app.contains("  file,\n"));
        assert!(app.contains("  audit signal (receive) peer=rpchat-session,\n"));
        assert!(app.contains("  audit ptrace (tracedby) peer=rpchat-compositor,\n"));
        let shell = text_of(&plan, "rpchat-shell");
        assert!(shell.contains("  /{,**} px -> rpchat-session,\n"));
        assert!(
            shell.contains("  audit @{run}/user/[0-9]*/noctalia-*.sock r,\n"),
            "bind (w) allowed, connect (needs r) audited"
        );
        assert!(
            !shell.contains("hypr/*/.socket.sock rw"),
            "shell-only: the shell may talk to the compositor"
        );
        let comp = text_of(&plan, "rpchat-compositor");
        assert!(comp.contains("  /{,**} px -> rpchat-session,\n"));
        assert!(comp.contains("  audit @{run}/user/[0-9]*/noctalia-*.sock rw,\n"));
        let login = text_of(&plan, "rpchat-login");
        assert!(login.contains("profile rpchat-login /{usr/lib/sddm/sddm-helper,usr/bin/login} flags=(attach_disconnected) {"));
        assert!(login.contains("  ^work flags=(attach_disconnected,complain) {\n"));
        assert!(login.contains("    /{,**} px -> rpchat-session,\n"));
        assert!(login.contains("  ^DEFAULT flags=(attach_disconnected,complain) {\n"));
        assert!(login.contains("    /{,**} ux,\n"));
        for f in &plan.files {
            assert!(f.text.contains(&format!("# rpchat-guard {}", plan.hash)));
            assert!(f
                .text
                .contains("@{run}=/run /var/run\n@{HOME}=/home/*/ /root/\n"));
        }
        assert_eq!(plan.shells, vec!["noctalia"]);
        assert_eq!(plan.compositors, vec!["hyprland"]);
        assert!(plan.residual[0].starts_with("audit mode"));
        // Same inputs → same hash; a different mode → a different one.
        assert_eq!(
            render(&r, &noctalia_hyprland_ctx(&["work"])).hash,
            plan.hash
        );
        let mut r2 = r.clone();
        r2.mode = GuardMode::Enforce;
        assert_ne!(
            render(&r2, &noctalia_hyprland_ctx(&["work"])).hash,
            plan.hash
        );
    }

    #[test]
    fn enforce_mode_denies_and_drops_complain() {
        let r = rules(
            serde_json::json!({"version":1,"app":{"users":["work","o'neil"]},"guard":{"mode":"enforce","compositorIpc":"deny"}}),
        );
        let plan = render(&r, &noctalia_hyprland_ctx(&["work", "o'neil"]));
        let session = text_of(&plan, "rpchat-session");
        assert!(session.contains("profile rpchat-session flags=(attach_disconnected) {"));
        assert!(!session.contains("complain"));
        assert!(session.contains("  audit deny @{run}/user/[0-9]*/hypr/*/.socket.sock rw,\n"));
        assert!(session.contains("  audit deny signal (send) peer=rpchat-app,\n"));
        let shell = text_of(&plan, "rpchat-shell");
        assert!(
            shell.contains("  audit deny @{run}/user/[0-9]*/hypr/*/.socket.sock rw,\n"),
            "compositorIpc deny reaches the shell"
        );
        assert!(shell.contains("  audit deny @{run}/user/[0-9]*/noctalia-*.sock r,\n"));
        let login = text_of(&plan, "rpchat-login");
        assert!(login.contains("  ^work flags=(attach_disconnected,complain) {\n"));
        assert!(
            login.contains("  ^\"o'neil\" flags=(attach_disconnected,complain) {\n"),
            "odd names are quoted"
        );
        assert!(
            login.contains("complain"),
            "the login profile never enforces"
        );
        assert!(!plan.residual[0].starts_with("audit mode"));
    }

    #[test]
    fn the_apps_data_is_read_only_to_everything_but_the_app() {
        let r = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce","compositorIpc":"deny"}}),
        );
        // `systemd-run` only has a profile of its own once escapes are denied.
        let mut sealed = r.clone();
        sealed.deny_escapes = true;
        let plan = render(&sealed, &noctalia_hyprland_ctx(&["work"]));
        let data = "  audit deny @{HOME}/.config/@rp/** wl,\n";
        let parent = "  audit deny @{HOME}/.config/ wl,\n";
        // Every profile the session can be in — the shell included, though its own files stay
        // writable — and never the app's, which is the one that has to write it.
        for name in [
            "rpchat-session",
            "rpchat-shell",
            "rpchat-compositor",
            "rpchat-systemd-run",
        ] {
            let text = text_of(&plan, name);
            assert!(text.contains(data), "{name} may not write rpchat's data");
            assert!(text.contains(parent), "{name} may not move ~/.config away");
        }
        assert!(!text_of(&plan, "rpchat-app").contains("@rp"));
        assert!(!text_of(&plan, "rpchat-shell")
            .contains("@{HOME}/.local/state/noctalia/settings.toml wl"));
        // Writes only: reading it is how the session shows a character's files.
        assert!(!text_of(&plan, "rpchat-session").contains("@rp/** r"));
        assert!(plan
            .residual
            .iter()
            .any(|l| l.starts_with("rpchat's data is guarded at ~/.config/@rp only")));

        // Audit mode logs the same writes; `protectAppData: false` writes nothing for it.
        let audit = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"audit"}}),
        );
        assert!(text_of(
            &render(&audit, &noctalia_hyprland_ctx(&["work"])),
            "rpchat-session"
        )
        .contains("  audit @{HOME}/.config/@rp/** wl,\n"));
        let off = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce","protectAppData":false}}),
        );
        let plan = render(&off, &noctalia_hyprland_ctx(&["work"]));
        assert!(plan
            .files
            .iter()
            .all(|f| !f.text.contains("@rp") && !f.text.contains("@{HOME}/.config/ wl")));
        assert!(!plan
            .residual
            .iter()
            .any(|l| l.starts_with("rpchat's data is guarded")));
    }

    #[test]
    fn switches_off_parts_and_falls_back_without_shell_or_compositor() {
        let r = rules(
            serde_json::json!({"version":1,"app":{"users":["a"]},"guard":{"mode":"audit","protectApp":false,"wallpaper":false,"compositorIpc":"allow"}}),
        );
        let ctx = GuardContext {
            users: vec!["a".into()],
            app_exec: DEFAULT_APP_EXEC.into(),
            login_helpers: vec!["/usr/lib/sddm/sddm-helper".into()],
            shells: vec![&NOCTALIA],
            compositors: vec![&HYPRLAND],
            abi: None,
            unix_class: true,
            discovered: vec![],
            served: Vec::new(),
            ipc: IpcOutcome::default(),
            user_uids: vec![("a".to_string(), 1000)],
            daemon_version: "1".into(),
        };
        let plan = render(&r, &ctx);
        assert_eq!(
            plan.files.iter().map(|f| f.name).collect::<Vec<_>>(),
            vec!["rpchat-session", "rpchat-app", "rpchat-login"]
        );
        let session = text_of(&plan, "rpchat-session");
        assert!(!session.contains("abi <"));
        assert!(!session.contains("noctalia"));
        assert!(!session.contains("hypr"));
        assert!(!session.contains("signal (send)"));
        assert!(
            session.contains("profile rpchat-login /usr/lib/sddm/sddm-helper")
                || text_of(&plan, "rpchat-login")
                    .contains("profile rpchat-login /usr/lib/sddm/sddm-helper flags=")
        );
        // Nothing found on the box: residuals say so, the login profile has no attachment.
        let bare = GuardContext {
            users: vec!["a".into()],
            app_exec: DEFAULT_APP_EXEC.into(),
            ..GuardContext::default()
        };
        let r2 = rules(
            serde_json::json!({"version":1,"app":{"users":["a"]},"guard":{"mode":"enforce"}}),
        );
        let plan2 = render(&r2, &bare);
        assert!(text_of(&plan2, "rpchat-login")
            .contains("profile rpchat-login flags=(attach_disconnected) {"));
        assert!(plan2
            .residual
            .iter()
            .any(|r| r.starts_with("no login helper found")));
        assert!(plan2
            .residual
            .iter()
            .any(|r| r.starts_with("no known shell found")));
        assert!(plan2
            .residual
            .iter()
            .any(|r| r.starts_with("no known compositor found")));
    }

    #[test]
    fn parses_audit_lines_from_kernel_and_journal() {
        let denied = r#"audit: type=1400 audit(1757851200.123:456): apparmor="DENIED" operation="connect" class="file" profile="rpchat-session" name="/run/user/1000/hypr/0c9c_1757_42/.socket.sock" pid=4242 comm="hyprctl" requested_mask="wr" denied_mask="wr" fsuid=1000 ouid=1000"#;
        let a = parse_audit_message(denied).unwrap();
        assert_eq!(
            a,
            GuardAttempt {
                kind: AttemptKind::Ipc,
                target: "/run/user/1000/hypr/0c9c_1757_42/.socket.sock".into(),
                command: "hyprctl".into(),
                pid: 4242,
                blocked: true,
                profile: "rpchat-session".into(),
                operation: "connect".into(),
                requested: Some("wr".into())
            }
        );
        let audited = r#"AVC apparmor="AUDIT" operation="open" class="file" profile="rpchat-session" name="/home/work/.local/state/noctalia/settings.toml" pid=77 comm="vim" requested_mask="w" fsuid=1000 ouid=1000"#;
        let b = parse_audit_message(audited).unwrap();
        assert_eq!(
            (b.kind, b.blocked, b.command.as_str(), b.target.as_str()),
            (
                AttemptKind::Config,
                false,
                "vim",
                "/home/work/.local/state/noctalia/settings.toml"
            )
        );
        let sig = r#"audit: type=1400 audit(1.2:3): apparmor="ALLOWED" operation="signal" class="signal" profile="rpchat-session" pid=9 comm="kill" requested_mask="send" denied_mask="send" signal=term peer="rpchat-app""#;
        let c = parse_audit_message(sig).unwrap();
        assert_eq!(
            (c.kind, c.target.as_str(), c.blocked),
            (AttemptKind::Signal, "rpchat-app", false)
        );
        let pt = r#"apparmor="DENIED" operation="ptrace" class="ptrace" profile="rpchat-session//null-x" pid=9 comm="gdb" requested_mask="trace" denied_mask="trace" peer="rpchat-app""#;
        assert_eq!(parse_audit_message(pt).unwrap().kind, AttemptKind::Ptrace);
        let ex = r#"apparmor="DENIED" operation="exec" class="file" profile="rpchat-shell" name="/usr/bin/x" pid=1 comm="sh" requested_mask="x" denied_mask="x" target="rpchat-session""#;
        assert_eq!(parse_audit_message(ex).unwrap().kind, AttemptKind::Exec);
        // Sockets reached through a non-connect operation still count as IPC.
        let st = r#"apparmor="DENIED" operation="getattr" class="file" profile="rpchat-shell" name="/run/user/1000/noctalia-wayland-1.sock" pid=1 comm="noctalia" requested_mask="r" denied_mask="r""#;
        assert_eq!(parse_audit_message(st).unwrap().kind, AttemptKind::Ipc);
        // Other profiles, other statuses and non-apparmor lines are ignored.
        assert!(parse_audit_message(
            r#"apparmor="DENIED" operation="open" profile="firefox" name="/x" pid=1 comm="a""#
        )
        .is_none());
        assert!(parse_audit_message(r#"apparmor="STATUS" operation="profile_load" profile="unconfined" name="rpchat-session" pid=1 comm="apparmor_parser""#).is_none());
        assert!(parse_audit_message("usb 1-1: new device").is_none());
        // Journal JSON and kmsg framing.
        let j = format!(
            r#"{{"MESSAGE":{},"_TRANSPORT":"kernel"}}"#,
            serde_json::to_string(denied).unwrap()
        );
        assert_eq!(journal_message(&j).as_deref(), Some(denied));
        assert_eq!(
            journal_message(r#"{"MESSAGE":[104,105]}"#).as_deref(),
            Some("hi")
        );
        assert!(journal_message("nope").is_none());
        assert_eq!(
            kmsg_message(&format!("6,1234,5678,-;{denied}\n")).as_deref(),
            Some(denied)
        );
        assert!(kmsg_message("no separator").is_none());
        // Field splitting keeps quoted spaces.
        let f = audit_fields(r#"a="x y" b=1 c="" d"#);
        assert_eq!(f.get("a").map(String::as_str), Some("x y"));
        assert_eq!(f.get("b").map(String::as_str), Some("1"));
        assert_eq!(f.get("c").map(String::as_str), Some(""));
        assert!(!f.contains_key("d"));
    }

    #[test]
    fn rate_limits_per_target() {
        let mut l = AttemptLimiter::default();
        let t0 = Instant::now();
        assert!(l.allow("/a", t0));
        assert!(!l.allow("/a", t0 + Duration::from_secs(9)));
        assert!(l.allow("/b", t0 + Duration::from_secs(1)));
        assert!(l.allow("/a", t0 + Duration::from_secs(10)));
        assert!(!l.allow("/a", t0 + Duration::from_secs(19)));
    }

    #[test]
    fn generalises_socket_paths() {
        assert_eq!(
            generalise_socket_path(
                "/run/user/1000/hypr/0c9c4a4c3f9f1c0a_1757851200_42/.socket.sock"
            ),
            "@{run}/user/[0-9]*/hypr/*/.socket.sock"
        );
        assert_eq!(
            generalise_socket_path("/run/user/1000/noctalia-wayland-1.sock"),
            "@{run}/user/[0-9]*/noctalia-wayland-*.sock"
        );
        assert_eq!(
            generalise_socket_path("/run/user/1000/sway-ipc.1000.42.sock"),
            "@{run}/user/[0-9]*/sway-ipc.*.*.sock"
        );
        assert_eq!(
            generalise_socket_path("/run/user/1000/niri.wayland-1.1234.sock"),
            "@{run}/user/[0-9]*/niri.wayland-*.*.sock"
        );
        assert_eq!(
            generalise_socket_path("/run/user/1000/quickshell/by-id/deadbeef42/ipc.sock"),
            "@{run}/user/[0-9]*/quickshell/by-id/*/ipc.sock"
        );
        assert_eq!(
            generalise_socket_path("/home/work/.cache/foo/x.sock"),
            "@{HOME}/.cache/foo/x.sock"
        );
        assert_eq!(
            generalise_socket_path("/tmp/swww/wayland-1.sock"),
            "/tmp/swww/wayland-*.sock"
        );
        assert_eq!(generalise_socket_path("/run/user/abc/x"), "/run/user/abc/x");
        assert_eq!(generalise_socket_path("/x"), "/x");
        assert_eq!(normalise_glob("~/.config/x"), "@{HOME}/.config/x");
        assert_eq!(normalise_glob("/etc/x"), "/etc/x");
    }

    #[test]
    fn a_second_pam_apparmor_line_is_reported_as_a_warning() {
        let os = Arc::new(FakeOs::default());
        let hooks = os.hooks();
        let one = "session    optional   pam_apparmor.so      order=user,group,default # rpchat session guard\n";
        assert_eq!(pam_lines(&hooks), None, "no PAM file");
        assert_eq!(pam_configured(&hooks), None);
        assert!(pam_duplicate_warning(&hooks).is_none());

        let f = PathBuf::from("/etc/pam.d/system-login");
        let base = "session    required   pam_env.so\n";
        os.files.lock().unwrap().insert(f.clone(), base.into());
        assert_eq!(pam_lines(&hooks), Some(("/etc/pam.d/system-login", 0)));
        assert_eq!(pam_configured(&hooks), Some(false));
        assert!(pam_duplicate_warning(&hooks).is_none());

        os.files
            .lock()
            .unwrap()
            .insert(f.clone(), format!("{base}{one}"));
        assert_eq!(pam_configured(&hooks), Some(true));
        assert!(pam_duplicate_warning(&hooks).is_none(), "one line is right");

        // A commented-out line does not count; a second live one does.
        os.files
            .lock()
            .unwrap()
            .insert(f.clone(), format!("{base}{one}# {one}"));
        assert!(pam_duplicate_warning(&hooks).is_none(), "comments ignored");
        os.files
            .lock()
            .unwrap()
            .insert(f, format!("{base}{one}session optional pam_apparmor.so\n"));
        let w = pam_duplicate_warning(&hooks).expect("warned");
        assert!(w.contains("2 pam_apparmor.so session lines"), "{w}");
        assert!(w.contains("every login hangs"), "{w}");
    }

    #[test]
    fn an_unconfined_session_is_reported_even_though_every_profile_loaded() {
        assert!(
            session_warnings(&[]).is_empty(),
            "a confined session says nothing"
        );
        let w = session_warnings(&[(7419, "Hyprland".into()), (7453, "noctalia".into())]);
        assert_eq!(w.len(), 1);
        assert!(w[0].contains("NOT confined"), "{}", w[0]);
        assert!(w[0].contains("Hyprland (pid 7419)"), "{}", w[0]);
        assert!(w[0].contains("noctalia (pid 7453)"), "{}", w[0]);
        assert!(w[0].contains("user@<uid>.service"), "{}", w[0]);

        // It rides along with a successful engage: every profile loads, and the status still
        // says the session is outside them.
        let os = Arc::new(FakeOs::default());
        *os.available.lock().unwrap() = true;
        os.existing.lock().unwrap().push("/usr/bin/login".into());
        os.unconfined_session
            .lock()
            .unwrap()
            .push((7419, "Hyprland".into()));
        let dir = PathBuf::from("/etc/apparmor.d");
        let policy = parse_policy(
            &serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"audit"}})
                .to_string(),
        )
        .unwrap();
        let info = apply(Some(&policy), &os.hooks(), &paths(&dir));
        assert!(
            info.loaded.contains(&"rpchat-login".to_string())
                && info.loaded.contains(&"rpchat-session".to_string()),
            "{info:?}"
        );
        assert!(info.last_error.is_none(), "{info:?}");
        assert!(
            info.warnings.iter().any(|w| w.contains("NOT confined")),
            "{:?}",
            info.warnings
        );
    }

    #[test]
    fn the_user_manager_dropin_is_written_reaped_and_removed() {
        let os = Arc::new(FakeOs::default());
        *os.available.lock().unwrap() = true;
        os.existing.lock().unwrap().push("/usr/bin/login".into());
        os.uids.lock().unwrap().insert("work".into(), 1000);
        os.uids.lock().unwrap().insert("alice".into(), 1001);
        let hooks = os.hooks();
        let dir = PathBuf::from("/root");
        let paths = paths(&dir);
        let dropin = |uid: u32| {
            paths
                .unit_dir
                .join(format!("user@{uid}.service.d/rpchat-guard.conf"))
        };

        let engage = |users: &str| {
            parse_policy(&format!(
                r#"{{"version":1,"app":{{"users":[{users}]}},"guard":{{"mode":"audit"}}}}"#
            ))
            .unwrap()
        };

        // Engage for one user: the drop-in lands and the units are reloaded once.
        let info = apply(Some(&engage("\"work\"")), &hooks, &paths);
        assert!(info.last_error.is_none(), "{info:?}");
        let text = os
            .files
            .lock()
            .unwrap()
            .get(&dropin(1000))
            .cloned()
            .expect("drop-in written");
        // The `-` is what keeps a missing profile from blocking the login entirely.
        assert!(text.contains("AppArmorProfile=-rpchat-session"), "{text}");
        assert!(!text.contains("AppArmorProfile=rpchat-session"), "{text}");
        assert_eq!(*os.reloads.lock().unwrap(), 1);

        // Idempotent: same policy, no rewrite, no extra daemon-reload.
        apply(Some(&engage("\"work\"")), &hooks, &paths);
        assert_eq!(
            *os.reloads.lock().unwrap(),
            1,
            "unchanged drop-in must not reload"
        );

        // A user swapped out: the old drop-in is reaped, the new one written.
        apply(Some(&engage("\"alice\"")), &hooks, &paths);
        assert!(
            os.files.lock().unwrap().contains_key(&dropin(1001)),
            "alice gets one"
        );
        assert!(
            !os.files.lock().unwrap().contains_key(&dropin(1000)),
            "work's is reaped"
        );

        // mode: off removes what is left.
        let off = parse_policy(r#"{"version":1,"app":{"users":["alice"]},"guard":{"mode":"off"}}"#)
            .unwrap();
        apply(Some(&off), &hooks, &paths);
        assert!(
            !os.files.lock().unwrap().contains_key(&dropin(1001)),
            "removed on disengage"
        );
    }

    #[test]
    fn two_shells_share_a_profile_and_cannot_drive_each_other() {
        // The point of more than one shell row: a bar that owns its IPC socket *and* a separate
        // wallpaper daemon. Guarding only the first leaves the other's socket open, and the bar
        // could set the wallpaper through it — the exact hole this closes.
        let mut ctx = noctalia_hyprland_ctx(&["work"]);
        ctx.shells = vec![&NOCTALIA, &HYPRPAPER];
        let r = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","shell":["noctalia","hyprpaper"]}
        }));
        let plan = render(&r, &ctx);
        assert_eq!(plan.shells, vec!["noctalia", "hyprpaper"]);

        // The session may not reach either socket, nor either set of files.
        let session = text_of(&plan, "rpchat-session");
        assert!(
            session.contains("audit deny @{run}/user/[0-9]*/noctalia-*.sock rw,"),
            "{session}"
        );
        assert!(
            session.contains("audit deny @{run}/user/[0-9]*/hypr/*/.hyprpaper.sock rw,"),
            "{session}"
        );
        assert!(
            session.contains("audit deny @{HOME}/.config/hypr/hyprpaper.conf wl,"),
            "{session}"
        );
        assert!(
            session.contains("audit deny @{HOME}/.local/state/noctalia/settings.toml wl,"),
            "{session}"
        );

        // Both binaries enter the one shell profile.
        assert!(
            session.contains("/usr/bin/noctalia px -> rpchat-shell,"),
            "{session}"
        );
        assert!(
            session.contains("/usr/bin/hyprpaper px -> rpchat-shell,"),
            "{session}"
        );

        // Inside it: `r` denied on every shell socket, never `rw`. Denying `r` blocks connect
        // (which needs rw) while leaving `w` — the mknod that *binding* is — allowed, so each
        // daemon still serves its own socket. That is what stops noctalia driving hyprpaper.
        let shell = text_of(&plan, "rpchat-shell");
        for sock in [
            "@{run}/user/[0-9]*/noctalia-*.sock",
            "@{run}/user/[0-9]*/hypr/*/.hyprpaper.sock",
        ] {
            assert!(
                shell.contains(&format!("audit deny {sock} r,")),
                "{sock} must be connect-denied: {shell}"
            );
            assert!(
                !shell.contains(&format!("audit deny {sock} rw,")),
                "{sock} must stay bindable: {shell}"
            );
        }
        assert!(
            plan.residual
                .iter()
                .any(|r| r.contains("cannot drive each other")),
            "{:?}",
            plan.residual
        );
    }

    #[test]
    fn the_wallpaper_daemon_row_covers_both_swww_and_awww() {
        // swww was renamed to awww and ships no swww-named binaries, so a row matching only the
        // old names guards nothing while looking like it works: the daemon runs unconfined, the
        // wallpaper still changes, and the audit log stays empty.
        for exe in ["/usr/bin/swww-daemon", "/usr/bin/awww-daemon"] {
            assert!(
                SWWW.binaries.contains(&exe),
                "{exe} must enter rpchat-shell"
            );
        }
        // The client half is the other list: it is denied outright, not transitioned, so a
        // terminal cannot run it. Both spellings, because the rename left the old name working
        // on boxes that still have it.
        for exe in ["/usr/bin/swww", "/usr/bin/awww"] {
            assert!(SWWW.clients.contains(&exe), "{exe} must be denied");
            assert!(
                !SWWW.binaries.contains(&exe),
                "{exe} cannot be both denied and transitioned: conflicting x modifiers"
            );
        }
        for comm in ["swww-daemon", "awww-daemon", "awww"] {
            assert_eq!(
                classify_comm(comm).map(|e| e.id),
                Some("swww"),
                "discovery must attribute {comm} to the wallpaper row"
            );
        }
        // The real socket, verified against awww 0.12.1 on a live session.
        assert!(
            SWWW.sockets.iter().any(|g| glob_match(
                g,
                "@{run}/user/[0-9]*/wayland-1-awww-daemon.sock"
            ) || g.contains("awww")),
            "{:?}",
            SWWW.sockets
        );
        assert!(SWWW.files.contains(&"@{HOME}/.cache/awww/**"));

        // Both policy spellings select it, so an existing "swww" policy keeps working.
        assert_eq!(shell_entry(GuardShell::Swww).map(|e| e.id), Some("swww"));
        assert_eq!(shell_entry(GuardShell::Awww).map(|e| e.id), Some("swww"));
    }

    #[test]
    fn the_login_profile_is_never_complain_in_either_mode() {
        // A complain-mode change_hat() into a hat that does not exist makes the kernel build a
        // learning profile, and that path self-deadlocks: `login` wedges in D state holding the
        // AppArmor policy mutex. `order=user,group,default` misses on every user who is not in
        // `app.users`, so this is the ordinary case, not an edge one.
        for mode in ["audit", "enforce"] {
            let r = rules(
                serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":mode}}),
            );
            let plan = render(&r, &noctalia_hyprland_ctx(&["work"]));
            let login = text_of(&plan, "rpchat-login");
            let header = login
                .lines()
                .find(|l| l.starts_with("profile rpchat-login"))
                .unwrap_or_default();
            assert!(!header.contains("complain"), "{mode}: {header}");
            // Permissive by construction, so enforce takes nothing away.
            assert!(login.contains("  file,\n"), "{login}");
            assert!(login.contains("  change_profile,\n"), "{login}");
            // The hats are entered by name, never built, so they may stay complain.
            assert!(
                login.contains("^work flags=(attach_disconnected,complain)"),
                "{login}"
            );
            assert!(
                login.contains("^DEFAULT flags=(attach_disconnected,complain)"),
                "{login}"
            );
        }
    }

    #[test]
    fn the_sessions_lifelines_are_never_guarded() {
        // Hyprland listens on all of these, so discovery attributes them to the compositor;
        // guarding them would cut every client off from its display server under `enforce`.
        for path in [
            "/run/user/1000/wayland-1",
            "/run/user/1000/wayland-0",
            "/tmp/.X11-unix/X1",
            "/run/user/1000/bus",
            "/run/user/1000/pipewire-0",
            "/run/user/1000/pulse/native",
        ] {
            let glob = generalise_socket_path(path);
            assert!(never_guard(&glob), "{path} -> {glob} should be exempt");
        }
        // The control sockets the guard exists for are not exempt.
        for path in [
            "/run/user/1000/hypr/0c9c_1757_42/.socket.sock",
            "/run/user/1000/hypr/0c9c_1757_42/.socket2.sock",
            "/run/user/1000/noctalia-wayland-1.sock",
            "/run/user/1000/sway-ipc.1000.42.sock",
            "/tmp/swww/wayland-1.sock",
        ] {
            let glob = generalise_socket_path(path);
            assert!(!never_guard(&glob), "{path} -> {glob} should be guarded");
        }
        assert!(glob_match("/a/*/c", "/a/b/c"));
        assert!(!glob_match("/a/*/c", "/a/b/x/c"), "* stops at a separator");
        assert!(glob_match("@{run}/user/*/bus", "@{run}/user/[0-9]*/bus"));
    }

    #[test]
    fn discovery_never_puts_a_display_socket_into_the_profiles() {
        let mut ctx = noctalia_hyprland_ctx(&["work"]);
        ctx.discovered = vec![
            DiscoveredSocket {
                glob: generalise_socket_path("/run/user/1000/wayland-1"),
                owner: Owner::Compositor,
                entry: "hyprland".into(),
            },
            DiscoveredSocket {
                glob: generalise_socket_path("/tmp/.X11-unix/X1"),
                owner: Owner::Compositor,
                entry: "hyprland".into(),
            },
            DiscoveredSocket {
                glob: generalise_socket_path("/run/user/1000/hypr/0c9c_1757_42/.socket2.sock"),
                owner: Owner::Compositor,
                entry: "hyprland".into(),
            },
        ];
        let r = rules(
            serde_json::json!({"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"}}),
        );
        let plan = render(&r, &ctx);
        let session = text_of(&plan, "rpchat-session");
        assert!(!session.contains("wayland-*"), "{session}");
        assert!(!session.contains("-unix"), "{session}");
        assert!(session.contains("audit deny @{run}/user/[0-9]*/hypr/*/.socket*.sock rw"));
    }

    #[test]
    fn parses_proc_fixtures_for_discovery() {
        let unix = "Num       RefCount Protocol Flags    Type St Inode Path\n\
0000000000000001: 00000002 00000000 00010000 0001 01 12345 /run/user/1000/noctalia-wayland-1.sock\n\
0000000000000002: 00000003 00000000 00000000 0001 03 12346 /run/user/1000/noctalia-wayland-1.sock\n\
0000000000000003: 00000002 00000000 00010000 0001 01 12347 @/tmp/dbus-abc\n\
0000000000000004: 00000002 00000000 00010000 0001 01 12348 /run/user/1000/hypr/0c9c_1757_42/.socket.sock\n\
0000000000000005: 00000002 00000000 00010000 0001 01 12349\n\
garbage line\n";
        let l = parse_proc_net_unix(unix);
        assert_eq!(
            l,
            vec![
                ListeningSocket {
                    inode: 12345,
                    path: "/run/user/1000/noctalia-wayland-1.sock".into()
                },
                ListeningSocket {
                    inode: 12348,
                    path: "/run/user/1000/hypr/0c9c_1757_42/.socket.sock".into()
                },
            ]
        );
        assert_eq!(
            parse_status_uid(
                "Name:\tnoctalia\nUmask:\t0022\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\n"
            ),
            Some(1000)
        );
        assert_eq!(parse_status_uid("Name:\tx\n"), None);
        assert_eq!(socket_inode("socket:[12345]"), Some(12345));
        assert_eq!(socket_inode("pipe:[1]"), None);
        assert_eq!(classify_comm("noctalia").map(|e| e.id), Some("noctalia"));
        assert_eq!(
            classify_comm("Hyprland").map(|e| (e.id, e.owner)),
            Some(("hyprland", Owner::Compositor))
        );
        assert_eq!(classify_comm("swww-daemon").map(|e| e.id), Some("swww"));
        assert!(classify_comm("bash").is_none());
    }

    #[test]
    fn state_round_trips() {
        let s = GuardState {
            mode: GuardMode::Audit,
            hash: "abc".into(),
            loaded: vec!["rpchat-session".into()],
            users: vec!["work".into()],
            sockets: vec![DiscoveredSocket {
                glob: "@{run}/user/[0-9]*/noctalia-wayland-*.sock".into(),
                owner: Owner::Shell,
                entry: "noctalia".into(),
            }],
            ipc_mediation: Some(IpcMediation::Bpf),
            dropin_uids: vec![1000],
            applied_at: Some("2026-09-14T12:00:00.000Z".into()),
            last_error: None,
        };
        let text = s.to_json();
        assert!(text.contains("\"mode\": \"audit\""));
        assert!(text.contains("\"owner\": \"shell\""));
        assert_eq!(GuardState::parse(&text), Some(s));
        assert_eq!(GuardState::parse("{}"), Some(GuardState::default()));
        assert!(GuardState::parse("{").is_none());
        let info = GuardInfo {
            available: true,
            mode: GuardMode::Enforce,
            loaded: vec![],
            users: vec![],
            residual: vec!["x".into()],
            pam_configured: Some(true),
            ..GuardInfo::default()
        };
        let v = serde_json::to_value(&info).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"available":true,"mode":"enforce","loaded":[],"users":[],"residual":["x"],"pamConfigured":true})
        );
    }

    #[test]
    fn apply_engages_reloads_idempotently_and_disengages() {
        let os = Arc::new(FakeOs::default());
        *os.available.lock().unwrap() = true;
        os.existing.lock().unwrap().extend(
            [
                "/usr/lib/sddm/sddm-helper",
                "/usr/bin/noctalia",
                "/usr/bin/Hyprland",
            ]
            .map(String::from),
        );
        os.files.lock().unwrap().insert(
            PathBuf::from("/etc/pam.d/system-login"),
            "session optional pam_apparmor.so order=user,group,default\n".into(),
        );
        os.discovered.lock().unwrap().push(ServedSocket {
            path: "/run/user/1000/noctalia-wayland-1.sock".into(),
            owner: Owner::Shell,
            entry: "noctalia".into(),
            pid: 4242,
        });
        let hooks = os.hooks();
        let p = paths(Path::new("/t"));
        let policy =
            parse_policy(r#"{"version":1,"app":{"users":["work"]},"guard":{"mode":"audit"}}"#)
                .unwrap();

        let info = apply(Some(&policy), &hooks, &p);
        assert_eq!(info.last_error, None, "{info:?}");
        assert!(info.available);
        assert_eq!(info.mode, GuardMode::Audit);
        assert_eq!(
            info.loaded,
            vec![
                "rpchat-session",
                "rpchat-app",
                "rpchat-shell",
                "rpchat-compositor",
                "rpchat-login"
            ]
        );
        assert_eq!(info.users, vec!["work"]);
        assert_eq!(info.pam_configured, Some(true));
        assert_eq!(info.shell.as_deref(), Some("noctalia"));
        assert_eq!(info.compositor.as_deref(), Some("hyprland"));
        assert_eq!(info.applied_at.as_deref(), Some("2026-09-14T12:00:00.000Z"));
        let calls = os.parser_calls.lock().unwrap().clone();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, ParserOp::Check);
        assert_eq!(calls[1].0, ParserOp::Replace);
        assert_eq!(calls[1].1.len(), 5);
        assert!(calls[1].1[0].ends_with("apparmor.d/rpchat-session"));
        let state = GuardState::parse(&os.files.lock().unwrap()[&p.state_file]).unwrap();
        assert_eq!(state.mode, GuardMode::Audit);
        assert_eq!(state.sockets.len(), 1);
        let session_text = os.files.lock().unwrap()[&p.profile_dir.join("rpchat-session")].clone();
        assert!(session_text.contains("noctalia-wayland-*.sock rw,"));

        // Discovery finds nothing next time (shell not running): the cache keeps the socket,
        // files are unchanged, the profiles are still (re)loaded.
        os.discovered.lock().unwrap().clear();
        let again = apply(Some(&policy), &hooks, &p);
        assert_eq!(again.last_error, None);
        assert_eq!(
            os.files.lock().unwrap()[&p.profile_dir.join("rpchat-session")],
            session_text
        );
        assert_eq!(os.parser_calls.lock().unwrap().len(), 4);

        // current_info reads the state without touching the parser; a policy change is flagged.
        let cur = current_info(Some(&policy), &hooks, &p);
        assert_eq!(
            (cur.mode, cur.loaded.len(), cur.pam_configured),
            (GuardMode::Audit, 5, Some(true))
        );
        assert!(cur.residual.is_empty());
        let enforce =
            parse_policy(r#"{"version":1,"app":{"users":["work"]},"guard":{"mode":"enforce"}}"#)
                .unwrap();
        let pending = current_info(Some(&enforce), &hooks, &p);
        assert_eq!(pending.mode, GuardMode::Enforce);
        assert!(pending.residual[0].contains("guard-apply is pending"));

        // Enforce rewrites the files (deny rules) and reloads.
        let e = apply(Some(&enforce), &hooks, &p);
        assert_eq!(e.mode, GuardMode::Enforce);
        assert!(
            os.files.lock().unwrap()[&p.profile_dir.join("rpchat-session")].contains("audit deny")
        );

        // A parser failure is reported and recorded, nothing else breaks.
        *os.parser_fail.lock().unwrap() = Some(ParserOp::Check);
        let bad = apply(Some(&enforce), &hooks, &p);
        assert!(bad
            .last_error
            .as_deref()
            .unwrap()
            .contains("profile check failed: check exploded"));
        assert!(bad.loaded.is_empty());
        assert!(GuardState::parse(&os.files.lock().unwrap()[&p.state_file])
            .unwrap()
            .last_error
            .is_some());
        *os.parser_fail.lock().unwrap() = None;

        // mode off: unloaded, files removed, state cleared; a second off is a no-op.
        let off = parse_policy(r#"{"version":1,"app":{"users":["work"]},"guard":{"mode":"off"}}"#)
            .unwrap();
        let before = os.parser_calls.lock().unwrap().len();
        let o = apply(Some(&off), &hooks, &p);
        assert_eq!(
            (o.mode, o.loaded.len(), o.last_error),
            (GuardMode::Off, 0, None)
        );
        let calls = os.parser_calls.lock().unwrap().clone();
        assert_eq!(calls[before].0, ParserOp::Remove);
        assert_eq!(calls[before].1.len(), 5);
        assert!(!os
            .files
            .lock()
            .unwrap()
            .contains_key(&p.profile_dir.join("rpchat-session")));
        assert_eq!(
            GuardState::parse(&os.files.lock().unwrap()[&p.state_file])
                .unwrap()
                .mode,
            GuardMode::Off
        );
        apply(None, &hooks, &p);
        assert_eq!(os.parser_calls.lock().unwrap().len(), before + 1);

        // Without the LSM nothing is written and the status says why.
        *os.available.lock().unwrap() = false;
        let na = apply(Some(&policy), &hooks, &p);
        assert!(!na.available);
        assert!(na
            .last_error
            .as_deref()
            .unwrap()
            .contains("AppArmor is not active"));
        assert_eq!(os.parser_calls.lock().unwrap().len(), before + 1);
    }

    /// The wallpaper lock needs two rules, because neither covers the other. The file rule
    /// stops `open()` and `bind`; only the `unix` rule stops `connect()` on a kernel with
    /// fine-grained AF_UNIX mediation, and it has to be written against the peer's label
    /// because `addr=` cannot name a filesystem socket.
    #[test]
    fn the_shell_sockets_are_denied_as_files_and_the_shell_as_a_unix_peer() {
        let r = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","shell":["noctalia"],"compositorIpc":"shell-only"},
            "lock":{}
        }));
        let plan = render(&r, &noctalia_hyprland_ctx(&["work"]));
        let sock = "@{run}/user/[0-9]*/noctalia-*.sock";
        let unix = "  audit deny unix (connect) peer=(label=rpchat-shell),\n";

        // Everything that is not the shell: no opening the node, no reaching what serves it.
        for profile in ["rpchat-session", "rpchat-compositor", "rpchat-systemd-run"] {
            let text = text_of(&plan, profile);
            assert!(
                text.contains(&format!("  audit deny {sock} rw,\n")),
                "{profile}:\n{text}"
            );
            assert!(text.contains(unix), "{profile}:\n{text}");
        }

        // The shell serves its socket and reaches none of them, its own included. `accept` is
        // not `connect`, so the one rule does both jobs.
        let shell = text_of(&plan, "rpchat-shell");
        assert!(
            shell.contains(&format!("  audit deny {sock} r,\n")),
            "{shell}"
        );
        assert!(shell.contains(unix), "{shell}");
        assert!(
            !shell.contains(&format!("audit deny {sock} rw,")),
            "{shell}"
        );

        // The app is what the characters act through, and it is not guarded here.
        assert!(!text_of(&plan, "rpchat-app").contains("unix (connect)"));

        // `guard.wallpaper: false` asks for none of it, so neither rule is written.
        let off = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","wallpaper":false}
        }));
        let text = text_of(
            &render(&off, &noctalia_hyprland_ctx(&["work"])),
            "rpchat-session",
        )
        .to_string();
        assert!(!text.contains("noctalia-"), "{text}");
        assert!(!text.contains("unix (connect)"), "{text}");

        // Audit mode logs the same reach without blocking it.
        let audited = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"audit","shell":["noctalia"]}
        }));
        let text = text_of(
            &render(&audited, &noctalia_hyprland_ctx(&["work"])),
            "rpchat-session",
        )
        .to_string();
        assert!(
            text.contains("  audit unix (connect) peer=(label=rpchat-shell),\n"),
            "{text}"
        );
        assert!(!text.contains("audit deny unix"), "{text}");
    }

    /// The client denial is a stand-in for mediating `connect()`, so it lifts the moment
    /// `connect()` is really mediated — and that is not a nicety.
    ///
    /// `awww-daemon` runs `/usr/bin/awww` through `sh` as part of its own startup, to put back
    /// the wallpaper it had. Denying the path breaks that, measured on the reference box:
    ///
    /// ```text
    /// awww-daemon[1532]: sh: line 1: /usr/bin/awww: Permission denied
    /// ```
    ///
    /// With the IPC guard live the daemon's own `awww` works (it inherits the daemon's cgroup,
    /// which is in the allow-list) and a terminal's `awww` is refused at `connect()` instead —
    /// a better wall in a better place, so keeping this one costs without buying.
    #[test]
    fn the_client_denial_lifts_once_connect_is_really_mediated() {
        let r = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","shell":["awww","noctalia"]}
        }));
        let mut ctx = noctalia_hyprland_ctx(&["work"]);
        ctx.shells = vec![&SWWW, &NOCTALIA];

        // No mediation anywhere: the low wall is all there is, so it stays up.
        ctx.unix_class = false;
        ctx.ipc = IpcOutcome::default();
        let plan = render(&r, &ctx);
        assert!(text_of(&plan, "rpchat-session").contains("  audit deny /usr/bin/awww x,\n"));
        assert!(plan.residual.iter().any(|l| l.contains("low wall")));

        // The BPF IPC guard is mediating connect(): the exec denial goes, and so does its
        // apology in the residual list.
        ctx.ipc = IpcOutcome {
            mediation: IpcMediation::Bpf,
            allow_compositor: false,
            spared: 0,
            reason: None,
            targets: 2,
        };
        let plan = render(&r, &ctx);
        for profile in ["rpchat-session", "rpchat-shell", "rpchat-compositor"] {
            let text = text_of(&plan, profile);
            assert!(
                !text.contains("/usr/bin/awww x,"),
                "{profile} must let the wallpaper daemon run its own client:\n{text}"
            );
        }
        // The daemon half still transitions, which is what starts the shell at all.
        assert!(text_of(&plan, "rpchat-session")
            .contains("  /usr/bin/awww-daemon px -> rpchat-shell,\n"));
        assert!(!plan.residual.iter().any(|l| l.contains("low wall")));
        assert!(!plan
            .residual
            .iter()
            .any(|l| l.contains("one binary for both")));

        // Same again on a kernel whose AppArmor can mediate connect() by itself: the profile
        // rule is the wall there, so the stand-in is equally unnecessary.
        ctx.unix_class = true;
        ctx.ipc = IpcOutcome::default();
        let plan = render(&r, &ctx);
        assert!(!text_of(&plan, "rpchat-session").contains("/usr/bin/awww x,"));
        assert!(!plan.residual.iter().any(|l| l.contains("low wall")));
    }

    /// The socket cannot be closed on a kernel with no `unix` mediation class, so the client
    /// that speaks to it is — and the residual list says which of the two happened.
    #[test]
    fn the_wallpaper_client_is_denied_and_the_gap_is_reported() {
        let policy = serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","shell":["awww","noctalia"]}
        });
        let r = rules(policy);
        let mut ctx = noctalia_hyprland_ctx(&["work"]);
        ctx.shells = vec![&SWWW, &NOCTALIA];
        ctx.unix_class = false;
        let plan = render(&r, &ctx);

        // The client half is denied everywhere the session can reach, the daemon half is not:
        // one must not start a shell, the other must.
        for profile in ["rpchat-session", "rpchat-shell", "rpchat-compositor"] {
            let text = text_of(&plan, profile);
            for client in ["/usr/bin/awww", "/usr/bin/swww"] {
                assert!(
                    text.contains(&format!("  audit deny {client} x,\n")),
                    "{profile} must deny {client}:\n{text}"
                );
            }
            assert!(
                text.contains("  /usr/bin/awww-daemon px -> rpchat-shell,\n"),
                "{profile} must still let the daemon start:\n{text}"
            );
            // Denying and transitioning the same path is `conflicting x modifiers`, which does
            // not load at all — the one mistake here that turns the guard off.
            assert!(!text.contains("/usr/bin/awww px ->"), "{profile}:\n{text}");
        }
        // The app is how a character sets the wallpaper, and it is not confined by this.
        assert!(!text_of(&plan, "rpchat-app").contains("/usr/bin/awww"));

        // Said out loud, both halves: what this kernel cannot do, and how low the wall is.
        let residual = plan.residual.join("\n");
        assert!(
            residual.contains("wallpaper IPC is NOT guarded"),
            "{residual}"
        );
        assert!(residual.contains("low wall"), "{residual}");
        // noctalia ships one binary for both jobs, so its client survives and that is said too.
        assert!(residual.contains("one binary for both"), "{residual}");

        // A kernel that *can* mediate connect gets no such warning.
        ctx.unix_class = true;
        let residual = render(&r, &ctx).residual.join("\n");
        assert!(
            !residual.contains("wallpaper IPC is NOT guarded"),
            "{residual}"
        );
    }

    /// `systemd-run` is confined, not denied: `--user` and `--scope` keep working (that is how
    /// `uwsm app` starts the shell) and only the system manager, which nothing confines, is out
    /// of reach.
    #[test]
    fn systemd_run_is_confined_rather_than_denied() {
        let r = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce"},"lock":{}
        }));
        let plan = render(&r, &noctalia_hyprland_ctx(&["work"]));
        assert!(plan.files.iter().any(|f| f.name == "rpchat-systemd-run"));

        // Every profile the session can reach sends systemd-run to the same place, so it does
        // not matter whether the compositor, the shell or a terminal launched it.
        for profile in ["rpchat-session", "rpchat-shell", "rpchat-compositor"] {
            let text = text_of(&plan, profile);
            assert!(
                text.contains("  /usr/bin/systemd-run px -> rpchat-systemd-run,\n"),
                "{profile}:\n{text}"
            );
            assert!(
                !text.contains("audit deny /usr/bin/systemd-run"),
                "{profile}"
            );
        }

        let sdrun = text_of(&plan, "rpchat-systemd-run");
        // The escape: the system manager runs as PID 1 and no profile confines it.
        assert!(
            sdrun.contains("  audit deny @{run}/dbus/system_bus_socket rw,\n"),
            "{sdrun}"
        );
        assert!(
            sdrun.contains("  audit deny @{run}/systemd/private rw,\n"),
            "{sdrun}"
        );
        assert!(sdrun.contains("  audit deny dbus bus=system,\n"), "{sdrun}");
        // Not the escape: the user manager is confined by this guard's own drop-in, and a
        // `--scope` command is exec'd by systemd-run itself. Neither goes near the user bus
        // being denied, and `uwsm app -- noctalia` still lands the shell in rpchat-shell.
        assert!(!sdrun.contains("@{run}/user/[0-9]*/bus"), "{sdrun}");
        assert!(
            sdrun.contains("  /usr/bin/noctalia px -> rpchat-shell,\n"),
            "{sdrun}"
        );
        assert!(
            sdrun.contains("  /{,**} px -> rpchat-session,\n"),
            "{sdrun}"
        );
        // It is still the session running it: the seal stays unreadable, the shell's socket
        // stays out of reach. The `x` is gone from the sealed paths because the catch-all above
        // already sends every exec to rpchat-session, which denies it there.
        assert!(
            sdrun.contains("  audit deny /etc/rpchat/** rwkl,\n"),
            "{sdrun}"
        );
        assert!(
            sdrun.contains("  audit deny @{run}/user/[0-9]*/noctalia-*.sock rw,\n"),
            "{sdrun}"
        );
    }

    /// `guard.allowBinaries` wins over every rule this file would write for the same path.
    /// Before it did, the two rules collided: `ux` next to a `px` transition is
    /// `conflicting x modifiers` and the guard does not load at all, while `ux` next to a
    /// `deny` parses and then quietly loses.
    #[test]
    fn allow_binaries_replace_the_rule_the_guard_would_have_written() {
        let r = rules(serde_json::json!({
            "version":1,"app":{"users":["work"]},
            "guard":{"mode":"enforce","allowBinaries":["/usr/bin/run0","/usr/bin/noctalia","/usr/bin/systemd-run"]},
            "lock":{}
        }));
        let plan = render(&r, &noctalia_hyprland_ctx(&["work"]));
        let session = text_of(&plan, "rpchat-session");
        for binary in ["/usr/bin/run0", "/usr/bin/noctalia", "/usr/bin/systemd-run"] {
            assert_eq!(
                session.matches(&format!("  {binary} ")).count(),
                1,
                "{binary} has more than one exec rule:\n{session}"
            );
            assert!(session.contains(&format!("  {binary} ux,\n")), "{binary}");
            assert!(
                !session.contains(&format!("audit deny {binary} x,")),
                "{binary}"
            );
            assert!(!session.contains(&format!("  {binary} px ->")), "{binary}");
        }
        // The other spelling of each is untouched: allowing one path allows that path.
        assert!(session.contains("  audit deny /bin/run0 x,\n"));
        assert!(session.contains("  /usr/local/bin/noctalia px -> rpchat-shell,\n"));
        assert!(session.contains("  /bin/systemd-run px -> rpchat-systemd-run,\n"));
    }

    /// The generated profiles pass `apparmor_parser -Q` when the parser is installed (CI has
    /// it; the container may). Skipped otherwise.
    #[test]
    fn generated_profiles_pass_apparmor_parser_when_available() {
        let parser = ["/usr/sbin/apparmor_parser", "/usr/bin/apparmor_parser"]
            .into_iter()
            .find(|p| Path::new(p).exists());
        let Some(parser) = parser else {
            eprintln!("apparmor_parser not installed; skipping");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let abi = if Path::new("/etc/apparmor.d/abi/4.0").exists() {
            Some("abi/4.0".to_string())
        } else {
            None
        };
        // The `lock` cases matter as much as the rest: a sealed policy adds the only rules in
        // this file whose permissions include exec, and those have to be spelled differently per
        // mode. Rendering them here is what stops that being discovered on somebody's machine.
        //
        // `allowBinaries` names an escape binary and a shell binary on purpose: both are paths
        // this file writes its own exec rule for, and two exec rules for one path is
        // `conflicting x modifiers` — a parser error, so the guard silently does not load.
        for (mode, ipc, lock) in [
            ("audit", "shell-only", false),
            ("enforce", "deny", false),
            ("enforce", "allow", false),
            ("audit", "shell-only", true),
            ("enforce", "shell-only", true),
        ] {
            let mut policy = serde_json::json!({"version":1,"app":{"users":["work","o'neil"]},"guard":{"mode":mode,"compositorIpc":ipc,"allowBinaries":["/usr/bin/free","/usr/bin/systemd-run","/usr/bin/noctalia"],"extraDenyPaths":["~/.config/hypr/hyprpaper.conf"],"extraDenySockets":["/run/user/1000/extra.sock"]}});
            if lock {
                policy
                    .as_object_mut()
                    .unwrap()
                    .insert("lock".into(), serde_json::json!({}));
            }
            // The enforce runs also parse the `noctaliaPluginSources: "allow"` rules, whose
            // character-class globs only the real parser can vouch for.
            if mode == "enforce" {
                policy["guard"]
                    .as_object_mut()
                    .unwrap()
                    .insert("noctaliaPluginSources".into(), serde_json::json!("allow"));
            }
            let r = rules(policy);
            let mut ctx = noctalia_hyprland_ctx(&["work", "o'neil"]);
            ctx.abi = abi.clone();
            let plan = render(&r, &ctx);
            if mode == "enforce" {
                assert!(
                    plan.files
                        .iter()
                        .any(|f| f.text.contains("plugins/sources?*/**")),
                    "the enforce runs must render the plugin-sources carve-out"
                );
            }
            let mut files = Vec::new();
            for f in &plan.files {
                let path = dir.path().join(format!("{}-{mode}-{ipc}-{lock}", f.name));
                std::fs::write(&path, &f.text).unwrap();
                files.push(path);
            }
            if std::env::var_os("RPCHATD_DUMP_PROFILES").is_some() && mode == "audit" {
                for f in &plan.files {
                    println!("===== /etc/apparmor.d/{} =====\n{}", f.name, f.text);
                }
            }
            let out = match std::process::Command::new(parser)
                .arg("-Q")
                .arg("-K")
                .args(&files)
                .output()
            {
                Ok(out) => out,
                // The parser is installed and this profile may not run it: a developer box with
                // this very guard enforcing, which denies `apparmor_parser` to the session. A
                // red test here looks exactly like a syntax error and is not one, so say so and
                // leave the checking to CI, which is unconfined.
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                    eprintln!("apparmor_parser is denied to this profile (the guard is enforcing); skipping");
                    return;
                }
                Err(e) => panic!("cannot run {parser}: {e}"),
            };
            assert!(
                out.status.success(),
                "apparmor_parser -Q failed for {mode}/{ipc}{}:\n{}\n{}",
                if lock { " (sealed)" } else { "" },
                String::from_utf8_lossy(&out.stderr),
                plan.files
                    .iter()
                    .map(|f| f.text.clone())
                    .collect::<Vec<_>>()
                    .join("\n")
            );
        }
    }
}
