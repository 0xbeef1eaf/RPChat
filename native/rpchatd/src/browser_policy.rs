//! The Chromium managed policy that force-installs the app's browser extension, written by the
//! daemon for the requesting user (`browser-policy-install` / `browser-policy-remove`).
//!
//! This is the same file `install.sh --browser-only` writes (`browser_policy_*` there; the JSON
//! is byte for byte what `browser_policy_json` prints), so the two writers agree on "up to
//! date": one file per user, `rpchat-<user>.json` in each browser's managed-policy directory,
//! `0600 root:root` plus a read ACL for that user, so another user's browser skips it and the
//! user cannot edit it. Doing it here means Settings → Browser needs no pkexec prompt.
//!
//! What keeps this from being a way around the administrator:
//!
//! - The user is never taken from the wire: the file is named after, and readable by, the peer
//!   (`SO_PEERCRED`). There is no way to write or remove another user's policy.
//! - The content is fixed: a 32-letter extension id, the app's loopback update URL and a port.
//! - Extra directories (`settings.browser.extraPolicyDirs`, for Chromium forks) must be under
//!   `/etc`, end in `/policies/managed`, and every directory on the way that exists must be a
//!   real directory (no symlinks) that only root can write to — so a user cannot steer a root
//!   write anywhere else.
//! - On a machine with a policy file the browser is part of what is managed: removal is
//!   refused, and so is replacing an installed file with one for a different extension id
//!   (which would uninstall the extension the administrator's machine relies on). Installing
//!   where there is none yet, or refreshing the port, is allowed.
//!
//! The unit's `ProtectSystem=full` keeps `/etc` read-only except for the `ReadWritePaths` it
//! lists — the known browsers' `/etc` directories among them. A directory outside those comes
//! back as `skipped` (EROFS) and the report as incomplete; the app then falls back to the
//! installer through pkexec for that run.

use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::protocol::{DaemonError, DaemonResult, ErrorCode};

/// The machine-wide file older versions wrote; deleted wherever a per-user one is installed.
pub const LEGACY_FILE: &str = "rpchat.json";
/// Most extra directories one request may name.
pub const MAX_EXTRA_DIRS: usize = 16;
/// Longest extra directory accepted.
pub const MAX_DIR_LEN: usize = 256;
/// An installed policy file larger than this is not ours.
const MAX_FILE_BYTES: u64 = 64 * 1024;

/// A browser whose managed-policy directory the daemon knows. Mirrors `BROWSER_POLICY_DIRS` /
/// `BROWSER_ALWAYS` in `install.sh` and the `ReadWritePaths` of `rpchatd.service`.
pub struct KnownBrowser {
    pub dir: &'static str,
    /// Its presence means the browser is installed.
    pub config: &'static str,
    /// Any of these on `BIN_DIRS` means the browser is installed.
    pub bins: &'static [&'static str],
    /// Chromium and Chrome always get the file (their directories are created if needed).
    pub always: bool,
}

pub const KNOWN_BROWSERS: [KnownBrowser; 6] = [
    KnownBrowser {
        dir: "/etc/chromium/policies/managed",
        config: "/etc/chromium",
        bins: &["chromium", "chromium-browser"],
        always: true,
    },
    KnownBrowser {
        dir: "/etc/opt/chrome/policies/managed",
        config: "/etc/opt/chrome",
        bins: &["google-chrome", "google-chrome-stable"],
        always: true,
    },
    KnownBrowser {
        dir: "/etc/brave/policies/managed",
        config: "/etc/brave",
        bins: &["brave-browser", "brave"],
        always: false,
    },
    KnownBrowser {
        dir: "/etc/opt/edge/policies/managed",
        config: "/etc/opt/edge",
        bins: &["microsoft-edge", "microsoft-edge-stable"],
        always: false,
    },
    KnownBrowser {
        dir: "/etc/vivaldi/policies/managed",
        config: "/etc/vivaldi",
        bins: &["vivaldi", "vivaldi-stable"],
        always: false,
    },
    KnownBrowser {
        dir: "/etc/opera/policies/managed",
        config: "/etc/opera",
        bins: &["opera"],
        always: false,
    },
];

/// Where a browser binary counts as "on PATH" (the daemon's own PATH is systemd's default).
const BIN_DIRS: [&str; 6] = [
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
];

/// What happened to one file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryAction {
    Written,
    Unchanged,
    Removed,
    Absent,
    /// Could not be written or removed; `reason` says why. Makes the report incomplete.
    Skipped,
}

/// One file the request touched (`BrowserPolicyEntry` in `@rp/shared`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowserPolicyEntry {
    pub path: String,
    pub action: EntryAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// The answer to both ops (`BrowserPolicyReport` in `@rp/shared`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserPolicyReport {
    /// The per-user file name (`rpchat-<user>.json`).
    pub file: String,
    pub entries: Vec<BrowserPolicyEntry>,
    /// Every directory was handled; false when any entry is `skipped`.
    pub complete: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

/// Who the file is for: always the peer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PolicyUser {
    pub uid: u32,
    /// From passwd; `None` when the uid has no entry (the file is then named by uid).
    pub name: Option<String>,
    /// Primary group from passwd, for the no-ACL fallback.
    pub gid: Option<u32>,
}

/// Grant `uid` read access to `path` with a POSIX ACL.
pub type AclFn = Box<dyn Fn(&Path, u32) -> Result<(), String> + Send + Sync>;

/// Writes and removes the per-user policy files under `root` (`/` outside tests).
pub struct BrowserPolicyWriter {
    root: PathBuf,
    acl: AclFn,
}

impl BrowserPolicyWriter {
    pub fn new(root: impl Into<PathBuf>, acl: AclFn) -> Self {
        BrowserPolicyWriter {
            root: root.into(),
            acl,
        }
    }

    /// The real thing: `/` and `setfacl`.
    pub fn real() -> Self {
        BrowserPolicyWriter::new("/", Box::new(setfacl))
    }

    /// `logical` (an absolute path as the user sees it) under this writer's root.
    fn real_path(&self, logical: &Path) -> PathBuf {
        self.root.join(logical.strip_prefix("/").unwrap_or(logical))
    }

    /// Write `user`'s policy into every directory that should have it. `managed` is whether
    /// a policy file is in force on this machine (see the module docs).
    pub fn install(
        &self,
        user: &PolicyUser,
        extension_id: &str,
        update_url: &str,
        port: u32,
        extra_dirs: &[String],
        managed: bool,
    ) -> DaemonResult<BrowserPolicyReport> {
        validate_install(extension_id, update_url, port)?;
        let extra = validate_extra_dirs(extra_dirs)?;
        let file = file_name(user);
        let content = policy_json(extension_id, update_url, port);
        let targets = self.targets(&extra);
        if managed {
            for dir in &targets {
                let dst = self.real_path(&dir.join(&file));
                if let Some(installed) = installed_extension_id(&dst) {
                    if installed.as_deref() != Some(extension_id) {
                        return Err(DaemonError::new(
                            ErrorCode::Policy,
                            format!(
                                "{} is for {}; this machine is managed, so replacing it with a policy for another extension needs an administrator",
                                dir.join(&file).display(),
                                installed.as_deref().unwrap_or("an unreadable policy")
                            ),
                        ));
                    }
                }
            }
        }
        let mut report = Report::new(file.clone());
        for dir in &targets {
            let real_dir = self.real_path(dir);
            if let Err(e) = self.prepare_dir(dir, true) {
                report.skip(dir.join(&file), e);
                continue;
            }
            let legacy = real_dir.join(LEGACY_FILE);
            if fs::symlink_metadata(&legacy).is_ok() {
                match fs::remove_file(&legacy) {
                    Ok(()) => report.push(dir.join(LEGACY_FILE), EntryAction::Removed),
                    Err(e) => report.skip(dir.join(LEGACY_FILE), e.to_string()),
                }
            }
            let dst = real_dir.join(&file);
            let logical = dir.join(&file);
            let current = read_small(&dst);
            if current.as_deref() == Some(content.as_str()) {
                match self.restrict(&dst, user, &mut report) {
                    Ok(()) => report.push(logical, EntryAction::Unchanged),
                    Err(e) => report.skip(logical, e),
                }
                continue;
            }
            match self.write_file(&real_dir, &file, &content, user, &mut report) {
                Ok(()) => report.push(logical, EntryAction::Written),
                Err(e) => report.skip(logical, e),
            }
        }
        Ok(report.finish())
    }

    /// Remove `user`'s policy (and the legacy machine-wide file) from every known directory and
    /// `extra_dirs`. Refused on a managed machine.
    pub fn remove(
        &self,
        user: &PolicyUser,
        extra_dirs: &[String],
        managed: bool,
    ) -> DaemonResult<BrowserPolicyReport> {
        let extra = validate_extra_dirs(extra_dirs)?;
        if managed {
            return Err(DaemonError::new(
                ErrorCode::Policy,
                "this machine is managed (a policy file is in place): removing the browser policy needs an administrator",
            ));
        }
        let file = file_name(user);
        let mut report = Report::new(file.clone());
        let mut dirs: Vec<PathBuf> = KNOWN_BROWSERS
            .iter()
            .map(|b| PathBuf::from(b.dir))
            .collect();
        dirs.extend(extra);
        dedup(&mut dirs);
        for dir in &dirs {
            let real_dir = self.real_path(dir);
            if fs::symlink_metadata(&real_dir).is_ok() {
                if let Err(e) = self.prepare_dir(dir, false) {
                    report.skip(dir.join(&file), e);
                    continue;
                }
            }
            for name in [file.as_str(), LEGACY_FILE] {
                let logical = dir.join(name);
                let real = real_dir.join(name);
                match fs::symlink_metadata(&real) {
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        report.push(logical, EntryAction::Absent)
                    }
                    Err(e) => report.skip(logical, e.to_string()),
                    Ok(_) => match fs::remove_file(&real) {
                        Ok(()) => report.push(logical, EntryAction::Removed),
                        Err(e) => report.skip(logical, e.to_string()),
                    },
                }
            }
        }
        Ok(report.finish())
    }

    /// Directories that get the file: the always-on ones, every browser that looks installed,
    /// and the extra ones (named on purpose, so always).
    fn targets(&self, extra: &[PathBuf]) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for b in &KNOWN_BROWSERS {
            let installed = b.always
                || self.real_path(Path::new(b.config)).is_dir()
                || self.real_path(Path::new(b.dir)).is_dir()
                || b.bins.iter().any(|bin| {
                    BIN_DIRS
                        .iter()
                        .any(|d| self.real_path(&Path::new(d).join(bin)).exists())
                });
            if installed {
                out.push(PathBuf::from(b.dir));
            }
        }
        out.extend(extra.iter().cloned());
        dedup(&mut out);
        out
    }

    /// Check every directory from `/etc` down to `dir` and, with `create`, make the missing ones
    /// (`0755`, owned by the daemon). An existing one must be a real directory owned by the
    /// daemon's user and writable by nobody else; otherwise a user could redirect the write.
    fn prepare_dir(&self, dir: &Path, create: bool) -> Result<(), String> {
        let euid = nix::unistd::geteuid().as_raw();
        let mut logical = PathBuf::from("/");
        for component in dir.components().skip(1) {
            logical.push(component);
            let real = self.real_path(&logical);
            match fs::symlink_metadata(&real) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(format!("{} is a symlink", logical.display()));
                    }
                    if !meta.is_dir() {
                        return Err(format!("{} is not a directory", logical.display()));
                    }
                    if meta.uid() != euid || meta.mode() & 0o022 != 0 {
                        return Err(format!(
                            "{} is writable by someone other than root",
                            logical.display()
                        ));
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound && create => {
                    fs::create_dir(&real)
                        .and_then(|()| {
                            fs::set_permissions(&real, fs::Permissions::from_mode(0o755))
                        })
                        .map_err(|e| format!("cannot create {}: {e}", logical.display()))?;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(format!("{}: {e}", logical.display())),
            }
        }
        Ok(())
    }

    /// Write `content` as `dir/file`: private from the first byte (`0600`), restricted while
    /// still under its temporary name, then renamed into place.
    fn write_file(
        &self,
        dir: &Path,
        file: &str,
        content: &str,
        user: &PolicyUser,
        report: &mut Report,
    ) -> Result<(), String> {
        let tmp = dir.join(format!("{file}.tmp"));
        if fs::symlink_metadata(&tmp).is_ok() {
            fs::remove_file(&tmp).map_err(|e| e.to_string())?;
        }
        let result = (|| {
            let mut f = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)
                .map_err(|e| e.to_string())?;
            f.write_all(content.as_bytes())
                .and_then(|()| f.sync_all())
                .map_err(|e| e.to_string())?;
            drop(f);
            self.restrict(&tmp, user, report)?;
            fs::rename(&tmp, dir.join(file)).map_err(|e| e.to_string())
        })();
        if result.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        result
    }

    /// Owned by the daemon, `0600`, plus read access for the user alone: an ACL, else the
    /// user's group (`0640`), else world-readable (`0644`) — each fallback noted in the report,
    /// as the installer warns about it.
    fn restrict(&self, path: &Path, user: &PolicyUser, report: &mut Report) -> Result<(), String> {
        nix::unistd::chown(
            path,
            Some(nix::unistd::geteuid()),
            Some(nix::unistd::getegid()),
        )
        .map_err(|e| format!("chown: {e}"))?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
        if user.uid == 0 {
            return Ok(());
        }
        if (self.acl)(path, user.uid).is_ok() {
            return Ok(());
        }
        if let Some(gid) = user.gid {
            if nix::unistd::chown(path, None, Some(nix::unistd::Gid::from_raw(gid))).is_ok() {
                fs::set_permissions(path, fs::Permissions::from_mode(0o640))
                    .map_err(|e| e.to_string())?;
                report.note(format!("no POSIX ACLs here (setfacl missing or unsupported): the file is group-readable (gid {gid}) instead, so everyone in that group gets this policy"));
                return Ok(());
            }
        }
        fs::set_permissions(path, fs::Permissions::from_mode(0o644)).map_err(|e| e.to_string())?;
        report.note("neither ACLs nor the user's group could be used: the file is world-readable, so other users' browsers get this policy too".into());
        Ok(())
    }
}

struct Report(BrowserPolicyReport);

impl Report {
    fn new(file: String) -> Self {
        Report(BrowserPolicyReport {
            file,
            entries: Vec::new(),
            complete: true,
            notes: Vec::new(),
        })
    }

    fn push(&mut self, path: PathBuf, action: EntryAction) {
        self.0.entries.push(BrowserPolicyEntry {
            path: path.to_string_lossy().into_owned(),
            action,
            reason: None,
        });
    }

    fn skip(&mut self, path: PathBuf, reason: String) {
        self.0.complete = false;
        self.0.entries.push(BrowserPolicyEntry {
            path: path.to_string_lossy().into_owned(),
            action: EntryAction::Skipped,
            reason: Some(reason),
        });
    }

    fn note(&mut self, note: String) {
        if !self.0.notes.contains(&note) {
            self.0.notes.push(note);
        }
    }

    fn finish(self) -> BrowserPolicyReport {
        self.0
    }
}

fn dedup(dirs: &mut Vec<PathBuf>) {
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
}

/// `rpchat-<user>.json`, or `rpchat-uid-<n>.json` for a name that is awkward in a file name (or
/// a uid without one). Mirrors `browser_policy_file` in `install.sh`.
pub fn file_name(user: &PolicyUser) -> String {
    match &user.name {
        Some(name)
            if !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')) =>
        {
            format!("rpchat-{name}.json")
        }
        _ => format!("rpchat-uid-{}.json", user.uid),
    }
}

/// The policy document, exactly as `browser_policy_json` in `install.sh` writes it (no trailing
/// newline: the installer's `printf '%s' "$content"` drops it), so either writer sees the
/// other's file as up to date.
///
/// `ExtensionSettings` sets `override_update_url: true` alongside `ExtensionInstallForcelist`:
/// Chromium only uses the forcelist's update URL for the initial install and falls back to the
/// extension's `manifest.json` `update_url` for subsequent updates unless `override_update_url` is
/// enabled.
pub fn policy_json(extension_id: &str, update_url: &str, port: u32) -> String {
    format!(
        "{{\n  \"ExtensionInstallForcelist\": [\"{extension_id};{update_url}\"],\n  \"ExtensionSettings\": {{ \"{extension_id}\": {{ \"installation_mode\": \"force_installed\", \"update_url\": \"{update_url}\", \"override_update_url\": true }} }},\n  \"ExtensionInstallSources\": [\"http://127.0.0.1:{port}/*\"],\n  \"LoopbackNetworkAllowedForUrls\": [\"*\"],\n  \"LocalNetworkAccessAllowedForUrls\": [\"*\"],\n  \"3rdparty\": {{ \"extensions\": {{ \"{extension_id}\": {{ \"policy\": {{ \"port\": {port} }} }} }} }}\n}}"
    )
}

fn validate_install(extension_id: &str, update_url: &str, port: u32) -> DaemonResult<()> {
    if extension_id.len() != 32 || !extension_id.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return Err(DaemonError::invalid("extensionId must be 32 letters a-p"));
    }
    let url_port = update_url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|rest| rest.strip_suffix("/extension/update.xml"))
        .filter(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|p| p.parse::<u32>().ok());
    if !matches!(url_port, Some(1..=65535)) {
        return Err(DaemonError::invalid(
            "updateUrl must be http://127.0.0.1:<port>/extension/update.xml",
        ));
    }
    if !(1..=65535).contains(&port) {
        return Err(DaemonError::invalid("port must be 1..65535"));
    }
    Ok(())
}

/// Extra directories: absolute, normal components only, under `/etc`, ending in
/// `/policies/managed`, plain characters, at most `MAX_EXTRA_DIRS`. Duplicates are dropped.
pub fn validate_extra_dirs(dirs: &[String]) -> DaemonResult<Vec<PathBuf>> {
    if dirs.len() > MAX_EXTRA_DIRS {
        return Err(DaemonError::invalid(format!(
            "at most {MAX_EXTRA_DIRS} extra policy directories"
        )));
    }
    let mut out = Vec::new();
    for dir in dirs {
        let bad = || {
            DaemonError::invalid(format!(
                "extra policy directory {dir:?} must be an absolute path under /etc ending in /policies/managed"
            ))
        };
        if dir.len() > MAX_DIR_LEN
            || !dir.starts_with("/etc/")
            || !dir.ends_with("/policies/managed")
            || dir.contains("//")
            || !dir.bytes().all(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'/' | b'.' | b'_' | b'-' | b'+' | b'@')
            })
        {
            return Err(bad());
        }
        // Checked on the string: `Path::components` quietly drops a `.` in the middle.
        if dir[1..]
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
        {
            return Err(bad());
        }
        let path = PathBuf::from(dir);
        out.push(path);
    }
    dedup(&mut out);
    Ok(out)
}

/// Small regular file's text, `None` when missing, not regular or too large.
fn read_small(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }
    let mut text = String::new();
    fs::File::open(path).ok()?.read_to_string(&mut text).ok()?;
    Some(text)
}

/// `None` when there is no file at `path`; `Some(None)` when there is one whose extension id
/// cannot be read (treated as "another extension"); `Some(Some(id))` otherwise.
fn installed_extension_id(path: &Path) -> Option<Option<String>> {
    fs::symlink_metadata(path).ok()?;
    let id = read_small(path)
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| {
            v.get("ExtensionInstallForcelist")
                .and_then(|a| a.as_array())
                .and_then(|a| a.first())
                .and_then(|s| s.as_str())
                .and_then(|s| s.split(';').next())
                .map(str::to_string)
                .or_else(|| {
                    let map = v.get("ExtensionSettings")?.as_object()?;
                    if map.len() == 1 {
                        map.keys().next().cloned()
                    } else {
                        None
                    }
                })
        });
    Some(id)
}

/// `setfacl -m u:<uid>:r <path>`.
fn setfacl(path: &Path, uid: u32) -> Result<(), String> {
    let status = std::process::Command::new("setfacl")
        .arg("-m")
        .arg(format!("u:{uid}:r"))
        .arg("--")
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("setfacl exited with {status}"))
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";
    const OTHER: &str = "ponmlkjihgfedcbaponmlkjihgfedcba";
    const URL: &str = "http://127.0.0.1:47821/extension/update.xml";

    fn alice() -> PolicyUser {
        PolicyUser {
            uid: 1000,
            name: Some("alice".into()),
            gid: Some(nix::unistd::getegid().as_raw()),
        }
    }

    type AclCalls = Arc<Mutex<Vec<(PathBuf, u32)>>>;

    /// A writer under a temp root whose ACL hook records its calls and answers `acl_ok`.
    fn writer(acl_ok: bool) -> (tempfile::TempDir, BrowserPolicyWriter, AclCalls) {
        let dir = tempfile::tempdir().unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir(dir.path().join("etc")).unwrap();
        fs::set_permissions(dir.path().join("etc"), fs::Permissions::from_mode(0o755)).unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        let seen = calls.clone();
        let w = BrowserPolicyWriter::new(
            dir.path(),
            Box::new(move |p: &Path, uid| {
                seen.lock().unwrap().push((p.to_path_buf(), uid));
                if acl_ok {
                    Ok(())
                } else {
                    Err("no acl".into())
                }
            }),
        );
        (dir, w, calls)
    }

    fn actions(report: &BrowserPolicyReport) -> Vec<(String, EntryAction)> {
        report
            .entries
            .iter()
            .map(|e| (e.path.clone(), e.action))
            .collect()
    }

    #[test]
    fn the_json_matches_the_installer_byte_for_byte() {
        assert_eq!(
            policy_json(ID, URL, 47821),
            format!(
                "{{\n  \"ExtensionInstallForcelist\": [\"{ID};{URL}\"],\n  \"ExtensionSettings\": {{ \"{ID}\": {{ \"installation_mode\": \"force_installed\", \"update_url\": \"{URL}\", \"override_update_url\": true }} }},\n  \"ExtensionInstallSources\": [\"http://127.0.0.1:47821/*\"],\n  \"LoopbackNetworkAllowedForUrls\": [\"*\"],\n  \"LocalNetworkAccessAllowedForUrls\": [\"*\"],\n  \"3rdparty\": {{ \"extensions\": {{ \"{ID}\": {{ \"policy\": {{ \"port\": 47821 }} }} }} }}\n}}"
            )
        );
        let parsed: serde_json::Value = serde_json::from_str(&policy_json(ID, URL, 47821)).unwrap();
        assert_eq!(
            parsed["ExtensionSettings"][ID]["installation_mode"],
            "force_installed"
        );
        assert_eq!(parsed["ExtensionSettings"][ID]["update_url"], URL);
        assert_eq!(
            parsed["ExtensionSettings"][ID]["override_update_url"],
            true
        );
        assert_eq!(
            parsed["3rdparty"]["extensions"][ID]["policy"]["port"],
            47821
        );
    }

    #[test]
    fn file_names_follow_the_installer() {
        assert_eq!(file_name(&alice()), "rpchat-alice.json");
        let odd = PolicyUser {
            uid: 1234,
            name: Some("DOMAIN\\bob".into()),
            gid: None,
        };
        assert_eq!(file_name(&odd), "rpchat-uid-1234.json");
        let nameless = PolicyUser {
            uid: 99,
            name: None,
            gid: None,
        };
        assert_eq!(file_name(&nameless), "rpchat-uid-99.json");
    }

    #[test]
    fn installs_into_the_always_on_and_installed_browsers_then_is_up_to_date() {
        let (dir, w, calls) = writer(true);
        // Brave looks installed (its /etc directory exists); Edge, Vivaldi and Opera do not.
        fs::create_dir(dir.path().join("etc/brave")).unwrap();
        // A machine-wide file from an older version goes.
        fs::create_dir_all(dir.path().join("etc/chromium/policies/managed")).unwrap();
        fs::write(
            dir.path().join("etc/chromium/policies/managed/rpchat.json"),
            "{}",
        )
        .unwrap();
        let report = w.install(&alice(), ID, URL, 47821, &[], false).unwrap();
        assert!(report.complete, "{report:?}");
        assert_eq!(report.file, "rpchat-alice.json");
        assert_eq!(
            actions(&report),
            vec![
                (
                    "/etc/chromium/policies/managed/rpchat.json".into(),
                    EntryAction::Removed
                ),
                (
                    "/etc/chromium/policies/managed/rpchat-alice.json".into(),
                    EntryAction::Written
                ),
                (
                    "/etc/opt/chrome/policies/managed/rpchat-alice.json".into(),
                    EntryAction::Written
                ),
                (
                    "/etc/brave/policies/managed/rpchat-alice.json".into(),
                    EntryAction::Written
                ),
            ]
        );
        let file = dir
            .path()
            .join("etc/opt/chrome/policies/managed/rpchat-alice.json");
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            policy_json(ID, URL, 47821)
        );
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(file.parent().unwrap()).unwrap().mode() & 0o777,
            0o755
        );
        assert!(!dir
            .path()
            .join("etc/chromium/policies/managed/rpchat.json")
            .exists());
        assert!(calls.lock().unwrap().iter().all(|(_, uid)| *uid == 1000));
        // No temporary file is left behind.
        assert!(!dir
            .path()
            .join("etc/brave/policies/managed/rpchat-alice.json.tmp")
            .exists());

        let again = w.install(&alice(), ID, URL, 47821, &[], false).unwrap();
        assert!(again
            .entries
            .iter()
            .all(|e| e.action == EntryAction::Unchanged));

        // A new port rewrites the file.
        let moved = w
            .install(
                &alice(),
                ID,
                "http://127.0.0.1:5000/extension/update.xml",
                5000,
                &[],
                false,
            )
            .unwrap();
        assert!(moved
            .entries
            .iter()
            .all(|e| e.action == EntryAction::Written));
    }

    #[test]
    fn without_acls_the_file_falls_back_to_the_group() {
        let (dir, w, _) = writer(false);
        let report = w.install(&alice(), ID, URL, 47821, &[], false).unwrap();
        assert!(report.complete);
        let file = dir
            .path()
            .join("etc/chromium/policies/managed/rpchat-alice.json");
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o640);
        assert_eq!(report.notes.len(), 1);
        assert!(report.notes[0].contains("group-readable"));
    }

    #[test]
    fn extra_directories_are_validated_and_written() {
        let (dir, w, _) = writer(true);
        for bad in [
            "/etc/helium",
            "/home/alice/policies/managed",
            "/etc/../home/policies/managed",
            "/etc/./x/policies/managed",
            "/etc//x/policies/managed",
            "etc/x/policies/managed",
            "/etc/x y/policies/managed",
        ] {
            let err = w
                .install(&alice(), ID, URL, 47821, &[bad.into()], false)
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::Invalid, "{bad}");
        }
        let report = w
            .install(
                &alice(),
                ID,
                URL,
                47821,
                &["/etc/helium/policies/managed".into()],
                false,
            )
            .unwrap();
        assert!(report.complete);
        assert!(dir
            .path()
            .join("etc/helium/policies/managed/rpchat-alice.json")
            .is_file());
    }

    #[test]
    fn a_symlinked_or_user_writable_directory_is_skipped() {
        let (dir, w, _) = writer(true);
        let elsewhere = dir.path().join("elsewhere");
        fs::create_dir(&elsewhere).unwrap();
        fs::create_dir(dir.path().join("etc/helium")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, dir.path().join("etc/helium/policies")).unwrap();
        fs::create_dir_all(dir.path().join("etc/thorium/policies/managed")).unwrap();
        fs::set_permissions(
            dir.path().join("etc/thorium"),
            fs::Permissions::from_mode(0o777),
        )
        .unwrap();
        let report = w
            .install(
                &alice(),
                ID,
                URL,
                47821,
                &[
                    "/etc/helium/policies/managed".into(),
                    "/etc/thorium/policies/managed".into(),
                ],
                false,
            )
            .unwrap();
        assert!(!report.complete);
        let skipped: Vec<_> = report
            .entries
            .iter()
            .filter(|e| e.action == EntryAction::Skipped)
            .map(|e| (e.path.as_str(), e.reason.clone().unwrap()))
            .collect();
        assert_eq!(skipped.len(), 2, "{report:?}");
        assert!(skipped[0].1.contains("symlink"), "{skipped:?}");
        assert!(skipped[1].1.contains("writable"), "{skipped:?}");
        assert_eq!(fs::read_dir(&elsewhere).unwrap().count(), 0);
        assert!(!dir
            .path()
            .join("etc/thorium/policies/managed/rpchat-alice.json")
            .exists());
    }

    #[test]
    fn managed_machines_keep_the_installed_extension() {
        let (dir, w, _) = writer(true);
        w.install(&alice(), ID, URL, 47821, &[], false).unwrap();
        // The same extension on another port is fine…
        w.install(
            &alice(),
            ID,
            "http://127.0.0.1:5000/extension/update.xml",
            5000,
            &[],
            true,
        )
        .unwrap();
        // …another extension is not, and nothing is touched.
        let err = w
            .install(&alice(), OTHER, URL, 47821, &[], true)
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Policy);
        let text = fs::read_to_string(
            dir.path()
                .join("etc/chromium/policies/managed/rpchat-alice.json"),
        )
        .unwrap();
        assert!(text.contains(ID));
        // Removal is refused outright.
        assert_eq!(
            w.remove(&alice(), &[], true).unwrap_err().code,
            ErrorCode::Policy
        );
        // A first install on a managed machine is allowed.
        let bob = PolicyUser {
            uid: 1001,
            name: Some("bob".into()),
            gid: None,
        };
        assert!(
            w.install(&bob, OTHER, URL, 47821, &[], true)
                .unwrap()
                .complete
        );
    }

    #[test]
    fn remove_deletes_this_user_s_file_and_the_legacy_one_only() {
        let (dir, w, _) = writer(true);
        w.install(
            &alice(),
            ID,
            URL,
            47821,
            &["/etc/helium/policies/managed".into()],
            false,
        )
        .unwrap();
        let bob = PolicyUser {
            uid: 1001,
            name: Some("bob".into()),
            gid: None,
        };
        w.install(&bob, OTHER, URL, 47821, &[], false).unwrap();
        fs::write(
            dir.path()
                .join("etc/opt/chrome/policies/managed/rpchat.json"),
            "{}",
        )
        .unwrap();
        let report = w
            .remove(&alice(), &["/etc/helium/policies/managed".into()], false)
            .unwrap();
        assert!(report.complete);
        let removed: Vec<_> = report
            .entries
            .iter()
            .filter(|e| e.action == EntryAction::Removed)
            .map(|e| e.path.as_str())
            .collect();
        assert_eq!(
            removed,
            vec![
                "/etc/chromium/policies/managed/rpchat-alice.json",
                "/etc/opt/chrome/policies/managed/rpchat-alice.json",
                "/etc/opt/chrome/policies/managed/rpchat.json",
                "/etc/helium/policies/managed/rpchat-alice.json",
            ]
        );
        assert!(dir
            .path()
            .join("etc/chromium/policies/managed/rpchat-bob.json")
            .is_file());
        assert!(report.entries.iter().any(|e| e.path
            == "/etc/brave/policies/managed/rpchat-alice.json"
            && e.action == EntryAction::Absent));
    }

    #[test]
    fn bad_arguments_are_invalid() {
        let (_dir, w, _) = writer(true);
        for (id, url, port) in [
            ("nope", URL, 47821),
            ("abcdefghijklmnopabcdefghijklmnoq", URL, 47821),
            (ID, "http://evil.test/extension/update.xml", 47821),
            (ID, "http://127.0.0.1:0/extension/update.xml", 47821),
            (ID, "http://127.0.0.1:99999/extension/update.xml", 47821),
            (ID, URL, 0),
            (ID, URL, 70000),
        ] {
            assert_eq!(
                w.install(&alice(), id, url, port, &[], false)
                    .unwrap_err()
                    .code,
                ErrorCode::Invalid,
                "{id} {url} {port}"
            );
        }
        let many: Vec<String> = (0..=MAX_EXTRA_DIRS)
            .map(|i| format!("/etc/b{i}/policies/managed"))
            .collect();
        assert_eq!(
            w.remove(&alice(), &many, false).unwrap_err().code,
            ErrorCode::Invalid
        );
    }
}
