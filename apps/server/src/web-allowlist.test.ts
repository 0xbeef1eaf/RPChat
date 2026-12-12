import { describe, expect, it } from 'vitest';
import { webHostAllowed } from './remote-handlers.js';

describe('webHostAllowed', () => {
  it('lets every host through a "*" entry', () => {
    expect(webHostAllowed('overpass-api.de', ['*'])).toBe(true);
    expect(webHostAllowed('maps.example.org', ['example.com', '*'])).toBe(true);
  });

  it('matches "*.example.com" for subdomains only', () => {
    expect(webHostAllowed('api.example.com', ['*.example.com'])).toBe(true);
    expect(webHostAllowed('example.com', ['*.example.com'])).toBe(false);
  });

  it('matches a bare host and its subdomains', () => {
    expect(webHostAllowed('example.com', ['Example.com'])).toBe(true);
    expect(webHostAllowed('api.example.com', ['example.com'])).toBe(true);
    expect(webHostAllowed('notexample.com', ['example.com'])).toBe(false);
  });

  it('refuses hosts that are not listed, and empty entries', () => {
    expect(webHostAllowed('overpass-api.de', ['example.com', ' '])).toBe(false);
  });
});
