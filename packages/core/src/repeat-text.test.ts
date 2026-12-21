import { describe, expect, it } from 'vitest';
import { withoutRepeats } from './repeat-text.js';

describe('withoutRepeats', () => {
  it('keeps everything after nothing', () => {
    expect(withoutRepeats('', 'Hello.\n\nHello.')).toBe('Hello.\n\nHello.');
    expect(withoutRepeats('<think>Hello.</think>', 'Hello.')).toBe('Hello.');
  });

  it('drops paragraphs already said, whitespace, case and punctuation aside', () => {
    const earlier = 'One thing is missing, though.\n\nGo to the garden shed.';
    expect(withoutRepeats(earlier, 'one thing is  missing though\n\nGo to the garden shed!')).toBe('');
  });

  it('keeps new paragraphs and drops the repeated ones around them', () => {
    expect(withoutRepeats('A cat sat.\n\nThe dog ran.', 'The dog ran.\n\nNow, back to those tomatoes.\n\nA cat sat.')).toBe('Now, back to those tomatoes.');
  });

  it('catches reworded paragraphs and keeps only their new sentences', () => {
    const earlier =
      "Robin, I read your garden plan back: raised beds, early tomatoes, and a long list of herbs you'd like to grow. It's clear what you want.\n\n" +
      "I can't order the seeds until that's settled. Go to the garden shed and check if the trowel is there. It should be on the shelf with the other tools.";
    const next =
      "I read your garden plan back: raised beds, early tomatoes, and a long list of herbs you'd like to grow. It's clear what you want.\n\n" +
      "I can't order the seeds until that's settled. Go to the garden shed and check if the trowel is there. It should be on the shelf with the other tools. Once that's done, we can talk about it.\n\n" +
      'Now, back to those tomatoes. Get them watered by noon.';
    expect(withoutRepeats(earlier, next)).toBe("Once that's done, we can talk about it.\n\nNow, back to those tomatoes. Get them watered by noon.");
  });

  it('keeps a paragraph that only shares a sentence or two with what was said', () => {
    const earlier = 'Good. You did well today, and I noticed every bit of it.';
    const next = 'Good. Tomorrow we start earlier, at seven sharp, and you will show me a sketch of the finished garden before noon.';
    expect(withoutRepeats(earlier, next)).toBe(next);
  });

  it('catches a round that repeats itself', () => {
    expect(withoutRepeats('Hi there.', 'Something new here.\n\nSomething new here.')).toBe('Something new here.');
  });
});
