//! Image & GStreamer video decoding into GPUI `RenderImage` BGRA frames, plus
//! `RenderImage` pixel statistics for the `snapshot` verification op.

use std::fs;
use std::io::Cursor;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use gpui::RenderImage;
use gstreamer::prelude::*;
use gstreamer_video::prelude::*;
use image::codecs::{gif::GifDecoder, webp::WebPDecoder};
use image::{AnimationDecoder, DynamicImage, Frame, ImageBuffer, ImageFormat, Rgba};
use smallvec::SmallVec;

// ---------------------------------------------------------------------------
// Image decoding (RGBA -> BGRA)
// ---------------------------------------------------------------------------

pub struct DecodedImage {
    pub render_image: Arc<RenderImage>,
    pub natural_width: u32,
    pub natural_height: u32,
    /// Per-frame single-frame `RenderImage`s + frame delays for animated GIF/WebP,
    /// allowing unfocused `LayerShell` / `PopUp` overlay surfaces to animate smoothly.
    pub anim_frames: Vec<(Arc<RenderImage>, Duration)>,
}

fn rgba_to_bgra_in_place(buf: &mut ImageBuffer<Rgba<u8>, Vec<u8>>) {
    for px in buf.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
    }
}

/// Decode a static or animated image file (PNG, JPEG, GIF, WebP, BMP, ICO, TIFF) into BGRA
/// `RenderImage` frames.
pub fn decode_image(path: &Path) -> Result<DecodedImage, String> {
    let bytes =
        fs::read(path).map_err(|e| format!("failed to read image '{}': {e}", path.display()))?;
    let format = image::guess_format(&bytes)
        .or_else(|_| ImageFormat::from_path(path))
        .map_err(|e| format!("unsupported image format '{}': {e}", path.display()))?;

    let frames: SmallVec<[Frame; 1]> = match format {
        ImageFormat::Gif => {
            let decoder = GifDecoder::new(Cursor::new(&bytes))
                .map_err(|e| format!("GIF decode failed '{}': {e}", path.display()))?;
            let mut out = SmallVec::new();
            for mut frame in decoder.into_frames().flatten() {
                rgba_to_bgra_in_place(frame.buffer_mut());
                out.push(frame);
            }
            if out.is_empty() {
                return Err(format!(
                    "GIF '{}' contained no valid frames",
                    path.display()
                ));
            }
            out
        }
        ImageFormat::WebP => {
            let mut decoder = WebPDecoder::new(Cursor::new(&bytes))
                .map_err(|e| format!("WebP decode failed '{}': {e}", path.display()))?;
            if decoder.has_animation() {
                let _ = decoder.set_background_color(Rgba([0, 0, 0, 0]));
                let mut out = SmallVec::new();
                for mut frame in decoder.into_frames().flatten() {
                    rgba_to_bgra_in_place(frame.buffer_mut());
                    out.push(frame);
                }
                if out.is_empty() {
                    return Err(format!(
                        "animated WebP '{}' contained no valid frames",
                        path.display()
                    ));
                }
                out
            } else {
                let mut rgba = DynamicImage::from_decoder(decoder)
                    .map_err(|e| format!("WebP decode failed '{}': {e}", path.display()))?
                    .into_rgba8();
                rgba_to_bgra_in_place(&mut rgba);
                SmallVec::from_elem(Frame::new(rgba), 1)
            }
        }
        other => {
            let mut rgba = image::load_from_memory_with_format(&bytes, other)
                .map_err(|e| format!("image decode failed '{}': {e}", path.display()))?
                .into_rgba8();
            rgba_to_bgra_in_place(&mut rgba);
            SmallVec::from_elem(Frame::new(rgba), 1)
        }
    };

    let (natural_width, natural_height) = frames[0].buffer().dimensions();
    if natural_width == 0 || natural_height == 0 {
        return Err(format!("image '{}' has zero dimensions", path.display()));
    }

    let anim_frames = if frames.len() > 1 {
        frames
            .iter()
            .map(|f| {
                let delay = Duration::from(f.delay()).max(Duration::from_millis(16));
                let single = Arc::new(RenderImage::new(SmallVec::from_elem(
                    Frame::new(f.buffer().clone()),
                    1,
                )));
                (single, delay)
            })
            .collect()
    } else {
        Vec::new()
    };

    let render_image = Arc::new(RenderImage::new(frames));
    Ok(DecodedImage {
        render_image,
        natural_width,
        natural_height,
        anim_frames,
    })
}

// ---------------------------------------------------------------------------
// Snapshot pixel statistics (BGRA channel order!)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct PixelStats {
    pub width: u32,
    pub height: u32,
    pub frame_count: u64,
    pub opaque: u64,
    pub distinct: usize,
    pub mean: [f64; 3],
    pub teal_match: f64,
}

/// Compute snapshot pixel statistics from frame 0 of a GPUI `RenderImage`.
///
/// `RenderImage` stores `[B, G, R, A]` bytes (`b = px[0], g = px[1], r = px[2], a = px[3]`).
pub fn pixel_stats(render_image: &RenderImage, frame_count: u64) -> PixelStats {
    let size = render_image.size(0);
    let width = i32::from(size.width).max(0) as u32;
    let height = i32::from(size.height).max(0) as u32;
    let Some(bytes) = render_image.as_bytes(0) else {
        return PixelStats {
            width,
            height,
            frame_count,
            opaque: 0,
            distinct: 0,
            mean: [0.0, 0.0, 0.0],
            teal_match: 0.0,
        };
    };

    let mut seen = [false; 4096];
    let mut opaque: u64 = 0;
    let mut sum_r: u64 = 0;
    let mut sum_g: u64 = 0;
    let mut sum_b: u64 = 0;
    let mut teal_hits: u64 = 0;

    for &[b, g, r, a] in bytes.as_chunks::<4>().0 {
        if a >= 200 {
            opaque += 1;
            let q = (((r as usize) >> 4) << 8) | (((g as usize) >> 4) << 4) | ((b as usize) >> 4);
            seen[q] = true;
            sum_r += r as u64;
            sum_g += g as u64;
            sum_b += b as u64;
            if (r as i32 - 0x2a).abs() <= 40
                && (g as i32 - 0x9d).abs() <= 40
                && (b as i32 - 0x8f).abs() <= 40
            {
                teal_hits += 1;
            }
        }
    }

    let distinct = seen.iter().filter(|&&present| present).count();
    let (mean, teal_match) = if opaque > 0 {
        let denom = opaque as f64;
        (
            [
                sum_r as f64 / denom,
                sum_g as f64 / denom,
                sum_b as f64 / denom,
            ],
            teal_hits as f64 / denom,
        )
    } else {
        ([0.0, 0.0, 0.0], 0.0)
    };

    PixelStats {
        width,
        height,
        frame_count,
        opaque,
        distinct,
        mean,
        teal_match,
    }
}

// ---------------------------------------------------------------------------
// GStreamer video decoding (`playbin` + BGRA `AppSink`)
// ---------------------------------------------------------------------------

pub type VideoFrameData = (u32, u32, ImageBuffer<Rgba<u8>, Vec<u8>>);

#[derive(Debug, Clone)]
pub enum VideoSignal {
    Ended,
    Error(String),
}

/// Build a `file://` URI from a canonicalized filesystem path with RFC 3986 percent-encoding.
pub fn file_uri_for_path(path: &Path) -> Result<String, String> {
    let canonical = fs::canonicalize(path)
        .map_err(|e| format!("failed to canonicalize '{}': {e}", path.display()))?;
    Ok(percent_encode_unix_path(canonical.as_os_str().as_bytes()))
}

fn percent_encode_unix_path(raw: &[u8]) -> String {
    let mut uri = String::with_capacity("file://".len() + raw.len() + 16);
    uri.push_str("file://");
    for &b in raw {
        if matches!(
            b,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/'
        ) {
            uri.push(b as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(&mut uri, "%{b:02X}");
        }
    }
    uri
}

/// Extract a tightly packed BGRA `ImageBuffer` from a GStreamer `Sample`, stripping row-stride
/// padding whenever `stride != width * 4`.
pub fn extract_bgra_sample(sample: &gstreamer::Sample) -> Result<VideoFrameData, String> {
    let caps = sample.caps().ok_or("video sample has no caps")?;
    let info = gstreamer_video::VideoInfo::from_caps(caps)
        .map_err(|e| format!("invalid video caps: {e}"))?;
    let buffer = sample.buffer().ok_or("video sample has no buffer")?;
    let frame = gstreamer_video::VideoFrameRef::from_buffer_ref_readable(buffer, &info)
        .map_err(|e| format!("failed to map video frame readable: {e}"))?;

    let width = frame.width();
    let height = frame.height();
    if width == 0 || height == 0 {
        return Err("decoded video frame has zero dimensions".into());
    }
    let stride = frame.plane_stride()[0] as usize;
    let row_bytes = (width as usize) * 4;
    let plane = frame
        .plane_data(0)
        .map_err(|e| format!("failed to read video plane 0: {e}"))?;

    let packed = if stride == row_bytes && plane.len() >= row_bytes * (height as usize) {
        plane[..row_bytes * (height as usize)].to_vec()
    } else {
        let mut out = Vec::with_capacity(row_bytes * (height as usize));
        for row in 0usize..(height as usize) {
            let start = row.checked_mul(stride).ok_or("video stride overflow")?;
            let end = start + row_bytes;
            if end > plane.len() {
                return Err(format!(
                    "video plane truncated at row {row}: need {end} bytes, got {}",
                    plane.len()
                ));
            }
            out.extend_from_slice(&plane[start..end]);
        }
        out
    };

    let buf = ImageBuffer::<Rgba<u8>, Vec<u8>>::from_raw(width, height, packed)
        .ok_or_else(|| "failed to build BGRA ImageBuffer from packed bytes".to_owned())?;
    Ok((width, height, buf))
}

fn make_fakesink() -> Result<gstreamer::Element, String> {
    gstreamer::ElementFactory::make("fakesink")
        .property("sync", true)
        .build()
        .map_err(|e| format!("failed to create GStreamer fakesink: {e}"))
}

fn drain_bus_error(bus: Option<&gstreamer::Bus>) -> Option<String> {
    let bus = bus?;
    while let Some(msg) = bus.pop() {
        if let gstreamer::MessageView::Error(err) = msg.view() {
            let dbg = err.debug().unwrap_or_default();
            return Some(if dbg.is_empty() {
                err.error().to_string()
            } else {
                format!("{} ({dbg})", err.error())
            });
        }
    }
    None
}

pub struct VideoPlayer {
    playbin: gstreamer::Element,
    stop_flag: Arc<AtomicBool>,
    bus_thread: Option<JoinHandle<()>>,
    pub natural_width: u32,
    pub natural_height: u32,
    pub initial_image: Arc<RenderImage>,
    pub frame_rx: async_channel::Receiver<VideoFrameData>,
    pub signal_rx: async_channel::Receiver<VideoSignal>,
}

impl VideoPlayer {
    pub fn open(
        path: &Path,
        volume: f64,
        muted: bool,
        loop_playback: bool,
    ) -> Result<Self, String> {
        gstreamer::init().map_err(|e| format!("GStreamer init failed: {e}"))?;

        let uri = file_uri_for_path(path)?;
        let playbin = gstreamer::ElementFactory::make("playbin")
            .property("uri", &uri)
            .build()
            .map_err(|e| {
                format!("failed to create GStreamer playbin (is gst-plugins-base installed?): {e}")
            })?;

        let caps = gstreamer_video::VideoCapsBuilder::new()
            .format(gstreamer_video::VideoFormat::Bgra)
            .build();
        let appsink = gstreamer_app::AppSink::builder()
            .caps(&caps)
            .max_buffers(2)
            .drop(true)
            .build();
        appsink.set_property("sync", true);
        playbin.set_property("video-sink", &appsink);

        let want_silent = muted || !volume.is_finite() || volume <= 0.0;
        if want_silent {
            let fake = make_fakesink()?;
            playbin.set_property("audio-sink", &fake);
            playbin.set_property("mute", true);
            playbin.set_property("volume", 0.0f64);
        } else {
            if let Ok(auto_audio) = gstreamer::ElementFactory::make("autoaudiosink").build() {
                playbin.set_property("audio-sink", &auto_audio);
            }
            playbin.set_property("volume", volume.clamp(0.0, 1.0));
            playbin.set_property("mute", false);
        }

        // Preroll to Paused so we know the exact natural dimensions and frame 0 before opening
        // a window. If audio device initialisation fails (e.g. headless CI), fall back to fakesink.
        let preroll_timeout = gstreamer::ClockTime::from_seconds(3);
        let mut prerolled = playbin.set_state(gstreamer::State::Paused).is_ok()
            && matches!(
                playbin.state(Some(preroll_timeout)),
                (
                    Ok(_),
                    gstreamer::State::Paused | gstreamer::State::Playing,
                    _
                )
            );

        if !prerolled && !want_silent {
            log_warn!(
                "audio sink preroll failed for '{}'; retrying with silent fakesink",
                path.display()
            );
            let _ = playbin.set_state(gstreamer::State::Null);
            let _ = drain_bus_error(playbin.bus().as_ref());
            let fake = make_fakesink()?;
            playbin.set_property("audio-sink", &fake);
            playbin.set_property("mute", true);
            prerolled = playbin.set_state(gstreamer::State::Paused).is_ok()
                && matches!(
                    playbin.state(Some(preroll_timeout)),
                    (
                        Ok(_),
                        gstreamer::State::Paused | gstreamer::State::Playing,
                        _
                    )
                );
        }

        if !prerolled {
            let detail = drain_bus_error(playbin.bus().as_ref())
                .unwrap_or_else(|| "pipeline timed out or failed to reach Paused".to_owned());
            let _ = playbin.set_state(gstreamer::State::Null);
            return Err(format!(
                "failed to preroll video '{}': {detail}",
                path.display()
            ));
        }

        let preroll_sample = appsink.pull_preroll().map_err(|e| {
            let detail = drain_bus_error(playbin.bus().as_ref()).unwrap_or_else(|| e.to_string());
            let _ = playbin.set_state(gstreamer::State::Null);
            format!(
                "failed to pull preroll frame from '{}': {detail}",
                path.display()
            )
        })?;

        let (natural_width, natural_height, initial_buf) =
            match extract_bgra_sample(&preroll_sample) {
                Ok(v) => v,
                Err(e) => {
                    let _ = playbin.set_state(gstreamer::State::Null);
                    return Err(e);
                }
            };

        let initial_image = Arc::new(RenderImage::new(SmallVec::from_elem(
            Frame::new(initial_buf),
            1,
        )));

        let (frame_tx, frame_rx) = async_channel::bounded::<VideoFrameData>(2);
        let frame_rx_drop = frame_rx.clone();
        let (signal_tx, signal_rx) = async_channel::unbounded::<VideoSignal>();

        appsink.set_callbacks(
            gstreamer_app::AppSinkCallbacks::builder()
                .new_sample(move |sink| {
                    let sample = sink.pull_sample().map_err(|_| gstreamer::FlowError::Eos)?;
                    if let Ok(frame_data) = extract_bgra_sample(&sample) {
                        if frame_tx.is_full() {
                            let _ = frame_rx_drop.try_recv();
                        }
                        let _ = frame_tx.try_send(frame_data);
                    }
                    Ok(gstreamer::FlowSuccess::Ok)
                })
                .build(),
        );

        let stop_flag = Arc::new(AtomicBool::new(false));
        let bus_thread = if let Some(bus) = playbin.bus() {
            let stop_clone = Arc::clone(&stop_flag);
            let playbin_clone = playbin.clone();
            Some(
                thread::Builder::new()
                    .name("gst-bus-watch".into())
                    .spawn(move || {
                        while !stop_clone.load(Ordering::Relaxed) {
                            let Some(msg) = bus.timed_pop_filtered(
                                gstreamer::ClockTime::from_mseconds(50),
                                &[gstreamer::MessageType::Eos, gstreamer::MessageType::Error],
                            ) else {
                                continue;
                            };
                            if stop_clone.load(Ordering::Relaxed) {
                                break;
                            }
                            match msg.view() {
                                gstreamer::MessageView::Eos(_) => {
                                    if loop_playback {
                                        let _ = playbin_clone.seek_simple(
                                            gstreamer::SeekFlags::FLUSH
                                                | gstreamer::SeekFlags::KEY_UNIT,
                                            gstreamer::ClockTime::ZERO,
                                        );
                                    } else {
                                        let _ = signal_tx.send_blocking(VideoSignal::Ended);
                                        break;
                                    }
                                }
                                gstreamer::MessageView::Error(err) => {
                                    let text = match err.debug() {
                                        Some(d) if !d.is_empty() => {
                                            format!("{} ({d})", err.error())
                                        }
                                        _ => err.error().to_string(),
                                    };
                                    let _ = signal_tx.send_blocking(VideoSignal::Error(text));
                                    break;
                                }
                                _ => {}
                            }
                        }
                    })
                    .map_err(|e| {
                        let _ = playbin.set_state(gstreamer::State::Null);
                        format!("failed to spawn GStreamer bus watcher: {e}")
                    })?,
            )
        } else {
            None
        };

        if let Err(e) = playbin.set_state(gstreamer::State::Playing) {
            stop_flag.store(true, Ordering::SeqCst);
            let _ = playbin.set_state(gstreamer::State::Null);
            return Err(format!(
                "failed to start video playback '{}': {e}",
                path.display()
            ));
        }

        Ok(VideoPlayer {
            playbin,
            stop_flag,
            bus_thread,
            natural_width,
            natural_height,
            initial_image,
            frame_rx,
            signal_rx,
        })
    }

    pub fn stop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.frame_rx.close();
        self.signal_rx.close();
        let _ = self.playbin.set_state(gstreamer::State::Null);
        if let Some(handle) = self.bus_thread.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for VideoPlayer {
    fn drop(&mut self) {
        self.stop_flag.store(true, Ordering::SeqCst);
        self.frame_rx.close();
        self.signal_rx.close();
        let _ = self.playbin.set_state(gstreamer::State::Null);
        if let Some(handle) = self.bus_thread.take() {
            let _ = handle.join();
        }
    }
}

// ---------------------------------------------------------------------------
// Tests (unit + real media integration against examples/packs/luna/media/)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn repo_media(rel: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../examples/packs/luna/media")
            .join(rel)
    }

    #[test]
    fn percent_encodes_special_filesystem_characters() {
        let encoded = percent_encode_unix_path(b"/tmp/dir with spaces/clip #1%test?.webm");
        assert_eq!(
            encoded,
            "file:///tmp/dir%20with%20spaces/clip%20%231%25test%3F.webm"
        );
    }

    #[test]
    fn decodes_real_teal_card_png_into_bgra_and_matches_teal_stats() {
        let path = repo_media("images/teal-card.png");
        let decoded = decode_image(&path).expect("decode teal-card.png");
        assert!(decoded.natural_width > 0 && decoded.natural_height > 0);
        assert_eq!(decoded.render_image.frame_count(), 1);

        // Verify raw bytes are BGRA (#2a9d8f -> B=0x8f, G=0x9d, R=0x2a, A=0xff)
        let bytes = decoded.render_image.as_bytes(0).expect("frame 0 bytes");
        assert_eq!(
            bytes.len(),
            (decoded.natural_width * decoded.natural_height * 4) as usize
        );

        let stats = pixel_stats(&decoded.render_image, 1);
        assert_eq!(stats.width, decoded.natural_width);
        assert_eq!(stats.height, decoded.natural_height);
        assert_eq!(stats.frame_count, 1);
        assert!(stats.opaque > 0);
        assert!(
            stats.teal_match > 0.8,
            "expected teal_match > 0.8, got {} (mean={:?})",
            stats.teal_match,
            stats.mean
        );
        // R (~42) must be much smaller than G (~157) and B (~143); if RGBA were not swapped to
        // BGRA, R and B would be inverted and teal_match would fail!
        assert!(stats.mean[0] < 80.0 && stats.mean[1] > 120.0 && stats.mean[2] > 110.0);
    }

    #[test]
    fn gstreamer_prerolls_and_plays_real_testcard_webm_frames() {
        let path = repo_media("video/testcard.webm");
        let mut player =
            VideoPlayer::open(&path, 0.0, true, true).expect("open testcard.webm with GStreamer");
        assert!(player.natural_width > 0 && player.natural_height > 0);

        let initial_stats = pixel_stats(&player.initial_image, 1);
        assert_eq!(initial_stats.width, player.natural_width);
        assert_eq!(initial_stats.height, player.natural_height);
        assert!(
            initial_stats.opaque > 0,
            "preroll frame should have opaque pixels"
        );
        assert!(
            initial_stats.distinct >= 4,
            "testcard preroll frame should contain multiple colors, got {}",
            initial_stats.distinct
        );

        // Collect several frames in Playing state within a bounded timeout.
        let deadline = std::time::Instant::now() + Duration::from_secs(4);
        let mut received_frames = 0usize;
        let mut last_buf = None;
        while received_frames < 3 && std::time::Instant::now() < deadline {
            if let Ok((w, h, buf)) = player.frame_rx.try_recv() {
                assert_eq!((w, h), (player.natural_width, player.natural_height));
                assert_eq!(buf.as_raw().len(), (w * h * 4) as usize);
                last_buf = Some(buf);
                received_frames += 1;
            } else {
                thread::sleep(Duration::from_millis(20));
            }
        }
        assert!(
            received_frames >= 2,
            "expected GStreamer to advance multiple frames in Playing state, got {received_frames}"
        );
        if let Some(buf) = last_buf {
            let img = RenderImage::new(SmallVec::from_elem(Frame::new(buf), 1));
            let play_stats = pixel_stats(&img, (1 + received_frames) as u64);
            assert!(play_stats.distinct >= 4);
        }

        player.stop();
    }
}
