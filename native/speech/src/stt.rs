//! Speech-to-text: NVIDIA Parakeet TDT 0.6B v3 (int8, 25 European languages) through transcribe-rs.
//!
//! Parakeet's encoder only takes so much audio at once: a recording of several minutes fails inside
//! ONNX Runtime (a broadcast error in the attention). So audio longer than `MAX_CHUNK_SECS` is cut
//! into pieces at the quietest moment near each cut (a pause, ideally), each piece is transcribed
//! on its own, and the texts are joined in order.

use std::ops::Range;
use std::path::Path;

use anyhow::{anyhow, Result};
use transcribe_rs::onnx::parakeet::ParakeetModel;
use transcribe_rs::onnx::Quantization;
use transcribe_rs::{SpeechModel, TranscribeOptions};

use crate::{audio, log, models};

const RATE: u32 = 16_000;
/// The longest piece the model is given; clips this long transcribe fine whole.
const MAX_CHUNK_SECS: f32 = 28.0;
/// A cut lands no earlier than this into the piece (it looks for a pause between here and the max).
const MIN_CHUNK_SECS: f32 = 20.0;
/// Never leave a last piece shorter than this.
const MIN_TAIL_SECS: f32 = 2.0;
/// The window the loudness is measured over when looking for a pause.
const FRAME_SECS: f32 = 0.03;

pub struct Transcript {
    pub text: String,
    pub language: Option<String>,
    pub duration_ms: u64,
}

pub struct Stt {
    model: ParakeetModel,
}

impl Stt {
    pub fn load(config: &models::Config) -> Result<Self> {
        models::ensure(config, &models::stt_files(config))?;
        log("loading Parakeet TDT 0.6B v3 (int8)");
        let model = ParakeetModel::load(&config.stt_dir(), &Quantization::Int8).map_err(|e| anyhow!("loading Parakeet: {e}"))?;
        Ok(Stt { model })
    }

    pub fn transcribe(&mut self, file: &str, language: Option<&str>) -> Result<Transcript> {
        let samples = audio::load(Path::new(file), RATE)?;
        let duration_ms = samples.len() as u64 * 1000 / RATE as u64;
        if samples.is_empty() {
            return Ok(Transcript { text: String::new(), language: None, duration_ms });
        }
        let opts = TranscribeOptions { language: language.map(str::to_owned), ..Default::default() };
        let chunks = chunk_ranges(&samples, RATE);
        if chunks.len() > 1 {
            log(format!("transcribing {:.0} s in {} pieces", samples.len() as f32 / RATE as f32, chunks.len()));
        }
        let model = &mut self.model;
        let text = transcribe_chunks(&samples, &chunks, |piece| {
            model.transcribe(piece, &opts).map(|r| r.text).map_err(|e| anyhow!("transcribing: {e}"))
        })?;
        Ok(Transcript { text, language: language.map(str::to_owned), duration_ms })
    }
}

/// Transcribes each range of `samples` in order and joins the non-empty texts with a space.
fn transcribe_chunks(samples: &[f32], chunks: &[Range<usize>], mut run: impl FnMut(&[f32]) -> Result<String>) -> Result<String> {
    let mut texts = Vec::with_capacity(chunks.len());
    for range in chunks {
        let text = run(&samples[range.clone()])?;
        let text = text.trim();
        if !text.is_empty() {
            texts.push(text.to_string());
        }
    }
    Ok(texts.join(" "))
}

/// Splits audio into back-to-back ranges no longer than `MAX_CHUNK_SECS`, each cut placed at the
/// quietest frame between `MIN_CHUNK_SECS` and `MAX_CHUNK_SECS` into the piece. Short audio is one range.
fn chunk_ranges(samples: &[f32], rate: u32) -> Vec<Range<usize>> {
    let secs = |s: f32| (s * rate as f32) as usize;
    let (max, min, tail, frame) = (secs(MAX_CHUNK_SECS), secs(MIN_CHUNK_SECS), secs(MIN_TAIL_SECS), secs(FRAME_SECS).max(1));
    let mut out = Vec::new();
    let mut start = 0;
    while samples.len() - start > max {
        // Search [start+min, start+max), but leave at least `tail` behind the cut.
        let lo = start + min;
        let hi = (start + max).min(samples.len() - tail);
        let mut cut = hi;
        let mut quietest = f32::MAX;
        let mut at = lo;
        while at + frame <= hi {
            let energy = samples[at..at + frame].iter().map(|s| s * s).sum::<f32>();
            if energy < quietest {
                quietest = energy;
                cut = at + frame / 2;
            }
            at += frame;
        }
        out.push(start..cut);
        start = cut;
    }
    out.push(start..samples.len());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `secs` of a 220 Hz tone, then `gap` of silence, repeated.
    fn speech_with_pauses(total: f32, talk: f32, gap: f32) -> Vec<f32> {
        let n = (total * RATE as f32) as usize;
        let period = talk + gap;
        (0..n)
            .map(|i| {
                let t = i as f32 / RATE as f32;
                if t % period < talk {
                    (t * 220.0 * std::f32::consts::TAU).sin() * 0.5
                } else {
                    0.0
                }
            })
            .collect()
    }

    fn assert_tiles(ranges: &[Range<usize>], len: usize) {
        assert_eq!(ranges.first().unwrap().start, 0);
        assert_eq!(ranges.last().unwrap().end, len);
        for w in ranges.windows(2) {
            assert_eq!(w[0].end, w[1].start, "ranges are back to back");
        }
        let max = (MAX_CHUNK_SECS * RATE as f32) as usize;
        for r in ranges {
            assert!(r.len() <= max, "a piece of {} s", r.len() as f32 / RATE as f32);
            assert!(!r.is_empty());
        }
    }

    #[test]
    fn short_audio_is_one_piece() {
        let s = speech_with_pauses(27.0, 4.0, 0.5);
        assert_eq!(chunk_ranges(&s, RATE), vec![0..s.len()]);
    }

    #[test]
    fn long_audio_is_cut_in_pauses() {
        // Five minutes: 7 s of talk, 0.8 s pause.
        let s = speech_with_pauses(300.0, 7.0, 0.8);
        let ranges = chunk_ranges(&s, RATE);
        assert!(ranges.len() >= 11, "{} pieces", ranges.len());
        assert_tiles(&ranges, s.len());
        for r in &ranges[..ranges.len() - 1] {
            let cut = r.end;
            assert!(s[cut.saturating_sub(100)..cut + 100].iter().all(|x| *x == 0.0), "cut at {} s is not in a pause", cut as f32 / RATE as f32);
        }
    }

    #[test]
    fn long_audio_without_pauses_is_still_cut() {
        let s = speech_with_pauses(95.0, 1000.0, 0.0);
        let ranges = chunk_ranges(&s, RATE);
        assert_tiles(&ranges, s.len());
        assert!(ranges.len() >= 4);
        // The last piece is never a sliver.
        assert!(ranges.last().unwrap().len() >= (MIN_TAIL_SECS * RATE as f32) as usize);
    }

    #[test]
    fn pieces_are_joined_in_order() {
        let s = speech_with_pauses(120.0, 5.0, 1.0);
        let ranges = chunk_ranges(&s, RATE);
        let mut seen = Vec::new();
        let text = transcribe_chunks(&s, &ranges, |piece| {
            // Find which range this piece is by its pointer.
            let at = (piece.as_ptr() as usize - s.as_ptr() as usize) / std::mem::size_of::<f32>();
            seen.push(at);
            let i = ranges.iter().position(|r| r.start == at).unwrap();
            Ok(if i == 1 { "  ".into() } else { format!(" part{i} ") })
        })
        .unwrap();
        assert_eq!(seen, ranges.iter().map(|r| r.start).collect::<Vec<_>>());
        let want = (0..ranges.len()).filter(|i| *i != 1).map(|i| format!("part{i}")).collect::<Vec<_>>().join(" ");
        assert_eq!(text, want);
    }

    #[test]
    fn a_failing_piece_fails_the_whole() {
        let s = speech_with_pauses(60.0, 5.0, 1.0);
        let ranges = chunk_ranges(&s, RATE);
        let mut calls = 0;
        let r = transcribe_chunks(&s, &ranges, |_| {
            calls += 1;
            if calls == 2 { Err(anyhow!("boom")) } else { Ok("x".into()) }
        });
        assert!(r.is_err());
        assert_eq!(calls, 2);
    }
}
