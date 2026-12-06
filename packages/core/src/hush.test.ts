import { afterEach, describe, expect, it } from 'vitest';
import type { ChatEvent } from '@rp/shared';
import { HUSH_KEY, HUSH_MS, HUSH_SCOPE, HushService } from './services/hush.js';
import { MemoryStorage } from './storage/memory.js';
import { ECHO_REF, MINIMAL_DIR, createTestEngine } from './test/helpers.js';
import type { TestEngine } from './test/helpers.js';

describe('HushService', () => {
  it('hushes every character for 15 minutes and allows one high wake each', () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const hush = new HushService({ now: () => new Date(now) });
    expect(hush.active('p/a')).toBe(false);
    expect(hush.allowWake('p/a')).toBe(true);
    expect(hush.allowNotify('p/a')).toBe(true);

    expect(hush.start('phone')).toEqual({ since: '2026-01-01T12:00:00.000Z', until: '2026-01-01T12:15:00.000Z', by: 'phone' });
    expect(hush.allowNotify('p/a')).toBe(false);
    expect(hush.allowWake('p/a')).toBe(false);
    expect(hush.allowWake('p/a', 'high')).toBe(true);
    expect(hush.allowWake('p/a', 'high')).toBe(false);
    // Every character has its own one.
    expect(hush.allowWake('p/b', 'high')).toBe(true);

    // A second Stop starts a fresh window with a fresh allowance.
    now += 60_000;
    hush.start('phone');
    expect(hush.allowWake('p/a', 'high')).toBe(true);

    now += HUSH_MS;
    expect(hush.state()).toBeNull();
    expect(hush.allowWake('p/a')).toBe(true);
    expect(hush.allowNotify('p/a')).toBe(true);
  });
});

describe('HushService across a restart', () => {
  it('keeps the window and the used high wakes in storage', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const storage = new MemoryStorage();
    const first = new HushService({ now: () => new Date(now), store: storage.state });
    first.start('phone');
    expect(first.allowWake('p/a', 'high')).toBe(true);
    await first.flush();

    // The app restarts five minutes later.
    now += 5 * 60_000;
    const second = new HushService({ now: () => new Date(now), store: storage.state });
    expect(second.active('p/a')).toBe(false);
    await second.load();
    expect(second.state()).toEqual({ since: '2026-01-01T12:00:00.000Z', until: '2026-01-01T12:15:00.000Z', by: 'phone' });
    expect(second.allowNotify('p/a')).toBe(false);
    expect(second.allowWake('p/a', 'high')).toBe(false);
    expect(second.allowWake('p/b', 'high')).toBe(true);
    await second.flush();
    expect(await storage.state.get(HUSH_SCOPE, HUSH_KEY)).toMatchObject({ highWakeUsed: ['p/a', 'p/b'] });

    second.clear();
    await second.flush();
    expect(await storage.state.get(HUSH_SCOPE, HUSH_KEY)).toBeUndefined();
  });

  it('drops a saved window that ended while the app was closed', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const storage = new MemoryStorage();
    const first = new HushService({ now: () => new Date(now), store: storage.state });
    first.start('phone');
    await first.flush();
    now += HUSH_MS + 1;
    const second = new HushService({ now: () => new Date(now), store: storage.state });
    await second.load();
    await second.flush();
    expect(second.state()).toBeNull();
    expect(await storage.state.get(HUSH_SCOPE, HUSH_KEY)).toBeUndefined();
  });

  it('ignores a damaged saved value', async () => {
    const storage = new MemoryStorage();
    await storage.state.set(HUSH_SCOPE, HUSH_KEY, { since: 'yesterday' });
    const hush = new HushService({ now: () => new Date(), store: storage.state });
    await hush.load();
    expect(hush.state()).toBeNull();
  });
});

describe('ChatService with a hush', () => {
  let t: TestEngine | undefined;
  afterEach(async () => {
    await t?.cleanup();
    t = undefined;
  });

  it('drops wakes after Stop except the first high one, audits them and says why', async () => {
    t = await createTestEngine({ respond: () => ({ text: 'ok' }) });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });

    t.engine.hush.start('phone');
    expect(await t.engine.chat.selfWake(session.id, 'normal one')).toBe(false);
    const status = t.events.filter((e): e is Extract<ChatEvent, { type: 'status' }> => e.type === 'status');
    expect(status.at(-1)).toMatchObject({ sessionId: session.id, text: 'paused: quiet after Stop' });
    const denied = (await t.engine.audit.list({ sessionId: session.id })).filter((a) => a.method === 'wake' && a.outcome === 'denied');
    expect(denied.at(-1)!.error?.message).toContain('safe-stop');

    expect(await t.engine.chat.selfWake(session.id, 'aftercare', 'immediate', 'high')).toBe(true);
    expect(await t.engine.chat.selfWake(session.id, 'second high', 'immediate', 'high')).toBe(false);

    t.clock.advance(HUSH_MS);
    expect(await t.engine.chat.selfWake(session.id, 'after the window')).toBe(true);
    const systems = (await t.engine.sessions.messages(session.id)).filter((m) => m.role === 'system').map((m) => m.content);
    expect(systems).toEqual(['[self-wake] aftercare', '[self-wake] after the window']);
  });

  it('does not use up the high wake when the hourly limit drops it', async () => {
    t = await createTestEngine({ respond: () => ({ text: 'ok' }) });
    await t.engine.settings.update({ autonomy: { maxSelfWakesPerHour: 1, maxConsecutiveSelfWakes: 10, maxTimersPerSession: 20, minRepeatIntervalMs: 60_000 } });
    await t.engine.packs.install(MINIMAL_DIR);
    const session = await t.engine.sessions.create({ characterRef: ECHO_REF });
    expect(await t.engine.chat.selfWake(session.id, 'before')).toBe(true);
    t.engine.hush.start('phone');
    expect(await t.engine.chat.selfWake(session.id, 'limited', 'immediate', 'high')).toBe(false);
    await t.engine.settings.update({ autonomy: { maxSelfWakesPerHour: 10, maxConsecutiveSelfWakes: 10, maxTimersPerSession: 20, minRepeatIntervalMs: 60_000 } });
    expect(await t.engine.chat.selfWake(session.id, 'aftercare', 'immediate', 'high')).toBe(true);
  });
});
