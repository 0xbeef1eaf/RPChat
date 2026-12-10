import { describe, expect, it } from 'vitest';
import { renderTerminalQr } from './qr.js';

describe('renderTerminalQr', () => {
  it('renders a compact half-block Unicode QR code for a pairing payload', () => {
    const payload = JSON.stringify({
      v: 2,
      endpoints: ['wss://rpchat-server.tailnet.ts.net:47841/ws'],
      code: 'abcdefghijklmnop',
      name: 'home-server',
      tlsFingerprint: 'a'.repeat(64),
    });
    const art = renderTerminalQr(payload);
    const lines = art.split('\n');
    expect(lines.length).toBeGreaterThan(15);
    expect(lines.length).toBeLessThan(40);
    // Uniform row widths and only half-block / space glyphs
    const width = lines[0]!.length;
    expect(width).toBeGreaterThan(30);
    for (const line of lines) {
      expect(line.length).toBe(width);
      expect(/^[█▀▄ ]+$/.test(line)).toBe(true);
    }
  });
});
