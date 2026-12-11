//! Audio in (any common format, to mono f32 at a wanted rate) and out (16-bit mono wav).

use std::fs::File;
use std::path::Path;

use anyhow::{anyhow, Context, Result};
use rubato::{FftFixedIn, Resampler};
use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error as SymError;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

/// Decodes the first audio track, down-mixed to mono. Returns the samples and their rate.
pub fn decode(path: &Path) -> Result<(Vec<f32>, u32)> {
    let file = File::open(path).with_context(|| format!("open {}", path.display()))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .with_context(|| format!("unsupported audio file {}", path.display()))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow!("no audio track in {}", path.display()))?;
    let track_id = track.id;
    let mut decoder = symphonia::default::get_codecs().make(&track.codec_params, &DecoderOptions::default())?;
    let mut rate = track.codec_params.sample_rate.unwrap_or(0);
    let mut mono = Vec::new();
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SymError::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SymError::ResetRequired) => break,
            Err(e) => return Err(e.into()),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymError::DecodeError(_)) => continue,
            Err(e) => return Err(e.into()),
        };
        let spec = *decoded.spec();
        rate = spec.rate;
        let channels = spec.channels.count().max(1);
        let mut buf = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
        buf.copy_interleaved_ref(decoded);
        for frame in buf.samples().chunks(channels) {
            mono.push(frame.iter().sum::<f32>() / channels as f32);
        }
    }
    if rate == 0 {
        return Err(anyhow!("{} has no sample rate", path.display()));
    }
    Ok((mono, rate))
}

/// Band-limited resampling (FFT); a no-op when the rates match.
pub fn resample(samples: &[f32], from: u32, to: u32) -> Result<Vec<f32>> {
    if from == to || samples.is_empty() {
        return Ok(samples.to_vec());
    }
    const CHUNK: usize = 1024;
    let mut r = FftFixedIn::<f32>::new(from as usize, to as usize, CHUNK, 2, 1)?;
    let mut out = Vec::with_capacity(samples.len() * to as usize / from as usize + CHUNK);
    let mut pos = 0;
    while pos + r.input_frames_next() <= samples.len() {
        let n = r.input_frames_next();
        let chunk = r.process(&[&samples[pos..pos + n]], None)?;
        out.extend_from_slice(&chunk[0]);
        pos += n;
    }
    if pos < samples.len() {
        let chunk = r.process_partial(Some(&[&samples[pos..]]), None)?;
        out.extend_from_slice(&chunk[0]);
    }
    // Flush what the filter holds back.
    let tail = r.process_partial::<&[f32]>(None, None)?;
    out.extend_from_slice(&tail[0]);
    // The FFT resampler delays its output: drop the delay, keep the expected length.
    let delay = r.output_delay();
    let expected = (samples.len() as u64 * to as u64 / from as u64) as usize;
    let start = delay.min(out.len());
    let end = (start + expected).min(out.len());
    Ok(out[start..end].to_vec())
}

/// Mono audio at `rate`, from any file.
pub fn load(path: &Path, rate: u32) -> Result<Vec<f32>> {
    let (s, r) = decode(path)?;
    resample(&s, r, rate)
}

/// 16-bit mono wav. Returns the length in ms.
pub fn write_wav(path: &Path, samples: &[f32], rate: u32) -> Result<u64> {
    let spec = hound::WavSpec { channels: 1, sample_rate: rate, bits_per_sample: 16, sample_format: hound::SampleFormat::Int };
    let tmp = path.with_extension("wav.part");
    {
        let mut w = hound::WavWriter::create(&tmp, spec)?;
        for &s in samples {
            w.write_sample((s.clamp(-1.0, 1.0) * i16::MAX as f32) as i16)?;
        }
        w.finalize()?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(samples.len() as u64 * 1000 / rate as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_round_trip_and_resample() {
        let dir = std::env::temp_dir().join(format!("rp-speech-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.wav");
        let tone: Vec<f32> = (0..44100).map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 44100.0).sin() * 0.5).collect();
        assert_eq!(write_wav(&f, &tone, 44100).unwrap(), 1000);
        let (back, rate) = decode(&f).unwrap();
        assert_eq!(rate, 44100);
        assert_eq!(back.len(), 44100);
        let down = load(&f, 16000).unwrap();
        assert!((down.len() as i64 - 16000).abs() <= 1, "{}", down.len());
        let peak = down.iter().fold(0f32, |m, s| m.max(s.abs()));
        assert!(peak > 0.4 && peak < 0.6, "{peak}");
        std::fs::remove_dir_all(dir).ok();
    }
}
