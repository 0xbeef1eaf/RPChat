//! The root-owned policy file (`/etc/rpchat/policy.json`).
//!
//! The daemon only interprets `inputLock`; the `settings` block is validated for shape and
//! handed to the app verbatim through the `policy` request. Loading is cached on the file's
//! mtime so re-reading on every `policy`/`lock` request is cheap.

use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::remote::{PackRules, PacksPolicy, RemotePolicy, RemoteRules};
use crate::seal::{LockPolicy, LockRules};

/// Default policy file location (`POLICY_FILE_PATH` in `@rp/shared`).
pub const DEFAULT_POLICY_PATH: &str = "/etc/rpchat/policy.json";

/// Shortest lock the daemon will hold (matches the app's `INPUT_LOCK_MIN_MS`).
pub const MIN_LOCK_MS: u64 = 1000;
/// `inputLock.maxDurationMs` default.
pub const DEFAULT_MAX_LOCK_MS: u64 = 300_000;
/// `vtLock.maxDurationMs` default. Same five minutes as the input lock: long enough for a
/// character to hold the user's attention, short enough that a forgotten lock is not a reboot.
pub const DEFAULT_MAX_VT_LOCK_MS: u64 = 300_000;
/// What a cap of `-1` ("unlimited", `UNLIMITED` in `@rp/shared`) stands for.
pub const UNLIMITED: f64 = -1.0;
/// The longest lock "unlimited" can still mean: a hundred years, so `until` never overflows.
pub const UNLIMITED_LOCK_MS: u64 = 100 * 365 * 24 * 60 * 60 * 1000;
/// `inputLock.emergencyHoldMs` default and bounds.
pub const DEFAULT_EMERGENCY_HOLD_MS: u64 = 5000;
pub const MIN_EMERGENCY_HOLD_MS: u64 = 500;
pub const MAX_EMERGENCY_HOLD_MS: u64 = 60_000;
/// Refuse absurd policy files instead of parsing them.
pub const MAX_POLICY_BYTES: u64 = 256 * 1024;

/// Key that ends a lock when held (`inputLock.emergencyKey`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmergencyKey {
    #[default]
    Esc,
    F1,
    F12,
    Pause,
}

impl EmergencyKey {
    /// Linux `KEY_*` scancode of this key.
    pub fn code(self) -> u16 {
        match self {
            EmergencyKey::Esc => 1,
            EmergencyKey::F1 => 59,
            EmergencyKey::F12 => 88,
            EmergencyKey::Pause => 119,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            EmergencyKey::Esc => "esc",
            EmergencyKey::F1 => "f1",
            EmergencyKey::F12 => "f12",
            EmergencyKey::Pause => "pause",
        }
    }
}

/// `PolicyFile.inputLock`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InputLockPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emergency_key: Option<EmergencyKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emergency_hold_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// `PolicyFile.vtLock`: whether characters may touch the virtual terminals, and for how long
/// one switch lock may hold. `enabled: false` refuses `vt-lock` *and* `vt-activate` — one knob
/// for "characters do not get to decide which console the user is looking at". `vt-status`
/// stays readable either way; it changes nothing.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VtLockPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_duration_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
}

/// `PolicyFile.app`: how the app itself may behave. `allowQuit: false` makes the app hide every
/// way to quit and makes this daemon relaunch it when its process dies — for the unix users in
/// `users` only, and only while one of them owns the active graphical session.
///
/// The `allow*`/`require*` keys below are the app-enforced restrictions (the pack editor, pack
/// installs and removals, deleting sessions/history/memories, resetting a session's runtime
/// state, event handlers, the sandbox, the action log, a thin-client desktop unpairing from or
/// disconnecting from its server, and keeping a conversation open). The daemon does not act on them — the app refuses those
/// operations on its own IPC boundary — but this struct denies unknown fields, so they are
/// declared here to keep a policy that uses them loadable, and round-trip through `policy`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_quit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub users: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_pack_editor: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_pack_remove: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_pack_install: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_stop_generation: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_delete_session: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_delete_history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_reset_state: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_delete_memories: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_remove_events: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_close_media: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_delete_calendar_events: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_remove_todos: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_sandbox: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_action_log: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_server_unpair: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_server_disconnect: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_character_session: Option<bool>,
}

/// `PolicyFile.dev`: whether the app honours its own development switches. Like the `allow*` keys
/// above this is the app's to enforce, not the daemon's — the app reads it synchronously at
/// startup, from this file's canonical path only, and drops the `RP_*` environment overrides
/// before anything has read them. It is declared here so a policy that uses it loads, survives a
/// round trip through `policy`, and is refused with a type error rather than an unknown field.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_tools: Option<bool>,
}

/// `PolicyFile.companion`: what the policy holds on the paired phones (pinned phone settings,
/// unpairing and per-character overrides, Android device-owner hardening). The app sends it to the
/// phones; the daemon does not act on it, but this struct denies unknown fields, so it is declared
/// here to keep a policy that uses it loadable, and validated so a typo is refused on write rather
/// than silently ignored on the phone.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionPolicy {
    /// Phone setting key -> pinned value; keys and ranges in [`COMPANION_SETTINGS`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<serde_json::Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_unpair: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_character_overrides: Option<bool>,
    /// `false`: the phone's location settings cannot clear or remove geofences.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_clear_geofences: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_owner: Option<CompanionDeviceOwnerPolicy>,
}

/// `PolicyFile.companion.deviceOwner`: the Android device-owner switches.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionDeviceOwnerPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_uninstall: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_force_stop: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock_permissions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_safe_boot: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_factory_reset: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_debugging: Option<bool>,
}

/// The phone settings `companion.settings` may pin: `(key, range)`, `None` for a boolean.
/// Mirrors `COMPANION_POLICY_SETTINGS` in `@rp/shared` (`companion-policy.ts`).
pub const COMPANION_SETTINGS: [(&str, Option<(f64, f64)>); 27] = [
    ("serviceEnabled", None),
    ("privateKeyboard", None),
    ("desktopNotifications", None),
    ("todoReminders", None),
    ("calendar", None),
    ("location", None),
    ("drivingDetection", None),
    ("mediaPlayback", None),
    ("phoneNotifications", None),
    ("health", None),
    ("phoneAudio", None),
    ("audioSpeaker", None),
    ("audioVolumeCap", Some((0.1, 1.0))),
    ("cameraCaptures", None),
    ("phoneAlarms", None),
    ("phoneFocus", None),
    ("phoneOverlay", None),
    ("phoneVibrate", None),
    ("vibrateMaxMs", Some((1000.0, 3_600_000.0))),
    ("phoneWallpaper", None),
    ("wallpaperLockScreen", None),
    ("phoneToys", None),
    ("toysMaxStrength", Some((0.05, 1.0))),
    ("toysMaxMs", Some((1000.0, 3_600_000.0))),
    ("phoneLock", None),
    ("lockMaxMs", Some((3_600_000.0, 90.0 * 86_400_000.0))),
    ("memoryClearMs", Some((10_000.0, 60_000.0))),
];

fn validate_companion(c: &CompanionPolicy) -> Result<(), String> {
    let Some(settings) = &c.settings else {
        return Ok(());
    };
    for (key, value) in settings {
        let Some((_, range)) = COMPANION_SETTINGS.iter().find(|(k, _)| k == key) else {
            return Err(format!(
                "companion.settings.{key} is not a phone setting a policy can pin"
            ));
        };
        match range {
            None if value.is_boolean() => {}
            None => return Err(format!("companion.settings.{key} must be a boolean")),
            Some((min, max)) => match value.as_f64() {
                Some(n) if n.is_finite() && n >= *min && n <= *max => {}
                _ => {
                    return Err(format!(
                        "companion.settings.{key} must be a number from {min} to {max}"
                    ))
                }
            },
        }
    }
    Ok(())
}

/// Effective `app` rules with defaults: quitting allowed, nobody listed.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AppRules {
    pub allow_quit: bool,
    pub users: Vec<String>,
}

impl AppRules {
    pub fn from_policy(app: Option<&AppPolicy>) -> AppRules {
        let Some(app) = app else {
            return AppRules {
                allow_quit: true,
                users: Vec::new(),
            };
        };
        AppRules {
            allow_quit: app.allow_quit.unwrap_or(true),
            users: app.users.clone().unwrap_or_default(),
        }
    }

    /// Whether the daemon should keep the app alive for `user` (by name).
    pub fn keeps_alive(&self, user: &str) -> bool {
        !self.allow_quit && self.users.iter().any(|u| u == user)
    }
}

/// `guard.mode`: whether the session guard (AppArmor confinement of the listed users'
/// login sessions, `src/guard.rs`) is off, only logging (`audit`) or blocking (`enforce`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuardMode {
    #[default]
    Off,
    Audit,
    Enforce,
}

impl GuardMode {
    pub fn as_str(self) -> &'static str {
        match self {
            GuardMode::Off => "off",
            GuardMode::Audit => "audit",
            GuardMode::Enforce => "enforce",
        }
    }
}

/// `guard.compositorIpc`: who may talk to the compositor's control socket.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CompositorIpc {
    Allow,
    #[default]
    ShellOnly,
    Deny,
}

impl CompositorIpc {
    pub fn as_str(self) -> &'static str {
        match self {
            CompositorIpc::Allow => "allow",
            CompositorIpc::ShellOnly => "shell-only",
            CompositorIpc::Deny => "deny",
        }
    }
}

/// `guard.ipcGuard`: whether the BPF LSM program that mediates `connect()` to the shell's
/// sockets is used (`ipcguard.rs`, `docs/spec/ipc-guard-bpf.md`).
///
/// Two values on purpose. A `require` variant that refused to engage the guard at all on a
/// kernel without BPF LSM reads like the safe choice and is the opposite: it turns a kernel
/// update into a desktop that will not confine anything, or will not come up. What is wanted
/// there is a warning in the app, which `GuardInfo.ipcMediation` already carries.
///
/// **The default is `off`, and that is a retreat rather than a design.** The first machine to run
/// this layer in `enforce` failed to reach a login and had to be booted with `apparmor=0`; the
/// program has still never been observed denying a connection anywhere. Until it has, a desktop
/// that cannot be logged into is a worse outcome than a wallpaper lock that only covers `open()`
/// and the config files — which is exactly where the guard stood before this existed, and which
/// the residual list reports honestly. Set `auto` to opt in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum IpcGuardMode {
    /// Use it when the kernel allows it, report `ipcMediation: "none"` when it does not.
    Auto,
    /// Never load it. The AppArmor half of the guard is unaffected.
    #[default]
    Off,
}

impl IpcGuardMode {
    pub fn as_str(self) -> &'static str {
        match self {
            IpcGuardMode::Auto => "auto",
            IpcGuardMode::Off => "off",
        }
    }
}

/// `guard.noctaliaPluginSources`: whether a guarded session may write noctalia's plugin
/// catalogue checkouts (`~/.local/state/noctalia/plugins/sources/**`).
///
/// Noctalia refreshes those `--no-checkout` git repos in the background by running `git` as a
/// child process, and that child lands back in `rpchat-session`, so under enforce the refresh is
/// denied (`.git/config.lock`). It cannot simply be allowed: installs and plugin auto-update
/// (`plugins.auto_update`) copy from those repos into `~/.config/noctalia/plugins/`, and a plugin
/// is code the shell runs — the shell may write `settings.toml`. A session that can write the
/// catalogue can plant a commit that auto-update installs, which defeats the wallpaper lock.
/// So `allow` is an opt-in trade, and the residual list says so.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PluginSources {
    Allow,
    #[default]
    Deny,
}

impl PluginSources {
    pub fn as_str(self) -> &'static str {
        match self {
            PluginSources::Allow => "allow",
            PluginSources::Deny => "deny",
        }
    }
}

/// `guard.shell` as written in the policy: one name or a list of them. A machine often has
/// more than one — a bar/shell that owns its own IPC socket and a separate wallpaper daemon —
/// and guarding only the first leaves the other's socket open to everyone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum GuardShells {
    One(GuardShell),
    Many(Vec<GuardShell>),
}

impl GuardShells {
    pub fn into_vec(self) -> Vec<GuardShell> {
        match self {
            GuardShells::One(s) => vec![s],
            GuardShells::Many(v) => v,
        }
    }
}

/// `guard.shell`: the desktop shell / wallpaper daemon whose IPC and files are guarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuardShell {
    #[default]
    Auto,
    Noctalia,
    Quickshell,
    Hyprpaper,
    Swww,
    /// The same daemon as `swww`, after the rename; both spellings select the one row.
    Awww,
    None,
}

impl GuardShell {
    pub fn as_str(self) -> &'static str {
        match self {
            GuardShell::Auto => "auto",
            GuardShell::Noctalia => "noctalia",
            GuardShell::Quickshell => "quickshell",
            GuardShell::Hyprpaper => "hyprpaper",
            GuardShell::Swww => "swww",
            GuardShell::Awww => "awww",
            GuardShell::None => "none",
        }
    }
}

/// `PolicyFile.guard`: the session guard (docs/system-integration.md "Session guard"). Applies
/// to the users in `app.users`; every field is optional and defaults as in [`GuardRules`].
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GuardPolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<GuardMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protect_app: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protect_app_data: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wallpaper: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compositor_ipc: Option<CompositorIpc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_guard: Option<IpcGuardMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_allow_compositor: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub noctalia_plugin_sources: Option<PluginSources>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<GuardShells>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_helpers: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_deny_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_deny_sockets: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ipc_allow_sockets: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_binaries: Option<Vec<String>>,
}

/// Effective `guard` block with defaults: off, app and its data protected, wallpaper guarded, compositor
/// IPC for the shell only, the BPF IPC guard on when the kernel allows it, shell auto-detected,
/// login helpers auto-detected, no extras.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GuardRules {
    pub mode: GuardMode,
    pub protect_app: bool,
    /// rpchat's own data directory (`guard::APP_DATA_PATHS`) may be read by the session but
    /// written only by rpchat, so characters, packs, settings and the conversation store cannot
    /// be edited behind the app's back. Default true.
    pub protect_app_data: bool,
    pub wallpaper: bool,
    pub compositor_ipc: CompositorIpc,
    /// Whether `connect()` to the shell's sockets is mediated by the BPF LSM program when the
    /// kernel allows it. Default `auto`; nothing else in the guard depends on it.
    pub ipc_guard: IpcGuardMode,
    /// Let what the **compositor** launches reach the shell's sockets, so the keybinds that drive
    /// the shell keep working (`guard.ipcAllowCompositor`, default false).
    ///
    /// A compositor keybind is how a desktop opens its launcher: `SUPER+Space` runs
    /// `qs -c noctalia-shell ipc call launcher toggle`, which is a plain child of the compositor
    /// and so lands in its cgroup — not the shell's, and not the app's. Without this it is denied
    /// along with a terminal's, and the launcher stops opening.
    ///
    /// The cost, because it is real: the same door fits a keybind that runs `… ipc call wallpaper
    /// set`, and the compositor's config is a file the session can write. It is not a free door —
    /// the new binding needs the compositor to re-read its config, and `hyprctl reload` is itself
    /// denied under `compositorIpc: shell-only`, so in practice it costs a re-login — but it is a
    /// door, and that is why this is off unless asked for.
    pub ipc_allow_compositor: bool,
    /// Let the session write noctalia's plugin catalogue checkouts, so its background refresh
    /// works (`guard.noctaliaPluginSources`, default `deny`; see [`PluginSources`] for the cost).
    pub noctalia_plugin_sources: PluginSources,
    /// Every shell row the policy asks for. `[Auto]` means "every one whose binary is present".
    pub shells: Vec<GuardShell>,
    /// `None`: auto-detect the login helpers present on the box.
    pub login_helpers: Option<Vec<String>>,
    pub extra_deny_paths: Vec<String>,
    pub extra_deny_sockets: Vec<String>,
    /// Sockets the **IPC guard** must leave alone, even though the table lists them
    /// (`guard.ipcAllowSockets`). The inverse of `extra_deny_sockets`, and the only knob that
    /// can separate the two halves of a shell's guarding.
    ///
    /// It exists because a shell multiplexes. noctalia carries its launcher *and*
    /// `wallpaper set` over one socket, so mediating `connect()` to it either breaks
    /// `SUPER+Space` or leaves the wallpaper reachable — the socket layer cannot tell the two
    /// apart, and no choice of allow-list identity fixes that (Hyprland gives every process it
    /// spawns its own sibling scope, so the launcher and a terminal are indistinguishable by
    /// cgroup). Naming the socket here keeps the keybinds working while the row's **files** stay
    /// denied, which is the half that makes a wallpaper not persist — and leaves a separate
    /// wallpaper daemon's socket (`swww`, `awww`) mediated, where there is nothing multiplexed
    /// and nothing to lose.
    pub ipc_allow_sockets: Vec<String>,
    pub allow_binaries: Vec<String>,
    /// The policy is locked (`lock` block, `seal.rs`): the guarded sessions lose every path the
    /// seal lives in, so a terminal inside one — including one under `sudo`, which stays in the
    /// profile — cannot read the TOTP secret or delete the policy.
    pub protect_policy: bool,
    /// Also take away the binaries that would leave the profile behind (`run0`, `machinectl`,
    /// `pkexec`) and the ones that would undo the lock (`chattr`, `apparmor_parser`), and
    /// confine `systemd-run`, which is only an escape when it asks the system manager
    /// (`guard::SYSTEMD_RUN_BINARIES`). `lock.denyEscapes`, on by default with a `lock` block.
    pub deny_escapes: bool,
}

impl Default for GuardRules {
    fn default() -> Self {
        GuardRules {
            mode: GuardMode::Off,
            protect_app: true,
            protect_app_data: true,
            wallpaper: true,
            compositor_ipc: CompositorIpc::ShellOnly,
            ipc_guard: IpcGuardMode::Off,
            ipc_allow_compositor: false,
            noctalia_plugin_sources: PluginSources::Deny,
            shells: vec![GuardShell::Auto],
            login_helpers: None,
            extra_deny_paths: Vec::new(),
            extra_deny_sockets: Vec::new(),
            ipc_allow_sockets: Vec::new(),
            allow_binaries: Vec::new(),
            protect_policy: false,
            deny_escapes: false,
        }
    }
}

impl GuardRules {
    pub fn from_policy(guard: Option<&GuardPolicy>) -> GuardRules {
        let d = GuardRules::default();
        let Some(g) = guard else { return d };
        GuardRules {
            mode: g.mode.unwrap_or(d.mode),
            protect_app: g.protect_app.unwrap_or(d.protect_app),
            protect_app_data: g.protect_app_data.unwrap_or(d.protect_app_data),
            wallpaper: g.wallpaper.unwrap_or(d.wallpaper),
            compositor_ipc: g.compositor_ipc.unwrap_or(d.compositor_ipc),
            ipc_guard: g.ipc_guard.unwrap_or(d.ipc_guard),
            ipc_allow_compositor: g.ipc_allow_compositor.unwrap_or(d.ipc_allow_compositor),
            noctalia_plugin_sources: g
                .noctalia_plugin_sources
                .unwrap_or(d.noctalia_plugin_sources),
            shells: g
                .shell
                .clone()
                .map(GuardShells::into_vec)
                .filter(|v| !v.is_empty())
                .unwrap_or(d.shells),
            login_helpers: g.login_helpers.clone(),
            extra_deny_paths: g.extra_deny_paths.clone().unwrap_or_default(),
            extra_deny_sockets: g.extra_deny_sockets.clone().unwrap_or_default(),
            ipc_allow_sockets: g.ipc_allow_sockets.clone().unwrap_or_default(),
            allow_binaries: g.allow_binaries.clone().unwrap_or_default(),
            // Set by `PolicyFile::guard_rules`, which is the only place that can see the `lock`
            // block these two come from.
            protect_policy: d.protect_policy,
            deny_escapes: d.deny_escapes,
        }
    }

    pub fn enabled(&self) -> bool {
        self.mode != GuardMode::Off
    }
}

/// `PolicyFile` from `@rp/shared/system.ts`. `settings` is passed through as JSON; only its
/// top-level shape (an object with known keys) is validated here.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PolicyFile {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_lock: Option<InputLockPolicy>,
    /// The virtual-terminal limits (`vt.rs`): whether a character may lock console switching
    /// or switch the user back, and for how long one lock may hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vt_lock: Option<VtLockPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<AppPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub guard: Option<GuardPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev: Option<DevPolicy>,
    /// Where this machine's policy comes from (`remote.rs`). A policy that names a `remote.url`
    /// is refreshed from it; the daemon verifies what comes back before it replaces anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote: Option<RemotePolicy>,
    /// The packs this machine is meant to have, and where to download them (`remote.rs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub packs: Option<PacksPolicy>,
    /// How the policy is locked down once it is sealed (`seal.rs`). The TOTP secret is never
    /// here — this file is world-readable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lock: Option<LockPolicy>,
    /// What the policy holds on the paired phones; the app's to send, kept here so it loads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub companion: Option<CompanionPolicy>,
}

/// Keys allowed under `settings` (documented in `docs/spec/system.md`).
pub const SETTINGS_KEYS: [&str; 15] = [
    "autonomy",
    "maxInputLockMs",
    "permissions",
    "web",
    "desktop",
    "memory",
    "senses",
    "displayBackend",
    "updates",
    "browser",
    "media",
    "runLimits",
    "debug",
    "closeToTray",
    "mediaAlwaysOnTop",
];

/// `settings.runLimits` keys and the smallest value each accepts. There is no -1: every run needs
/// a bound.
const RUN_LIMITS: [(&str, f64); 6] = [
    ("timeoutMs", 100.0),
    ("cpuMs", 50.0),
    ("memoryBytes", 8.0 * 1024.0 * 1024.0),
    ("maxHostCalls", 1.0),
    ("maxLogBytes", 1024.0),
    ("maxResultBytes", 1024.0),
];

/// `settings.senses` timing keys and the smallest value each accepts.
const SENSES_TIMINGS: [(&str, f64); 3] = [
    ("pollMs", 1000.0),
    ("idleThresholdMs", 10_000.0),
    ("appIdleThresholdMs", 10_000.0),
];

/// A Chromium extension id: 32 letters a–p.
fn is_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

/// `settings.browser.fetchOrigins`: `{ packId, origin }` entries. The app normalises and checks the
/// site pattern itself (`normaliseFetchPattern`); here the shape, the pack id and an origin with no
/// path, whitespace or quoting.
fn validate_fetch_origins(value: &Value) -> Result<(), String> {
    let what = "settings.browser.fetchOrigins";
    let entries = value
        .as_array()
        .ok_or_else(|| format!("{what} must be an array of {{ packId, origin }}"))?;
    for (i, entry) in entries.iter().enumerate() {
        let entry = entry
            .as_object()
            .ok_or_else(|| format!("{what}[{i}] must be an object {{ packId, origin }}"))?;
        for key in entry.keys() {
            if !matches!(key.as_str(), "packId" | "origin" | "approvedAt") {
                return Err(format!("{what}[{i}].{key} is not a known key"));
            }
        }
        let pack_ok = entry
            .get("packId")
            .and_then(Value::as_str)
            .is_some_and(|p| {
                p == "*"
                    || (!p.is_empty()
                        && p.len() <= 64
                        && p.bytes().all(|b| {
                            b.is_ascii_lowercase()
                                || b.is_ascii_digit()
                                || matches!(b, b'.' | b'_' | b'-')
                        }))
            });
        if !pack_ok {
            return Err(format!(
                "{what}[{i}].packId must be a pack id or \"*\" for every pack"
            ));
        }
        let origin_ok = entry
            .get("origin")
            .and_then(Value::as_str)
            .is_some_and(|o| {
                let o = o.trim();
                let host = o
                    .strip_prefix("https://")
                    .or_else(|| o.strip_prefix("http://"))
                    .unwrap_or(o)
                    .trim_end_matches('/');
                !host.is_empty()
                    && host.len() <= 253
                    && !host.contains(['/', '?', '#', '@', '\\', '"'])
                    && !host.chars().any(char::is_whitespace)
            });
        if !origin_ok {
            return Err(format!(
                "{what}[{i}].origin must be a site such as \"example.com\", a pattern such as \"*.example.com\", or \"*\""
            ));
        }
        if entry.get("approvedAt").is_some_and(|v| !v.is_string()) {
            return Err(format!("{what}[{i}].approvedAt must be a string"));
        }
    }
    Ok(())
}

impl PolicyFile {
    /// Structural validation beyond what serde enforces.
    pub fn validate(&self) -> Result<(), String> {
        if self.version != 1 {
            return Err(format!(
                "unsupported policy version {} (expected 1)",
                self.version
            ));
        }
        if let Some(settings) = &self.settings {
            let map = settings.as_object().ok_or("settings must be an object")?;
            for key in map.keys() {
                if !SETTINGS_KEYS.contains(&key.as_str()) {
                    return Err(format!("settings.{key} is not a managed setting"));
                }
            }
            if let Some(v) = map.get("maxInputLockMs") {
                match v.as_f64() {
                    Some(n) if is_limit(n) => {}
                    _ => {
                        return Err(
                            "settings.maxInputLockMs must be a non-negative number, or -1 for unlimited"
                                .into(),
                        )
                    }
                }
            }
            for key in [
                "autonomy",
                "permissions",
                "web",
                "desktop",
                "memory",
                "senses",
                "updates",
                "browser",
                "media",
                "runLimits",
                "debug",
            ] {
                if let Some(v) = map.get(key) {
                    if !v.is_object() {
                        return Err(format!("settings.{key} must be an object"));
                    }
                }
            }
            if let Some(updates) = map.get("updates").and_then(Value::as_object) {
                for (key, value) in updates {
                    match key.as_str() {
                        "automatic" | "enabled" | "allowDowngrade" | "forceRestart" => {
                            if !value.is_boolean() {
                                return Err(format!("settings.updates.{key} must be a boolean"));
                            }
                        }
                        "checkIntervalHours" => match value.as_f64() {
                            Some(n) if n.is_finite() && n >= 1.0 => {}
                            _ => {
                                return Err(
                                    "settings.updates.checkIntervalHours must be a number ≥ 1"
                                        .into(),
                                )
                            }
                        },
                        "restartCountdownSeconds" => match value.as_f64() {
                            Some(n) if n.is_finite() && (10.0..=3600.0).contains(&n) => {}
                            _ => return Err(
                                "settings.updates.restartCountdownSeconds must be a number from 10 to 3600"
                                    .into(),
                            ),
                        },
                        _ => {
                            return Err(format!("settings.updates.{key} is not a managed setting"))
                        }
                    }
                }
            }
            if let Some(browser) = map.get("browser").and_then(Value::as_object) {
                for (key, value) in browser {
                    match key.as_str() {
                        "allowBlocking" | "allowEval" | "allowHistory" | "autoLaunch" => {
                            if !value.is_boolean() {
                                return Err(format!("settings.browser.{key} must be a boolean"));
                            }
                        }
                        "trustedExtensionIds" => {
                            let ids = value.as_array().ok_or(
                                "settings.browser.trustedExtensionIds must be an array of extension ids",
                            )?;
                            for id in ids {
                                if !id.as_str().is_some_and(is_extension_id) {
                                    return Err(format!(
                                        "settings.browser.trustedExtensionIds: {id} is not an extension id (32 letters a–p)"
                                    ));
                                }
                            }
                        }
                        "fetchOrigins" => validate_fetch_origins(value)?,
                        // Was managed until the home page became a character's to set: say so,
                        // rather than leaving an administrator with a policy file that used to load.
                        "homePage" => {
                            return Err("settings.browser.homePage is no longer a managed setting: the home page is set by characters through sdk.browser.setHomePage. Remove the key.".into())
                        }
                        _ => {
                            return Err(format!("settings.browser.{key} is not a managed setting"))
                        }
                    }
                }
            }
            // `media` holds one object per side, each with a cap per media kind.
            if let Some(media) = map.get("media").and_then(Value::as_object) {
                for (side, value) in media {
                    if !matches!(side.as_str(), "maxConcurrent" | "maxQueued") {
                        return Err(format!("settings.media.{side} is not a managed setting"));
                    }
                    let limits = value
                        .as_object()
                        .ok_or_else(|| format!("settings.media.{side} must be an object"))?;
                    for (kind, limit) in limits {
                        if !matches!(kind.as_str(), "image" | "video" | "audio") {
                            return Err(format!(
                                "settings.media.{side}.{kind} is not a media kind"
                            ));
                        }
                        match limit.as_f64() {
                            Some(n) if is_limit(n) => {}
                            _ => {
                                return Err(format!(
                                    "settings.media.{side}.{kind} must be a non-negative number, or -1 for unlimited"
                                ))
                            }
                        }
                    }
                }
            }
            if let Some(run_limits) = map.get("runLimits").and_then(Value::as_object) {
                for (key, value) in run_limits {
                    let floor = RUN_LIMITS
                        .iter()
                        .find(|(k, _)| k == key)
                        .map(|(_, floor)| *floor)
                        .ok_or_else(|| {
                            format!("settings.runLimits.{key} is not a managed setting")
                        })?;
                    match value.as_f64() {
                        Some(n) if n.is_finite() && n >= floor => {}
                        _ => {
                            return Err(format!(
                                "settings.runLimits.{key} must be a number ≥ {floor}"
                            ))
                        }
                    }
                }
            }
            // Only the timings are checked here: the other senses keys predate this validation and
            // the app checks them on its own.
            if let Some(senses) = map.get("senses").and_then(Value::as_object) {
                for (key, floor) in SENSES_TIMINGS {
                    if let Some(value) = senses.get(key) {
                        match value.as_f64() {
                            Some(n) if n.is_finite() && n >= floor => {}
                            _ => {
                                return Err(format!(
                                    "settings.senses.{key} must be a number ≥ {floor}"
                                ))
                            }
                        }
                    }
                }
            }
            if let Some(debug) = map.get("debug").and_then(Value::as_object) {
                for (key, value) in debug {
                    if key != "showModelTraffic" {
                        return Err(format!("settings.debug.{key} is not a managed setting"));
                    }
                    if !value.is_boolean() {
                        return Err(format!("settings.debug.{key} must be a boolean"));
                    }
                }
            }
            for key in ["closeToTray", "mediaAlwaysOnTop"] {
                if let Some(v) = map.get(key) {
                    if !v.is_boolean() {
                        return Err(format!("settings.{key} must be a boolean"));
                    }
                }
            }
            if let Some(v) = map.get("displayBackend") {
                match v.as_str() {
                    Some("auto" | "electron" | "hyprland") => {}
                    _ => {
                        return Err(
                            "settings.displayBackend must be auto, electron or hyprland".into()
                        )
                    }
                }
            }
        }
        if let Some(lock) = &self.input_lock {
            if let Some(n) = lock.max_duration_ms {
                if !is_limit(n) {
                    return Err(
                        "inputLock.maxDurationMs must be a non-negative number, or -1 for unlimited"
                            .into(),
                    );
                }
            }
            if let Some(n) = lock.emergency_hold_ms {
                if !n.is_finite() || n < 0.0 {
                    return Err("inputLock.emergencyHoldMs must be a non-negative number".into());
                }
            }
        }
        if let Some(vt) = &self.vt_lock {
            if let Some(n) = vt.max_duration_ms {
                if !is_limit(n) {
                    return Err(
                        "vtLock.maxDurationMs must be a non-negative number, or -1 for unlimited"
                            .into(),
                    );
                }
            }
        }
        if let Some(m) = &self.managed_by {
            if m.chars().count() > 500 {
                return Err("managedBy is longer than 500 characters".into());
            }
        }
        if let Some(app) = &self.app {
            if let Some(users) = &app.users {
                if users.is_empty() {
                    return Err("app.users must be a non-empty array of user names".into());
                }
                for u in users {
                    if u.trim().is_empty() || u.chars().count() > 256 {
                        return Err("app.users must be a non-empty array of user names".into());
                    }
                }
            }
        }
        if let Some(remote) = &self.remote {
            crate::remote::validate_remote(remote)?;
        }
        if let Some(packs) = &self.packs {
            crate::remote::validate_packs(packs)?;
        }
        if let Some(lock) = &self.lock {
            crate::seal::validate_lock(lock)?;
        }
        if let Some(companion) = &self.companion {
            validate_companion(companion)?;
        }
        if let Some(guard) = &self.guard {
            validate_guard(guard)?;
            let listed = self
                .app
                .as_ref()
                .and_then(|a| a.users.as_ref())
                .is_some_and(|u| !u.is_empty());
            if guard.mode.unwrap_or_default() != GuardMode::Off && !listed {
                return Err(
                    "guard.mode needs app.users: the guard confines the listed users' sessions"
                        .into(),
                );
            }
        }
        Ok(())
    }

    /// The `inputLock` limits with defaults and clamping applied.
    pub fn lock_limits(&self) -> LockLimits {
        LockLimits::from_policy(self.input_lock.as_ref())
    }

    /// The `vtLock` limits with defaults and clamping applied.
    pub fn vt_limits(&self) -> VtLimits {
        VtLimits::from_policy(self.vt_lock.as_ref())
    }

    /// `settings.updates.allowDowngrade`: whether `apply-update` may install a version older
    /// than the current one (default false).
    pub fn allow_downgrade(&self) -> bool {
        self.settings
            .as_ref()
            .and_then(|s| s.get("updates"))
            .and_then(|u| u.get("allowDowngrade"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    /// The `app` rules with defaults applied (user names trimmed).
    pub fn app_rules(&self) -> AppRules {
        let mut rules = AppRules::from_policy(self.app.as_ref());
        for u in &mut rules.users {
            *u = u.trim().to_string();
        }
        rules
    }

    /// The `guard` rules with defaults applied (off without a `guard` block). A policy with a
    /// `lock` block also guards the seal's own files, and — unless `lock.denyEscapes` says
    /// otherwise — the binaries a confined session would use to get out of the profile.
    pub fn guard_rules(&self) -> GuardRules {
        let mut rules = GuardRules::from_policy(self.guard.as_ref());
        if self.lock.is_some() {
            rules.protect_policy = true;
            rules.deny_escapes = self.lock_rules().deny_escapes;
        }
        rules
    }

    /// The `remote` rules, or `None` when the policy names no address of its own.
    pub fn remote_rules(&self) -> Option<RemoteRules> {
        RemoteRules::from_policy(self.remote.as_ref())
    }

    /// The `packs` rules with defaults applied (nothing pinned without a `packs` block).
    pub fn pack_rules(&self) -> PackRules {
        PackRules::from_policy(self.packs.as_ref())
    }

    /// The `lock` rules with defaults applied (every protection on once the machine is sealed).
    pub fn lock_rules(&self) -> LockRules {
        LockRules::from_policy(self.lock.as_ref())
    }
}

/// Every path list entry must be absolute (or `@{HOME}`/`~/` for the deny globs), non-empty
/// and free of whitespace and quotes — they are written into AppArmor rules verbatim.
fn validate_guard(guard: &GuardPolicy) -> Result<(), String> {
    fn check(list: Option<&Vec<String>>, what: &str, allow_home: bool) -> Result<(), String> {
        let Some(list) = list else { return Ok(()) };
        for p in list {
            let ok_prefix = p.starts_with('/')
                || (allow_home && (p.starts_with("@{HOME}/") || p.starts_with("~/")));
            if p.is_empty()
                || !ok_prefix
                || p.chars()
                    .any(|c| c.is_whitespace() || c == '"' || c == '\\')
                || p.chars().count() > 1024
            {
                return Err(format!(
                    "guard.{what} entries must be absolute paths{} without spaces or quotes (got {p:?})",
                    if allow_home { " (or start with ~/ or @{HOME}/)" } else { "" }
                ));
            }
        }
        Ok(())
    }
    check(guard.login_helpers.as_ref(), "loginHelpers", false)?;
    check(guard.extra_deny_paths.as_ref(), "extraDenyPaths", true)?;
    check(guard.extra_deny_sockets.as_ref(), "extraDenySockets", true)?;
    check(guard.ipc_allow_sockets.as_ref(), "ipcAllowSockets", true)?;
    check(guard.allow_binaries.as_ref(), "allowBinaries", false)?;
    if let Some(list) = &guard.login_helpers {
        if list.is_empty() {
            return Err("guard.loginHelpers must not be empty (omit it to auto-detect)".into());
        }
    }
    Ok(())
}

/// A cap in the policy file: a non-negative number, or `-1` for none.
fn is_limit(n: f64) -> bool {
    n.is_finite() && (n >= 0.0 || n == UNLIMITED)
}

/// Effective input-lock limits (defaults filled in, values clamped to sane ranges).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockLimits {
    pub enabled: bool,
    pub max_duration_ms: u64,
    pub emergency_key: EmergencyKey,
    pub emergency_hold_ms: u64,
}

impl Default for LockLimits {
    fn default() -> Self {
        LockLimits {
            enabled: true,
            max_duration_ms: DEFAULT_MAX_LOCK_MS,
            emergency_key: EmergencyKey::Esc,
            emergency_hold_ms: DEFAULT_EMERGENCY_HOLD_MS,
        }
    }
}

impl LockLimits {
    pub fn from_policy(lock: Option<&InputLockPolicy>) -> LockLimits {
        let d = LockLimits::default();
        let Some(lock) = lock else { return d };
        LockLimits {
            enabled: lock.enabled.unwrap_or(d.enabled),
            max_duration_ms: lock
                .max_duration_ms
                .map(|n| {
                    if n == UNLIMITED {
                        UNLIMITED_LOCK_MS
                    } else {
                        (n.round() as u64).clamp(MIN_LOCK_MS, UNLIMITED_LOCK_MS)
                    }
                })
                .unwrap_or(d.max_duration_ms),
            emergency_key: lock.emergency_key.unwrap_or(d.emergency_key),
            emergency_hold_ms: lock
                .emergency_hold_ms
                .map(|n| (n.round() as u64).clamp(MIN_EMERGENCY_HOLD_MS, MAX_EMERGENCY_HOLD_MS))
                .unwrap_or(d.emergency_hold_ms),
        }
    }

    /// Clamp a requested duration into `[MIN_LOCK_MS, max_duration_ms]`. Non-finite or
    /// non-positive requests are rejected (the caller maps that to `INVALID`).
    pub fn clamp_duration(&self, requested_ms: f64) -> Option<u64> {
        if !requested_ms.is_finite() || requested_ms <= 0.0 {
            return None;
        }
        let rounded = requested_ms.round().min(u64::MAX as f64) as u64;
        Some(rounded.clamp(MIN_LOCK_MS, self.max_duration_ms.max(MIN_LOCK_MS)))
    }
}

/// Effective `vtLock` limits (defaults filled in, values clamped to sane ranges).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VtLimits {
    pub enabled: bool,
    /// Ceiling for a `vt-lock` that names a duration.
    pub max_duration_ms: u64,
    /// The policy itself named a finite `maxDurationMs`, so an administrator has said that no
    /// lock on this machine outlasts it — including an open-ended one, which then becomes a
    /// lock of exactly that length. Without a policy (or with `-1`) an open-ended hold really
    /// is open-ended: the character holds the console until it lets go.
    pub bounded: bool,
}

impl Default for VtLimits {
    fn default() -> Self {
        VtLimits {
            enabled: true,
            max_duration_ms: DEFAULT_MAX_VT_LOCK_MS,
            bounded: false,
        }
    }
}

impl VtLimits {
    pub fn from_policy(vt: Option<&VtLockPolicy>) -> VtLimits {
        let d = VtLimits::default();
        let Some(vt) = vt else { return d };
        VtLimits {
            enabled: vt.enabled.unwrap_or(d.enabled),
            max_duration_ms: vt
                .max_duration_ms
                .map(|n| {
                    if n == UNLIMITED {
                        UNLIMITED_LOCK_MS
                    } else {
                        (n.round() as u64).clamp(MIN_LOCK_MS, UNLIMITED_LOCK_MS)
                    }
                })
                .unwrap_or(d.max_duration_ms),
            bounded: vt.max_duration_ms.is_some_and(|n| n != UNLIMITED),
        }
    }

    /// Clamp a requested duration into `[MIN_LOCK_MS, max_duration_ms]`, as `LockLimits` does.
    pub fn clamp_duration(&self, requested_ms: f64) -> Option<u64> {
        if !requested_ms.is_finite() || requested_ms <= 0.0 {
            return None;
        }
        let rounded = requested_ms.round().min(u64::MAX as f64) as u64;
        Some(rounded.clamp(MIN_LOCK_MS, self.max_duration_ms.max(MIN_LOCK_MS)))
    }

    /// What a `vt-lock` with no `durationMs` gets: `None` for "until it is unlocked", or the
    /// policy's ceiling when an administrator set one.
    pub fn open_ended_duration(&self) -> Option<u64> {
        if self.bounded {
            Some(self.max_duration_ms.max(MIN_LOCK_MS))
        } else {
            None
        }
    }
}

/// Why a policy file could not be used.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyError {
    /// The file exists but cannot be read (permissions, I/O).
    Unreadable(String),
    /// The file is not valid JSON or fails validation.
    Invalid(String),
}

impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PolicyError::Unreadable(m) => write!(f, "policy file unreadable: {m}"),
            PolicyError::Invalid(m) => write!(f, "policy file invalid: {m}"),
        }
    }
}

/// Result of a policy load: `Ok(None)` when the file is absent (defaults apply).
pub type PolicyLoad = Result<Option<PolicyFile>, PolicyError>;

/// Why a write-once creation (`set-policy`) failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateError {
    /// Something (file, symlink, directory) already exists at the policy path.
    Exists(PathBuf),
    /// The object is not a valid policy.
    Invalid(String),
    /// Directory or file could not be created/written.
    Io(String),
}

impl std::fmt::Display for CreateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CreateError::Exists(p) => write!(
                f,
                "a policy already exists at {}; only root can change it",
                p.display()
            ),
            CreateError::Invalid(m) => write!(f, "policy invalid: {m}"),
            CreateError::Io(m) => write!(f, "cannot write policy: {m}"),
        }
    }
}

/// Validate a policy object the way the file is validated (unknown keys are rejected).
pub fn policy_from_value(value: Value) -> Result<PolicyFile, CreateError> {
    let policy: PolicyFile =
        serde_json::from_value(value).map_err(|e| CreateError::Invalid(e.to_string()))?;
    policy.validate().map_err(CreateError::Invalid)?;
    Ok(policy)
}

/// Create the policy file at `path` **once**: pretty JSON plus a trailing newline, mode 0644,
/// parent directory created 0755 when missing. `policy` must already have passed
/// [`policy_from_value`]; the object is written as given (key order and integer formatting
/// preserved) rather than re-serialised from the struct. Anything already at `path` — a file,
/// a symlink (dangling or not) or a directory — is left alone and reported as `Exists`.
///
/// The file is opened with `O_CREAT|O_EXCL`, which the kernel evaluates atomically, so two
/// concurrent callers cannot both succeed and nothing existing is ever replaced. The content
/// is written straight into that file (no temp-file-and-rename dance): a crash between the
/// create and the fsync leaves a truncated file, which the loader rejects as invalid, i.e.
/// the daemon fails closed until root fixes it. `renameat2(RENAME_NOREPLACE)` would avoid
/// that window but is not available on every libc/kernel this daemon is built for.
pub fn create_policy_file(path: &Path, policy: &Value) -> Result<(), CreateError> {
    if fs::symlink_metadata(path).is_ok() {
        return Err(CreateError::Exists(path.to_path_buf()));
    }
    if let Some(dir) = path.parent() {
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o755)
                .create(dir)
                .map_err(|e| CreateError::Io(format!("mkdir {}: {e}", dir.display())))?;
        }
    }
    let mut text = serde_json::to_string_pretty(policy)
        .map_err(|e| CreateError::Invalid(format!("cannot serialise policy: {e}")))?;
    text.push('\n');
    let mut file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o644)
        .open(path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            return Err(CreateError::Exists(path.to_path_buf()))
        }
        Err(e) => return Err(CreateError::Io(format!("create {}: {e}", path.display()))),
    };
    let io_err = |e: io::Error| CreateError::Io(format!("write {}: {e}", path.display()));
    // `mode` above is subject to the umask; make the world-readable mode explicit.
    file.set_permissions(fs::Permissions::from_mode(0o644))
        .map_err(io_err)?;
    file.write_all(text.as_bytes()).map_err(io_err)?;
    file.sync_all().map_err(io_err)?;
    Ok(())
}

/// Replace the policy file at `path` with `policy`, atomically (temp file + rename) and with the
/// immutable attribute cleared first. This is the sealed machine's write path: unlike
/// [`create_policy_file`] it *does* replace what is there, which is why it is only reachable
/// behind a verified TOTP code, a verified remote configuration, or the seal's own self-heal.
pub fn write_policy_file(path: &Path, policy: &Value) -> Result<(), CreateError> {
    if let Some(dir) = path.parent() {
        if !dir.exists() {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o755)
                .create(dir)
                .map_err(|e| CreateError::Io(format!("mkdir {}: {e}", dir.display())))?;
        }
    }
    let mut text = serde_json::to_string_pretty(policy)
        .map_err(|e| CreateError::Invalid(format!("cannot serialise policy: {e}")))?;
    text.push('\n');
    let tmp = path.with_extension("json.tmp");
    let _ = crate::seal::set_immutable(path, false);
    let _ = crate::seal::set_immutable(&tmp, false);
    let _ = fs::remove_file(&tmp);
    let io_err = |e: io::Error| CreateError::Io(format!("write {}: {e}", tmp.display()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o644)
        .open(&tmp)
        .map_err(io_err)?;
    file.set_permissions(fs::Permissions::from_mode(0o644))
        .map_err(io_err)?;
    file.write_all(text.as_bytes()).map_err(io_err)?;
    file.sync_all().map_err(io_err)?;
    drop(file);
    fs::rename(&tmp, path)
        .map_err(|e| CreateError::Io(format!("rename onto {}: {e}", path.display())))?;
    Ok(())
}

/// Parse and validate policy JSON text.
pub fn parse_policy(text: &str) -> Result<PolicyFile, PolicyError> {
    let policy: PolicyFile =
        serde_json::from_str(text).map_err(|e| PolicyError::Invalid(e.to_string()))?;
    policy.validate().map_err(PolicyError::Invalid)?;
    Ok(policy)
}

/// Read, parse and validate the policy at `path` (no caching).
pub fn load_policy(path: &Path) -> PolicyLoad {
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(PolicyError::Unreadable(e.to_string())),
    };
    if !meta.is_file() {
        return Err(PolicyError::Unreadable("not a regular file".into()));
    }
    if meta.len() > MAX_POLICY_BYTES {
        return Err(PolicyError::Invalid(format!(
            "larger than {MAX_POLICY_BYTES} bytes"
        )));
    }
    let text = fs::read_to_string(path).map_err(|e| PolicyError::Unreadable(e.to_string()))?;
    parse_policy(&text).map(Some)
}

/// Cached policy loader keyed on the file's (mtime, size).
#[derive(Debug)]
pub struct PolicyStore {
    path: PathBuf,
    cache: Option<(Option<(SystemTime, u64)>, PolicyLoad)>,
}

impl PolicyStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        PolicyStore {
            path: path.into(),
            cache: None,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The file's (mtime, size), `None` when it is missing — what the cache is keyed on.
    pub fn stamp(&self) -> Option<(SystemTime, u64)> {
        let meta = fs::metadata(&self.path).ok()?;
        Some((meta.modified().ok()?, meta.len()))
    }

    /// Current policy, re-read only when the file's mtime or size changed. Returns a clone;
    /// policies are small.
    pub fn load(&mut self) -> PolicyLoad {
        let stamp = self.stamp();
        if let Some((cached_stamp, result)) = &self.cache {
            if *cached_stamp == stamp && stamp.is_some() {
                return result.clone();
            }
        }
        let result = load_policy(&self.path);
        self.cache = Some((stamp, result.clone()));
        result
    }

    /// Effective lock limits: defaults when there is no file. An unreadable or invalid file
    /// fails closed (`Err`) so a broken policy never grants more than the administrator wrote.
    pub fn lock_limits(&mut self) -> Result<LockLimits, PolicyError> {
        Ok(self.load()?.map(|p| p.lock_limits()).unwrap_or_default())
    }

    /// Effective `vtLock` limits, failing closed on a broken file like `lock_limits`.
    pub fn vt_limits(&mut self) -> Result<VtLimits, PolicyError> {
        Ok(self.load()?.map(|p| p.vt_limits()).unwrap_or_default())
    }

    /// Effective `app` rules: defaults (quit allowed) without a file; a broken file also means
    /// "quit allowed" — the daemon must not relaunch on the strength of a policy it cannot read.
    pub fn app_rules(&mut self) -> AppRules {
        match self.load() {
            Ok(Some(p)) => p.app_rules(),
            _ => AppRules::from_policy(None),
        }
    }

    /// `settings.updates.allowDowngrade`; false without a (readable) file.
    pub fn allow_downgrade(&mut self) -> bool {
        matches!(self.load(), Ok(Some(p)) if p.allow_downgrade())
    }

    /// Drop the cache so the next `load` re-reads the file (used after a write that went around
    /// this store: a sealed replacement, a remote configuration or the self-heal).
    pub fn invalidate(&mut self) {
        self.cache = None;
    }

    /// Validate `value` and create the policy file once (see [`create_policy_file`]). The
    /// cache is dropped so the next `load` reads the new file.
    pub fn create(&mut self, value: Value) -> Result<PolicyFile, CreateError> {
        let policy = policy_from_value(value.clone())?;
        create_policy_file(&self.path, &value)?;
        self.cache = None;
        Ok(policy)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs::File;
    use std::io::Write;

    fn policy(v: serde_json::Value) -> Result<PolicyFile, PolicyError> {
        parse_policy(&v.to_string())
    }

    #[test]
    fn defaults_when_file_absent_or_empty_policy() {
        let p = policy(json!({"version":1})).unwrap();
        assert_eq!(p.lock_limits(), LockLimits::default());
        let d = LockLimits::default();
        assert!(d.enabled);
        assert_eq!(d.max_duration_ms, 300_000);
        assert_eq!(d.emergency_key, EmergencyKey::Esc);
        assert_eq!(d.emergency_hold_ms, 5000);
        let mut store = PolicyStore::new("/nonexistent/rpchat/policy.json");
        assert_eq!(store.load(), Ok(None));
        assert_eq!(store.lock_limits(), Ok(LockLimits::default()));
    }

    #[test]
    fn parses_full_example_shape() {
        let p = policy(json!({
            "version": 1,
            "managedBy": "IT department",
            "settings": {
                "autonomy": {"maxSelfWakesPerHour": 5},
                "maxInputLockMs": 60000,
                "permissions": {"functionAllow": {"input": false, "media.playVideo": false}},
                "web": {"allowlist": ["example.com"]},
                "desktop": {"launchAllowlist": []},
                "memory": {},
                "senses": {"includeInPrompt": false, "pollMs": 2000, "idleThresholdMs": 60000, "appIdleThresholdMs": 600000},
                "displayBackend": "electron",
                "updates": {"automatic": false, "enabled": true, "allowDowngrade": true, "checkIntervalHours": 24, "forceRestart": true, "restartCountdownSeconds": 120},
                "browser": {
                    "allowBlocking": false, "allowEval": true, "allowHistory": false, "autoLaunch": false,
                    "trustedExtensionIds": ["abcdefghijklmnopabcdefghijklmnop"],
                    "fetchOrigins": [{"packId": "*", "origin": "example.com"}, {"packId": "my-pack", "origin": "https://*.example.org", "approvedAt": "2026-12-10T00:00:00Z"}]
                },
                "media": {"maxConcurrent": {"image": 3, "video": 1, "audio": 0}, "maxQueued": {"video": 4}},
                "runLimits": {"timeoutMs": 5000, "memoryBytes": 33554432},
                "debug": {"showModelTraffic": false},
                "closeToTray": true,
                "mediaAlwaysOnTop": false
            },
            "inputLock": {"maxDurationMs": 60000, "emergencyKey": "f12", "emergencyHoldMs": 2000, "enabled": true}
        }))
        .unwrap();
        assert_eq!(p.managed_by.as_deref(), Some("IT department"));
        assert!(p.allow_downgrade());
        assert!(!policy(json!({"version": 1})).unwrap().allow_downgrade());
        assert!(
            !policy(json!({"version": 1, "settings": {"updates": {"enabled": false}}}))
                .unwrap()
                .allow_downgrade()
        );
        assert_eq!(
            p.lock_limits(),
            LockLimits {
                enabled: true,
                max_duration_ms: 60000,
                emergency_key: EmergencyKey::F12,
                emergency_hold_ms: 2000
            }
        );
        // Round trip keeps the settings block verbatim.
        let back = serde_json::to_value(&p).unwrap();
        assert_eq!(back["settings"]["web"]["allowlist"], json!(["example.com"]));
        assert_eq!(
            back["settings"]["media"]["maxConcurrent"]["video"],
            json!(1)
        );
        assert_eq!(back["inputLock"]["emergencyKey"], json!("f12"));
    }

    #[test]
    fn rejects_bad_shapes() {
        let bad = [
            json!({}),
            json!({"version": 2}),
            json!({"version": 1, "extra": true}),
            json!({"version": 1, "settings": []}),
            json!({"version": 1, "settings": {"theme": "dark"}}),
            json!({"version": 1, "settings": {"web": "x"}}),
            json!({"version": 1, "settings": {"displayBackend": "wayland"}}),
            json!({"version": 1, "settings": {"updates": true}}),
            json!({"version": 1, "settings": {"updates": {"enabled": "no"}}}),
            json!({"version": 1, "settings": {"updates": {"checkIntervalHours": 0}}}),
            json!({"version": 1, "settings": {"updates": {"checkIntervalHours": "6"}}}),
            json!({"version": 1, "settings": {"updates": {"forceRestart": "yes"}}}),
            json!({"version": 1, "settings": {"updates": {"restartCountdownSeconds": 5}}}),
            json!({"version": 1, "settings": {"updates": {"restartCountdownSeconds": 7200}}}),
            json!({"version": 1, "settings": {"runLimits": 5}}),
            json!({"version": 1, "settings": {"runLimits": {"timeoutMs": 10}}}),
            json!({"version": 1, "settings": {"runLimits": {"timeoutMs": -1}}}),
            json!({"version": 1, "settings": {"runLimits": {"wallMs": 1000}}}),
            json!({"version": 1, "settings": {"senses": {"pollMs": 100}}}),
            json!({"version": 1, "settings": {"debug": {"showModelTraffic": "yes"}}}),
            json!({"version": 1, "settings": {"debug": {"verbose": true}}}),
            json!({"version": 1, "settings": {"closeToTray": "no"}}),
            json!({"version": 1, "settings": {"mediaAlwaysOnTop": 1}}),
            json!({"version": 1, "settings": {"browser": "x"}}),
            json!({"version": 1, "settings": {"browser": {"allowEval": "no"}}}),
            json!({"version": 1, "settings": {"browser": {"allowEval": "yes"}}}),
            // The home page is a character's to set (sdk.browser.setHomePage), never the policy's.
            json!({"version": 1, "settings": {"browser": {"homePage": "https://example.com/"}}}),
            json!({"version": 1, "settings": {"browser": {"bridgePort": 1}}}),
            json!({"version": 1, "settings": {"browser": {"trustedExtensionIds": "abcdefghijklmnopabcdefghijklmnop"}}}),
            json!({"version": 1, "settings": {"browser": {"trustedExtensionIds": ["abcdefghijklmnopabcdefghijklmnoz"]}}}),
            json!({"version": 1, "settings": {"browser": {"trustedExtensionIds": ["short"]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": ["example.com"]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"origin": "example.com"}]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"packId": "My Pack", "origin": "example.com"}]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"packId": "*", "origin": "https://example.com/path"}]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"packId": "*", "origin": ""}]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"packId": "*", "origin": "example.com", "approvedAt": 1}]}}}),
            json!({"version": 1, "settings": {"browser": {"fetchOrigins": [{"packId": "*", "origin": "example.com", "extra": 1}]}}}),
            json!({"version": 1, "settings": {"media": "x"}}),
            json!({"version": 1, "settings": {"media": {"maxOpen": {"image": 1}}}}),
            json!({"version": 1, "settings": {"media": {"maxConcurrent": 2}}}),
            json!({"version": 1, "settings": {"media": {"maxConcurrent": {"gif": 1}}}}),
            json!({"version": 1, "settings": {"media": {"maxConcurrent": {"image": -2}}}}),
            json!({"version": 1, "settings": {"media": {"maxQueued": {"video": "two"}}}}),
            json!({"version": 1, "inputLock": {"emergencyKey": "space"}}),
            json!({"version": 1, "inputLock": {"maxDurationMs": -5}}),
            json!({"version": 1, "inputLock": {"emergencyHoldMs": -1}}),
            json!({"version": 1, "settings": {"maxInputLockMs": -2}}),
            json!({"version": 1, "inputLock": {"foo": 1}}),
            json!({"version": 1, "inputLock": {"enabled": "no"}}),
            json!({"version": 1, "app": "no"}),
            json!({"version": 1, "app": {"allowQuit": "no"}}),
            json!({"version": 1, "app": {"allowQuit": 0}}),
            json!({"version": 1, "app": {"users": []}}),
            json!({"version": 1, "app": {"users": "alice"}}),
            json!({"version": 1, "app": {"users": ["alice", 3]}}),
            json!({"version": 1, "app": {"users": [" "]}}),
            json!({"version": 1, "app": {"theme": "dark"}}),
            json!({"version": 1, "dev": "off"}),
            json!({"version": 1, "dev": {"allow": "no"}}),
            json!({"version": 1, "dev": {"devTools": 0}}),
            json!({"version": 1, "dev": {"allowed": true}}),
        ];
        for v in bad {
            assert!(
                matches!(policy(v.clone()), Err(PolicyError::Invalid(_))),
                "should reject {v}"
            );
        }
        assert!(matches!(
            parse_policy("{not json"),
            Err(PolicyError::Invalid(_))
        ));
    }

    /// The `companion` block is the app's to send to the phones; the daemon must load it, keep it,
    /// hand it back, and refuse a key or a value the phone would not understand.
    #[test]
    fn keeps_and_checks_the_companion_block() {
        let v = json!({"version": 1, "companion": {
            "settings": {"phoneToys": false, "lockMaxMs": 86_400_000, "audioVolumeCap": 0.5},
            "allowUnpair": false,
            "allowCharacterOverrides": false,
            "allowClearGeofences": false,
            "deviceOwner": {"blockUninstall": true, "blockFactoryReset": false}
        }});
        let p = policy(v.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(&p).unwrap()["companion"],
            v["companion"]
        );
        let bad = [
            json!({"version": 1, "companion": "on"}),
            json!({"version": 1, "companion": {"allowUnpair": "no"}}),
            json!({"version": 1, "companion": {"allowClearGeofences": "no"}}),
            json!({"version": 1, "companion": {"lockApp": true}}),
            json!({"version": 1, "companion": {"settings": {"appLock": true}}}),
            json!({"version": 1, "companion": {"settings": {"phoneToys": 1}}}),
            json!({"version": 1, "companion": {"settings": {"lockMaxMs": 60_000}}}),
            json!({"version": 1, "companion": {"settings": {"toysMaxStrength": true}}}),
            json!({"version": 1, "companion": {"deviceOwner": {"blockEverything": true}}}),
            json!({"version": 1, "companion": {"deviceOwner": {"blockUninstall": "yes"}}}),
        ];
        for b in bad {
            assert!(
                matches!(policy(b.clone()), Err(PolicyError::Invalid(_))),
                "should reject {b}"
            );
        }
    }

    /// The `dev` block is the app's to act on; the daemon must load it, keep it and hand it back.
    #[test]
    fn keeps_the_dev_block_for_the_app() {
        assert_eq!(policy(json!({"version": 1})).unwrap().dev, None);
        assert_eq!(
            policy(json!({"version": 1, "dev": {}})).unwrap().dev,
            Some(DevPolicy::default())
        );
        let p = policy(json!({"version": 1, "dev": {"allow": false, "devTools": true}})).unwrap();
        assert_eq!(
            p.dev,
            Some(DevPolicy {
                allow: Some(false),
                dev_tools: Some(true)
            })
        );
        let back = serde_json::to_value(&p).unwrap();
        assert_eq!(back["dev"], json!({"allow": false, "devTools": true}));
        // A block that only closes the inspector round-trips without gaining an `allow` key.
        let only_tools = policy(json!({"version": 1, "dev": {"devTools": false}})).unwrap();
        assert_eq!(
            serde_json::to_value(&only_tools).unwrap()["dev"],
            json!({"devTools": false})
        );
    }

    #[test]
    fn clamps_limits_and_durations() {
        let limits =
            policy(json!({"version":1,"inputLock":{"maxDurationMs":10,"emergencyHoldMs":1}}))
                .unwrap()
                .lock_limits();
        assert_eq!(
            limits.max_duration_ms, MIN_LOCK_MS,
            "max below the minimum is raised"
        );
        assert_eq!(limits.emergency_hold_ms, MIN_EMERGENCY_HOLD_MS);
        let limits = policy(
            json!({"version":1,"inputLock":{"maxDurationMs":45000.4,"emergencyHoldMs":9e9}}),
        )
        .unwrap()
        .lock_limits();
        assert_eq!(limits.max_duration_ms, 45000);
        assert_eq!(limits.emergency_hold_ms, MAX_EMERGENCY_HOLD_MS);

        assert_eq!(limits.clamp_duration(1.0), Some(MIN_LOCK_MS));
        assert_eq!(limits.clamp_duration(30_000.0), Some(30_000));
        assert_eq!(limits.clamp_duration(30_000.6), Some(30_001));
        assert_eq!(limits.clamp_duration(1e12), Some(45_000));
        assert_eq!(limits.clamp_duration(0.0), None);
        assert_eq!(limits.clamp_duration(-5.0), None);
        assert_eq!(limits.clamp_duration(f64::NAN), None);
        assert_eq!(limits.clamp_duration(f64::INFINITY), None);
        assert_eq!(
            LockLimits::default().clamp_duration(1e12),
            Some(DEFAULT_MAX_LOCK_MS)
        );
    }

    /// The `vtLock` ceiling and what a `vt-lock` with no duration gets under it.
    #[test]
    fn an_open_ended_vt_lock_is_bounded_only_by_a_policy_that_says_so() {
        // No policy at all: a character may hold the console until it lets go.
        let d = VtLimits::default();
        assert!(d.enabled && !d.bounded);
        assert_eq!(d.open_ended_duration(), None);
        assert_eq!(d.clamp_duration(1e12), Some(DEFAULT_MAX_VT_LOCK_MS));

        // A policy that mentions `vtLock` but not the ceiling says nothing about it either.
        let limits = policy(json!({"version":1,"vtLock":{"enabled":true}}))
            .unwrap()
            .vt_limits();
        assert_eq!(limits.open_ended_duration(), None);

        // An administrator who names a ceiling means every lock, open-ended ones included.
        let limits = policy(json!({"version":1,"vtLock":{"maxDurationMs":45000}}))
            .unwrap()
            .vt_limits();
        assert!(limits.bounded);
        assert_eq!(limits.open_ended_duration(), Some(45_000));
        assert_eq!(limits.clamp_duration(1e12), Some(45_000));

        // Below the floor is raised, for the open-ended case as well.
        let limits = policy(json!({"version":1,"vtLock":{"maxDurationMs":10}}))
            .unwrap()
            .vt_limits();
        assert_eq!(limits.open_ended_duration(), Some(MIN_LOCK_MS));

        // `-1` is the explicit "no ceiling", so an open-ended hold stays open-ended.
        let limits = policy(json!({"version":1,"vtLock":{"maxDurationMs":-1}}))
            .unwrap()
            .vt_limits();
        assert!(!limits.bounded);
        assert_eq!(limits.open_ended_duration(), None);
        // The ceiling is a hundred years, so a named duration under it is passed through.
        assert_eq!(limits.clamp_duration(1e12), Some(1_000_000_000_000));
        assert_eq!(limits.clamp_duration(1e18), Some(UNLIMITED_LOCK_MS));
    }

    #[test]
    fn minus_one_means_unlimited() {
        let p = policy(json!({
            "version": 1,
            "settings": {
                "maxInputLockMs": -1,
                "media": {"maxConcurrent": {"image": -1}, "maxQueued": {"video": -1}}
            },
            "inputLock": {"maxDurationMs": -1}
        }))
        .unwrap();
        let limits = p.lock_limits();
        assert_eq!(limits.max_duration_ms, UNLIMITED_LOCK_MS);
        assert_eq!(limits.clamp_duration(1e300), Some(UNLIMITED_LOCK_MS));
        assert_eq!(limits.clamp_duration(3_600_000.0), Some(3_600_000));
        // A finite cap too big to add to a clock is held to the same ceiling.
        let huge = policy(json!({"version":1,"inputLock":{"maxDurationMs":1e30}}))
            .unwrap()
            .lock_limits();
        assert_eq!(huge.max_duration_ms, UNLIMITED_LOCK_MS);
    }

    #[test]
    fn disabled_flag_is_reported() {
        let limits = policy(json!({"version":1,"inputLock":{"enabled":false}}))
            .unwrap()
            .lock_limits();
        assert!(!limits.enabled);
        assert_eq!(limits.max_duration_ms, DEFAULT_MAX_LOCK_MS);
    }

    #[test]
    /// The app enforces the `app` restrictions itself, but this struct denies unknown fields:
    /// if it did not know them, a policy using them would fail to load *entirely* and take the
    /// quit/relaunch and guard blocks down with it.
    fn app_restrictions_load_and_round_trip_without_affecting_the_daemon() {
        let doc = json!({"version":1,"app":{
            "allowQuit": false,
            "users": ["alice"],
            "allowPackEditor": false,
            "allowPackRemove": false,
            "allowPackInstall": false,
            "allowDeleteSession": false,
            "allowDeleteHistory": false,
            "allowResetState": false,
            "allowDeleteMemories": false,
            "allowRemoveEvents": false,
            "allowDeleteCalendarEvents": false,
            "allowRemoveTodos": false,
            "allowCloseMedia": false,
            "allowSandbox": false,
            "allowActionLog": false,
            "allowServerUnpair": false,
            "allowServerDisconnect": false,
            "requireCharacterSession": true
        }});
        let loaded = policy(doc.clone()).unwrap();
        // The daemon's own decisions are untouched by them.
        let rules = loaded.app_rules();
        assert!(!rules.allow_quit && rules.keeps_alive("alice"));
        let app = loaded.app.as_ref().unwrap();
        assert_eq!(app.allow_pack_editor, Some(false));
        assert_eq!(app.allow_reset_state, Some(false));
        assert_eq!(app.allow_close_media, Some(false));
        assert_eq!(app.allow_sandbox, Some(false));
        assert_eq!(app.allow_action_log, Some(false));
        assert_eq!(app.allow_server_unpair, Some(false));
        assert_eq!(app.allow_server_disconnect, Some(false));
        assert_eq!(app.require_character_session, Some(true));
        // Handed back to the app verbatim.
        assert_eq!(serde_json::to_value(&loaded).unwrap(), doc);
        // Omitted keys stay absent rather than becoming `false`.
        let bare = policy(json!({"version":1,"app":{"allowQuit":true}})).unwrap();
        let bare_app = bare.app.as_ref().unwrap();
        assert_eq!(bare_app.allow_pack_editor, None);
        assert_eq!(bare_app.require_character_session, None);
        // A genuinely unknown key is still refused.
        assert!(policy(json!({"version":1,"app":{"allowNonsense":true}})).is_err());
    }

    #[test]
    fn app_rules_default_to_quit_allowed_and_nobody_listed() {
        let none = policy(json!({"version":1})).unwrap().app_rules();
        assert_eq!(
            none,
            AppRules {
                allow_quit: true,
                users: vec![]
            }
        );
        assert!(!none.keeps_alive("alice"));
        let empty = policy(json!({"version":1,"app":{}})).unwrap().app_rules();
        assert!(empty.allow_quit && empty.users.is_empty());
        let only_flag = policy(json!({"version":1,"app":{"allowQuit":false}}))
            .unwrap()
            .app_rules();
        assert!(!only_flag.allow_quit);
        assert!(only_flag.users.is_empty(), "no list: nobody is relaunched");
        assert!(!only_flag.keeps_alive("alice"));
        let full = policy(json!({"version":1,"app":{"allowQuit":false,"users":["alice"," bob "]}}))
            .unwrap()
            .app_rules();
        assert_eq!(full.users, vec!["alice", "bob"]);
        assert!(full.keeps_alive("alice") && full.keeps_alive("bob"));
        assert!(!full.keeps_alive("carol"));
        let allowed = policy(json!({"version":1,"app":{"allowQuit":true,"users":["alice"]}}))
            .unwrap()
            .app_rules();
        assert!(
            !allowed.keeps_alive("alice"),
            "allowQuit true wins over the list"
        );
        // Round trip keeps the block verbatim; a broken store yields the defaults.
        let p = policy(json!({"version":1,"app":{"allowQuit":false,"users":["alice"]}})).unwrap();
        assert_eq!(
            serde_json::to_value(&p).unwrap()["app"],
            json!({"allowQuit":false,"users":["alice"]})
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        let mut store = PolicyStore::new(&path);
        assert_eq!(store.app_rules(), AppRules::from_policy(None));
        fs::write(
            &path,
            r#"{"version":1,"app":{"allowQuit":false,"users":["alice"]}}"#,
        )
        .unwrap();
        assert!(store.app_rules().keeps_alive("alice"));
        fs::write(&path, "{broken").unwrap();
        assert!(
            store.app_rules().allow_quit,
            "a broken file never relaunches"
        );
    }

    #[test]
    fn emergency_key_codes() {
        assert_eq!(EmergencyKey::Esc.code(), 1);
        assert_eq!(EmergencyKey::F1.code(), 59);
        assert_eq!(EmergencyKey::F12.code(), 88);
        assert_eq!(EmergencyKey::Pause.code(), 119);
        assert_eq!(
            serde_json::to_value(EmergencyKey::Pause).unwrap(),
            json!("pause")
        );
        assert_eq!(EmergencyKey::F1.as_str(), "f1");
    }

    #[test]
    fn store_reloads_on_change_and_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        let mut store = PolicyStore::new(&path);
        assert_eq!(store.load(), Ok(None));

        File::create(&path)
            .unwrap()
            .write_all(br#"{"version":1,"inputLock":{"maxDurationMs":5000}}"#)
            .unwrap();
        assert_eq!(store.lock_limits().unwrap().max_duration_ms, 5000);

        // Same mtime/size → cached (we cannot easily prove the cache hit, but the result is stable).
        assert_eq!(store.lock_limits().unwrap().max_duration_ms, 5000);

        // Different size → reloaded even if the mtime granularity hides the change.
        File::create(&path)
            .unwrap()
            .write_all(br#"{"version":1,"inputLock":{"maxDurationMs":120000}}"#)
            .unwrap();
        assert_eq!(store.lock_limits().unwrap().max_duration_ms, 120_000);

        // Broken file → Err (fail closed), and the `policy` op will surface it.
        File::create(&path).unwrap().write_all(b"{oops").unwrap();
        assert!(matches!(store.lock_limits(), Err(PolicyError::Invalid(_))));
        assert!(store.load().unwrap_err().to_string().contains("invalid"));

        // Removed → defaults again.
        fs::remove_file(&path).unwrap();
        assert_eq!(store.load(), Ok(None));
    }

    #[test]
    fn create_writes_once_with_mode_0644_and_pretty_json() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("etc").join("rpchat").join("policy.json");
        let mut store = PolicyStore::new(&path);
        assert_eq!(store.load(), Ok(None));

        let value = json!({"version":1,"managedBy":"me","inputLock":{"maxDurationMs":4000}});
        let created = store.create(value.clone()).unwrap();
        assert_eq!(created.managed_by.as_deref(), Some("me"));
        let meta = fs::metadata(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o644);
        let dir_mode = fs::metadata(path.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(dir_mode, 0o755);
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.ends_with("}\n"), "trailing newline: {text:?}");
        assert!(
            text.contains("\n  \"managedBy\": \"me\""),
            "pretty: {text:?}"
        );
        assert_eq!(serde_json::from_str::<Value>(&text).unwrap(), value);
        // The store sees it immediately.
        assert_eq!(store.lock_limits().unwrap().max_duration_ms, 4000);

        // Second time: EXISTS, file untouched.
        assert!(matches!(
            store.create(json!({"version":1})),
            Err(CreateError::Exists(_))
        ));
        assert_eq!(fs::read_to_string(&path).unwrap(), text);
        let msg = CreateError::Exists(path.clone()).to_string();
        assert!(msg.contains("only root can change it"), "{msg}");

        // A symlink (even dangling) or a directory at the path also counts as existing.
        let link = dir.path().join("link.json");
        std::os::unix::fs::symlink(dir.path().join("nowhere"), &link).unwrap();
        assert!(matches!(
            PolicyStore::new(&link).create(json!({"version":1})),
            Err(CreateError::Exists(_))
        ));
        let sub = dir.path().join("dir.json");
        fs::create_dir(&sub).unwrap();
        assert!(matches!(
            PolicyStore::new(&sub).create(json!({"version":1})),
            Err(CreateError::Exists(_))
        ));
    }

    #[test]
    fn create_rejects_invalid_policies_without_writing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        let mut store = PolicyStore::new(&path);
        for bad in [
            json!({"version":2}),
            json!({"version":1,"settings":{"theme":"dark"}}),
            json!({"version":1,"extra":1}),
            json!({"version":1,"inputLock":{"emergencyKey":"space"}}),
            json!("nope"),
        ] {
            let err = store.create(bad.clone()).unwrap_err();
            assert!(matches!(err, CreateError::Invalid(_)), "{bad} → {err}");
        }
        assert!(!path.exists());
        assert!(matches!(
            store.create(json!({"version":1,"settings":{"theme":"dark"}})),
            Err(CreateError::Invalid(m)) if m.contains("theme")
        ));
    }

    #[test]
    fn oversized_file_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("policy.json");
        let mut f = File::create(&path).unwrap();
        f.write_all(b"{\"version\":1,\"managedBy\":\"").unwrap();
        f.write_all(&vec![b'x'; MAX_POLICY_BYTES as usize + 10])
            .unwrap();
        f.write_all(b"\"}").unwrap();
        assert!(matches!(load_policy(&path), Err(PolicyError::Invalid(_))));
    }

    #[test]
    fn guard_block_defaults_validates_and_round_trips() {
        let none = policy(json!({"version":1})).unwrap().guard_rules();
        assert_eq!(none, GuardRules::default());
        assert!(!none.enabled());
        assert_eq!(none.mode, GuardMode::Off);
        assert!(none.protect_app && none.protect_app_data && none.wallpaper);
        assert_eq!(none.compositor_ipc, CompositorIpc::ShellOnly);
        // Both IPC switches are off unless asked for: the BPF layer is unproven, and letting the
        // compositor's keybinds through is a door (see `GuardRules::ipc_allow_compositor`).
        assert_eq!(none.ipc_guard, IpcGuardMode::Off);
        assert!(!none.ipc_allow_compositor);
        // The plugin catalogue stays protected unless asked for (see `PluginSources`).
        assert_eq!(none.noctalia_plugin_sources, PluginSources::Deny);
        assert_eq!(none.shells, vec![GuardShell::Auto]);
        // An empty block is the defaults; mode off needs no users.
        assert_eq!(
            policy(json!({"version":1,"guard":{}}))
                .unwrap()
                .guard_rules(),
            GuardRules::default()
        );
        let full = policy(json!({"version":1,"app":{"users":["alice"]},"guard":{
            "mode":"enforce","protectApp":false,"protectAppData":false,"wallpaper":true,"compositorIpc":"deny","shell":"noctalia",
            "loginHelpers":["/usr/lib/sddm/sddm-helper"],"extraDenyPaths":["~/.config/hypr/hyprpaper.conf","@{HOME}/x"],
            "extraDenySockets":["/run/user/1000/foo.sock"],"allowBinaries":["/usr/bin/hyprctl"],
            "ipcGuard":"auto","ipcAllowCompositor":true,"noctaliaPluginSources":"allow"}}))
        .unwrap();
        let rules = full.guard_rules();
        assert!(rules.enabled());
        assert_eq!(rules.mode, GuardMode::Enforce);
        assert!(!rules.protect_app);
        assert!(!rules.protect_app_data);
        assert_eq!(rules.compositor_ipc, CompositorIpc::Deny);
        assert_eq!(rules.shells, vec![GuardShell::Noctalia]);
        assert_eq!(rules.ipc_guard, IpcGuardMode::Auto);
        assert!(rules.ipc_allow_compositor);
        assert_eq!(rules.noctalia_plugin_sources, PluginSources::Allow);
        assert_eq!(
            serde_json::to_value(&full).unwrap()["guard"]["noctaliaPluginSources"],
            json!("allow")
        );
        assert_eq!(
            policy(json!({"version":1,"guard":{"noctaliaPluginSources":"deny"}}))
                .unwrap()
                .guard_rules()
                .noctalia_plugin_sources,
            PluginSources::Deny
        );

        // The same key takes a list, so a bar and a wallpaper daemon can both be guarded.
        let many = parse_policy(
            &json!({"version":1,"app":{"users":["a"]},
                    "guard":{"shell":["noctalia","hyprpaper"]}})
            .to_string(),
        )
        .unwrap()
        .guard_rules();
        assert_eq!(
            many.shells,
            vec![GuardShell::Noctalia, GuardShell::Hyprpaper]
        );
        // An empty list is not a way to silently disable the shell guard.
        let empty = parse_policy(
            &json!({"version":1,"app":{"users":["a"]},"guard":{"shell":[]}}).to_string(),
        )
        .unwrap()
        .guard_rules();
        assert_eq!(empty.shells, vec![GuardShell::Auto]);
        assert_eq!(
            rules.login_helpers.as_deref(),
            Some(&["/usr/lib/sddm/sddm-helper".to_string()][..])
        );
        assert_eq!(rules.extra_deny_paths.len(), 2);
        assert_eq!(rules.allow_binaries, vec!["/usr/bin/hyprctl"]);
        assert_eq!(
            serde_json::to_value(&full).unwrap()["guard"]["compositorIpc"],
            json!("deny")
        );
        let bad = [
            json!({"version":1,"guard":"on"}),
            json!({"version":1,"guard":{"mode":"on"}}),
            json!({"version":1,"guard":{"mode":"audit"}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"mode":"audit","reassert":true}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"compositorIpc":"maybe"}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"noctaliaPluginSources":"yes"}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"noctaliaPluginSources":true}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"noctaliaPluginSources":"Allow"}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"shell":"waybar"}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"loginHelpers":[]}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"loginHelpers":["sddm-helper"]}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"extraDenyPaths":["/a b"]}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"allowBinaries":["~/bin/x"]}}),
            json!({"version":1,"app":{"users":["a"]},"guard":{"extraDenySockets":[""]}}),
        ];
        for v in bad {
            assert!(
                matches!(policy(v.clone()), Err(PolicyError::Invalid(_))),
                "should reject {v}"
            );
        }
    }
}
