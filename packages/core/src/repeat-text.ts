import { stripThinking } from '@rp/llm';

/**
 * Text a later round of a turn adds to the reply, without what the reply already says.
 *
 * Some models write their whole reply next to a `run_action` call, then write it again (word for
 * word, or lightly reworded) once the result comes back. Both rounds land in one message, so the
 * user reads the same thing two or three times. This takes the later round's paragraphs and:
 * - drops one that is already in the reply (whitespace, case and punctuation aside);
 * - for one that is mostly sentences the reply already has (`NEAR_REPEAT_SHARE` of its text),
 *   keeps only the sentences that are new, or drops it if none are;
 * - keeps every other paragraph whole.
 * Paragraphs it keeps count as said for the ones after them, so a round that repeats itself is
 * caught too.
 */
export function withoutRepeats(earlier: string, next: string): string {
  const said = saidIn(earlier);
  if (said.empty) return next;
  return keepNew(said, next);
}

/**
 * What of a later round's text can be shown while it is still being written: its finished
 * paragraphs as `withoutRepeats` keeps them, then the paragraph being written, unless so far it is
 * only sentences already said (and the start of one). Text shown here that turns out to be a
 * repeat is taken back when the round settles.
 */
export function streamableAfter(earlier: string, visible: string): string {
  const said = saidIn(earlier);
  if (said.empty) return visible;
  const end = visible.lastIndexOf('\n\n');
  const kept = end < 0 ? '' : keepNew(said, visible.slice(0, end));
  const writing = (end < 0 ? visible : visible.slice(end + 2)).trim();
  if (writing.length === 0 || said.mayRepeat(writing)) return kept;
  return kept.length === 0 ? writing : `${kept}\n\n${writing}`;
}

function saidIn(earlier: string): Said {
  const said = new Said();
  for (const paragraph of paragraphsOf(stripThinking(earlier))) said.add(paragraph);
  return said;
}

/** `next` without what `said` holds; what it keeps is added to `said`. */
function keepNew(said: Said, next: string): string {
  const kept: string[] = [];
  for (const paragraph of paragraphsOf(next)) {
    const key = normalise(paragraph);
    if (key.length === 0) continue;
    if (said.hasParagraph(key)) continue;
    const sentences = sentencesOf(paragraph);
    const repeated = sentences.map((s) => said.hasSentence(s));
    const total = sentences.reduce((n, s) => n + normalise(s).length, 0);
    const repeatedChars = sentences.reduce((n, s, i) => n + (repeated[i] ? normalise(s).length : 0), 0);
    let keep = paragraph;
    if (total > 0 && repeatedChars / total >= NEAR_REPEAT_SHARE) {
      keep = sentences.filter((_, i) => !repeated[i]).join(' ');
      if (keep.length === 0) continue;
    }
    kept.push(keep);
    said.add(paragraph);
  }
  return kept.join('\n\n');
}

/** Share of a paragraph's text in sentences already said that makes it a near repeat. */
export const NEAR_REPEAT_SHARE = 0.6;
/** Word overlap (Jaccard) at which two sentences count as the same one reworded. */
const SAME_SENTENCE_OVERLAP = 0.8;
/** Sentences shorter than this (in words) only match word for word: "Good." is not a rewording. */
const MIN_WORDS_FOR_FUZZY = 4;

class Said {
  private readonly paragraphs = new Set<string>();
  private readonly sentences = new Set<string>();
  private readonly wordSets: Array<Set<string>> = [];

  get empty(): boolean {
    return this.paragraphs.size === 0;
  }

  add(paragraph: string): void {
    const key = normalise(paragraph);
    if (key.length === 0) return;
    this.paragraphs.add(key);
    for (const sentence of sentencesOf(paragraph)) {
      const s = normalise(sentence);
      if (s.length === 0 || this.sentences.has(s)) continue;
      this.sentences.add(s);
      const words = wordsOf(s);
      if (words.size >= MIN_WORDS_FOR_FUZZY) this.wordSets.push(words);
    }
  }

  hasParagraph(key: string): boolean {
    return this.paragraphs.has(key);
  }

  /**
   * Whether a paragraph still being written may yet turn out to be a repeat: every sentence it has
   * finished was said, and the one it is writing starts like one that was.
   */
  mayRepeat(writing: string): boolean {
    const sentences = sentencesOf(writing);
    const last = sentences.pop() ?? '';
    if (!sentences.every((s) => this.hasSentence(s))) return false;
    if (/[.!?…]["'”’)\]*_]*$/.test(last)) return this.hasSentence(last);
    const start = normalise(last);
    if (start.length === 0) return true;
    for (const s of this.sentences) if (s.startsWith(start)) return true;
    return false;
  }

  hasSentence(sentence: string): boolean {
    const s = normalise(sentence);
    if (s.length === 0 || this.sentences.has(s)) return true;
    const words = wordsOf(s);
    if (words.size < MIN_WORDS_FOR_FUZZY) return false;
    return this.wordSets.some((other) => overlap(words, other) >= SAME_SENTENCE_OVERLAP);
  }
}

function paragraphsOf(text: string): string[] {
  return text
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

function sentencesOf(paragraph: string): string[] {
  return paragraph
    .split(/(?<=[.!?…]["'”’)\]*_]*)\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Lower case, letters and digits only, single spaces. */
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function wordsOf(normalised: string): Set<string> {
  return new Set(normalised.split(' ').filter((w) => w.length > 0));
}

function overlap(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared += 1;
  return shared / (a.size + b.size - shared);
}
