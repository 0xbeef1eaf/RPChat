//! `rp-media-gpui` — GPU-accelerated image and video overlay helper for `rpchat`
//! built with GPUI (`gpui-ce`) + GStreamer (`gstreamer`), supporting both Wayland
//! `wlr-layer-shell` (`WindowKind::LayerShell`) and X11 (`WindowKind::PopUp` + XShape).

use std::io::Write;
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

// Logging macros defined before modules so every submodule can emit structured logs.
#[macro_use]
mod logging {
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU8, Ordering};

    use crate::EventSink;
    use crate::protocol::Event;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
    pub enum Level {
        Error = 0,
        Warn = 1,
        Info = 2,
        Debug = 3,
    }

    impl Level {
        pub fn parse(s: &str) -> Option<Level> {
            match s.to_ascii_lowercase().as_str() {
                "error" => Some(Level::Error),
                "warn" | "warning" => Some(Level::Warn),
                "info" => Some(Level::Info),
                "debug" | "trace" => Some(Level::Debug),
                _ => None,
            }
        }

        pub fn as_str(self) -> &'static str {
            match self {
                Level::Error => "error",
                Level::Warn => "warn",
                Level::Info => "info",
                Level::Debug => "debug",
            }
        }
    }

    static LEVEL: AtomicU8 = AtomicU8::new(Level::Info as u8);
    static SINK: OnceLock<EventSink> = OnceLock::new();

    pub fn set_level(level: Level) {
        LEVEL.store(level as u8, Ordering::Relaxed);
    }

    pub fn enabled(level: Level) -> bool {
        (level as u8) <= LEVEL.load(Ordering::Relaxed)
    }

    pub fn set_event_sink(sink: EventSink) {
        let _ = SINK.set(sink);
    }

    pub fn log(level: Level, message: String) {
        if !enabled(level) {
            return;
        }
        eprintln!("rp-media-gpui [{}] {}", level.as_str(), message);
        if level <= Level::Warn
            && let Some(sink) = SINK.get()
        {
            sink.emit(
                Event::Log {
                    level: level.as_str().to_owned(),
                    message,
                },
                None,
            );
        }
    }

    macro_rules! log_error { ($($arg:tt)*) => { $crate::logging::log($crate::logging::Level::Error, format!($($arg)*)) }; }
    macro_rules! log_warn { ($($arg:tt)*) => { $crate::logging::log($crate::logging::Level::Warn, format!($($arg)*)) }; }
    macro_rules! log_info { ($($arg:tt)*) => { $crate::logging::log($crate::logging::Level::Info, format!($($arg)*)) }; }
    macro_rules! log_debug { ($($arg:tt)*) => { $crate::logging::log($crate::logging::Level::Debug, format!($($arg)*)) }; }
}

mod decode;
mod plan;
mod protocol;
mod views;
mod windowing;

use logging::Level;
use protocol::{BackendMode, Event, Outgoing, PROTOCOL_VERSION};

// ---------------------------------------------------------------------------
// Thread-safe JSON-lines stdout sink
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct EventSink {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    broken: Arc<AtomicBool>,
}

impl EventSink {
    pub fn new(writer: Box<dyn Write + Send>) -> Self {
        Self {
            writer: Arc::new(Mutex::new(writer)),
            broken: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn stdout() -> Self {
        Self::new(Box::new(std::io::stdout()))
    }

    pub fn emit(&self, event: Event, seq: Option<u64>) {
        let line = Outgoing::new(event, seq).to_line();
        let res = {
            let mut guard = match self.writer.lock() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard
                .write_all(line.as_bytes())
                .and_then(|_| guard.write_all(b"\n"))
                .and_then(|_| guard.flush())
        };
        if let Err(err) = res
            && !self.broken.swap(true, Ordering::SeqCst)
        {
            eprintln!("rp-media-gpui: stdout closed ({err}); shutting down");
        }
    }

    pub fn is_broken(&self) -> bool {
        self.broken.load(Ordering::SeqCst)
    }
}

// ---------------------------------------------------------------------------
// CLI parsing & environment resolution
// ---------------------------------------------------------------------------

const USAGE: &str = "\
rp-media-gpui — GPU-accelerated image and video overlay helper for rpchat

USAGE:
    rp-media-gpui [--backend <auto|wayland|x11>] [--log-level <error|warn|info|debug>]
    rp-media-gpui --self-test [--backend <auto|wayland|x11>] < conversation.jsonl
";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BackendArg {
    Auto,
    Wayland,
    X11,
}

impl BackendArg {
    fn parse(s: &str) -> Option<Self> {
        match s.to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "wayland" => Some(Self::Wayland),
            "x11" => Some(Self::X11),
            _ => None,
        }
    }
}

struct Args {
    self_test: bool,
    backend: BackendArg,
    log_level: Level,
    help: bool,
    version: bool,
}

fn parse_args(argv: &[String]) -> Result<Args, String> {
    let mut args = Args {
        self_test: false,
        backend: BackendArg::Auto,
        log_level: Level::Info,
        help: false,
        version: false,
    };
    let mut iter = argv.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--self-test" => args.self_test = true,
            "--help" | "-h" => args.help = true,
            "--version" | "-V" => args.version = true,
            "--log-level" => {
                let value = iter.next().ok_or("--log-level requires a value")?;
                args.log_level =
                    Level::parse(value).ok_or_else(|| format!("unknown log level '{value}'"))?;
            }
            "--backend" => {
                let value = iter.next().ok_or("--backend requires a value")?;
                args.backend = BackendArg::parse(value).ok_or_else(|| {
                    format!("unknown backend '{value}' (expected auto|wayland|x11)")
                })?;
            }
            other => {
                if let Some(value) = other.strip_prefix("--log-level=") {
                    args.log_level = Level::parse(value)
                        .ok_or_else(|| format!("unknown log level '{value}'"))?;
                } else if let Some(value) = other.strip_prefix("--backend=") {
                    args.backend = BackendArg::parse(value).ok_or_else(|| {
                        format!("unknown backend '{value}' (expected auto|wayland|x11)")
                    })?;
                } else {
                    return Err(format!("unknown argument '{other}'"));
                }
            }
        }
    }
    Ok(args)
}

/// Apply `RP_OVERLAY_*` environment overrides and select the active backend BEFORE any threads
/// are spawned or `gpui_platform::application()` is constructed.
fn setup_display_environment(requested: BackendArg) -> Result<BackendMode, &'static str> {
    if let Some(val) = std::env::var_os("RP_OVERLAY_WAYLAND_DISPLAY").filter(|v| !v.is_empty()) {
        // SAFETY: called on the main thread at process startup before spawning any threads.
        unsafe {
            std::env::set_var("WAYLAND_DISPLAY", val);
        }
    }
    if let Some(val) = std::env::var_os("RP_OVERLAY_XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
        // SAFETY: called on the main thread at process startup before spawning any threads.
        unsafe {
            std::env::set_var("XDG_RUNTIME_DIR", val);
        }
    }

    let has_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty());
    let has_x11 = std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty());

    let mode = match requested {
        BackendArg::Wayland => {
            if !has_wayland {
                return Err("no WAYLAND_DISPLAY or DISPLAY set");
            }
            BackendMode::Wayland
        }
        BackendArg::X11 => {
            if !has_x11 {
                return Err("no WAYLAND_DISPLAY or DISPLAY set");
            }
            BackendMode::X11
        }
        BackendArg::Auto => {
            if has_wayland {
                BackendMode::Wayland
            } else if has_x11 {
                BackendMode::X11
            } else {
                return Err("no WAYLAND_DISPLAY or DISPLAY set");
            }
        }
    };

    // SAFETY: still single-threaded prior to GPUI / GStreamer startup.
    unsafe {
        std::env::remove_var("ZED_HEADLESS");
        match mode {
            BackendMode::Wayland => std::env::remove_var("DISPLAY"),
            BackendMode::X11 => std::env::remove_var("WAYLAND_DISPLAY"),
        }
    }

    Ok(mode)
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let args = match parse_args(&argv) {
        Ok(a) => a,
        Err(e) => {
            eprintln!("rp-media-gpui: {e}\n\n{USAGE}");
            return ExitCode::from(64);
        }
    };
    if args.help {
        print!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    if args.version {
        println!(
            "rp-media-gpui {} (protocol {})",
            env!("CARGO_PKG_VERSION"),
            PROTOCOL_VERSION
        );
        return ExitCode::SUCCESS;
    }

    logging::set_level(args.log_level);

    if args.self_test {
        let mode = match args.backend {
            BackendArg::X11 => BackendMode::X11,
            BackendArg::Auto | BackendArg::Wayland => BackendMode::Wayland,
        };
        return self_test::run(mode);
    }

    let sink = EventSink::stdout();
    let backend = match setup_display_environment(args.backend) {
        Ok(m) => m,
        Err(msg) => {
            log_error!("{msg}");
            sink.emit(Event::error(None, msg), None);
            return ExitCode::from(2);
        }
    };
    logging::set_event_sink(sink.clone());

    if let Err(err) = gstreamer::init() {
        let msg = format!("GStreamer initialisation failed: {err}");
        log_error!("{msg}");
        sink.emit(Event::error(None, msg), None);
        return ExitCode::from(2);
    }

    runtime::run(backend, sink)
}

// ---------------------------------------------------------------------------
// `--self-test`: protocol + placement planning without GPUI or display
// ---------------------------------------------------------------------------

mod self_test {
    use std::collections::BTreeMap;
    use std::io::BufRead;
    use std::path::Path;
    use std::process::ExitCode;

    use serde::Serialize;

    use crate::EventSink;
    use crate::decode::{PixelStats, VideoPlayer, decode_image, pixel_stats};
    use crate::plan::{CombinedPlan, OverlaySettings, fixture_monitors, plan_combined};
    use crate::protocol::{BackendMode, Event, Op, PROTOCOL_VERSION, parse_line};

    #[derive(Serialize)]
    struct PlanEvent<'a> {
        ev: &'static str,
        id: &'a str,
        file: &'a str,
        plan: &'a CombinedPlan,
    }

    struct SelfTestEntry {
        label: String,
        settings: OverlaySettings,
        stats: Option<PixelStats>,
    }

    pub fn run(backend: BackendMode) -> ExitCode {
        let sink = EventSink::stdout();
        let monitors = fixture_monitors();
        let mut overlays: BTreeMap<String, SelfTestEntry> = BTreeMap::new();
        let mut failures = 0usize;
        let mut count = 0usize;

        let stdin = std::io::stdin();
        for (line_idx, line) in stdin.lock().lines().enumerate() {
            let line = match line {
                Ok(l) => l,
                Err(e) => {
                    log_error!("failed to read stdin: {e}");
                    return ExitCode::from(1);
                }
            };
            let req = match parse_line(&line) {
                Ok(Some(r)) => r,
                Ok(None) => continue,
                Err(e) => {
                    failures += 1;
                    log_error!("line {}: {e}", line_idx + 1);
                    sink.emit(
                        Event::error(None, format!("line {}: {e}", line_idx + 1)),
                        None,
                    );
                    continue;
                }
            };
            count += 1;
            let seq = req.seq;
            match req.op {
                Op::Hello { version } => {
                    if version != PROTOCOL_VERSION {
                        sink.emit(
                            Event::error(None, format!("unsupported protocol version {version}")),
                            seq,
                        );
                    } else {
                        sink.emit(Event::ready(backend), seq);
                    }
                }
                Op::Monitors => {
                    sink.emit(
                        Event::Monitors {
                            monitors: monitors.clone(),
                        },
                        seq,
                    );
                }
                Op::Show(show) => {
                    let file_path = Path::new(show.file.trim());
                    let (natural, stats) = if !show.file.trim().is_empty() && file_path.exists() {
                        if show.is_video() {
                            match VideoPlayer::open(file_path, 0.0, true, false) {
                                Ok(mut player) => {
                                    let nat = (player.natural_width, player.natural_height);
                                    let st = pixel_stats(&player.initial_image, 1);
                                    player.stop();
                                    (Some(nat), Some(st))
                                }
                                Err(e) => {
                                    sink.emit(Event::error(Some(&show.id), e), seq);
                                    continue;
                                }
                            }
                        } else {
                            match decode_image(file_path) {
                                Ok(decoded) => {
                                    let nat = (decoded.natural_width, decoded.natural_height);
                                    let st = pixel_stats(&decoded.render_image, 1);
                                    (Some(nat), Some(st))
                                }
                                Err(e) => {
                                    sink.emit(Event::error(Some(&show.id), e), seq);
                                    continue;
                                }
                            }
                        }
                    } else {
                        (None, None)
                    };

                    let settings = OverlaySettings::from_show(&show, natural);
                    let combined = plan_combined(&settings, &monitors);
                    let win_w = combined.wayland.width;
                    let win_h = combined.wayland.height;
                    let label = show.source_label().to_owned();
                    print_plan(&show.id, &label, &combined);
                    overlays.insert(
                        show.id.clone(),
                        SelfTestEntry {
                            label,
                            settings,
                            stats,
                        },
                    );
                    sink.emit(
                        Event::Shown {
                            id: show.id.clone(),
                            width: win_w,
                            height: win_h,
                        },
                        seq,
                    );
                    sink.emit(
                        Event::Message {
                            id: show.id.clone(),
                            payload: serde_json::json!({
                                "type": "content-size",
                                "id": show.id,
                                "width": win_w,
                                "height": win_h,
                            }),
                        },
                        None,
                    );
                }
                Op::Update { id, patch } => match overlays.get_mut(&id) {
                    Some(entry) => {
                        entry.settings.apply(&patch);
                        let combined = plan_combined(&entry.settings, &monitors);
                        print_plan(&id, &entry.label, &combined);
                        sink.emit(Event::Updated { id }, seq);
                    }
                    None => sink.emit(
                        Event::error(Some(&id), format!("unknown overlay id '{id}'")),
                        seq,
                    ),
                },
                Op::Snapshot { id } => match overlays.get(&id) {
                    Some(entry) => {
                        if let Some(st) = &entry.stats {
                            sink.emit(
                                Event::Snapshot {
                                    id,
                                    width: st.width,
                                    height: st.height,
                                    frame_count: st.frame_count,
                                    opaque: st.opaque,
                                    distinct: st.distinct,
                                    mean: st.mean,
                                    teal_match: st.teal_match,
                                },
                                seq,
                            );
                        } else {
                            let combined = plan_combined(&entry.settings, &monitors);
                            sink.emit(
                                Event::Snapshot {
                                    id,
                                    width: combined.wayland.width.max(0) as u32,
                                    height: combined.wayland.height.max(0) as u32,
                                    frame_count: 0,
                                    opaque: 0,
                                    distinct: 0,
                                    mean: [0.0, 0.0, 0.0],
                                    teal_match: 0.0,
                                },
                                seq,
                            );
                        }
                    }
                    None => sink.emit(
                        Event::error(Some(&id), format!("unknown overlay id '{id}'")),
                        seq,
                    ),
                },
                Op::Close { id } => {
                    if overlays.remove(&id).is_some() {
                        sink.emit(Event::Closed { id }, seq);
                    } else {
                        sink.emit(
                            Event::error(Some(&id), format!("unknown overlay id '{id}'")),
                            seq,
                        );
                    }
                }
                Op::CloseAll => {
                    for id in std::mem::take(&mut overlays).into_keys() {
                        sink.emit(Event::Closed { id }, None);
                    }
                    sink.emit(Event::Ok, seq);
                }
                Op::Quit => {
                    overlays.clear();
                    sink.emit(Event::Bye, seq);
                    break;
                }
            }
        }

        log_info!(
            "self-test finished: {count} requests, {failures} parse failures, {} open overlays",
            overlays.len()
        );
        if failures > 0 || sink.is_broken() {
            ExitCode::from(1)
        } else {
            ExitCode::SUCCESS
        }
    }

    fn print_plan(id: &str, file: &str, plan: &CombinedPlan) {
        let ev = PlanEvent {
            ev: "plan",
            id,
            file,
            plan,
        };
        if let Ok(line) = serde_json::to_string(&ev) {
            println!("{line}");
        }
    }
}

// ---------------------------------------------------------------------------
// Live GPUI runtime
// ---------------------------------------------------------------------------

mod runtime {
    use std::cell::RefCell;
    use std::io::BufRead;
    use std::process::ExitCode;
    use std::rc::Rc;

    use gpui::{App, QuitMode};

    use crate::EventSink;
    use crate::protocol::{BackendMode, Event, Op, PROTOCOL_VERSION, parse_line};
    use crate::views::{OverlayManager, ViewEvent};
    use crate::windowing::query_monitors;

    enum Incoming {
        Line(String),
        Eof,
    }

    pub fn run(backend: BackendMode, sink: EventSink) -> ExitCode {
        let (in_tx, in_rx) = async_channel::unbounded::<Incoming>();
        std::thread::Builder::new()
            .name("stdin-reader".into())
            .spawn(move || {
                let stdin = std::io::stdin();
                for line in stdin.lock().lines() {
                    match line {
                        Ok(l) => {
                            if in_tx.send_blocking(Incoming::Line(l)).is_err() {
                                return;
                            }
                        }
                        Err(e) => {
                            eprintln!("rp-media-gpui [error] stdin read failed: {e}");
                            break;
                        }
                    }
                }
                let _ = in_tx.send_blocking(Incoming::Eof);
            })
            .expect("failed to spawn stdin-reader thread");

        let err_sink = sink.clone();
        let run_res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            gpui_platform::application()
                .with_quit_mode(QuitMode::Explicit)
                .run(move |cx: &mut App| {
                    log_info!("starting GPUI overlay loop (backend={})", backend.as_str());
                    let (view_tx, view_rx) = async_channel::unbounded::<ViewEvent>();
                    let manager = Rc::new(RefCell::new(OverlayManager::new(
                        backend,
                        sink.clone(),
                        view_tx,
                    )));

                    // Task 1: View self-events (clicks, timeouts, video EOS/errors).
                    let mgr_for_views = Rc::clone(&manager);
                    let view_rx_for_stdin = view_rx.clone();
                    cx.spawn(async move |cx| {
                        while let Ok(ev) = view_rx.recv().await {
                            cx.update(|cx| {
                                mgr_for_views.borrow_mut().handle_view_event(ev, cx);
                            });
                        }
                    })
                    .detach();

                    // Task 2: JSON-lines requests from stdin.
                    cx.spawn(async move |cx| {
                        while let Ok(msg) = in_rx.recv().await {
                            let should_quit = cx.update(|cx| match msg {
                                Incoming::Eof => {
                                    log_info!("stdin EOF; closing overlays and quitting");
                                    manager.borrow_mut().shutdown_all(cx);
                                    true
                                }
                                Incoming::Line(line) => {
                                    let q = dispatch_line(&line, backend, &manager, &sink, cx);
                                    q || sink.is_broken()
                                }
                            });

                            if should_quit {
                                view_rx_for_stdin.close();
                                cx.update(|cx| {
                                    manager.borrow_mut().shutdown_all(cx);
                                    cx.quit();
                                });
                                break;
                            }
                        }
                    })
                    .detach();
                });
        }));

        if let Err(payload) = run_res {
            let reason = if let Some(s) = payload.downcast_ref::<&str>() {
                (*s).to_owned()
            } else if let Some(s) = payload.downcast_ref::<String>() {
                s.clone()
            } else {
                "GPUI platform failed to start".to_owned()
            };
            log_error!("display startup failed: {reason}");
            err_sink.emit(Event::error(None, reason), None);
            return ExitCode::from(2);
        }

        ExitCode::SUCCESS
    }

    fn dispatch_line(
        line: &str,
        backend: BackendMode,
        manager: &Rc<RefCell<OverlayManager>>,
        sink: &EventSink,
        cx: &mut App,
    ) -> bool {
        let req = match parse_line(line) {
            Ok(Some(r)) => r,
            Ok(None) => return false,
            Err(e) => {
                log_warn!("{e}");
                sink.emit(Event::error(None, e), None);
                return false;
            }
        };
        let seq = req.seq;
        log_debug!("dispatching request (seq={seq:?})");
        match req.op {
            Op::Hello { version } => {
                if version != PROTOCOL_VERSION {
                    sink.emit(
                        Event::error(
                            None,
                            format!(
                                "unsupported protocol version {version} (helper speaks {PROTOCOL_VERSION})"
                            ),
                        ),
                        seq,
                    );
                    return false;
                }
                match manager.borrow_mut().probe(cx) {
                    Ok(()) => sink.emit(Event::ready(backend), seq),
                    Err(msg) => {
                        log_error!("hello probe failed: {msg}");
                        sink.emit(Event::error(None, msg), seq);
                    }
                }
            }
            Op::Monitors => {
                let (monitors, _) = query_monitors(cx);
                sink.emit(Event::Monitors { monitors }, seq);
            }
            Op::Show(show) => manager.borrow_mut().show(&show, seq, cx),
            Op::Update { id, patch } => manager.borrow_mut().update(&id, &patch, seq, cx),
            Op::Snapshot { id } => manager.borrow().snapshot(&id, seq, cx),
            Op::Close { id } => manager.borrow_mut().close(&id, seq, cx),
            Op::CloseAll => manager.borrow_mut().close_all(seq, cx),
            Op::Quit => {
                log_info!("quit requested");
                manager.borrow_mut().shutdown_all(cx);
                sink.emit(Event::Bye, seq);
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Result<Args, String> {
        parse_args(&list.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>())
    }

    #[test]
    fn cli_parses_all_supported_flags() {
        let a = args(&[]).unwrap();
        assert!(!a.self_test);
        assert_eq!(a.backend, BackendArg::Auto);
        assert_eq!(a.log_level, Level::Info);

        let a = args(&["--self-test", "--backend", "x11", "--log-level", "debug"]).unwrap();
        assert!(a.self_test);
        assert_eq!(a.backend, BackendArg::X11);
        assert_eq!(a.log_level, Level::Debug);

        let a = args(&["--backend=wayland", "--log-level=warn"]).unwrap();
        assert_eq!(a.backend, BackendArg::Wayland);
        assert_eq!(a.log_level, Level::Warn);

        assert!(args(&["--help"]).unwrap().help);
        assert!(args(&["-h"]).unwrap().help);
        assert!(args(&["--version"]).unwrap().version);
        assert!(args(&["-V"]).unwrap().version);
    }

    #[test]
    fn cli_rejects_invalid_flags() {
        assert!(args(&["--log-level"]).is_err());
        assert!(args(&["--log-level=loud"]).is_err());
        assert!(args(&["--backend"]).is_err());
        assert!(args(&["--backend=quartz"]).is_err());
        assert!(args(&["--unknown"]).is_err());
    }
}
