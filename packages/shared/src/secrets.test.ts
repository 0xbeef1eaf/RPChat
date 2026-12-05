import { describe, expect, it } from 'vitest';
import { REDACTED, fillSecretPlaceholders, hasSecretPlaceholder, redactCallArgs, scrubSecrets, secretPlaceholderNames } from './secrets.js';

describe('secret placeholders', () => {
  it('finds, names and fills {{secret:NAME}}', () => {
    const h = 'Bearer {{secret:chaster-token}} / {{ secret: other }} {{secret:chaster-token}}';
    expect(hasSecretPlaceholder(h)).toBe(true);
    expect(hasSecretPlaceholder('Bearer abc')).toBe(false);
    expect(secretPlaceholderNames(h)).toEqual(['chaster-token', 'other']);
    expect(fillSecretPlaceholders(h, { 'chaster-token': 'T', other: 'O' })).toBe('Bearer T / O T');
  });

  it('scrubs every used value, longest first, and leaves very short ones alone', () => {
    expect(scrubSecrets('echo: abcdef and abcdefgh', { a: 'abcdef', b: 'abcdefgh' })).toBe('echo: [secret:a] and [secret:b]');
    expect(scrubSecrets('x1x', { a: 'x1' })).toBe('x1x');
  });

  it('redacts the value argument of secrets.set only', () => {
    expect(redactCallArgs('secrets', 'set', ['name', 'value'])).toEqual(['name', REDACTED]);
    const args = ['a', 'b'];
    expect(redactCallArgs('state', 'set', args)).toBe(args);
  });
});
