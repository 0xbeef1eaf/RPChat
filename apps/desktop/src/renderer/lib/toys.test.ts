import { describe, expect, it } from 'vitest';
import { DEFAULT_TOYS_SETTINGS } from '@rp/shared';
import type { ToysStatus } from '@rp/shared';
import { statusLine, toyCapsText } from './toys';

const empty: ToysStatus = { enabled: false, connected: false, maxStrength: 0.5, maxDurationMs: 60_000, devices: [], playing: 0, phones: [] };

describe('statusLine', () => {
  it('says what is going on in plain words', () => {
    expect(statusLine(null)).toBe('Status unavailable.');
    expect(statusLine(empty)).toMatch(/No phone with toys enabled is connected/);
    expect(
      statusLine({
        ...empty,
        enabled: true,
        phones: [{ device: 'Pixel', enabled: true, connected: false, devices: [], playing: 0, maxStrength: 0.5, maxDurationMs: 60_000, lastError: 'timed out' }],
      }),
    ).toBe('Could not reach phone toys: timed out');
    expect(
      statusLine({
        ...empty,
        enabled: true,
        connected: true,
        devices: [{ id: 'phone:abc', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel' }],
        playing: 1,
        phones: [{ device: 'Pixel', enabled: true, connected: true, devices: [{ id: 'phone:abc', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel' }], playing: 1, maxStrength: 0.5, maxDurationMs: 60_000 }],
      }),
    ).toBe('Pixel: Lovense Lush ready (1 playing).');
    expect(
      statusLine({
        ...empty,
        enabled: true,
        connected: true,
        devices: [],
        phones: [{ device: 'Pixel', enabled: true, connected: true, devices: [], playing: 0, maxStrength: 0.5, maxDurationMs: 60_000 }],
      }),
    ).toBe('Pixel: no toy connected.');
  });

  it('handles legacy/partial server payloads without crashing', () => {
    expect(statusLine({ available: false, toys: [] } as unknown as ToysStatus)).toMatch(/No phone with toys enabled is connected/);
    expect(statusLine({ enabled: false, connected: false } as unknown as ToysStatus)).toMatch(/No phone with toys enabled is connected/);
  });
});

describe('toyCapsText', () => {
  it('shows the effective caps for a phone toy', () => {
    const s = { ...DEFAULT_TOYS_SETTINGS, maxStrength: 0.5, maxDurationMs: 60_000 };
    expect(toyCapsText(s, {})).toBe('Applies: 50% for at most 60 s');
    expect(toyCapsText(s, { caps: { maxStrength: 0.3, maxDurationMs: 120_000 } })).toBe('Applies: 30% for at most 60 s');
    expect(toyCapsText(s, { caps: { maxStrength: 0.8, maxDurationMs: 15_000 } })).toBe('Applies: 50% for at most 15 s');
  });
});
