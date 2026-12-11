//! The model files: where they live, where they come from, and a download that checks sizes and
//! SHA-256 before anything is used. Everything is pinned to a revision.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context, Result};
use sha2::{Digest, Sha256};

use crate::log;

pub struct Config {
    /// `RP_SPEECH_MODELS`: the models directory (the server passes `<data>/speech/models`).
    pub dir: PathBuf,
    /// `RP_SPEECH_THREADS`: ONNX Runtime intra-op threads (0: ONNX Runtime's own choice).
    pub threads: usize,
    /// `RP_TTS_PRECISION`: `q8` (default, about 1.1 GB) or `fp32` (about 3.3 GB).
    pub tts_precision: String,
    /// `HF_TOKEN`, for mirrors that need one (the default repos do not).
    pub hf_token: Option<String>,
    /// `RP_SPEECH_OFFLINE=1`: never download; fail when a file is missing.
    pub offline: bool,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        let dir = std::env::var_os("RP_SPEECH_MODELS").map(PathBuf::from).ok_or_else(|| anyhow!("RP_SPEECH_MODELS is not set"))?;
        let threads = std::env::var("RP_SPEECH_THREADS").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
        let tts_precision = std::env::var("RP_TTS_PRECISION").unwrap_or_else(|_| "q8".into());
        if tts_precision != "q8" && tts_precision != "fp32" {
            bail!("RP_TTS_PRECISION must be q8 or fp32");
        }
        Ok(Config {
            dir,
            threads,
            tts_precision,
            hf_token: std::env::var("HF_TOKEN").ok().filter(|t| !t.is_empty()),
            offline: std::env::var("RP_SPEECH_OFFLINE").map(|v| v == "1").unwrap_or(false),
        })
    }

    pub fn tts_dir(&self) -> PathBuf {
        self.dir.join("chatterbox-turbo")
    }

    pub fn stt_dir(&self) -> PathBuf {
        self.dir.join("parakeet-tdt-0.6b-v3")
    }
}

pub struct ModelFile {
    pub repo: &'static str,
    pub revision: &'static str,
    /// Path in the repo.
    pub path: &'static str,
    /// Where it goes.
    pub dest: PathBuf,
    pub size: u64,
    /// None for small files kept in git (not LFS): the size is checked only.
    pub sha256: Option<&'static str>,
}

const TURBO_REPO: &str = "ResembleAI/chatterbox-turbo-ONNX";
const TURBO_REV: &str = "d21799bd0354adb85e348b8a0442a8405110a2cf";
const PARAKEET_REPO: &str = "istupakov/parakeet-tdt-0.6b-v3-onnx";
const PARAKEET_REV: &str = "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce";

/// (graph, graph size, graph sha, data size, data sha) for each Turbo part and precision.
type Part = (&'static str, u64, &'static str, u64, &'static str);

const TURBO_Q8: [Part; 4] = [
    ("speech_encoder_quantized", 1205728, "5b6f15870a43cf97892df86fc550a0ef4763522d527cde72b2a4316f80a34de4", 354676576, "d59861fb55e806fbeee731da9d4f8ff819fb5735de5d15e262d902594ee4dbb6"),
    ("embed_tokens_quantized", 2887, "0efe1bc01c2c48a98425a74444fd9887924d887f922c2722a6ec961ebb9e1db6", 67297376, "9025d04c124899823124b1d7bb7069b1f535fb8a6c2d88f97520eb6fecced986"),
    ("language_model_quantized", 279670, "0b40581277e30b7034331ec8c3ad47ed71d321f015b387a95221e54e2fcbfde8", 367962860, "ec9945df36cb5d131d46688f2609fd715fbfcb0b8ee9681af5c84118de2d55a2"),
    ("conditional_decoder_quantized", 2202035, "2af3b150196d9d559cd3c91e03da80eb27a466032369dc2b57ea729cddad3ebb", 326548688, "4918ca09e05e41d2b4aa1ace6201d1cd911ffc58a42801002bab177d495cfe0a"),
];

const TURBO_FP32: [Part; 4] = [
    ("speech_encoder", 1172072, "4d66128037517dd51d370edc9b89ce36d42c75dcbd96e7216c7fb45dfae36045", 1044712832, "c9915ff6c529e7bb80983b525255e6744d6c39c7e35b12720925ba99ed0d0a2f"),
    ("embed_tokens", 2058, "27796e8252f36b463b0421cafdcc35b5f1e670ab0d96c9182f37ac6571c2f4bc", 232812544, "a1c37edc6ec6adb655351f02e958da297221b50211c2c01b69312cb6f008a293"),
    ("language_model", 207266, "c12e31df78c74f9589b165c8d51e65171f5028b77b7fedb41900f55f7f410dc8", 1269724812, "67db106868f5354b2e425651f1791aef36ae3e6f00ac5e1d91e32c985cad6b39"),
    ("conditional_decoder", 1889468, "8c43f3a1d0ddb1a86e226a244d7cda5396c67f5c6412789c23900c646e3ffc50", 768593792, "05f162a519f3e9abaf0b7337ae037f4af8b2b30c4455d39b2c61ed3a9b2b5476"),
];

/// The four Turbo graphs for the configured precision: speech encoder, token embedder, language model, decoder.
pub fn turbo_graphs(config: &Config) -> [PathBuf; 4] {
    let parts = if config.tts_precision == "fp32" { &TURBO_FP32 } else { &TURBO_Q8 };
    let dir = config.tts_dir();
    parts.map(|p| dir.join(format!("{}.onnx", p.0)))
}

pub fn tts_files(config: &Config) -> Vec<ModelFile> {
    let parts = if config.tts_precision == "fp32" { &TURBO_FP32 } else { &TURBO_Q8 };
    let dir = config.tts_dir();
    let mut files = vec![ModelFile { repo: TURBO_REPO, revision: TURBO_REV, path: "tokenizer.json", dest: dir.join("tokenizer.json"), size: 3562272, sha256: None }];
    for &(name, gsize, gsha, dsize, dsha) in parts {
        // The graph names its weights file; both go side by side with their repo names.
        let graph: &'static str = Box::leak(format!("onnx/{name}.onnx").into_boxed_str());
        let data: &'static str = Box::leak(format!("onnx/{name}.onnx_data").into_boxed_str());
        files.push(ModelFile { repo: TURBO_REPO, revision: TURBO_REV, path: graph, dest: dir.join(format!("{name}.onnx")), size: gsize, sha256: Some(gsha) });
        files.push(ModelFile { repo: TURBO_REPO, revision: TURBO_REV, path: data, dest: dir.join(format!("{name}.onnx_data")), size: dsize, sha256: Some(dsha) });
    }
    files
}

pub fn stt_files(config: &Config) -> Vec<ModelFile> {
    let dir = config.stt_dir();
    let f = |path: &'static str, size: u64, sha256: Option<&'static str>| ModelFile { repo: PARAKEET_REPO, revision: PARAKEET_REV, path, dest: dir.join(path), size, sha256 };
    vec![
        f("encoder-model.int8.onnx", 652183999, Some("6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09")),
        f("decoder_joint-model.int8.onnx", 18202004, Some("eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70")),
        f("nemo128.onnx", 139764, Some("a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f")),
        f("vocab.txt", 93939, None),
    ]
}

/// A file counts as present when its size matches (it was checked in full when it arrived).
fn present(f: &ModelFile) -> bool {
    fs::metadata(&f.dest).map(|m| m.len() == f.size).unwrap_or(false)
}

/// Downloads every missing file of `files`, each checked before it is put in place.
pub fn ensure(config: &Config, files: &[ModelFile]) -> Result<()> {
    for f in files {
        if present(f) {
            continue;
        }
        if config.offline {
            bail!("{} is missing and RP_SPEECH_OFFLINE is set", f.dest.display());
        }
        download(config, f).with_context(|| format!("downloading {}/{}", f.repo, f.path))?;
    }
    Ok(())
}

fn download(config: &Config, f: &ModelFile) -> Result<()> {
    let url = format!("https://huggingface.co/{}/resolve/{}/{}", f.repo, f.revision, f.path);
    log(format!("downloading {url} ({:.0} MB)", f.size as f64 / 1e6));
    if let Some(parent) = f.dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let part = f.dest.with_extension(format!("{}.part", f.dest.extension().and_then(|e| e.to_str()).unwrap_or("")));
    let mut req = ureq::get(&url);
    if let Some(token) = &config.hf_token {
        req = req.header("Authorization", &format!("Bearer {token}"));
    }
    let mut resp = req.call()?;
    let mut reader = resp.body_mut().as_reader();
    let mut out = fs::File::create(&part)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let mut total: u64 = 0;
    let mut next_report = 0u64;
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        out.write_all(&buf[..n])?;
        total += n as u64;
        if total >= next_report {
            log(format!("  {}: {}%", f.path, total * 100 / f.size.max(1)));
            next_report += f.size / 10 + 1;
        }
    }
    out.sync_all()?;
    drop(out);
    let ok_size = total == f.size;
    let digest = hex::encode(hasher.finalize());
    if !ok_size || f.sha256.is_some_and(|s| s != digest) {
        fs::remove_file(&part).ok();
        bail!("{} did not match (got {} bytes, sha256 {}; want {} bytes, sha256 {})", f.path, total, digest, f.size, f.sha256.unwrap_or("-"));
    }
    fs::rename(&part, &f.dest)?;
    Ok(())
}

/// For tests: whether every file of a set is in place.
#[allow(dead_code)]
pub fn all_present(files: &[ModelFile]) -> bool {
    files.iter().all(present)
}

pub fn session(path: &Path, threads: usize) -> Result<ort::session::Session> {
    use ort::session::{builder::GraphOptimizationLevel, Session};
    let mut b = Session::builder().map_err(|e| anyhow!("{e}"))?.with_optimization_level(GraphOptimizationLevel::Level3).map_err(|e| anyhow!("{e}"))?;
    if threads > 0 {
        b = b.with_intra_threads(threads).map_err(|e| anyhow!("{e}"))?;
    }
    b.commit_from_file(path).map_err(|e| anyhow!("loading {}: {e}", path.display()))
}
