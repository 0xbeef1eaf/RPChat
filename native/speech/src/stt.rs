//! Speech-to-text: NVIDIA Parakeet TDT 0.6B v3 (int8, 25 European languages) through transcribe-rs.

use std::path::Path;

use anyhow::{anyhow, Result};
use transcribe_rs::onnx::parakeet::ParakeetModel;
use transcribe_rs::onnx::Quantization;
use transcribe_rs::{SpeechModel, TranscribeOptions};

use crate::{audio, log, models};

const RATE: u32 = 16_000;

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
        let r = self.model.transcribe(&samples, &opts).map_err(|e| anyhow!("transcribing: {e}"))?;
        Ok(Transcript { text: r.text.trim().to_string(), language: language.map(str::to_owned), duration_ms })
    }
}
