import { describe, expect, it } from 'vitest';
import { DEFAULT_TOYS_SETTINGS } from '@rp/shared';
import type { ToysSettings, ToysStatus } from '@rp/shared';
import { connectionPatch, pairPatch, parseCapField, rowCapsText, serverUrlProblem, statusLine, toyCapPatch, toyRows } from './toys';

const on: ToysSettings = { ...DEFAULT_TOYS_SETTINGS, enabled: true };
const base: ToysStatus = { enabled: true, connected: false, serverName: null, serverUrl: '', maxStrength: 0.5, maxDurationMs: 60_000, devices: [], playing: 0, connection: 'builtin', engine: { state: 'stopped' }, scanning: false, found: [] };

describe('toyRows', () => {
  it('lists paired toys first, marks which are here, then the unpaired ones found nearby', () => {
    const settings = { ...on, pairedDevices: [{ name: 'Lovense Hush', maxStrength: 0.3 }, { name: 'We-Vibe Sync' }] };
    const status: ToysStatus = {
      ...base,
      connected: true,
      found: [
        { id: 'bp:0', name: 'Lovense Edge', features: ['vibrate'], paired: false },
        { id: 'bp:1', name: 'Lovense Hush', features: ['vibrate'], paired: true },
      ],
    };
    expect(toyRows(settings, status)).toEqual([
      { name: 'Lovense Hush', present: true, paired: true, features: ['vibrate'], maxStrength: 0.3 },
      { name: 'We-Vibe Sync', present: false, paired: true, features: [] },
      { name: 'Lovense Edge', present: true, paired: false, features: ['vibrate'] },
    ]);
    expect(toyRows(on, null)).toEqual([]);
  });
});

describe('patches', () => {
  it('pairs and forgets by name, once', () => {
    const s = { ...on, pairedDevices: [{ name: 'A', maxStrength: 0.2 }] };
    expect(pairPatch(s, 'B', true)).toEqual({ pairedDevices: [{ name: 'A', maxStrength: 0.2 }, { name: 'B' }] });
    expect(pairPatch(s, 'A', true)).toEqual({ pairedDevices: [{ name: 'A', maxStrength: 0.2 }] });
    expect(pairPatch(s, 'A', false)).toEqual({ pairedDevices: [] });
    // Settings saved before per-toy caps still hold bare names.
    expect(pairPatch({ ...on, pairedDevices: ['A'] as never }, 'B', true)).toEqual({ pairedDevices: [{ name: 'A' }, { name: 'B' }] });
  });

  it('sets, clears and holds a paired toy\'s own caps to range', () => {
    const s = { ...on, pairedDevices: [{ name: 'A' }, { name: 'B', maxDurationMs: 5000 }] };
    expect(toyCapPatch(s, 'A', { maxStrength: 0.25 })).toEqual({ pairedDevices: [{ name: 'A', maxStrength: 0.25 }, { name: 'B', maxDurationMs: 5000 }] });
    expect(toyCapPatch(s, 'B', { maxDurationMs: null })).toEqual({ pairedDevices: [{ name: 'A' }, { name: 'B' }] });
    expect(toyCapPatch(s, 'B', { maxStrength: 7, maxDurationMs: 10 })).toEqual({ pairedDevices: [{ name: 'A' }, { name: 'B', maxStrength: 1, maxDurationMs: 1000 }] });
    expect(toyCapPatch(s, 'nope', { maxStrength: 0.1 })).toEqual({ pairedDevices: s.pairedDevices });
  });

  it('reads the cap fields: empty is the global cap, junk changes nothing', () => {
    expect(parseCapField('', 'percent')).toBeNull();
    expect(parseCapField(' 40 ', 'percent')).toBe(0.4);
    expect(parseCapField('140', 'percent')).toBeUndefined();
    expect(parseCapField('abc', 'seconds')).toBeUndefined();
    expect(parseCapField('0', 'seconds')).toBeUndefined();
    expect(parseCapField('12.5', 'seconds')).toBe(12_500);
  });

  it('says which caps really apply to a toy: the stricter of its own and the global ones', () => {
    const s = { ...on, maxStrength: 0.5, maxDurationMs: 60_000 };
    expect(rowCapsText(s, { name: 'A', present: true, paired: true, features: [] })).toBe('Applies: 50% for at most 60 s');
    expect(rowCapsText(s, { name: 'A', present: true, paired: true, features: [], maxStrength: 0.8, maxDurationMs: 10_000 })).toBe('Applies: 50% for at most 10 s');
  });

  it('switching the connection leaves the external address alone', () => {
    expect(connectionPatch('external')).toEqual({ connection: 'external' });
  });

  it('checks external addresses', () => {
    expect(serverUrlProblem('ws://127.0.0.1:12345')).toBeNull();
    expect(serverUrlProblem('wss://phone.tail.net:12345')).toBeNull();
    expect(serverUrlProblem('http://x')).toMatch(/ws:\/\//);
    expect(serverUrlProblem('ws://')).toMatch(/ws:\/\//);
  });
});

describe('statusLine', () => {
  it('says what is going on in plain words', () => {
    expect(statusLine(DEFAULT_TOYS_SETTINGS, base)).toMatch(/^Off/);
    expect(statusLine(on, null)).toBe('Status unavailable.');
    expect(statusLine(on, base)).toMatch(/starts when a character uses a toy, or press Scan/);
    expect(statusLine(on, { ...base, engine: { state: 'missing', error: 'This build of RPChat does not include the toy engine.' } })).toMatch(/does not include the toy engine/);
    expect(statusLine(on, { ...base, engine: { state: 'failed', error: 'no Bluetooth adapter' } })).toBe('The Bluetooth engine is not running: no Bluetooth adapter');
    expect(statusLine(on, { ...base, connected: true, devices: [{ id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'] }], scanning: true })).toBe('Built-in Bluetooth: Lovense Hush ready, looking for toys…');
    expect(statusLine(on, { ...base, connected: true })).toBe('Built-in Bluetooth: no paired toy connected.');
    const ext = { ...on, connection: 'external' as const };
    expect(statusLine(ext, { ...base, connection: 'external', serverUrl: 'ws://127.0.0.1:12345', lastError: 'ECONNREFUSED' })).toBe('Cannot reach ws://127.0.0.1:12345: ECONNREFUSED');
    expect(statusLine(ext, { ...base, connection: 'external', connected: true, serverName: 'Intiface Central', devices: [] })).toBe('Connected to Intiface Central: no toy connected.');
  });
});
