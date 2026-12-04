//! Pure sizing, tiling, click-policy, and placement math for Wayland (`wlr-layer-shell`)
//! and X11 (`PopUp`) overlay surfaces.
//!
//! Kept free of GPUI/GStreamer state so every formula is unit-tested against fixtures and
//! exercised directly by `--self-test`.

use serde::Serialize;

use crate::protocol::{
    Anchor, DEFAULT_HEIGHT, DEFAULT_NAMESPACE, DEFAULT_WIDTH, Layer, MediaOverlayKind, MonitorInfo,
    MonitorSelector, ShowParams, UpdatePatch,
};

/// Smallest overlay dimension ever requested (logical px).
pub const MIN_SIZE: i32 = 16;

/// Fixed two-monitor fixture used by `--self-test` and unit tests:
/// 1920x1080 `DP-1` primary at `(0, 0)` + 1920x1080 `HDMI-A-1` at `(1920, 0)`.
pub fn fixture_monitors() -> Vec<MonitorInfo> {
    vec![
        MonitorInfo {
            id: "0".into(),
            name: "DP-1".into(),
            index: 0,
            primary: true,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
            has_cursor: true,
        },
        MonitorInfo {
            id: "1".into(),
            name: "HDMI-A-1".into(),
            index: 1,
            primary: false,
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
            scale: 1.0,
            has_cursor: false,
        },
    ]
}

/// Fallback monitor returned when the platform reports an empty display list.
pub fn fallback_monitor() -> MonitorInfo {
    MonitorInfo {
        id: "0".into(),
        name: "monitor 0".into(),
        index: 0,
        primary: true,
        x: 0,
        y: 0,
        width: 1920,
        height: 1080,
        scale: 1.0,
        has_cursor: true,
    }
}

// ---------------------------------------------------------------------------
// 1. Media fitting & caption sizing
// ---------------------------------------------------------------------------

/// Aspect-preserving fit of `natural` `(width, height)` into `(box_width, box_height_cap)`.
/// Exact port of `fitMedia` in `apps/desktop/src/renderer/media/fit.ts`.
pub fn fit_media(natural: (u32, u32), box_width: f64, box_height_cap: Option<f64>) -> (i32, i32) {
    let box_w = if box_width.is_finite() {
        box_width.round().max(1.0)
    } else {
        DEFAULT_WIDTH
    };
    let cap = box_height_cap
        .filter(|&c| c.is_finite() && c > 0.0)
        .map(|c| c.round().max(1.0));
    if natural.0 == 0 || natural.1 == 0 {
        return (box_w as i32, cap.map(|h| h as i32).unwrap_or(box_w as i32));
    }
    let nw = natural.0 as f64;
    let nh = natural.1 as f64;
    let mut scale = box_w / nw;
    if let Some(cap) = cap
        && nh * scale > cap
    {
        scale = cap / nh;
    }
    (
        (nw * scale).round().max(1.0) as i32,
        (nh * scale).round().max(1.0) as i32,
    )
}

/// Extra vertical room reserved below a fitted image when a non-empty caption is present
/// and no explicit `height` was requested.
pub fn caption_height(caption: Option<&str>, fitted_w: i32) -> i32 {
    let Some(s) = caption.filter(|s| !s.trim().is_empty()) else {
        return 0;
    };
    let chars_per_line = ((fitted_w as f64 - 20.0) / 7.5).max(12.0) as usize;
    let lines = s.chars().count().div_ceil(chars_per_line).max(1);
    6 + 8 + (lines as i32 * 18)
}

// ---------------------------------------------------------------------------
// 2. Fullscreen tiling (`tileLayout` & `tilePositions`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TileLayout {
    pub width: i32,
    pub height: i32,
    pub start_x: i32,
    pub start_y: i32,
    pub columns: usize,
    pub rows: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct TilePos {
    pub x: i32,
    pub y: i32,
}

fn tile_axis(extent: i32, tile: i32) -> (i32, usize) {
    let centre = (extent - tile) as f64 / 2.0;
    let start = (centre - (centre / tile as f64).ceil() * tile as f64).round() as i32;
    let count = (((extent - start) as f64 / tile as f64).ceil() as usize).max(1);
    (start, count)
}

/// Exact port of `tileLayout` in `apps/desktop/src/renderer/media/tile.ts`.
pub fn tile_layout(natural: (u32, u32), screen: (i32, i32)) -> TileLayout {
    let sw = screen.0.max(1);
    let sh = screen.1.max(1);
    if natural.0 == 0 || natural.1 == 0 {
        return TileLayout {
            width: sw,
            height: sh,
            start_x: 0,
            start_y: 0,
            columns: 1,
            rows: 1,
        };
    }
    let nw = natural.0 as f64;
    let nh = natural.1 as f64;
    let scale = (sw as f64 / nw).min(sh as f64 / nh);
    let tile_w = (nw * scale).round().max(1.0) as i32;
    let tile_h = (nh * scale).round().max(1.0) as i32;
    let (start_x, columns) = tile_axis(sw, tile_w);
    let (start_y, rows) = tile_axis(sh, tile_h);
    TileLayout {
        width: tile_w,
        height: tile_h,
        start_x,
        start_y,
        columns,
        rows,
    }
}

/// Top-left corner of every repeated copy, row by row (`tilePositions` in `tile.ts`).
pub fn tile_positions(layout: &TileLayout) -> Vec<TilePos> {
    let mut out = Vec::with_capacity(layout.rows.saturating_mul(layout.columns));
    for row in 0..layout.rows {
        for column in 0..layout.columns {
            out.push(TilePos {
                x: layout.start_x + (column as i32) * layout.width,
                y: layout.start_y + (row as i32) * layout.height,
            });
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 3. Click / close policy
// ---------------------------------------------------------------------------

/// Whether clicking an overlay dismisses it (`closesOnClick`).
pub fn closes_on_click(
    kind: MediaOverlayKind,
    click_through: bool,
    close_on_click: Option<bool>,
    duration_ms: Option<u64>,
) -> bool {
    if kind == MediaOverlayKind::Fullscreen || click_through {
        return false;
    }
    if let Some(b) = close_on_click {
        return b;
    }
    kind == MediaOverlayKind::Image && duration_ms.is_none()
}

/// Whether reaching end-of-stream closes the overlay (`closesOnEnd`).
pub fn closes_on_end(
    kind: MediaOverlayKind,
    loop_playback: bool,
    close_on_end: Option<bool>,
) -> bool {
    if kind == MediaOverlayKind::Image || loop_playback {
        return false;
    }
    close_on_end != Some(false)
}

// ---------------------------------------------------------------------------
// 4. Overlay settings & placement planning (Wayland + X11)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct OverlaySettings {
    pub kind: MediaOverlayKind,
    pub layer: Layer,
    pub anchor: Anchor,
    pub margin_px: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub random_x: Option<f64>,
    pub random_y: Option<f64>,
    pub monitor: Option<MonitorSelector>,
    pub width: f64,
    pub height: Option<f64>,
    pub max_height: Option<f64>,
    pub caption: Option<String>,
    pub opacity: f64,
    pub click_through: bool,
    pub namespace: String,
    pub natural_size: Option<(u32, u32)>,
    pub duration_ms: Option<u64>,
    pub close_on_click: Option<bool>,
    pub close_on_end: Option<bool>,
    pub loop_playback: bool,
}

impl OverlaySettings {
    pub fn from_show(show: &ShowParams, natural_size: Option<(u32, u32)>) -> Self {
        let click_through = show.click_through || show.kind == MediaOverlayKind::Fullscreen;
        Self {
            kind: show.kind,
            layer: show.layer,
            anchor: show.anchor,
            margin_px: show.margin_px,
            x: show.x,
            y: show.y,
            random_x: show.random_x,
            random_y: show.random_y,
            monitor: show.monitor.clone(),
            width: show.width,
            height: show.height,
            max_height: show.max_height,
            caption: show.caption.clone(),
            opacity: show.opacity,
            click_through,
            namespace: show
                .namespace
                .clone()
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_NAMESPACE.to_owned()),
            natural_size,
            duration_ms: show.duration_ms,
            close_on_click: show.close_on_click,
            close_on_end: show.close_on_end,
            loop_playback: show.loop_playback,
        }
    }

    /// Merge an `update` patch. Setting `anchor` without `x`/`y` returns to preset mode;
    /// setting `x` or `y` switches to explicit offset mode.
    pub fn apply(&mut self, patch: &UpdatePatch) {
        if let Some(layer) = patch.layer {
            self.layer = layer;
        }
        if let Some(anchor) = patch.anchor {
            self.anchor = anchor;
            if patch.x.is_none() && patch.y.is_none() {
                self.x = None;
                self.y = None;
            }
        }
        if let Some(m) = patch.margin_px {
            self.margin_px = m;
        }
        if patch.random_x.is_some() {
            self.random_x = patch.random_x;
        }
        if patch.random_y.is_some() {
            self.random_y = patch.random_y;
        }
        if patch.x.is_some() {
            self.x = patch.x;
        }
        if patch.y.is_some() {
            self.y = patch.y;
        }
        if let Some(m) = &patch.monitor {
            self.monitor = Some(m.clone());
        }
        if let Some(w) = patch.width {
            self.width = w;
        }
        if patch.height.is_some() {
            self.height = patch.height;
        }
        if patch.max_height.is_some() {
            self.max_height = patch.max_height;
        }
        if let Some(o) = patch.opacity {
            self.opacity = o;
        }
        if let Some(c) = patch.click_through {
            self.click_through = c || self.kind == MediaOverlayKind::Fullscreen;
        }
    }

    pub fn effective_opacity(&self) -> f32 {
        if self.opacity.is_finite() {
            self.opacity.clamp(0.0, 1.0) as f32
        } else {
            1.0
        }
    }

    pub fn closes_on_click(&self) -> bool {
        closes_on_click(
            self.kind,
            self.click_through,
            self.close_on_click,
            self.duration_ms,
        )
    }

    pub fn closes_on_end(&self) -> bool {
        closes_on_end(self.kind, self.loop_playback, self.close_on_end)
    }

    /// Desired logical `(width, height)` before monitor clamping.
    pub fn desired_window_size(&self, mon_size: (i32, i32)) -> (i32, i32) {
        if let Some(h) = self.height.and_then(finite_positive) {
            let w = finite_positive(self.width).unwrap_or(DEFAULT_WIDTH);
            return (w.round().max(1.0) as i32, h.round().max(1.0) as i32);
        }
        if self.kind == MediaOverlayKind::Fullscreen {
            return (mon_size.0.max(1), mon_size.1.max(1));
        }
        let box_w = finite_positive(self.width).unwrap_or(DEFAULT_WIDTH);
        if let Some(nat) = self.natural_size.filter(|&(nw, nh)| nw > 0 && nh > 0) {
            let (fitted_w, fitted_h) = fit_media(nat, box_w, self.max_height);
            let cap_h = if self.kind == MediaOverlayKind::Image {
                caption_height(self.caption.as_deref(), fitted_w)
            } else {
                0
            };
            return (fitted_w, fitted_h + cap_h);
        }
        let w = box_w.round().max(1.0) as i32;
        let base_h = self
            .max_height
            .and_then(finite_positive)
            .unwrap_or(DEFAULT_HEIGHT)
            .round()
            .max(1.0) as i32;
        let cap_h = if self.kind == MediaOverlayKind::Image {
            caption_height(self.caption.as_deref(), w)
        } else {
            0
        };
        (w, base_h + cap_h)
    }
}

/// Per-edge values for Wayland `wlr-layer-shell`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct Edges<T> {
    pub top: T,
    pub bottom: T,
    pub left: T,
    pub right: T,
}

impl Edges<i32> {
    /// CSS order `(top, right, bottom, left)` used by `gpui::layer_shell::LayerShellOptions.margin`.
    pub fn css_tuple(self) -> (i32, i32, i32, i32) {
        (self.top, self.right, self.bottom, self.left)
    }
}

/// Resolved Wayland `wlr-layer-shell` configuration.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WaylandPlan {
    pub layer: Layer,
    pub anchors: Edges<bool>,
    pub margins: Edges<i32>,
    pub width: i32,
    pub height: i32,
    pub monitor_index: Option<usize>,
    pub opacity: f64,
    pub click_through: bool,
    pub namespace: String,
}

/// Resolved X11 screen-space window bounds and attributes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct X11Plan {
    pub layer: Layer,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub monitor_index: Option<usize>,
    pub opacity: f64,
    pub click_through: bool,
}

/// Combined plan emitted in `--self-test` mode.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CombinedPlan {
    #[serde(flatten)]
    pub wayland: WaylandPlan,
    pub x11: X11Bounds,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct X11Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// Resolve a monitor selector against `monitors`:
/// `index` -> `name` (`primary`/`cursor`, exact, case-insensitive, `id`) -> point `(x, y)`.
pub fn select_monitor(
    selector: Option<&MonitorSelector>,
    monitors: &[MonitorInfo],
) -> Option<usize> {
    if monitors.is_empty() {
        return None;
    }
    let (index, name, point) = match selector? {
        MonitorSelector::Spec {
            index, name, x, y, ..
        } => (*index, name.as_deref(), x.and_then(|x| y.map(|y| (x, y)))),
        MonitorSelector::Index(i) => (Some(*i), None, None),
        MonitorSelector::Name(n) => (None, Some(n.as_str()), None),
    };
    if let Some(i) = index
        && i >= 0
        && (i as usize) < monitors.len()
    {
        return Some(i as usize);
    }
    if let Some(name) = name.map(str::trim).filter(|n| !n.is_empty()) {
        if name.eq_ignore_ascii_case("primary") {
            return monitors.iter().position(|m| m.primary).or(Some(0));
        }
        if name.eq_ignore_ascii_case("cursor") {
            return monitors
                .iter()
                .position(|m| m.has_cursor)
                .or_else(|| monitors.iter().position(|m| m.primary))
                .or(Some(0));
        }
        if let Some(i) = monitors.iter().position(|m| m.name == name) {
            return Some(i);
        }
        let lower = name.to_lowercase();
        if let Some(i) = monitors.iter().position(|m| m.name.to_lowercase() == lower) {
            return Some(i);
        }
        if let Some(i) = monitors.iter().position(|m| m.id == name) {
            return Some(i);
        }
    }
    if let Some((x, y)) = point
        && let Some(i) = monitors.iter().position(|m| m.contains(x, y))
    {
        return Some(i);
    }
    None
}

fn reference_monitor(selected: Option<usize>, monitors: &[MonitorInfo]) -> Option<&MonitorInfo> {
    selected
        .and_then(|i| monitors.get(i))
        .or_else(|| monitors.iter().find(|m| m.primary))
        .or_else(|| monitors.first())
}

fn clamp_i32(v: i32, lo: i32, hi: i32) -> i32 {
    v.max(lo).min(hi.max(lo))
}

fn finite_positive(v: f64) -> Option<f64> {
    (v.is_finite() && v > 0.0).then_some(v)
}

/// `0..=1` -> fraction of monitor extent, else logical px offset (`explicitOffset` in `placement.ts`).
fn explicit_offset(value: f64, extent: i32) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    if (0.0..=1.0).contains(&value) {
        (value * extent as f64).round() as i32
    } else {
        value.round() as i32
    }
}

fn preset_edges(anchor: Anchor, margin: i32) -> (Edges<bool>, Edges<i32>) {
    let mut a = Edges::<bool>::default();
    let mut m = Edges::<i32>::default();
    match anchor {
        Anchor::Center | Anchor::Random => {}
        Anchor::TopLeft => {
            a.top = true;
            a.left = true;
            m.top = margin;
            m.left = margin;
        }
        Anchor::TopRight => {
            a.top = true;
            a.right = true;
            m.top = margin;
            m.right = margin;
        }
        Anchor::BottomLeft => {
            a.bottom = true;
            a.left = true;
            m.bottom = margin;
            m.left = margin;
        }
        Anchor::BottomRight => {
            a.bottom = true;
            a.right = true;
            m.bottom = margin;
            m.right = margin;
        }
    }
    (a, m)
}

fn random_offset(seed: Option<f64>, extent: i32, size: i32, margin: i32) -> i32 {
    let free = (extent - size - 2 * margin).max(0);
    let f = seed
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 1.0))
        .unwrap_or(0.5);
    margin.min((extent - size).max(0)) + (f * free as f64).round() as i32
}

fn preset_left(anchor: Anchor, mon_w: i32, width: i32, margin: i32, seed: Option<f64>) -> i32 {
    match anchor {
        Anchor::TopLeft | Anchor::BottomLeft => margin,
        Anchor::TopRight | Anchor::BottomRight => mon_w - width - margin,
        Anchor::Center => ((mon_w - width) as f64 / 2.0).round() as i32,
        Anchor::Random => random_offset(seed, mon_w, width, margin),
    }
}

fn preset_top(anchor: Anchor, mon_h: i32, height: i32, margin: i32, seed: Option<f64>) -> i32 {
    match anchor {
        Anchor::TopLeft | Anchor::TopRight => margin,
        Anchor::BottomLeft | Anchor::BottomRight => mon_h - height - margin,
        Anchor::Center => ((mon_h - height) as f64 / 2.0).round() as i32,
        Anchor::Random => random_offset(seed, mon_h, height, margin),
    }
}

fn selector_bounds(
    selector: Option<&MonitorSelector>,
) -> Option<(Option<i32>, Option<i32>, i32, i32)> {
    let MonitorSelector::Spec {
        x,
        y,
        width: Some(w),
        height: Some(h),
        ..
    } = selector?
    else {
        return None;
    };
    let sw = finite_positive(*w)?.round().max(1.0) as i32;
    let sh = finite_positive(*h)?.round().max(1.0) as i32;
    let sx = x.filter(|v| v.is_finite()).map(|v| v.round() as i32);
    let sy = y.filter(|v| v.is_finite()).map(|v| v.round() as i32);
    Some((sx, sy, sw, sh))
}

/// Compute the Wayland `wlr-layer-shell` placement plan for `settings` against `monitors`.
pub fn plan_wayland(settings: &OverlaySettings, monitors: &[MonitorInfo]) -> WaylandPlan {
    let monitor_index = select_monitor(settings.monitor.as_ref(), monitors);
    let reference = reference_monitor(monitor_index, monitors);
    let (mon_w, mon_h) = if let Some((_, _, sw, sh)) = selector_bounds(settings.monitor.as_ref()) {
        (sw, sh)
    } else {
        reference
            .map(|m| (m.width.max(1), m.height.max(1)))
            .unwrap_or((1920, 1080))
    };

    let is_default_fullscreen = settings.kind == MediaOverlayKind::Fullscreen
        && settings.height.is_none()
        && settings.x.is_none()
        && settings.y.is_none();

    let margin = if is_default_fullscreen {
        0
    } else if settings.margin_px.is_finite() {
        settings.margin_px.max(0.0).round() as i32
    } else {
        0
    };

    let (wanted_w, wanted_h) = settings.desired_window_size((mon_w, mon_h));
    let width = clamp_i32(wanted_w, MIN_SIZE.min(mon_w), mon_w);
    let height = clamp_i32(wanted_h, MIN_SIZE.min(mon_h), mon_h);

    let explicit = !is_default_fullscreen
        && (settings.x.is_some() || settings.y.is_some() || settings.anchor == Anchor::Random);

    let (anchors, margins, width, height) = if is_default_fullscreen {
        (Edges::default(), Edges::default(), mon_w, mon_h)
    } else if explicit {
        let left = match settings.x {
            Some(x) => explicit_offset(x, mon_w),
            None => preset_left(settings.anchor, mon_w, width, margin, settings.random_x),
        };
        let top = match settings.y {
            Some(y) => explicit_offset(y, mon_h),
            None => preset_top(settings.anchor, mon_h, height, margin, settings.random_y),
        };
        let left = clamp_i32(left, 0, mon_w - width);
        let top = clamp_i32(top, 0, mon_h - height);
        (
            Edges {
                top: true,
                bottom: false,
                left: true,
                right: false,
            },
            Edges {
                top,
                bottom: 0,
                left,
                right: 0,
            },
            width,
            height,
        )
    } else {
        let (anchors, margins) = preset_edges(settings.anchor, margin);
        let avail_w = (mon_w - margins.left - margins.right).max(1);
        let avail_h = (mon_h - margins.top - margins.bottom).max(1);
        (
            anchors,
            margins,
            clamp_i32(width, MIN_SIZE.min(avail_w), avail_w),
            clamp_i32(height, MIN_SIZE.min(avail_h), avail_h),
        )
    };

    let opacity = if settings.opacity.is_finite() {
        settings.opacity.clamp(0.0, 1.0)
    } else {
        1.0
    };

    WaylandPlan {
        layer: settings.layer,
        anchors,
        margins,
        width,
        height,
        monitor_index,
        opacity,
        click_through: settings.click_through,
        namespace: settings.namespace.clone(),
    }
}

/// Compute the X11 `PopUp` placement plan for `settings` against `monitors`.
pub fn plan_x11(settings: &OverlaySettings, monitors: &[MonitorInfo]) -> X11Plan {
    let monitor_index = select_monitor(settings.monitor.as_ref(), monitors);
    let reference = reference_monitor(monitor_index, monitors);
    let (mon_x, mon_y, mon_w, mon_h) =
        if let Some((sx, sy, sw, sh)) = selector_bounds(settings.monitor.as_ref()) {
            let (rx, ry) = reference.map(|m| (m.x, m.y)).unwrap_or((0, 0));
            (sx.unwrap_or(rx), sy.unwrap_or(ry), sw, sh)
        } else {
            reference
                .map(|m| (m.x, m.y, m.width.max(1), m.height.max(1)))
                .unwrap_or((0, 0, 1920, 1080))
        };

    // Reuse Wayland sizing so both backends always agree on window dimensions.
    let wl = plan_wayland(settings, monitors);
    let width = wl.width;
    let height = wl.height;

    let is_default_fullscreen = settings.kind == MediaOverlayKind::Fullscreen
        && settings.height.is_none()
        && settings.x.is_none()
        && settings.y.is_none();

    let (x, y) = if is_default_fullscreen {
        (mon_x, mon_y)
    } else {
        let margin = if settings.margin_px.is_finite() {
            settings.margin_px.max(0.0).round() as i32
        } else {
            0
        };
        let local_x = match settings.x {
            Some(x) => explicit_offset(x, mon_w),
            None => preset_left(settings.anchor, mon_w, width, margin, settings.random_x),
        };
        let local_y = match settings.y {
            Some(y) => explicit_offset(y, mon_h),
            None => preset_top(settings.anchor, mon_h, height, margin, settings.random_y),
        };
        (
            mon_x + clamp_i32(local_x, 0, mon_w - width),
            mon_y + clamp_i32(local_y, 0, mon_h - height),
        )
    };

    let layer = match settings.layer {
        Layer::Background => Layer::Bottom,
        other => other,
    };

    X11Plan {
        layer,
        x,
        y,
        width,
        height,
        monitor_index,
        opacity: wl.opacity,
        click_through: wl.click_through,
    }
}

/// Combined plan for `--self-test` output.
pub fn plan_combined(settings: &OverlaySettings, monitors: &[MonitorInfo]) -> CombinedPlan {
    let wayland = plan_wayland(settings, monitors);
    let x11 = plan_x11(settings, monitors);
    CombinedPlan {
        wayland,
        x11: X11Bounds {
            x: x11.x,
            y: x11.y,
            width: x11.width,
            height: x11.height,
        },
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn show(json: &str, natural: Option<(u32, u32)>) -> OverlaySettings {
        let s: ShowParams = serde_json::from_str(json).expect("show json");
        OverlaySettings::from_show(&s, natural)
    }

    fn patch(json: &str) -> UpdatePatch {
        serde_json::from_str(json).expect("patch json")
    }

    #[test]
    fn fit_media_matches_typescript_port() {
        assert_eq!(fit_media((200, 100), 800.0, None), (800, 400));
        assert_eq!(fit_media((1600, 900), 400.0, None), (400, 225));
        assert_eq!(fit_media((400, 1200), 800.0, Some(600.0)), (200, 600));
        assert_eq!(fit_media((400, 100), 800.0, Some(600.0)), (800, 200));
        assert_eq!(fit_media((0, 0), 300.0, Some(200.0)), (300, 200));
        assert_eq!(fit_media((0, 0), 300.0, None), (300, 300));
    }

    #[test]
    fn caption_height_and_explicit_height_rules() {
        // Without caption: pure fitted media size
        let s = show(
            r#"{"id":"i1","file":"x.png","width":320}"#,
            Some((280, 200)),
        );
        assert_eq!(s.desired_window_size((1920, 1080)), (320, 229));

        // Short caption (1 line): 6 + 8 + 18 = 32
        let s = show(
            r#"{"id":"i2","file":"x.png","width":320,"caption":"Hi Luna!"}"#,
            Some((280, 200)),
        );
        assert_eq!(s.desired_window_size((1920, 1080)), (320, 229 + 32));

        // Explicit height overrides natural fit and caption addition
        let s = show(
            r#"{"id":"i3","file":"x.png","width":320,"height":300,"caption":"Ignored height"}"#,
            Some((280, 200)),
        );
        assert_eq!(s.desired_window_size((1920, 1080)), (320, 300));
    }

    #[test]
    fn tile_layout_and_positions_match_typescript_port() {
        assert_eq!(
            tile_layout((1600, 900), (1920, 1080)),
            TileLayout {
                width: 1920,
                height: 1080,
                start_x: 0,
                start_y: 0,
                columns: 1,
                rows: 1,
            }
        );

        let sq = tile_layout((512, 512), (1920, 1080));
        assert_eq!(
            sq,
            TileLayout {
                width: 1080,
                height: 1080,
                start_x: -660,
                start_y: 0,
                columns: 3,
                rows: 1,
            }
        );
        assert_eq!(
            tile_positions(&sq),
            vec![
                TilePos { x: -660, y: 0 },
                TilePos { x: 420, y: 0 },
                TilePos { x: 1500, y: 0 },
            ]
        );

        let wide = tile_layout((1920, 480), (1920, 1080));
        assert_eq!(
            wide,
            TileLayout {
                width: 1920,
                height: 480,
                start_x: 0,
                start_y: -180,
                columns: 1,
                rows: 3,
            }
        );

        let zero = tile_layout((0, 0), (800, 600));
        assert_eq!(zero.width, 800);
        assert_eq!(zero.height, 600);
        assert_eq!(zero.columns * zero.rows, 1);
    }

    #[test]
    fn closes_on_click_and_end_policies() {
        assert!(!closes_on_click(
            MediaOverlayKind::Fullscreen,
            false,
            Some(true),
            None
        ));
        assert!(!closes_on_click(
            MediaOverlayKind::Image,
            true,
            Some(true),
            None
        ));
        assert!(closes_on_click(MediaOverlayKind::Image, false, None, None));
        assert!(!closes_on_click(
            MediaOverlayKind::Image,
            false,
            None,
            Some(5000)
        ));
        assert!(closes_on_click(
            MediaOverlayKind::Image,
            false,
            Some(true),
            Some(5000)
        ));
        assert!(!closes_on_click(MediaOverlayKind::Video, false, None, None));
        assert!(closes_on_click(
            MediaOverlayKind::Video,
            false,
            Some(true),
            None
        ));

        assert!(!closes_on_end(MediaOverlayKind::Image, false, None));
        assert!(closes_on_end(MediaOverlayKind::Video, false, None));
        assert!(!closes_on_end(MediaOverlayKind::Video, true, None));
        assert!(!closes_on_end(MediaOverlayKind::Video, false, Some(false)));
    }

    #[test]
    fn wlr_smoke_coordinates_1600x1000_match_wayland_and_x11() {
        let smoke_mon = vec![MonitorInfo {
            id: "0".into(),
            name: "HEADLESS-1".into(),
            index: 0,
            primary: true,
            x: 0,
            y: 0,
            width: 1600,
            height: 1000,
            scale: 1.0,
            has_cursor: true,
        }];

        // Image bottom-right: margin 24, width 320, explicit/fitted height 300
        let img_settings = show(
            r#"{"id":"img","kind":"image","file":"teal.png","anchor":"bottom-right","marginPx":24,"width":320,"height":300}"#,
            Some((280, 200)),
        );
        let wl = plan_wayland(&img_settings, &smoke_mon);
        let x11 = plan_x11(&img_settings, &smoke_mon);
        assert_eq!(
            wl.anchors,
            Edges {
                top: false,
                bottom: true,
                left: false,
                right: true
            }
        );
        assert_eq!(wl.margins.css_tuple(), (0, 24, 24, 0));
        assert_eq!((x11.x, x11.y, x11.width, x11.height), (1256, 676, 320, 300));

        // Video top-right: margin 24, width 320, height 246
        let vid_settings = show(
            r#"{"id":"vid","kind":"video","file":"testcard.webm","anchor":"top-right","marginPx":24,"width":320,"height":246}"#,
            Some((320, 246)),
        );
        let wl_v = plan_wayland(&vid_settings, &smoke_mon);
        let x11_v = plan_x11(&vid_settings, &smoke_mon);
        assert_eq!(
            wl_v.anchors,
            Edges {
                top: true,
                bottom: false,
                left: false,
                right: true
            }
        );
        assert_eq!(wl_v.margins.css_tuple(), (24, 24, 0, 0));
        assert_eq!(
            (x11_v.x, x11_v.y, x11_v.width, x11_v.height),
            (1256, 24, 320, 246)
        );
    }

    #[test]
    fn multi_monitor_explicit_fractions_and_patch_updates() {
        let m = fixture_monitors();
        let mut s = show(
            r#"{"id":"a","file":"u.png","monitor":{"index":1},"x":0.5,"y":0.5,"width":200,"height":100}"#,
            None,
        );
        let wl = plan_wayland(&s, &m);
        let x11 = plan_x11(&s, &m);
        assert_eq!(wl.monitor_index, Some(1));
        assert_eq!(wl.margins.left, 960);
        assert_eq!(wl.margins.top, 540);
        assert_eq!((x11.x, x11.y), (1920 + 960, 540));

        // Switching back to preset anchor clears x/y
        s.apply(&patch(
            r#"{"anchor":"top-left","marginPx":16,"opacity":0.75}"#,
        ));
        let wl2 = plan_wayland(&s, &m);
        let x112 = plan_x11(&s, &m);
        assert_eq!(wl2.margins.css_tuple(), (16, 0, 0, 16));
        assert_eq!((x112.x, x112.y), (1920 + 16, 16));
        assert_eq!(wl2.opacity, 0.75);
    }

    #[test]
    fn fractional_scaled_monitor_spec_overrides_unscaled_wl_output_dimensions() {
        // GPUI's cx.displays() on Wayland reports raw wl_output mode size (3840x2160), while
        // the caller supplies logical scaled work-area dimensions (e.g. 3840/1.4 ≈ 2743, 1525).
        let raw_displays = vec![MonitorInfo {
            id: "0".into(),
            name: "monitor 0".into(),
            index: 0,
            primary: true,
            x: 0,
            y: 0,
            width: 3840,
            height: 2160,
            scale: 1.0,
            has_cursor: true,
        }];
        let fs = show(
            r#"{"id":"fs","kind":"fullscreen","file":"wash.png","monitor":{"index":0,"name":"DP-1","x":0,"y":18,"width":2743,"height":1525}}"#,
            Some((512, 512)),
        );
        let wl_fs = plan_wayland(&fs, &raw_displays);
        assert_eq!(wl_fs.monitor_index, Some(0));
        assert_eq!((wl_fs.width, wl_fs.height), (2743, 1525));

        let explicit = show(
            r#"{"id":"card","kind":"image","file":"teal.png","monitor":{"index":0,"name":"DP-1","x":0,"y":18,"width":2743,"height":1525},"x":0.5,"y":0.5,"width":400,"height":300}"#,
            None,
        );
        let wl_ex = plan_wayland(&explicit, &raw_displays);
        let x11_ex = plan_x11(&explicit, &raw_displays);
        assert_eq!(wl_ex.margins.left, 1372);
        assert_eq!(wl_ex.margins.top, 763);
        assert_eq!((x11_ex.x, x11_ex.y), (1372, 18 + 763));
    }
}
