//! Wire types for the JSON-lines protocol between `rpchat` and `rp-media-gpui`.
//!
//! Requests arrive on stdin (one UTF-8 JSON object per line); events go out on stdout
//! in the same format. Every request may carry an optional `seq` number echoed on its reply.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Protocol version spoken by this helper (`hello.version`).
pub const PROTOCOL_VERSION: u32 = 1;

/// Default width of an overlay box in logical px (`DEFAULT_OVERLAY_WIDTH`).
pub const DEFAULT_WIDTH: f64 = 480.0;
/// Fallback height when neither `height`, `maxHeight`, nor decoded natural size is known.
pub const DEFAULT_HEIGHT: f64 = 320.0;
/// Default gap kept from monitor edges for anchor presets.
pub const DEFAULT_MARGIN_PX: f64 = 24.0;
/// Default wlr-layer-shell namespace.
pub const DEFAULT_NAMESPACE: &str = "rp-overlay";

// ---------------------------------------------------------------------------
// Shared enums
// ---------------------------------------------------------------------------

/// Active display backend negotiated at startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackendMode {
    Wayland,
    X11,
}

impl BackendMode {
    pub fn as_str(self) -> &'static str {
        match self {
            BackendMode::Wayland => "wayland",
            BackendMode::X11 => "x11",
        }
    }

    pub fn supported_layers(self) -> Vec<Layer> {
        match self {
            BackendMode::Wayland => Layer::ALL.to_vec(),
            BackendMode::X11 => vec![Layer::Bottom, Layer::Top, Layer::Overlay],
        }
    }
}

/// Compositor / stacking layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Layer {
    Background,
    Bottom,
    #[default]
    Top,
    Overlay,
}

impl Layer {
    pub const ALL: [Layer; 4] = [Layer::Background, Layer::Bottom, Layer::Top, Layer::Overlay];
}

/// Placement preset (`MediaPosition` in `@rp/shared`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Anchor {
    /// Spot chosen from `randomX`/`randomY` fractions of free monitor space.
    Random,
    #[default]
    Center,
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

/// Kind of media overlay surface requested in `show`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaOverlayKind {
    #[default]
    Image,
    Video,
    Fullscreen,
}

/// Underlying media type for `kind == "fullscreen"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FullscreenMediaKind {
    Image,
    Video,
}

/// Infer whether a fullscreen overlay should decode as video or image when `fullscreenMedia`
/// was not explicitly specified.
pub fn infer_fullscreen_media(
    explicit: Option<FullscreenMediaKind>,
    file_or_url: &str,
) -> FullscreenMediaKind {
    if let Some(kind) = explicit {
        return kind;
    }
    let clean = file_or_url
        .split('#')
        .next()
        .unwrap_or(file_or_url)
        .split('?')
        .next()
        .unwrap_or(file_or_url);
    let ext = Path::new(clean)
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    match ext.as_deref() {
        Some("webm" | "mp4" | "m4v" | "mkv" | "mov" | "ogv" | "avi") => FullscreenMediaKind::Video,
        _ => FullscreenMediaKind::Image,
    }
}

/// Which monitor an overlay should live on (`{ index?, name?, x?, y?, width?, height? }`, bare index, or bare name).
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum MonitorSelector {
    Spec {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        index: Option<i64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        x: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        y: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        width: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        height: Option<f64>,
    },
    Index(i64),
    Name(String),
}

// ---------------------------------------------------------------------------
// Requests (app -> helper)
// ---------------------------------------------------------------------------

/// One JSON-line request read from stdin.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Request {
    /// Optional correlation number echoed on the reply.
    #[serde(default)]
    pub seq: Option<u64>,
    #[serde(flatten)]
    pub op: Op,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum Op {
    Hello {
        #[serde(default = "default_hello_version")]
        version: u32,
    },
    Monitors,
    Show(Box<ShowParams>),
    Update {
        id: String,
        #[serde(default)]
        patch: Box<UpdatePatch>,
    },
    Snapshot {
        id: String,
    },
    Close {
        id: String,
    },
    CloseAll,
    Quit,
}

fn default_hello_version() -> u32 {
    PROTOCOL_VERSION
}

fn default_width() -> f64 {
    DEFAULT_WIDTH
}

fn default_margin() -> f64 {
    DEFAULT_MARGIN_PX
}

fn default_opacity() -> f64 {
    1.0
}

fn default_volume() -> Option<f64> {
    Some(1.0)
}

/// Parameters of a `show` request.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShowParams {
    pub id: String,
    #[serde(default)]
    pub kind: MediaOverlayKind,
    /// Local filesystem path to the image or video asset.
    #[serde(default)]
    pub file: String,
    /// Optional URL accepted for backwards-compatible `--self-test` fixtures when `file` is empty.
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub layer: Layer,
    #[serde(default)]
    pub anchor: Anchor,
    #[serde(default = "default_margin")]
    pub margin_px: f64,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub random_x: Option<f64>,
    #[serde(default)]
    pub random_y: Option<f64>,
    #[serde(default)]
    pub monitor: Option<MonitorSelector>,
    #[serde(default = "default_width")]
    pub width: f64,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub max_height: Option<f64>,
    #[serde(default = "default_opacity")]
    pub opacity: f64,
    #[serde(default)]
    pub click_through: bool,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub caption: Option<String>,
    #[serde(default)]
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub close_on_click: Option<bool>,
    #[serde(default = "default_volume")]
    pub volume: Option<f64>,
    #[serde(default)]
    pub muted: bool,
    #[serde(default, alias = "loop")]
    pub loop_playback: bool,
    #[serde(default)]
    pub close_on_end: Option<bool>,
    #[serde(default, alias = "media")]
    pub fullscreen_media: Option<FullscreenMediaKind>,
}

impl ShowParams {
    /// Clamped playback volume in `0.0..=1.0`, defaulting to `1.0`.
    pub fn effective_volume(&self) -> f64 {
        match self.volume {
            Some(v) if v.is_finite() => v.clamp(0.0, 1.0),
            _ => 1.0,
        }
    }

    /// Source label used in `--self-test` plan output (`file` if non-empty, else `url`).
    pub fn source_label(&self) -> &str {
        if !self.file.trim().is_empty() {
            &self.file
        } else {
            self.url.as_deref().unwrap_or("")
        }
    }

    /// Resolve whether this request decodes as video (`true`) or static/animated image (`false`).
    pub fn is_video(&self) -> bool {
        match self.kind {
            MediaOverlayKind::Image => false,
            MediaOverlayKind::Video => true,
            MediaOverlayKind::Fullscreen => {
                infer_fullscreen_media(self.fullscreen_media, self.source_label())
                    == FullscreenMediaKind::Video
            }
        }
    }
}

/// Fields of an `update` request. Absent (or `null`) fields keep their current value.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePatch {
    #[serde(default)]
    pub layer: Option<Layer>,
    #[serde(default)]
    pub anchor: Option<Anchor>,
    #[serde(default)]
    pub margin_px: Option<f64>,
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub random_x: Option<f64>,
    #[serde(default)]
    pub random_y: Option<f64>,
    #[serde(default)]
    pub monitor: Option<MonitorSelector>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
    #[serde(default)]
    pub max_height: Option<f64>,
    #[serde(default)]
    pub opacity: Option<f64>,
    #[serde(default)]
    pub click_through: Option<bool>,
}

/// Parse one stdin line. Blank lines return `Ok(None)`.
pub fn parse_line(line: &str) -> Result<Option<Request>, String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let req =
        serde_json::from_str::<Request>(trimmed).map_err(|e| format!("invalid request: {e}"))?;

    match &req.op {
        Op::Show(show) => {
            if show.id.trim().is_empty() {
                return Err("invalid request: 'show.id' must not be empty".into());
            }
            let has_file = !show.file.trim().is_empty();
            let has_url = show.url.as_deref().is_some_and(|u| !u.trim().is_empty());
            if !has_file && !has_url {
                return Err(
                    "invalid request: 'show' requires a non-empty 'file' (or 'url')".into(),
                );
            }
        }
        Op::Update { id, .. } | Op::Snapshot { id } | Op::Close { id } => {
            if id.trim().is_empty() {
                return Err("invalid request: 'id' must not be empty".into());
            }
        }
        Op::Hello { .. } | Op::Monitors | Op::CloseAll | Op::Quit => {}
    }

    Ok(Some(req))
}

// ---------------------------------------------------------------------------
// Events (helper -> app)
// ---------------------------------------------------------------------------

/// Monitor description (`MonitorInfo` in `@rp/shared`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub id: String,
    pub name: String,
    pub index: usize,
    pub primary: bool,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale: f64,
    pub has_cursor: bool,
}

impl MonitorInfo {
    /// Whether the logical point lies inside this monitor's bounds.
    pub fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x as f64
            && y >= self.y as f64
            && x < (self.x + self.width) as f64
            && y < (self.y + self.height) as f64
    }
}

/// Capabilities announced in `ready`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    pub layers: Vec<Layer>,
    pub opacity: bool,
    pub click_through: bool,
    pub monitor_selection: bool,
    pub exact_position: bool,
    pub video: bool,
}

impl Features {
    pub fn for_backend(backend: BackendMode) -> Self {
        Features {
            layers: backend.supported_layers(),
            opacity: true,
            click_through: true,
            monitor_selection: true,
            exact_position: true,
            video: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "ev", rename_all = "camelCase")]
pub enum Event {
    Ready {
        version: u32,
        backend: BackendMode,
        features: Features,
    },
    Monitors {
        monitors: Vec<MonitorInfo>,
    },
    Shown {
        id: String,
        width: i32,
        height: i32,
    },
    Updated {
        id: String,
    },
    Snapshot {
        id: String,
        width: u32,
        height: u32,
        #[serde(rename = "frameCount")]
        frame_count: u64,
        opaque: u64,
        distinct: usize,
        mean: [f64; 3],
        #[serde(rename = "tealMatch")]
        teal_match: f64,
    },
    Closed {
        id: String,
    },
    Ok,
    Bye,
    Message {
        id: String,
        payload: Value,
    },
    Error {
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        message: String,
    },
    Log {
        level: String,
        message: String,
    },
}

impl Event {
    pub fn ready(backend: BackendMode) -> Event {
        Event::Ready {
            version: PROTOCOL_VERSION,
            backend,
            features: Features::for_backend(backend),
        }
    }

    pub fn error(id: Option<&str>, message: impl Into<String>) -> Event {
        Event::Error {
            id: id.map(str::to_owned),
            message: message.into(),
        }
    }
}

/// An event plus the echoed `seq` of the request that caused it (if any).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Outgoing {
    #[serde(flatten)]
    pub event: Event,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
}

impl Outgoing {
    pub fn new(event: Event, seq: Option<u64>) -> Outgoing {
        Outgoing { event, seq }
    }

    /// Serialise as a single JSON line without a trailing newline.
    pub fn to_line(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|e| {
            format!("{{\"ev\":\"error\",\"message\":\"failed to serialise event: {e}\"}}")
        })
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(line: &str) -> Request {
        parse_line(line)
            .unwrap_or_else(|e| panic!("{line}: {e}"))
            .expect("non-empty request")
    }

    #[test]
    fn parses_hello_and_defaults() {
        let r = parse(r#"{"op":"hello","version":1,"seq":7}"#);
        assert_eq!(r.seq, Some(7));
        assert_eq!(r.op, Op::Hello { version: 1 });

        let r = parse(r#"{"op":"hello"}"#);
        assert_eq!(r.seq, None);
        assert_eq!(
            r.op,
            Op::Hello {
                version: PROTOCOL_VERSION
            }
        );
    }

    #[test]
    fn parses_monitors_snapshot_close_close_all_and_quit() {
        assert_eq!(parse(r#"{"op":"monitors"}"#).op, Op::Monitors);
        assert_eq!(
            parse(r#"{"op":"snapshot","id":"v1","seq":11}"#),
            Request {
                seq: Some(11),
                op: Op::Snapshot { id: "v1".into() }
            }
        );
        assert_eq!(
            parse(r#"{"op":"close","id":"m1"}"#).op,
            Op::Close { id: "m1".into() }
        );
        assert_eq!(parse(r#"{"op":"closeAll","seq":2}"#).op, Op::CloseAll);
        assert_eq!(parse(r#"{"op":"quit"}"#).op, Op::Quit);
    }

    #[test]
    fn parses_full_show_with_media_fields() {
        let r = parse(
            r#"{"op":"show","seq":3,"id":"v1","kind":"video","file":"/tmp/testcard.webm",
                "layer":"overlay","anchor":"top-right","marginPx":12,"x":0.5,"y":100,
                "monitor":{"name":"DP-1"},"width":640,"height":360,"maxHeight":400,
                "opacity":0.8,"clickThrough":true,"namespace":"rp-test",
                "caption":"Hello","durationMs":2500,"closeOnClick":false,
                "volume":0.6,"muted":true,"loop":true,"closeOnEnd":false}"#,
        );
        let Op::Show(s) = r.op else {
            panic!("expected show");
        };
        assert_eq!(r.seq, Some(3));
        assert_eq!(s.id, "v1");
        assert_eq!(s.kind, MediaOverlayKind::Video);
        assert_eq!(s.file, "/tmp/testcard.webm");
        assert_eq!(s.layer, Layer::Overlay);
        assert_eq!(s.anchor, Anchor::TopRight);
        assert_eq!(s.margin_px, 12.0);
        assert_eq!(s.x, Some(0.5));
        assert_eq!(s.y, Some(100.0));
        assert_eq!(s.width, 640.0);
        assert_eq!(s.height, Some(360.0));
        assert_eq!(s.max_height, Some(400.0));
        assert_eq!(s.opacity, 0.8);
        assert!(s.click_through);
        assert_eq!(s.namespace.as_deref(), Some("rp-test"));
        assert_eq!(s.caption.as_deref(), Some("Hello"));
        assert_eq!(s.duration_ms, Some(2500));
        assert_eq!(s.close_on_click, Some(false));
        assert_eq!(s.effective_volume(), 0.6);
        assert!(s.muted);
        assert!(s.loop_playback);
        assert_eq!(s.close_on_end, Some(false));
        assert!(s.is_video());
    }

    #[test]
    fn show_defaults_and_fullscreen_inference() {
        let r = parse(r#"{"op":"show","id":"a","file":"/tmp/teal.png"}"#);
        let Op::Show(s) = r.op else { panic!() };
        assert_eq!(s.kind, MediaOverlayKind::Image);
        assert_eq!(s.layer, Layer::Top);
        assert_eq!(s.anchor, Anchor::Center);
        assert_eq!(s.margin_px, DEFAULT_MARGIN_PX);
        assert_eq!(s.width, DEFAULT_WIDTH);
        assert_eq!(s.height, None);
        assert_eq!(s.opacity, 1.0);
        assert!(!s.click_through);
        assert_eq!(s.effective_volume(), 1.0);
        assert!(!s.muted);
        assert!(!s.loop_playback);
        assert!(!s.is_video());

        // loopPlayback camelCase is also accepted alongside alias "loop"
        let r = parse(
            r#"{"op":"show","id":"fs","kind":"fullscreen","file":"/tmp/bg.webm","loopPlayback":true}"#,
        );
        let Op::Show(s) = r.op else { panic!() };
        assert!(s.loop_playback);
        assert!(s.is_video());

        let r = parse(r#"{"op":"show","id":"fs2","kind":"fullscreen","file":"/tmp/bg.png"}"#);
        let Op::Show(s) = r.op else { panic!() };
        assert!(!s.is_video());

        // Explicit fullscreenMedia overrides file extension
        let r = parse(
            r#"{"op":"show","id":"fs3","kind":"fullscreen","file":"/tmp/stream.bin","fullscreenMedia":"video"}"#,
        );
        let Op::Show(s) = r.op else { panic!() };
        assert!(s.is_video());

        // URL fallback works for backwards-compat self-test fixtures
        let r = parse(r#"{"op":"show","id":"compat","url":"http://127.0.0.1:9999/a.png"}"#);
        let Op::Show(s) = r.op else { panic!() };
        assert_eq!(s.source_label(), "http://127.0.0.1:9999/a.png");
    }

    #[test]
    fn monitor_selector_forms_and_update_patch() {
        let Op::Show(s) = parse(r#"{"op":"show","id":"a","file":"f","monitor":1}"#).op else {
            panic!()
        };
        assert_eq!(s.monitor, Some(MonitorSelector::Index(1)));

        let Op::Show(s) = parse(r#"{"op":"show","id":"a","file":"f","monitor":"HDMI-A-1"}"#).op
        else {
            panic!()
        };
        assert_eq!(s.monitor, Some(MonitorSelector::Name("HDMI-A-1".into())));

        let r = parse(
            r#"{"op":"update","id":"m1","patch":{"opacity":0.4,"layer":"bottom","x":12,"clickThrough":true}}"#,
        );
        let Op::Update { id, patch } = r.op else {
            panic!()
        };
        assert_eq!(id, "m1");
        assert_eq!(patch.opacity, Some(0.4));
        assert_eq!(patch.layer, Some(Layer::Bottom));
        assert_eq!(patch.x, Some(12.0));
        assert_eq!(patch.click_through, Some(true));
        assert_eq!(patch.width, None);

        // Missing or null patch fields stay None
        let Op::Update { patch, .. } =
            parse(r#"{"op":"update","id":"m1","patch":{"height":null}}"#).op
        else {
            panic!()
        };
        assert_eq!(*patch, UpdatePatch::default());
    }

    #[test]
    fn blank_lines_unknown_fields_and_bad_requests() {
        assert_eq!(parse_line("   \n"), Ok(None));
        assert_eq!(parse_line(""), Ok(None));

        let r = parse(r#"{"op":"show","id":"a","file":"x.png","futureField":123}"#);
        assert!(matches!(r.op, Op::Show(_)));

        let bad = [
            "not json",
            "[]",
            "42",
            r#"{"seq":1}"#,
            r#"{"op":"dance"}"#,
            r#"{"op":"show","file":"x.png"}"#,
            r#"{"op":"show","id":"  ","file":"x.png"}"#,
            r#"{"op":"show","id":"a"}"#,
            r#"{"op":"show","id":"a","file":"   "}"#,
            r#"{"op":"show","id":"a","file":"x.png","layer":"middle"}"#,
            r#"{"op":"show","id":"a","file":"x.png","anchor":"left"}"#,
            r#"{"op":"show","id":"a","file":"x.png","width":"wide"}"#,
            r#"{"op":"update","patch":{}}"#,
            r#"{"op":"update","id":"","patch":{}}"#,
            r#"{"op":"update","id":"a","patch":{"opacity":"half"}}"#,
            r#"{"op":"snapshot"}"#,
            r#"{"op":"snapshot","id":" "}"#,
            r#"{"op":"close"}"#,
            r#"{"op":"hello","version":"one"}"#,
            r#"{"op":"hello","seq":-1}"#,
        ];
        for line in bad {
            assert!(parse_line(line).is_err(), "should reject: {line}");
        }
    }

    #[test]
    fn serialises_all_events() {
        let wl = Outgoing::new(Event::ready(BackendMode::Wayland), Some(1)).to_line();
        let v: Value = serde_json::from_str(&wl).unwrap();
        assert_eq!(v["ev"], "ready");
        assert_eq!(v["seq"], 1);
        assert_eq!(v["version"], PROTOCOL_VERSION);
        assert_eq!(v["backend"], "wayland");
        assert_eq!(
            v["features"]["layers"],
            serde_json::json!(["background", "bottom", "top", "overlay"])
        );
        assert_eq!(v["features"]["opacity"], true);
        assert_eq!(v["features"]["clickThrough"], true);
        assert_eq!(v["features"]["monitorSelection"], true);
        assert_eq!(v["features"]["exactPosition"], true);
        assert_eq!(v["features"]["video"], true);

        let x11 = Outgoing::new(Event::ready(BackendMode::X11), Some(2)).to_line();
        let vx: Value = serde_json::from_str(&x11).unwrap();
        assert_eq!(vx["backend"], "x11");
        assert_eq!(
            vx["features"]["layers"],
            serde_json::json!(["bottom", "top", "overlay"])
        );

        let shown = Outgoing::new(
            Event::Shown {
                id: "m1".into(),
                width: 320,
                height: 229,
            },
            Some(5),
        )
        .to_line();
        let vs: Value = serde_json::from_str(&shown).unwrap();
        assert_eq!(vs["ev"], "shown");
        assert_eq!(vs["id"], "m1");
        assert_eq!(vs["width"], 320);
        assert_eq!(vs["height"], 229);
        assert_eq!(vs["seq"], 5);

        let snap = Outgoing::new(
            Event::Snapshot {
                id: "m1".into(),
                width: 280,
                height: 200,
                frame_count: 1,
                opaque: 56000,
                distinct: 4,
                mean: [42.0, 157.0, 143.0],
                teal_match: 0.95,
            },
            Some(6),
        )
        .to_line();
        let vsnap: Value = serde_json::from_str(&snap).unwrap();
        assert_eq!(vsnap["ev"], "snapshot");
        assert_eq!(vsnap["frameCount"], 1);
        assert_eq!(vsnap["tealMatch"], 0.95);
        assert_eq!(vsnap["opaque"], 56000);
        assert_eq!(vsnap["distinct"], 4);

        assert_eq!(
            Outgoing::new(Event::Ok, Some(9)).to_line(),
            r#"{"ev":"ok","seq":9}"#
        );
        assert_eq!(
            Outgoing::new(Event::Bye, Some(10)).to_line(),
            r#"{"ev":"bye","seq":10}"#
        );
    }
}
