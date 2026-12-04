//! GPUI `OverlayView` entity, zero-leak `WgpuAtlas` frame replacement, smooth fade-out,
//! and `OverlayManager` lifecycle management.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use gpui::{
    App, AppContext as _, Context, Entity, InteractiveElement, IntoElement, MouseButton, ObjectFit,
    ParentElement, Render, RenderImage, Styled, StyledImage, Window, WindowHandle, div, img, px,
    rgba, white,
};
use image::Frame;
use smallvec::SmallVec;

use crate::EventSink;
use crate::decode::{DecodedImage, VideoPlayer, VideoSignal, decode_image, pixel_stats};
use crate::plan::{
    OverlaySettings, fit_media, plan_wayland, plan_x11, tile_layout, tile_positions,
};
use crate::protocol::{BackendMode, Event, MediaOverlayKind, ShowParams, UpdatePatch};
use crate::windowing::{X11InputShaper, apply_click_through, build_window_options, query_monitors};

const FADE_OUT_STEPS: u32 = 12;
const FADE_OUT_STEP_MS: u64 = 15; // 12 * 15ms = 180ms

/// Asynchronous notifications sent from an `OverlayView` entity back to `OverlayManager`
/// on GPUI's foreground executor.
#[derive(Debug)]
pub enum ViewEvent {
    Clicked { id: String },
    Dismissed { id: String, reason: &'static str },
    VideoEnded { id: String },
    VideoError { id: String, message: String },
}

pub enum LoadedMedia {
    Image(DecodedImage),
    Video(VideoPlayer),
}

impl LoadedMedia {
    pub fn natural_size(&self) -> (u32, u32) {
        match self {
            LoadedMedia::Image(img) => (img.natural_width, img.natural_height),
            LoadedMedia::Video(vid) => (vid.natural_width, vid.natural_height),
        }
    }
}

pub struct OverlayView {
    id: String,
    pub settings: OverlaySettings,
    pub window_size: (i32, i32),
    pub natural_size: (u32, u32),
    pub current_image: Arc<RenderImage>,
    extra_images: Vec<Arc<RenderImage>>,
    video_player: Option<VideoPlayer>,
    pub frame_count: u64,
    fade_factor: f32,
    fading_out: bool,
    event_tx: async_channel::Sender<ViewEvent>,
}

impl OverlayView {
    pub fn new(
        id: String,
        settings: OverlaySettings,
        window_size: (i32, i32),
        media: LoadedMedia,
        event_tx: async_channel::Sender<ViewEvent>,
        cx: &mut Context<Self>,
    ) -> Self {
        let natural_size = media.natural_size();
        let (current_image, extra_images, video_player) = match media {
            LoadedMedia::Image(decoded) => {
                if !decoded.anim_frames.is_empty() {
                    let frames = decoded.anim_frames;
                    let first = Arc::clone(&frames[0].0);
                    let mut all_refs: Vec<Arc<RenderImage>> =
                        frames.iter().map(|(im, _)| Arc::clone(im)).collect();
                    all_refs.push(decoded.render_image);
                    Self::spawn_gif_animation(frames, cx);
                    (first, all_refs, None)
                } else {
                    (decoded.render_image, Vec::new(), None)
                }
            }
            LoadedMedia::Video(player) => {
                let first = Arc::clone(&player.initial_image);
                let frame_rx = player.frame_rx.clone();
                let signal_rx = player.signal_rx.clone();
                Self::spawn_video_tasks(id.clone(), frame_rx, signal_rx, event_tx.clone(), cx);
                (first, Vec::new(), Some(player))
            }
        };

        if settings.kind == MediaOverlayKind::Image
            && let Some(duration_ms) = settings.duration_ms
        {
            cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(duration_ms))
                    .await;
                let _ = this.update(cx, |view, cx| {
                    view.start_fade_out("timeout", cx);
                });
            })
            .detach();
        }

        OverlayView {
            id,
            settings,
            window_size,
            natural_size,
            current_image,
            extra_images,
            video_player,
            frame_count: 1,
            fade_factor: 1.0,
            fading_out: false,
            event_tx,
        }
    }

    fn spawn_gif_animation(frames: Vec<(Arc<RenderImage>, Duration)>, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let mut idx = 0usize;
            loop {
                let delay = frames[idx].1;
                cx.background_executor().timer(delay).await;
                idx = (idx + 1) % frames.len();
                let next_img = Arc::clone(&frames[idx].0);
                if this
                    .update(cx, |view, cx| {
                        view.current_image = next_img;
                        view.frame_count += 1;
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }

    fn spawn_video_tasks(
        id: String,
        frame_rx: async_channel::Receiver<crate::decode::VideoFrameData>,
        signal_rx: async_channel::Receiver<VideoSignal>,
        event_tx: async_channel::Sender<ViewEvent>,
        cx: &mut Context<Self>,
    ) {
        cx.spawn(async move |this, cx| {
            while let Ok((_w, _h, buf)) = frame_rx.recv().await {
                let next_image =
                    Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buf), 1)));
                let res = this.update(cx, |view, cx| {
                    let old_image = std::mem::replace(&mut view.current_image, next_image);
                    view.frame_count += 1;
                    // Immediately evict previous video frame from GPUI's WgpuAtlas so VRAM/RAM
                    // usage stays strictly bounded.
                    cx.drop_image(old_image, None);
                    cx.notify();
                });
                if res.is_err() {
                    break;
                }
            }
        })
        .detach();

        cx.spawn(async move |_this, _cx| {
            while let Ok(sig) = signal_rx.recv().await {
                match sig {
                    VideoSignal::Ended => {
                        let _ = event_tx
                            .send(ViewEvent::VideoEnded { id: id.clone() })
                            .await;
                    }
                    VideoSignal::Error(message) => {
                        let _ = event_tx
                            .send(ViewEvent::VideoError {
                                id: id.clone(),
                                message,
                            })
                            .await;
                    }
                }
            }
        })
        .detach();
    }

    pub fn start_fade_out(&mut self, reason: &'static str, cx: &mut Context<Self>) {
        if self.fading_out {
            return;
        }
        self.fading_out = true;
        let id = self.id.clone();
        let event_tx = self.event_tx.clone();
        cx.spawn(async move |this, cx| {
            for step in 1..=FADE_OUT_STEPS {
                cx.background_executor()
                    .timer(Duration::from_millis(FADE_OUT_STEP_MS))
                    .await;
                let next_factor = 1.0 - (step as f32 / FADE_OUT_STEPS as f32);
                if this
                    .update(cx, |view, cx| {
                        view.fade_factor = next_factor.max(0.0);
                        cx.notify();
                    })
                    .is_err()
                {
                    return;
                }
            }
            let _ = event_tx.send(ViewEvent::Dismissed { id, reason }).await;
        })
        .detach();
    }

    fn on_clicked(&mut self, cx: &mut Context<Self>) {
        if self.settings.click_through {
            return;
        }
        let _ = self.event_tx.try_send(ViewEvent::Clicked {
            id: self.id.clone(),
        });
        if self.settings.closes_on_click() {
            self.start_fade_out("click", cx);
        }
    }

    /// Stop media pipelines and return all `RenderImage` handles that must be evicted via
    /// `cx.drop_image(...)`.
    pub fn take_resources_for_teardown(&mut self) -> Vec<Arc<RenderImage>> {
        if let Some(mut player) = self.video_player.take() {
            player.stop();
        }
        let mut imgs = std::mem::take(&mut self.extra_images);
        imgs.push(Arc::clone(&self.current_image));
        imgs
    }
}

impl Render for OverlayView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let opacity = (self.settings.effective_opacity() * self.fade_factor).clamp(0.0, 1.0);

        if self.settings.kind == MediaOverlayKind::Fullscreen {
            let layout = tile_layout(self.natural_size, self.window_size);
            let positions = tile_positions(&layout);
            let mut container = div()
                .relative()
                .size_full()
                .overflow_hidden()
                .opacity(opacity);
            for pos in positions {
                container = container.child(
                    img(Arc::clone(&self.current_image))
                        .absolute()
                        .left(px(pos.x as f32))
                        .top(px(pos.y as f32))
                        .w(px(layout.width as f32))
                        .h(px(layout.height as f32))
                        .object_fit(ObjectFit::Fill),
                );
            }
            return container.into_any_element();
        }

        let (media_w, media_h) = if self.settings.height.is_some() {
            self.window_size
        } else {
            fit_media(
                self.natural_size,
                self.settings.width,
                self.settings.max_height,
            )
        };

        let mut root = div()
            .id("overlay-item")
            .size_full()
            .flex()
            .flex_col()
            .items_center()
            .overflow_hidden()
            .opacity(opacity);

        if !self.settings.click_through {
            if self.settings.closes_on_click() {
                root = root.cursor_pointer();
            }
            root = root.on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, _event, _window, cx| {
                    this.on_clicked(cx);
                }),
            );
        }

        root = root.child(
            img(Arc::clone(&self.current_image))
                .w(px(media_w as f32))
                .h(px(media_h as f32))
                .object_fit(ObjectFit::Contain)
                .rounded(px(12.0)),
        );

        if self.settings.kind == MediaOverlayKind::Image
            && self.settings.height.is_none()
            && let Some(caption) = self
                .settings
                .caption
                .as_ref()
                .filter(|c| !c.trim().is_empty())
        {
            root = root.child(
                div()
                    .mt(px(6.0))
                    .px(px(10.0))
                    .py(px(4.0))
                    .max_w_full()
                    .rounded(px(999.0))
                    .bg(rgba(0x00000099))
                    .text_color(white())
                    .text_size(px(13.0))
                    .line_height(px(18.0))
                    .text_center()
                    .child(caption.clone()),
            );
        }

        root.into_any_element()
    }
}

// ---------------------------------------------------------------------------
// OverlayManager
// ---------------------------------------------------------------------------

struct LiveOverlay {
    view: Entity<OverlayView>,
    window: WindowHandle<OverlayView>,
}

pub struct OverlayManager {
    backend: BackendMode,
    sink: EventSink,
    shaper: X11InputShaper,
    probe_result: Option<Result<(), String>>,
    overlays: HashMap<String, LiveOverlay>,
    /// IDs that recently self-closed (timeout / click / ended), so a follow-up `close` from
    /// `HelperBackend` receives `{"ev":"closed"}` cleanly instead of an unknown-id error.
    self_closed: HashSet<String>,
    event_tx: async_channel::Sender<ViewEvent>,
}

impl OverlayManager {
    pub fn new(
        backend: BackendMode,
        sink: EventSink,
        event_tx: async_channel::Sender<ViewEvent>,
    ) -> Self {
        Self {
            backend,
            sink,
            shaper: X11InputShaper::default(),
            probe_result: None,
            overlays: HashMap::new(),
            self_closed: HashSet::new(),
            event_tx,
        }
    }

    pub fn probe(&mut self, cx: &mut App) -> Result<(), String> {
        if let Some(res) = &self.probe_result {
            return res.clone();
        }
        let res = crate::windowing::probe_window(cx, self.backend, &mut self.shaper);
        self.probe_result = Some(res.clone());
        res
    }

    fn resolve_local_file(show: &ShowParams) -> Result<PathBuf, String> {
        let trimmed = show.file.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
        if let Some(url) = show.url.as_deref()
            && let Some(rest) = url.trim().strip_prefix("file://")
        {
            return Ok(PathBuf::from(rest));
        }
        Err("missing local 'file' path in show request".into())
    }

    pub fn show(&mut self, show: &ShowParams, seq: Option<u64>, cx: &mut App) {
        let path = match Self::resolve_local_file(show) {
            Ok(p) => p,
            Err(msg) => {
                self.sink.emit(Event::error(Some(&show.id), msg), seq);
                return;
            }
        };

        let loaded = if show.is_video() {
            VideoPlayer::open(
                Path::new(&path),
                show.effective_volume(),
                show.muted,
                show.loop_playback,
            )
            .map(LoadedMedia::Video)
        } else {
            decode_image(Path::new(&path)).map(LoadedMedia::Image)
        };

        let media = match loaded {
            Ok(m) => m,
            Err(msg) => {
                log_warn!("[{}] media load failed: {}", show.id, msg);
                self.sink.emit(Event::error(Some(&show.id), msg), seq);
                return;
            }
        };

        // Replace any existing overlay with the same ID silently before opening the new one.
        self.self_closed.remove(&show.id);
        if let Some(old) = self.overlays.remove(&show.id) {
            Self::teardown_live(old, cx);
        }

        let natural = media.natural_size();
        let settings = OverlaySettings::from_show(show, Some(natural));
        let (monitors, display_ids) = query_monitors(cx);
        let (options, win_w, win_h) =
            build_window_options(self.backend, &settings, &monitors, &display_ids);

        let click_through = settings.click_through;
        let backend = self.backend;
        let id = show.id.clone();
        let event_tx = self.event_tx.clone();
        let mut view_slot: Option<Entity<OverlayView>> = None;

        let window_res = cx.open_window(options, |window, cx| {
            apply_click_through(window, backend, &mut self.shaper, click_through);
            let entity = cx.new(|cx| {
                OverlayView::new(id.clone(), settings, (win_w, win_h), media, event_tx, cx)
            });
            view_slot = Some(entity.clone());
            entity
        });

        match (window_res, view_slot) {
            (Ok(window), Some(view)) => {
                self.overlays
                    .insert(show.id.clone(), LiveOverlay { view, window });
                self.sink.emit(
                    Event::Shown {
                        id: show.id.clone(),
                        width: win_w,
                        height: win_h,
                    },
                    seq,
                );
                self.sink.emit(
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
            (Err(err), maybe_view) => {
                if let Some(view) = maybe_view {
                    let imgs = view.update(cx, |v, _| v.take_resources_for_teardown());
                    for im in imgs {
                        cx.drop_image(im, None);
                    }
                }
                let msg = format!("failed to open overlay window '{}': {err}", show.id);
                log_error!("{msg}");
                self.sink.emit(Event::error(Some(&show.id), msg), seq);
            }
            _ => {}
        }
    }

    pub fn update(&mut self, id: &str, patch: &UpdatePatch, seq: Option<u64>, cx: &mut App) {
        let Some(live) = self.overlays.get_mut(id) else {
            self.sink.emit(
                Event::error(Some(id), format!("unknown overlay id '{id}'")),
                seq,
            );
            return;
        };

        let (monitors, display_ids) = query_monitors(cx);
        let prev_settings = live.view.read(cx).settings.clone();
        let mut next_settings = prev_settings.clone();
        next_settings.apply(patch);

        let geometry_changed = match self.backend {
            BackendMode::Wayland => {
                let a = plan_wayland(&prev_settings, &monitors);
                let b = plan_wayland(&next_settings, &monitors);
                a.layer != b.layer
                    || a.anchors != b.anchors
                    || a.margins != b.margins
                    || a.width != b.width
                    || a.height != b.height
                    || a.monitor_index != b.monitor_index
            }
            BackendMode::X11 => {
                let a = plan_x11(&prev_settings, &monitors);
                let b = plan_x11(&next_settings, &monitors);
                a.layer != b.layer
                    || a.x != b.x
                    || a.y != b.y
                    || a.width != b.width
                    || a.height != b.height
                    || a.monitor_index != b.monitor_index
            }
        };

        let click_through_changed = prev_settings.click_through != next_settings.click_through;
        let new_click_through = next_settings.click_through;

        if geometry_changed {
            let (options, win_w, win_h) =
                build_window_options(self.backend, &next_settings, &monitors, &display_ids);
            live.view.update(cx, |v, cx| {
                v.settings = next_settings;
                v.window_size = (win_w, win_h);
                cx.notify();
            });
            let shared_view = live.view.clone();
            let backend = self.backend;
            match cx.open_window(options, |window, _cx| {
                apply_click_through(window, backend, &mut self.shaper, new_click_through);
                shared_view
            }) {
                Ok(new_window) => {
                    let old_window = std::mem::replace(&mut live.window, new_window);
                    let _ = old_window.update(cx, |_, window, _| {
                        window.remove_window();
                    });
                }
                Err(err) => {
                    self.sink.emit(
                        Event::error(
                            Some(id),
                            format!("failed to recreate updated overlay window '{id}': {err}"),
                        ),
                        seq,
                    );
                    return;
                }
            }
        } else {
            live.view.update(cx, |v, cx| {
                v.settings = next_settings;
                cx.notify();
            });
            if click_through_changed {
                let backend = self.backend;
                let shaper = &mut self.shaper;
                let _ = live.window.update(cx, |_, window, _| {
                    apply_click_through(window, backend, shaper, new_click_through);
                });
            }
        }

        self.sink.emit(Event::Updated { id: id.to_owned() }, seq);
    }

    pub fn snapshot(&self, id: &str, seq: Option<u64>, cx: &App) {
        let Some(live) = self.overlays.get(id) else {
            self.sink.emit(
                Event::error(Some(id), format!("unknown overlay id '{id}'")),
                seq,
            );
            return;
        };
        let view = live.view.read(cx);
        let stats = pixel_stats(&view.current_image, view.frame_count);
        self.sink.emit(
            Event::Snapshot {
                id: id.to_owned(),
                width: stats.width,
                height: stats.height,
                frame_count: stats.frame_count,
                opaque: stats.opaque,
                distinct: stats.distinct,
                mean: stats.mean,
                teal_match: stats.teal_match,
            },
            seq,
        );
    }

    pub fn close(&mut self, id: &str, seq: Option<u64>, cx: &mut App) {
        if let Some(live) = self.overlays.remove(id) {
            self.self_closed.remove(id);
            Self::teardown_live(live, cx);
            self.sink.emit(Event::Closed { id: id.to_owned() }, seq);
        } else if self.self_closed.remove(id) {
            self.sink.emit(Event::Closed { id: id.to_owned() }, seq);
        } else {
            self.sink.emit(
                Event::error(Some(id), format!("unknown overlay id '{id}'")),
                seq,
            );
        }
    }

    pub fn close_all(&mut self, seq: Option<u64>, cx: &mut App) {
        self.self_closed.clear();
        let mut ids: Vec<String> = self.overlays.keys().cloned().collect();
        ids.sort();
        for id in ids {
            if let Some(live) = self.overlays.remove(&id) {
                Self::teardown_live(live, cx);
                self.sink.emit(Event::Closed { id }, None);
            }
        }
        self.sink.emit(Event::Ok, seq);
    }

    pub fn shutdown_all(&mut self, cx: &mut App) {
        self.self_closed.clear();
        for (_, live) in self.overlays.drain() {
            Self::teardown_live(live, cx);
        }
    }

    pub fn handle_view_event(&mut self, ev: ViewEvent, cx: &mut App) {
        match ev {
            ViewEvent::Clicked { id } => {
                if self.overlays.contains_key(&id) {
                    self.sink.emit(
                        Event::Message {
                            id: id.clone(),
                            payload: serde_json::json!({
                                "type": "clicked",
                                "id": id,
                            }),
                        },
                        None,
                    );
                }
            }
            ViewEvent::Dismissed { id, reason } => {
                if let Some(live) = self.overlays.remove(&id) {
                    Self::teardown_live(live, cx);
                    self.self_closed.insert(id.clone());
                    self.sink.emit(
                        Event::Message {
                            id: id.clone(),
                            payload: serde_json::json!({
                                "type": "closed",
                                "id": id,
                                "reason": reason,
                            }),
                        },
                        None,
                    );
                }
            }
            ViewEvent::VideoEnded { id } => {
                let Some(closes) = self
                    .overlays
                    .get(&id)
                    .map(|l| l.view.read(cx).settings.closes_on_end())
                else {
                    return;
                };
                self.sink.emit(
                    Event::Message {
                        id: id.clone(),
                        payload: serde_json::json!({
                            "type": "ended",
                            "id": id,
                        }),
                    },
                    None,
                );
                if closes && let Some(live) = self.overlays.remove(&id) {
                    Self::teardown_live(live, cx);
                    self.self_closed.insert(id.clone());
                    self.sink.emit(
                        Event::Message {
                            id: id.clone(),
                            payload: serde_json::json!({
                                "type": "closed",
                                "id": id,
                                "reason": "ended",
                            }),
                        },
                        None,
                    );
                }
            }
            ViewEvent::VideoError { id, message } => {
                if let Some(live) = self.overlays.remove(&id) {
                    Self::teardown_live(live, cx);
                    self.self_closed.insert(id.clone());
                    self.sink.emit(
                        Event::Message {
                            id: id.clone(),
                            payload: serde_json::json!({
                                "type": "error",
                                "id": id,
                                "message": message,
                            }),
                        },
                        None,
                    );
                    self.sink.emit(
                        Event::Message {
                            id: id.clone(),
                            payload: serde_json::json!({
                                "type": "closed",
                                "id": id,
                                "reason": "error",
                            }),
                        },
                        None,
                    );
                }
            }
        }
    }

    fn teardown_live(live: LiveOverlay, cx: &mut App) {
        let images = live.view.update(cx, |v, _| v.take_resources_for_teardown());
        for image in images {
            cx.drop_image(image, None);
        }
        let _ = live.window.update(cx, |_, window, _| {
            window.remove_window();
        });
    }
}
