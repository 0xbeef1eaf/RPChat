/**
 * A forgiving comparison between what speech-to-text heard and what was expected, for
 * `sdk.webcam.takeVideo({ expect })` and the phrases of `sdk.voice.listenFor` (both transcribed on
 * the server). Pure.
 */

/** Two words count as the same spoken word at or above this similarity (so "agre" passes for "agree"). */
export const WORD_MATCH_SIMILARITY = 0.75;

/** Lower-case words with punctuation and accents stripped. */
export function normaliseWords(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/'/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** How close a word is to another, 0..1 (1 = identical). */
export function wordSimilarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

export const TRANSCRIPT_MATCH_THRESHOLD = 0.8;

/**
 * Pure: whether `transcript` says `expected`, tolerant of STT noise. Every expected word is looked
 * for, in order, in the transcript (a word counts when it is at least 75% similar, so "agre" or
 * "every" for "evry" pass); the score is the share of expected words found. Extra words around the
 * phrase ("um, I agree to every term, okay") do not count against it. Returns the score too.
 */
export function matchTranscript(transcript: string, expected: string, threshold = TRANSCRIPT_MATCH_THRESHOLD): { matched: boolean; score: number } {
  const want = normaliseWords(expected);
  const got = normaliseWords(transcript);
  if (want.length === 0) return { matched: true, score: 1 };
  if (got.length === 0) return { matched: false, score: 0 };
  let found = 0;
  let from = 0;
  for (const w of want) {
    for (let j = from; j < got.length; j++) {
      if (wordSimilarity(w, got[j]!) >= WORD_MATCH_SIMILARITY) {
        found++;
        from = j + 1;
        break;
      }
    }
  }
  const score = found / want.length;
  return { matched: score >= threshold, score: Math.round(score * 100) / 100 };
}

/**
 * How many times `phrase` occurs in the transcript words `got`: every phrase word must be found in
 * order, each within one filler word of the previous one ("yes, um, Velvet" still counts for
 * "yes velvet"). Occurrences do not overlap.
 */
export function countPhrase(got: string[], phrase: string[]): number {
  if (phrase.length === 0) return 0;
  let count = 0;
  let start = 0;
  while (start < got.length) {
    let found = -1;
    for (let i = start; i < got.length && found < 0; i++) {
      if (wordSimilarity(phrase[0]!, got[i]!) < WORD_MATCH_SIMILARITY) continue;
      let at = i;
      let ok = true;
      for (let k = 1; k < phrase.length && ok; k++) {
        ok = false;
        for (let j = at + 1; j <= at + 2 && j < got.length; j++) {
          if (wordSimilarity(phrase[k]!, got[j]!) >= WORD_MATCH_SIMILARITY) {
            at = j;
            ok = true;
            break;
          }
        }
      }
      if (ok) found = at;
    }
    if (found < 0) break;
    count++;
    start = found + 1;
  }
  return count;
}

export interface PhraseHit {
  /** The phrase as the caller wrote it. */
  phrase: string;
  count: number;
}

/**
 * Pure: which of `phrases` the transcript contains, in the caller's order, with how often. A phrase
 * with no words after normalising (only punctuation) never matches.
 */
export function findPhrases(transcript: string, phrases: readonly string[]): PhraseHit[] {
  const got = normaliseWords(transcript);
  const hits: PhraseHit[] = [];
  for (const phrase of phrases) {
    const count = countPhrase(got, normaliseWords(phrase));
    if (count > 0) hits.push({ phrase, count });
  }
  return hits;
}

/**
 * The hits a new chunk of speech adds, given the chunk before it: matching the two chunks joined
 * catches a phrase cut in half by the chunk boundary, and subtracting what the previous chunk had
 * on its own keeps a phrase from being counted twice.
 */
export function newPhraseHits(previous: string, current: string, phrases: readonly string[]): PhraseHit[] {
  const before = new Map(findPhrases(previous, phrases).map((h) => [h.phrase, h.count]));
  const hits: PhraseHit[] = [];
  for (const hit of findPhrases(`${previous} ${current}`, phrases)) {
    const count = hit.count - (before.get(hit.phrase) ?? 0);
    if (count > 0) hits.push({ phrase: hit.phrase, count });
  }
  return hits;
}
