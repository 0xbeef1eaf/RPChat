//! Platform window options, startup display/layer-shell probing, monitor enumeration,
//! and click-through input shaping for Wayland (`wl_surface.set_input_region`) and X11
//! (`XShape` input rectangles/mask).

use gpui::{
    App, AppContext as _, Bounds, DisplayId, IntoElement, LinuxWindowBackground, Render, Size,
    Styled, Window, WindowBounds, WindowKind, WindowOptions, div, layer_shell, point, px,
};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use x11rb::connection::Connection as _;
use x11rb::protocol::shape::{ConnectionExt as _, SK, SO};
use x11rb::protocol::xproto::ClipOrdering;
use x11rb::rust_connection::RustConnection;

use crate::plan::{OverlaySettings, fallback_monitor, plan_wayland, plan_x11};
use crate::protocol::{BackendMode, DEFAULT_NAMESPACE, Layer, MonitorInfo};

/// Persistent X11 connection used exclusively to toggle `SK::INPUT` shapes on overlay windows.
#[derive(Default)]
pub struct X11InputShaper {
    conn: Option<RustConnection>,
}

impl X11InputShaper {
    fn connection(&mut self) -> Result<&RustConnection, String> {
        if self.conn.is_none() {
            let (conn, _screen_num) = x11rb::connect(None)
                .map_err(|e| format!("failed to connect to X11 for XShape: {e}"))?;
            self.conn = Some(conn);
        }
        Ok(self.conn.as_ref().expect("X11 connection initialized"))
    }

    pub fn set_click_through(
        &mut self,
        window: &Window,
        click_through: bool,
    ) -> Result<(), String> {
        let handle = HasWindowHandle::window_handle(window)
            .map_err(|e| format!("failed to obtain raw window handle: {e}"))?;
        let xid: u32 = match handle.as_raw() {
            RawWindowHandle::Xcb(h) => h.window.get(),
            RawWindowHandle::Xlib(h) => h.window as u32,
            other => {
                return Err(format!(
                    "expected X11 window handle for XShape, got {other:?}"
                ));
            }
        };

        let conn = self.connection()?;
        if click_through {
            conn.shape_rectangles(SO::SET, SK::INPUT, ClipOrdering::UNSORTED, xid, 0, 0, &[])
                .map_err(|e| format!("XShape shape_rectangles failed on window {xid}: {e}"))?;
        } else {
            conn.shape_mask(SO::SET, SK::INPUT, xid, 0, 0, x11rb::NONE)
                .map_err(|e| format!("XShape shape_mask failed on window {xid}: {e}"))?;
        }
        conn.flush()
            .map_err(|e| format!("X11 flush after XShape failed: {e}"))?;
        Ok(())
    }
}

/// Apply input pass-through on `window` for the active backend.
pub fn apply_click_through(
    window: &Window,
    backend: BackendMode,
    shaper: &mut X11InputShaper,
    click_through: bool,
) {
    match backend {
        BackendMode::Wayland => {
            window.set_input_region(if click_through { Some(&[]) } else { None });
        }
        BackendMode::X11 => {
            if let Err(err) = shaper.set_click_through(window, click_through) {
                log_warn!("failed to set X11 input shape (click_through={click_through}): {err}");
            }
        }
    }
}

/// Enumerate monitors from `cx.displays()`, returning `(MonitorInfo list, DisplayId list)`.
/// When `cx.displays()` is empty, returns a single 1920x1080 fallback monitor so planning
/// never panics.
pub fn query_monitors(cx: &App) -> (Vec<MonitorInfo>, Vec<DisplayId>) {
    let displays = cx.displays();
    if displays.is_empty() {
        return (vec![fallback_monitor()], Vec::new());
    }
    let mut infos = Vec::with_capacity(displays.len());
    let mut ids = Vec::with_capacity(displays.len());
    for (index, display) in displays.iter().enumerate() {
        let b = display.bounds();
        let x = f32::from(b.origin.x).round() as i32;
        let y = f32::from(b.origin.y).round() as i32;
        let width = (f32::from(b.size.width).round() as i32).max(1);
        let height = (f32::from(b.size.height).round() as i32).max(1);
        infos.push(MonitorInfo {
            id: index.to_string(),
            name: format!("monitor {index}"),
            index,
            primary: index == 0,
            x,
            y,
            width,
            height,
            scale: 1.0,
            has_cursor: index == 0,
        });
        ids.push(display.id());
    }
    (infos, ids)
}

fn to_gpui_layer(layer: Layer) -> layer_shell::Layer {
    match layer {
        Layer::Background => layer_shell::Layer::Background,
        Layer::Bottom => layer_shell::Layer::Bottom,
        Layer::Top => layer_shell::Layer::Top,
        Layer::Overlay => layer_shell::Layer::Overlay,
    }
}

fn to_gpui_anchor(anchors: crate::plan::Edges<bool>) -> layer_shell::Anchor {
    let mut out = layer_shell::Anchor::empty();
    if anchors.top {
        out |= layer_shell::Anchor::TOP;
    }
    if anchors.bottom {
        out |= layer_shell::Anchor::BOTTOM;
    }
    if anchors.left {
        out |= layer_shell::Anchor::LEFT;
    }
    if anchors.right {
        out |= layer_shell::Anchor::RIGHT;
    }
    out
}

/// Build `WindowOptions` and resolved `(width, height)` for an overlay on `backend`.
pub fn build_window_options(
    backend: BackendMode,
    settings: &OverlaySettings,
    monitors: &[MonitorInfo],
    display_ids: &[DisplayId],
) -> (WindowOptions, i32, i32) {
    match backend {
        BackendMode::Wayland => {
            let wl = plan_wayland(settings, monitors);
            let display_id = wl.monitor_index.and_then(|i| display_ids.get(i).copied());
            let (mt, mr, mb, ml) = wl.margins.css_tuple();
            let ls_opts = layer_shell::LayerShellOptions {
                namespace: wl.namespace.clone(),
                layer: to_gpui_layer(wl.layer),
                anchor: to_gpui_anchor(wl.anchors),
                exclusive_zone: Some(px(0.0)),
                exclusive_edge: None,
                margin: Some((px(mt as f32), px(mr as f32), px(mb as f32), px(ml as f32))),
                keyboard_interactivity: layer_shell::KeyboardInteractivity::None,
            };
            let options = WindowOptions::new()
                .titlebar(None)
                .focus(false)
                .show(true)
                .is_movable(false)
                .is_resizable(false)
                .is_minimizable(false)
                .inactive_frame_interval(None)
                .display_id(display_id)
                .app_id(Some(wl.namespace))
                .window_bounds(Some(WindowBounds::Windowed(Bounds {
                    origin: point(px(0.0), px(0.0)),
                    size: Size::new(px(wl.width as f32), px(wl.height as f32)),
                })))
                .kind(WindowKind::LayerShell(ls_opts))
                .linux_window_background(LinuxWindowBackground::Transparent);
            (options, wl.width, wl.height)
        }
        BackendMode::X11 => {
            let x11 = plan_x11(settings, monitors);
            let display_id = x11.monitor_index.and_then(|i| display_ids.get(i).copied());
            let options = WindowOptions::new()
                .titlebar(None)
                .focus(false)
                .show(true)
                .is_movable(false)
                .is_resizable(false)
                .is_minimizable(false)
                .inactive_frame_interval(None)
                .display_id(display_id)
                .app_id(Some(settings.namespace.clone()))
                .window_bounds(Some(WindowBounds::Windowed(Bounds {
                    origin: point(px(x11.x as f32), px(x11.y as f32)),
                    size: Size::new(px(x11.width as f32), px(x11.height as f32)),
                })))
                .kind(WindowKind::PopUp)
                .linux_window_background(LinuxWindowBackground::Transparent);
            (options, x11.width, x11.height)
        }
    }
}

struct ProbeView;

impl Render for ProbeView {
    fn render(&mut self, _window: &mut Window, _cx: &mut gpui::Context<Self>) -> impl IntoElement {
        div().size_full()
    }
}

/// Open and immediately remove a tiny `16x16` transparent click-through surface on the first
/// `hello` so `gpui_wgpu` adapter/surface creation and `zwlr_layer_shell_v1` support are verified
/// up front before reporting `ready`.
pub fn probe_window(
    cx: &mut App,
    backend: BackendMode,
    shaper: &mut X11InputShaper,
) -> Result<(), String> {
    let kind = match backend {
        BackendMode::Wayland => WindowKind::LayerShell(layer_shell::LayerShellOptions {
            namespace: DEFAULT_NAMESPACE.to_owned(),
            layer: layer_shell::Layer::Overlay,
            anchor: layer_shell::Anchor::TOP | layer_shell::Anchor::LEFT,
            exclusive_zone: Some(px(0.0)),
            exclusive_edge: None,
            margin: None,
            keyboard_interactivity: layer_shell::KeyboardInteractivity::None,
        }),
        BackendMode::X11 => WindowKind::PopUp,
    };

    let options = WindowOptions::new()
        .titlebar(None)
        .focus(false)
        .show(true)
        .is_movable(false)
        .is_resizable(false)
        .is_minimizable(false)
        .inactive_frame_interval(None)
        .app_id(Some(DEFAULT_NAMESPACE.to_owned()))
        .window_bounds(Some(WindowBounds::Windowed(Bounds {
            origin: point(px(0.0), px(0.0)),
            size: Size::new(px(16.0), px(16.0)),
        })))
        .kind(kind)
        .linux_window_background(LinuxWindowBackground::Transparent);

    let mut handle_err: Option<String> = None;
    let probe_handle = cx
        .open_window(options, |window, cx| {
            match HasWindowHandle::window_handle(window).map(|h| h.as_raw()) {
                Ok(RawWindowHandle::Wayland(_)) if backend == BackendMode::Wayland => {
                    apply_click_through(window, backend, shaper, true);
                }
                Ok(RawWindowHandle::Xcb(_) | RawWindowHandle::Xlib(_))
                    if backend == BackendMode::X11 =>
                {
                    if let Err(e) = shaper.set_click_through(window, true) {
                        handle_err = Some(e);
                    }
                }
                Ok(other) => {
                    handle_err = Some(format!(
                        "unexpected window backend handle {other:?} for {backend:?}"
                    ));
                }
                Err(e) => {
                    handle_err = Some(format!(
                        "display server connection unavailable ({backend:?}): {e}"
                    ));
                }
            }
            cx.new(|_| ProbeView)
        })
        .map_err(|e| format!("overlay surface probe failed ({backend:?}): {e}"))?;

    let _ = probe_handle.update(cx, |_, window, _| {
        window.remove_window();
    });

    if let Some(err) = handle_err {
        return Err(err);
    }
    Ok(())
}
