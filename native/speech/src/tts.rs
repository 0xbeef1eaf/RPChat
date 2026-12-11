//! Text-to-speech: Chatterbox Turbo on ONNX Runtime, a port of the reference loop in
//! `ResembleAI/chatterbox-turbo-ONNX`'s model card. The voice comes from one reference clip per
//! character; its conditioning is computed once and cached. Tokens are sampled as upstream does, from a
//! generator seeded per piece, so a line in a voice gets the same delivery each time (the decoder
//! adds its own noise, so the waveform is not bit-identical). Paralinguistic tags (`[laugh]`, `[sigh]`…)
//! are part of the model's vocabulary and pass straight through.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{anyhow, bail, Context, Result};
use ort::session::Session;
use ort::value::{DynValue, Tensor};
use tokenizers::Tokenizer;

use crate::sample::{self, Rng, Sampling};
use crate::{audio, log, models, text};

pub const SAMPLE_RATE: u32 = 24_000;
const START_SPEECH_TOKEN: i64 = 6561;
const STOP_SPEECH_TOKEN: i64 = 6562;
const SILENCE_TOKEN: i64 = 4299;
const NUM_KV_HEADS: usize = 16;
const HEAD_DIM: usize = 64;
/// About 40 s of speech per piece (25 tokens a second); pieces are far shorter.
const MAX_NEW_TOKENS: usize = 1024;
/// Speech tokens allowed per text token (plain speech runs 4-6), plus headroom for tags.
const TOKENS_PER_TEXT_TOKEN: usize = 16;
const MIN_NEW_TOKENS: usize = 100;
/// Only this much of a reference clip is used.
const MAX_REFERENCE_SECONDS: usize = 10;
/// Pause between pieces, seconds.
const PIECE_PAUSE_S: f32 = 0.18;
/// Reference clips whose conditioning is kept.
const COND_CACHE: usize = 16;

type F32 = (Vec<usize>, Vec<f32>);
type I64 = (Vec<usize>, Vec<i64>);

/// A voice: what the speech encoder makes of a reference clip.
#[derive(Clone)]
struct Cond {
    cond_emb: F32,
    prompt_token: I64,
    speaker_embeddings: F32,
    speaker_features: F32,
}

/// A stretch of a line and the reference clip (the mood) it is said in.
pub struct Part {
    pub text: String,
    pub reference: String,
}

pub struct Spoken {
    pub duration_ms: u64,
    pub sample_rate: u32,
}

pub struct Chatterbox {
    encoder: Session,
    embed: Session,
    lm: Session,
    decoder: Session,
    tokenizer: Tokenizer,
    lm_past: Vec<String>,
    lm_logits: String,
    lm_present: Vec<String>,
    encoder_outputs: Vec<String>,
    conds: HashMap<PathBuf, (SystemTime, Cond)>,
}

fn f32_of(v: &DynValue) -> Result<F32> {
    let (shape, data) = v.try_extract_tensor::<f32>()?;
    Ok((shape.iter().map(|&d| d as usize).collect(), data.to_vec()))
}

fn i64_of(v: &DynValue) -> Result<I64> {
    let (shape, data) = v.try_extract_tensor::<i64>()?;
    Ok((shape.iter().map(|&d| d as usize).collect(), data.to_vec()))
}

fn tensor_f32((shape, data): F32) -> Result<DynValue> {
    Ok(Tensor::from_array((shape, data))?.into_dyn())
}

fn tensor_i64((shape, data): I64) -> Result<DynValue> {
    Ok(Tensor::from_array((shape, data))?.into_dyn())
}

impl Chatterbox {
    pub fn load(config: &models::Config) -> Result<Self> {
        models::ensure(config, &models::tts_files(config))?;
        log(format!("loading Chatterbox Turbo ({})", config.tts_precision));
        let [enc, emb, lm, dec] = models::turbo_graphs(config);
        let threads = config.threads;
        let encoder = models::session(&enc, threads)?;
        let embed = models::session(&emb, threads)?;
        let lm = models::session(&lm, threads)?;
        let decoder = models::session(&dec, threads)?;
        let tokenizer = Tokenizer::from_file(config.tts_dir().join("tokenizer.json")).map_err(|e| anyhow!("tokenizer: {e}"))?;
        let lm_past = lm.inputs().iter().map(|i| i.name().to_string()).filter(|n| n.contains("past_key_values")).collect::<Vec<_>>();
        let lm_logits = lm.outputs().first().map(|o| o.name().to_string()).ok_or_else(|| anyhow!("the language model has no outputs"))?;
        let lm_present = lm.outputs().iter().skip(1).map(|o| o.name().to_string()).collect::<Vec<_>>();
        if lm_past.len() != lm_present.len() {
            bail!("the language model has {} past inputs but {} present outputs", lm_past.len(), lm_present.len());
        }
        let encoder_outputs = encoder.outputs().iter().map(|o| o.name().to_string()).collect::<Vec<_>>();
        if encoder_outputs.len() != 4 {
            bail!("the speech encoder has {} outputs, expected 4", encoder_outputs.len());
        }
        Ok(Chatterbox { encoder, embed, lm, decoder, tokenizer, lm_past, lm_logits, lm_present, encoder_outputs, conds: HashMap::new() })
    }

    fn cond(&mut self, reference: &Path) -> Result<Cond> {
        let mtime = std::fs::metadata(reference).and_then(|m| m.modified()).with_context(|| format!("reference clip {}", reference.display()))?;
        if let Some((t, c)) = self.conds.get(reference) {
            if *t == mtime {
                return Ok(c.clone());
            }
        }
        let mut clip = audio::load(reference, SAMPLE_RATE)?;
        clip.truncate(SAMPLE_RATE as usize * MAX_REFERENCE_SECONDS);
        if clip.len() < SAMPLE_RATE as usize {
            bail!("the reference clip {} is shorter than a second", reference.display());
        }
        let n = clip.len();
        let outputs = self.encoder.run(vec![("audio_values", tensor_f32((vec![1, n], clip))?)])?;
        let get = |i: usize| outputs.get(&self.encoder_outputs[i]).ok_or_else(|| anyhow!("speech encoder output {i} missing"));
        let cond = Cond { cond_emb: f32_of(get(0)?)?, prompt_token: i64_of(get(1)?)?, speaker_embeddings: f32_of(get(2)?)?, speaker_features: f32_of(get(3)?)? };
        drop(outputs);
        if self.conds.len() >= COND_CACHE {
            self.conds.clear();
        }
        self.conds.insert(reference.to_path_buf(), (mtime, cond.clone()));
        Ok(cond)
    }

    fn embed(&mut self, ids: &[i64]) -> Result<F32> {
        let outputs = self.embed.run(vec![("input_ids", tensor_i64((vec![1, ids.len()], ids.to_vec()))?)])?;
        f32_of(&outputs[0])
    }

    /// One piece of text, as samples at [`SAMPLE_RATE`].
    fn generate(&mut self, piece: &str, cond: &Cond, sampling: &Sampling, rng: &mut Rng) -> Result<Vec<f32>> {
        let ids: Vec<i64> = self.tokenizer.encode(piece, true).map_err(|e| anyhow!("tokenizer: {e}"))?.get_ids().iter().map(|&i| i as i64).collect();
        let text = self.embed(&ids)?;
        let dim = *text.0.last().unwrap_or(&0);
        if cond.cond_emb.0.last() != Some(&dim) {
            bail!("conditioning width {:?} does not match the embeddings ({dim})", cond.cond_emb.0);
        }
        // First step: the voice's conditioning, then the text.
        let mut embeds_data = cond.cond_emb.1.clone();
        embeds_data.extend_from_slice(&text.1);
        let mut step_len = embeds_data.len() / dim;
        let mut embeds: F32 = (vec![1, step_len, dim], embeds_data);
        let allocator = ort::memory::Allocator::default();
        // The first step has no history; ort refuses zero-length dimensions from raw data, so allocate.
        let mut past: Vec<DynValue> = self
            .lm_past
            .iter()
            .map(|_| Ok(Tensor::<f32>::new(&allocator, [1usize, NUM_KV_HEADS, 0, HEAD_DIM])?.into_dyn()))
            .collect::<Result<_>>()?;
        let mut seen = step_len;
        let mut position: Vec<i64> = (0..step_len as i64).collect();
        let mut generated = vec![START_SPEECH_TOKEN];
        let limit = (ids.len() * TOKENS_PER_TEXT_TOKEN).clamp(MIN_NEW_TOKENS, MAX_NEW_TOKENS);
        for _ in 0..limit {
            let mut inputs: Vec<(String, DynValue)> = vec![
                ("inputs_embeds".into(), tensor_f32(std::mem::take(&mut embeds))?),
                ("attention_mask".into(), tensor_i64((vec![1, seen], vec![1; seen]))?),
                ("position_ids".into(), tensor_i64((vec![1, position.len()], position.clone()))?),
            ];
            for (name, value) in self.lm_past.iter().zip(past.drain(..)) {
                inputs.push((name.clone(), value));
            }
            let mut outputs = self.lm.run(inputs)?;
            let (shape, logits) = outputs.get(&self.lm_logits).ok_or_else(|| anyhow!("no logits"))?.try_extract_tensor::<f32>()?;
            let vocab = *shape.last().ok_or_else(|| anyhow!("logits have no shape"))? as usize;
            let mut last = logits[logits.len() - vocab..].to_vec();
            for name in &self.lm_present {
                past.push(outputs.remove(name).ok_or_else(|| anyhow!("{name} missing"))?);
            }
            drop(outputs);
            sample::penalise(&mut last, &generated, sampling.repetition_penalty);
            let next = sample::pick(&last, sampling, rng) as i64;
            generated.push(next);
            if next == STOP_SPEECH_TOKEN {
                break;
            }
            embeds = self.embed(&[next])?;
            step_len = 1;
            seen += step_len;
            position = vec![(seen - 1) as i64];
        }
        log(format!("tts: {} speech tokens for {} text tokens{}", generated.len() - 1, ids.len(), if generated.last() == Some(&STOP_SPEECH_TOKEN) { "" } else { " (hit the limit)" }));
        let mut tokens: Vec<i64> = cond.prompt_token.1.clone();
        tokens.extend(generated.iter().skip(1).filter(|&&t| t < START_SPEECH_TOKEN));
        tokens.extend([SILENCE_TOKEN; 3]);
        let n = tokens.len();
        let outputs = self.decoder.run(vec![
            ("speech_tokens", tensor_i64((vec![1, n], tokens))?),
            ("speaker_embeddings", tensor_f32(cond.speaker_embeddings.clone())?),
            ("speaker_features", tensor_f32(cond.speaker_features.clone())?),
        ])?;
        Ok(f32_of(&outputs[0])?.1)
    }

    /// Speaks `text` in the voice of `reference` into a wav file.
    /// Speaks each part in the voice of its reference clip (a mood of the character) into one wav file.
    pub fn speak(&mut self, parts: &[Part], out: &str, sampling: &Sampling) -> Result<Spoken> {
        let pause = vec![0.0f32; (SAMPLE_RATE as f32 * PIECE_PAUSE_S) as usize];
        let mut samples = Vec::new();
        for part in parts {
            let pieces = text::split_for_speech(&text::normalize(&part.text), text::MAX_CHUNK_CHARS);
            if pieces.is_empty() {
                continue;
            }
            let cond = self.cond(Path::new(&part.reference))?;
            for piece in &pieces {
                // Seeded per piece, so a piece sounds the same wherever it falls in a message.
                let mut rng = Rng::new(sampling.seed ^ fnv1a(piece));
                let wav = self.generate(piece, &cond, sampling, &mut rng)?;
                if !samples.is_empty() {
                    samples.extend_from_slice(&pause);
                }
                samples.extend(wav);
            }
        }
        if samples.is_empty() {
            bail!("nothing to say");
        }
        let duration_ms = audio::write_wav(Path::new(out), &samples, SAMPLE_RATE)?;
        Ok(Spoken { duration_ms, sample_rate: SAMPLE_RATE })
    }
}

/// FNV-1a, a stable hash of a piece of text (std's hasher is not stable across releases).
fn fnv1a(s: &str) -> u64 {
    s.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ b as u64).wrapping_mul(0x0000_0100_0000_01b3))
}
