import { describe, expect, it } from 'vitest';
import { parseTsnetHelperLine, rateLimiter } from './tailnet-client.js';

const at = new Date('2026-12-12T18:46:22Z');

describe('parseTsnetHelperLine', () => {
  it('parses ready, auth and error events', () => {
    expect(parseTsnetHelperLine('{"ev":"ready","mode":"dial","localAddr":"127.0.0.1:4000"}')).toEqual({ ev: 'ready', localAddr: '127.0.0.1:4000' });
    expect(parseTsnetHelperLine('{"ev":"auth-url","url":"https://login"}')).toEqual({ ev: 'auth-url', url: 'https://login' });
    expect(parseTsnetHelperLine('{"ev":"error","message":"boom"}')).toEqual({ ev: 'error', message: 'boom' });
  });

  it('parses path events', () => {
    expect(parseTsnetHelperLine('{"ev":"path","kind":"derp","derpRegion":"nyc","derpRegionName":"New York City","peerOnline":true}', at)).toEqual({
      ev: 'path',
      path: { kind: 'derp', derpRegion: 'nyc', derpRegionName: 'New York City', peerOnline: true, at: at.toISOString() },
    });
  });

  it('parses dial errors with and without a path', () => {
    expect(parseTsnetHelperLine('{"ev":"dial-error","message":"dial x: timeout","path":{"ev":"path","kind":"connecting"}}', at)).toEqual({
      ev: 'dial-error',
      message: 'dial x: timeout',
      path: { kind: 'connecting', at: at.toISOString() },
    });
    expect(parseTsnetHelperLine('{"ev":"dial-error","message":"m"}')).toEqual({ ev: 'dial-error', message: 'm' });
  });

  it('ignores junk', () => {
    expect(parseTsnetHelperLine('not json')).toBeUndefined();
    expect(parseTsnetHelperLine('[1]')).toBeUndefined();
    expect(parseTsnetHelperLine('{"ev":"path","kind":"warp"}')).toBeUndefined();
    expect(parseTsnetHelperLine('{"ev":"mystery"}')).toBeUndefined();
  });
});

describe('rateLimiter', () => {
  it('passes a burst per window and counts what it dropped', () => {
    let t = 0;
    const allow = rateLimiter(2, 1000, () => t);
    expect(allow()).toEqual({ ok: true, dropped: 0 });
    expect(allow()).toEqual({ ok: true, dropped: 0 });
    expect(allow().ok).toBe(false);
    expect(allow().ok).toBe(false);
    t = 1000;
    expect(allow()).toEqual({ ok: true, dropped: 2 });
  });
});
