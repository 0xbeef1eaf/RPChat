import { describe, expect, it } from 'vitest';
import { castMemberOf, speakerName, splitCastReply } from './chat.js';

const CAST = [
  { id: 'mika', name: 'Mika' },
  { id: 'bex', name: 'Bex' },
  { id: 'juno', name: 'Juno Park' },
];

describe('splitCastReply', () => {
  it('gives each prefixed line its own message and keeps unprefixed lines together as the character', () => {
    const text = ['hey you two', 'missed you', '', 'mika: omg HI', 'Mika: wait', '**Bex**: yo', 'Juno Park: hello', 'nyx: anyway…', 'back to me', '', 'still me'].join('\n');
    expect(splitCastReply(text, CAST, ['Nyx', 'nyx'])).toEqual([
      { text: 'hey you two\nmissed you' },
      { as: 'mika', text: 'omg HI' },
      { as: 'mika', text: 'wait' },
      { as: 'bex', text: 'yo' },
      { as: 'juno', text: 'hello' },
      { text: 'anyway…' },
      { text: 'back to me\n\nstill me' },
    ]);
  });

  it('leaves names it does not know, colons without a space and code blocks alone', () => {
    const text = ['Note: not a member', 'mika:no space', '```', 'mika: in code', '```'].join('\n');
    expect(splitCastReply(text, CAST)).toEqual([{ text }]);
  });

  it('ignores case and markdown around the name; empty lines and empty sayings vanish', () => {
    expect(splitCastReply('\n\n  MIKA :  hi  \n__bex__: \n', CAST)).toEqual([{ as: 'mika', text: 'hi' }]);
    expect(splitCastReply('', CAST)).toEqual([]);
  });

  it('names a speaker by their cast entry, else the id, else the character', () => {
    const thread = { cast: [{ id: 'mika', name: 'Mika' }] };
    expect(castMemberOf(thread, 'mika')?.name).toBe('Mika');
    expect(speakerName(thread, 'mika', 'Nyx')).toBe('Mika');
    expect(speakerName(thread, 'gone', 'Nyx')).toBe('gone');
    expect(speakerName(thread, undefined, 'Nyx')).toBe('Nyx');
    expect(speakerName(undefined, 'mika', 'Nyx')).toBe('Nyx');
  });
});
