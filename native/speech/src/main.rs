//! rp-speech: the rpchat server's speech helper. Speech-to-text with Parakeet TDT (transcribe-rs), text-to-speech
//! with Chatterbox Turbo (ONNX Runtime). One JSON request per stdin line, one JSON answer per
//! stdout line, logs on stderr. The server (apps/server/src/speech.ts) starts it on demand and
//! stops it when idle.
//!
//! ```text
//! <- {"ready":true,"version":1}
//! -> {"id":1,"op":"transcribe","file":"/abs/voice.m4a","language":"en"?}
//! <- {"id":1,"ok":true,"text":"…","language":"en","durationMs":4200}
//! -> {"id":2,"op":"speak","text":"Oh [chuckle] hello.","reference":"/abs/ref.wav","out":"/abs/out.wav","seed":0?,"temperature":0.8?}
//!    or "parts":[{"text":"…","reference":"/abs/happy.wav"},{"text":"…","reference":"/abs/sad.wav"}] for moods
//! <- {"id":2,"ok":true,"file":"/abs/out.wav","durationMs":1800,"sampleRate":24000}
//! -> {"id":3,"op":"prepare","models":["stt","tts"]}     downloads what is missing
//! -> {"id":4,"op":"health"}
//! ```
//! A failure is `{"id":n,"ok":false,"error":"…"}`.

mod audio;
mod models;
mod sample;
mod stt;
mod text;
mod tts;

use std::io::{BufRead, Write};

use anyhow::{anyhow, Result};
use serde_json::{json, Map, Value};

pub const PROTOCOL_VERSION: u32 = 2;

pub fn log(msg: impl AsRef<str>) {
    eprintln!("[speech] {}", msg.as_ref());
}

struct Engines {
    config: models::Config,
    stt: Option<stt::Stt>,
    tts: Option<tts::Chatterbox>,
}

impl Engines {
    fn stt(&mut self) -> Result<&mut stt::Stt> {
        if self.stt.is_none() {
            self.stt = Some(stt::Stt::load(&self.config)?);
        }
        Ok(self.stt.as_mut().unwrap())
    }

    fn tts(&mut self) -> Result<&mut tts::Chatterbox> {
        if self.tts.is_none() {
            self.tts = Some(tts::Chatterbox::load(&self.config)?);
        }
        Ok(self.tts.as_mut().unwrap())
    }
}

/// What to say: `parts` ([{text, reference}], one mood each), or one `text` with one `reference`.
fn speak_parts(req: &Map<String, Value>) -> Result<Vec<tts::Part>> {
    let part = |p: &Map<String, Value>| -> Result<tts::Part> {
        let reference = str_arg(p, "reference").map_err(|_| anyhow!("Chatterbox needs a reference clip (the character's voice.reference)"))?;
        Ok(tts::Part { text: str_arg(p, "text")?.to_string(), reference: reference.to_string() })
    };
    match req.get("parts") {
        Some(Value::Array(items)) if !items.is_empty() => items
            .iter()
            .map(|v| v.as_object().ok_or_else(|| anyhow!("parts must be objects")).and_then(part))
            .collect(),
        Some(_) => Err(anyhow!("parts must be a non-empty array of {{text, reference}}")),
        None => Ok(vec![part(req)?]),
    }
}

fn str_arg<'a>(req: &'a Map<String, Value>, key: &str) -> Result<&'a str> {
    match req.get(key).and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => Ok(s),
        _ => Err(anyhow!("{key} must be a non-empty string")),
    }
}

fn handle(engines: &mut Engines, req: &Map<String, Value>) -> Result<Value> {
    let op = req.get("op").and_then(Value::as_str).unwrap_or("");
    match op {
        "health" => {
            let mut loaded = vec![];
            if engines.stt.is_some() {
                loaded.push("stt");
            }
            if engines.tts.is_some() {
                loaded.push("tts");
            }
            Ok(json!({ "version": PROTOCOL_VERSION, "loaded": loaded, "models": engines.config.dir.display().to_string() }))
        }
        "prepare" => {
            let wanted: Vec<String> = req
                .get("models")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                .unwrap_or_else(|| vec!["stt".into(), "tts".into()]);
            for w in &wanted {
                match w.as_str() {
                    "stt" => models::ensure(&engines.config, &models::stt_files(&engines.config))?,
                    "tts" => models::ensure(&engines.config, &models::tts_files(&engines.config))?,
                    other => return Err(anyhow!("unknown model set {other:?}")),
                };
            }
            Ok(json!({ "prepared": wanted }))
        }
        "transcribe" => {
            let file = str_arg(req, "file")?;
            let language = req.get("language").and_then(Value::as_str).filter(|s| !s.is_empty());
            let r = engines.stt()?.transcribe(file, language)?;
            Ok(json!({ "text": r.text, "language": r.language, "durationMs": r.duration_ms }))
        }
        "speak" => {
            let out = str_arg(req, "out")?;
            let parts = speak_parts(req)?;
            let mut sampling = sample::Sampling::default();
            if let Some(v) = req.get("repetitionPenalty").and_then(Value::as_f64).filter(|v| *v > 0.0) {
                sampling.repetition_penalty = v as f32;
            }
            if let Some(v) = req.get("temperature").and_then(Value::as_f64).filter(|v| *v >= 0.0) {
                sampling.temperature = v as f32;
            }
            if let Some(v) = req.get("seed").and_then(Value::as_u64) {
                sampling.seed = v;
            }
            let r = engines.tts()?.speak(&parts, out, &sampling)?;
            Ok(json!({ "file": out, "durationMs": r.duration_ms, "sampleRate": r.sample_rate }))
        }
        other => Err(anyhow!("unknown op {other:?}")),
    }
}

fn main() -> Result<()> {
    let config = models::Config::from_env()?;
    let mut engines = Engines { config, stt: None, tts: None };
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    writeln!(out, "{}", json!({ "ready": true, "version": PROTOCOL_VERSION }))?;
    out.flush()?;
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let answer = match serde_json::from_str::<Value>(&line) {
            Ok(Value::Object(req)) => {
                let id = req.get("id").cloned().unwrap_or(Value::Null);
                match handle(&mut engines, &req) {
                    Ok(Value::Object(mut m)) => {
                        m.insert("id".into(), id);
                        m.insert("ok".into(), Value::Bool(true));
                        Value::Object(m)
                    }
                    Ok(_) => json!({ "id": id, "ok": true }),
                    Err(err) => json!({ "id": id, "ok": false, "error": format!("{err:#}") }),
                }
            }
            Ok(_) => json!({ "id": null, "ok": false, "error": "a request is a JSON object" }),
            Err(err) => json!({ "id": null, "ok": false, "error": format!("bad request: {err}") }),
        };
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}
