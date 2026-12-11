/**
 * A forgiving comparison between what speech-to-text heard and what was expected, for
 * `sdk.webcam.takeVideo({ expect })` (transcribed on the server). Pure.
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
