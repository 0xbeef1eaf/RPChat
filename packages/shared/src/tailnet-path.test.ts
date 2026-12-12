import { describe, expect, it } from 'vitest';
import { describeTailnetPath, formatTailnetPathForLog, parseTailnetPathEvent } from './tailnet-path.js';

const at = new Date('2026-12-12T18:43:31Z');

describe('parseTailnetPathEvent', () => {
  it('parses a direct path', () => {
    const p = parseTailnetPathEvent({ ev: 'path', kind: 'direct', endpoint: '192.168.1.20:41641', homeDerp: 'nyc', peerOnline: true, handshakeAgoSec: 4 }, at);
    expect(p).toEqual({ kind: 'direct', endpoint: '192.168.1.20:41641', homeDerp: 'nyc', peerOnline: true, handshakeAgoSec: 4, at: at.toISOString() });
  });

  it('parses a DERP path with health warnings and drops junk', () => {
    const p = parseTailnetPathEvent({ kind: 'derp', derpRegion: 'fra', derpRegionName: 'Frankfurt', health: ['no UDP', 7, ''], endpoint: 3 }, at);
    expect(p).toEqual({ kind: 'derp', derpRegion: 'fra', derpRegionName: 'Frankfurt', health: ['no UDP'], at: at.toISOString() });
  });

  it('rejects unknown kinds and non-objects', () => {
    expect(parseTailnetPathEvent({ kind: 'teleport' })).toBeUndefined();
    expect(parseTailnetPathEvent('direct')).toBeUndefined();
    expect(parseTailnetPathEvent(null)).toBeUndefined();
  });
});

describe('describeTailnetPath', () => {
  it('names a LAN direct path', () => {
    const d = describeTailnetPath({ kind: 'direct', endpoint: '192.168.1.20:41641', at: '' });
    expect(d).toEqual({ label: 'Direct over the LAN (192.168.1.20:41641)', ok: true });
  });

  it('names a public direct path without claiming LAN', () => {
    expect(describeTailnetPath({ kind: 'direct', endpoint: '81.2.3.4:41641', at: '' }).label).toBe('Direct (81.2.3.4:41641)');
  });

  it('explains a DERP relay and mentions the VPN LAN setting', () => {
    const d = describeTailnetPath({ kind: 'derp', derpRegion: 'fra', derpRegionName: 'Frankfurt', at: '' });
    expect(d.ok).toBe(true);
    expect(d.label).toBe('Relayed through Tailscale DERP (Frankfurt, fra)');
    expect(d.hint).toMatch(/allow LAN connections/);
    expect(d.hint).toMatch(/split tunnelling/);
  });

  it('reports a broken path as not ok', () => {
    expect(describeTailnetPath({ kind: 'connecting', health: ['not connected to home DERP'], at: '' })).toMatchObject({
      ok: false,
      label: 'No tunnel to the server yet (not connected to home DERP)',
    });
    expect(describeTailnetPath({ kind: 'peer-missing', at: '' }).ok).toBe(false);
    expect(describeTailnetPath({ kind: 'down', at: '' }).hint).toMatch(/split tunnelling/);
  });
});

describe('formatTailnetPathForLog', () => {
  it('is compact', () => {
    expect(formatTailnetPathForLog({ kind: 'derp', derpRegion: 'fra', derpRegionName: 'Frankfurt', homeDerp: 'nyc', handshakeAgoSec: 12, at: '' })).toBe(
      'derp fra (Frankfurt) home=nyc handshake=12s ago',
    );
  });
});
