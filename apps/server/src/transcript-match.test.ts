import { describe, expect, it } from 'vitest';
import { matchTranscript, normaliseWords } from './transcript-match.js';

describe('matchTranscript', () => {
  it('accepts the phrase with noise around it and small STT slips', () => {
    expect(matchTranscript('Um, I agree to every term. Okay?', 'I agree to every term').matched).toBe(true);
    expect(matchTranscript('i agre to evry term', 'I agree to every term').matched).toBe(true);
    expect(matchTranscript("I'm agreeing to every single term", "I'm agreeing to every term").matched).toBe(true);
  });

  it('refuses different words, silence and a garbled order', () => {
    expect(matchTranscript('I do not agree', 'I agree to every term').matched).toBe(false);
    expect(matchTranscript('', 'I agree to every term')).toEqual({ matched: false, score: 0 });
    expect(matchTranscript('term every to agree I', 'I agree to every term').matched).toBe(false);
  });

  it('normalises case, punctuation and accents', () => {
    expect(normaliseWords('Café, NOW!  ok')).toEqual(['cafe', 'now', 'ok']);
  });
});
