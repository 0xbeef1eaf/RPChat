//! Picking the next speech token the way upstream Chatterbox Turbo does: repetition penalty,
//! temperature, top-k, then top-p. Greedy decoding (the ONNX model card's loop) is fine for
//! plain speech but loops on paralinguistic tags (`[chuckle]` laughs for twenty seconds), so we
//! sample, from a seeded generator, which keeps a given line in a given voice reproducible.

/// How to pick tokens. Defaults are upstream's `ChatterboxTurboTTS.generate`.
#[derive(Clone, Copy, Debug)]
pub struct Sampling {
    pub temperature: f32,
    pub top_k: usize,
    pub top_p: f32,
    pub repetition_penalty: f32,
    pub seed: u64,
}

impl Default for Sampling {
    fn default() -> Self {
        Sampling { temperature: 0.8, top_k: 1000, top_p: 0.95, repetition_penalty: 1.2, seed: 0 }
    }
}

/// SplitMix64: tiny, seedable, and plenty for sampling.
pub struct Rng(u64);

impl Rng {
    pub fn new(seed: u64) -> Self {
        Rng(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in [0, 1).
    pub fn unit(&mut self) -> f32 {
        (self.next_u64() >> 40) as f32 / (1u64 << 24) as f32
    }
}

/// Penalises tokens already generated, as transformers' `RepetitionPenaltyLogitsProcessor` does.
pub fn penalise(logits: &mut [f32], generated: &[i64], penalty: f32) {
    if penalty == 1.0 {
        return;
    }
    let mut seen = generated.to_vec();
    seen.sort_unstable();
    seen.dedup();
    for t in seen {
        if let Some(s) = usize::try_from(t).ok().and_then(|t| logits.get_mut(t)) {
            *s = if *s < 0.0 { *s * penalty } else { *s / penalty };
        }
    }
}

/// Picks a token from (already penalised) logits.
pub fn pick(logits: &[f32], s: &Sampling, rng: &mut Rng) -> usize {
    if s.temperature <= 0.0 || s.top_k == 1 {
        return argmax(logits);
    }
    let mut order: Vec<usize> = (0..logits.len()).collect();
    order.sort_unstable_by(|&a, &b| logits[b].total_cmp(&logits[a]));
    order.truncate(s.top_k.max(1));
    let top = logits[order[0]] / s.temperature;
    let mut probs: Vec<f32> = order.iter().map(|&i| (logits[i] / s.temperature - top).exp()).collect();
    let total: f32 = probs.iter().sum();
    probs.iter_mut().for_each(|p| *p /= total);
    // Top-p: the smallest prefix whose mass reaches top_p (always at least one token).
    let mut mass = 0.0;
    let mut keep = probs.len();
    for (i, p) in probs.iter().enumerate() {
        mass += p;
        if mass >= s.top_p {
            keep = i + 1;
            break;
        }
    }
    let kept: f32 = probs[..keep].iter().sum();
    let mut r = rng.unit() * kept;
    for i in 0..keep {
        r -= probs[i];
        if r <= 0.0 {
            return order[i];
        }
    }
    order[keep - 1]
}

pub fn argmax(logits: &[f32]) -> usize {
    logits.iter().enumerate().fold((0, f32::NEG_INFINITY), |best, (i, &v)| if v > best.1 { (i, v) } else { best }).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_seed_same_tokens() {
        let logits: Vec<f32> = (0..50).map(|i| ((i * 7919) % 13) as f32 / 3.0).collect();
        let s = Sampling::default();
        let run = |seed| {
            let mut rng = Rng::new(seed);
            (0..20).map(|_| pick(&logits, &s, &mut rng)).collect::<Vec<_>>()
        };
        assert_eq!(run(7), run(7));
        assert_ne!(run(7), run(8));
    }

    #[test]
    fn top_p_keeps_only_the_dominant_token() {
        let mut logits = vec![0.0; 10];
        logits[3] = 20.0;
        let mut rng = Rng::new(1);
        for _ in 0..100 {
            assert_eq!(pick(&logits, &Sampling::default(), &mut rng), 3);
        }
    }

    #[test]
    fn zero_temperature_is_greedy() {
        let logits = [0.1, 0.5, 0.2];
        let s = Sampling { temperature: 0.0, ..Sampling::default() };
        assert_eq!(pick(&logits, &s, &mut Rng::new(0)), 1);
    }

    #[test]
    fn penalty_divides_positive_and_multiplies_negative() {
        let mut logits = [2.0, -2.0, 2.0];
        penalise(&mut logits, &[0, 1, 1], 2.0);
        assert_eq!(logits, [1.0, -4.0, 2.0]);
    }
}
