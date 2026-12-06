import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NowPlaying } from '@rp/shared';
import { FLAG_END_SAMPLES, IDLE_REPEAT_MS, PresenceProvider, dayPartOf, detectEdges, initialEdgeState, toSnapshot } from './presence.js';
import { UNKNOWN_CALL_STATE, type CallState } from './calls.js';
import type { PresenceSample } from './presence.js';
import { parseActiveWindowOutput, parseHyprActiveWindow, parseHyprActiveWindowEvent, parseNowPlayingOutput, readLinuxBatteryPercent } from './samplers.js';
import { shouldIgnoreFile } from './watch.js';

const base: PresenceSample = { idleMs: 0, appIdleMs: 0, screenLocked: false, onBattery: false, batteryPercent: 80, activeWindow: { title: 'zsh', app: 'kitty' }, nowPlaying: null, chatVisible: null, chatFocused: null, calls: UNKNOWN_CALL_STATE };
const at = '2026-09-05T12:00:00.000Z';
const opts = { idleThresholdMs: 120_000, appIdleThresholdMs: 300_000 };

describe('detectEdges', () => {
  it('emits idle/back once per crossing', () => {
    let s = detectEdges(initialEdgeState(), base, opts, at);
    expect(s.events).toEqual([]);
    s = detectEdges(s.state, { ...base, idleMs: 130_000 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['user-idle']);
    // Still idle, within the repeat pace: no second crossing event.
    s = detectEdges(s.state, { ...base, idleMs: 145_000 }, opts, at);
    expect(s.events).toEqual([]);
    s = detectEdges(s.state, { ...base, idleMs: 1000 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['user-back']);
  });

  it('keeps reporting user-idle while the user stays away, so longer subscription thresholds are reached', () => {
    // A subscription asking for "away 15 minutes" only fires on an event that
    // says so; one event at the 2-minute crossing would never reach it.
    let s = detectEdges(initialEdgeState(), base, opts, at);
    s = detectEdges(s.state, { ...base, idleMs: 120_000 }, opts, at);
    expect(s.events).toEqual([{ name: 'user-idle', data: { idleMs: 120_000 }, at }]);

    // Nothing more until it has grown by the repeat pace.
    s = detectEdges(s.state, { ...base, idleMs: 140_000 }, opts, at);
    expect(s.events).toEqual([]);
    s = detectEdges(s.state, { ...base, idleMs: 120_000 + IDLE_REPEAT_MS }, opts, at);
    expect(s.events.map((e) => e.data)).toEqual([{ idleMs: 150_000 }]);
    s = detectEdges(s.state, { ...base, idleMs: 900_000 }, opts, at);
    expect(s.events.map((e) => e.data)).toEqual([{ idleMs: 900_000 }]);

    // Back at the keyboard: one user-back, and the next absence starts over.
    s = detectEdges(s.state, { ...base, idleMs: 0 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['user-back']);
    s = detectEdges(s.state, { ...base, idleMs: 130_000 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['user-idle']);
  });

  it('runs the app timer beside the system one, neither resetting the other', () => {
    // Reading a long reply: nothing pressed for three minutes, so the machine calls the user away —
    // but they are right here in the app, and the app timer must not follow.
    let s = detectEdges(initialEdgeState(), base, opts, at);
    s = detectEdges(s.state, { ...base, idleMs: 180_000, appIdleMs: 20_000 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['user-idle']);

    // The other way round: working in another window for six minutes is input the whole time, so
    // only the app timer fires — this is the case `user-idle` can never report.
    s = detectEdges(s.state, { ...base, idleMs: 0, appIdleMs: 360_000 }, opts, at);
    expect(s.events).toEqual([
      { name: 'user-back', data: { idleMs: 0 }, at },
      { name: 'app-idle', data: { appIdleMs: 360_000 }, at },
    ]);

    // Paced repeats, like the system timer's, so a subscription waiting for a longer absence is reached.
    s = detectEdges(s.state, { ...base, appIdleMs: 370_000 }, opts, at);
    expect(s.events).toEqual([]);
    s = detectEdges(s.state, { ...base, appIdleMs: 360_000 + IDLE_REPEAT_MS }, opts, at);
    expect(s.events.map((e) => e.data)).toEqual([{ appIdleMs: 390_000 }]);

    // Back in the app: one app-back, and the next absence starts over.
    s = detectEdges(s.state, { ...base, appIdleMs: 0 }, opts, at);
    expect(s.events).toEqual([{ name: 'app-back', data: { appIdleMs: 0 }, at }]);
    s = detectEdges(s.state, { ...base, appIdleMs: 300_000 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['app-idle']);
  });

  it('emits battery-low once below the threshold, re-arming when charged', () => {
    let s = detectEdges(initialEdgeState(), base, opts, at);
    s = detectEdges(s.state, { ...base, onBattery: true, batteryPercent: 15 }, opts, at);
    expect(s.events).toEqual([{ name: 'battery-low', data: { percent: 15 }, at }]);
    s = detectEdges(s.state, { ...base, onBattery: true, batteryPercent: 10 }, opts, at);
    expect(s.events).toEqual([]);
    s = detectEdges(s.state, { ...base, onBattery: false, batteryPercent: 30 }, opts, at);
    s = detectEdges(s.state, { ...base, onBattery: true, batteryPercent: 12 }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['battery-low']);
  });

  it('emits screen lock transitions, window changes, first-seen apps and song changes', () => {
    let s = detectEdges(initialEdgeState(), base, opts, at);
    s = detectEdges(s.state, { ...base, screenLocked: true }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['screen-locked']);
    s = detectEdges(s.state, { ...base, screenLocked: false, activeWindow: { title: 'Inbox', app: 'firefox', class: 'firefox' } }, opts, at);
    expect(s.events).toEqual([
      { name: 'screen-unlocked', data: {}, at },
      { name: 'window-changed', data: { title: 'Inbox', app: 'firefox', class: 'firefox' }, at },
      { name: 'app-launched', data: { app: 'firefox' }, at },
    ]);
    s = detectEdges(s.state, { ...base, activeWindow: { title: 'Docs', app: 'firefox' } }, opts, at);
    expect(s.events.map((e) => e.name)).toEqual(['window-changed']);
    const song: NowPlaying = { title: 'Blue', artist: 'X', status: 'playing' };
    s = detectEdges(s.state, { ...base, activeWindow: { title: 'Docs', app: 'firefox' }, nowPlaying: song }, opts, at);
    expect(s.events).toEqual([{ name: 'song-changed', data: song, at }]);
    s = detectEdges(s.state, { ...base, activeWindow: { title: 'Docs', app: 'firefox' }, nowPlaying: { ...song, status: 'paused' } }, opts, at);
    expect(s.events).toEqual([]);
  });
});

describe('calls, screen sharing and the camera', () => {
  const idle: CallState = { inCall: false, screenSharing: false, cameraInUseBy: null, cameraKnown: true, micApps: [], cameraApps: [], shareApps: [] };
  const t = (s: number): string => new Date(Date.parse(at) + s * 1000).toISOString();
  const run = (samples: CallState[]): Array<Array<{ name: string; data: unknown }>> => {
    let state = initialEdgeState();
    return samples.map((calls, i) => {
      const r = detectEdges(state, { ...base, calls }, opts, t(i * 5));
      state = r.state;
      return r.events.map((e) => ({ name: e.name, data: e.data }));
    });
  };

  it('raises call-started at once and call-ended only after quiet samples in a row, with the duration', () => {
    const call: CallState = { ...idle, inCall: true, micApps: ['Google Chrome'], cameraApps: [] };
    const events = run([idle, call, idle, call, idle, idle]);
    expect(FLAG_END_SAMPLES).toBe(2);
    expect(events).toEqual([[], [{ name: 'call-started', data: { apps: ['Google Chrome'], mic: true, camera: false } }], [], [], [], [{ name: 'call-ended', data: { durationMs: 20_000 } }]]);
  });

  it('takes the first known sample as the baseline: a call already running at start raises nothing', () => {
    const call: CallState = { ...idle, inCall: true, micApps: ['zoom'] };
    expect(run([call, call]).flat()).toEqual([]);
    // Unknown samples neither start nor end anything.
    expect(run([idle, UNKNOWN_CALL_STATE, UNKNOWN_CALL_STATE, idle]).flat()).toEqual([]);
  });

  it('follows screen sharing with its apps', () => {
    const sharing: CallState = { ...idle, screenSharing: true, shareApps: ['Firefox'] };
    const events = run([idle, sharing, idle, idle]).flat();
    expect(events).toEqual([
      { name: 'screen-share-started', data: { apps: ['Firefox'] } },
      { name: 'screen-share-ended', data: { durationMs: 10_000 } },
    ]);
  });

  it('raises camera-started again when the camera passes to another app, and camera-ended with the last one', () => {
    const cam = (app: string): CallState => ({ ...idle, inCall: true, cameraInUseBy: app, cameraApps: [app] });
    const events = run([idle, cam('zoom'), cam('chrome'), idle, idle]).flat();
    expect(events).toEqual([
      { name: 'call-started', data: { apps: ['zoom'], mic: false, camera: true } },
      { name: 'camera-started', data: { app: 'zoom' } },
      { name: 'camera-started', data: { app: 'chrome', previous: 'zoom' } },
      { name: 'call-ended', data: { durationMs: 15_000 } },
      { name: 'camera-ended', data: { app: 'chrome', durationMs: 10_000 } },
    ]);
  });

  it('puts the fields in the snapshot, null when unknown', () => {
    const now = new Date(2026, 0, 1, 9, 5);
    expect(toSnapshot(base, opts, now)).toMatchObject({ chatVisible: null, chatFocused: null, inCall: null, screenSharing: null, cameraInUseBy: null });
    const busy = toSnapshot({ ...base, chatVisible: true, chatFocused: false, calls: { ...idle, inCall: true, screenSharing: true, cameraInUseBy: 'zoom' } }, opts, now);
    expect(busy).toMatchObject({ chatVisible: true, chatFocused: false, inCall: true, screenSharing: true, cameraInUseBy: 'zoom' });
  });
});

describe('PresenceProvider', () => {
  it('does not count a window push as another quiet sample of a call', async () => {
    const off: CallState = { inCall: false, screenSharing: false, cameraInUseBy: null, cameraKnown: true, micApps: [], cameraApps: [], shareApps: [] };
    let current: PresenceSample = { ...base, calls: off };
    let clock = Date.parse(at);
    const provider = new PresenceProvider({
      sampler: { sample: async () => current },
      settings: async () => ({ pollMs: 5000, idleThresholdMs: 60_000, appIdleThresholdMs: 300_000 }),
      logger: { warn: () => undefined, debug: () => undefined },
      now: () => new Date((clock += 1000)),
    });
    const got: string[] = [];
    provider.subscribe((e) => got.push(e.name));
    await provider.tick();
    current = { ...base, calls: { ...off, inCall: true, micApps: ['zoom'] } };
    await provider.tick();
    current = { ...base, calls: off };
    await provider.tick(); // first quiet sample
    provider.pushActiveWindow({ title: 'Mail', app: 'thunderbird' });
    provider.pushActiveWindow({ title: 'Docs', app: 'thunderbird' });
    expect(got.filter((n) => n.startsWith('call-'))).toEqual(['call-started']);
    await provider.tick(); // second quiet sample: now it is over, and the event is delivered
    expect(got.filter((n) => n.startsWith('call-'))).toEqual(['call-started', 'call-ended']);
    await provider.dispose();
  });

  it('samples on demand, polls only with interest, and pushes edge events to subscribers', async () => {
    let current: PresenceSample = { ...base };
    let samples = 0;
    const provider = new PresenceProvider({
      sampler: { sample: async () => (samples += 1, current) },
      settings: async () => ({ pollMs: 5000, idleThresholdMs: 60_000, appIdleThresholdMs: 300_000 }),
      logger: { warn: () => undefined, debug: () => undefined },
      snapshotCacheMs: 0,
    });
    const snap = await provider.snapshot();
    expect(snap).toMatchObject({ idleMs: 0, atKeyboard: true, appIdleMs: 0, inApp: true, activeWindow: { title: 'zsh', app: 'kitty' }, batteryPercent: 80, sinceLastMessageMs: null });
    expect(snap.localTime).toMatch(/^\w{3} \d\d:\d\d$/);
    const got: string[] = [];
    provider.subscribe((e) => got.push(e.name));
    expect(provider.polling).toBe(false);
    provider.setInterest(['time', 'custom:x' as never]);
    await new Promise((r) => setTimeout(r, 5));
    expect(provider.polling).toBe(false);
    provider.setInterest(['user-idle']);
    await new Promise((r) => setTimeout(r, 20));
    expect(provider.polling).toBe(true);
    current = { ...base, idleMs: 90_000 };
    await provider.tick();
    expect(got).toEqual(['user-idle']);
    provider.pushActiveWindow({ title: 'Mail', app: 'thunderbird', class: 'thunderbird' });
    expect(got).toEqual(['user-idle', 'window-changed', 'app-launched']);
    provider.setInterest([]);
    await new Promise((r) => setTimeout(r, 5));
    expect(provider.polling).toBe(false);
    await provider.dispose();
    expect(samples).toBeGreaterThan(0);
  });

  it('picks up a changed poll interval on refreshSettings (the loop captured the old one)', async () => {
    let pollMs = 5000;
    let samples = 0;
    const provider = new PresenceProvider({
      sampler: { sample: async () => (samples += 1, { ...base }) },
      settings: async () => ({ pollMs, idleThresholdMs: 60_000, appIdleThresholdMs: 300_000 }),
      logger: { warn: () => undefined, debug: () => undefined },
      snapshotCacheMs: 0,
    });
    provider.setInterest(['user-idle']);
    await new Promise((r) => setTimeout(r, 20));
    expect(provider.polling).toBe(true);
    const afterFirstPoll = samples;

    // 5 s between polls: nothing more is sampled on its own within the test.
    await new Promise((r) => setTimeout(r, 30));
    expect(samples).toBe(afterFirstPoll);

    // Settings → Senses lowered the interval; the running loop has to restart.
    pollMs = 1000; // clamped to the 500 ms floor below
    await provider.refreshSettings();
    await new Promise((r) => setTimeout(r, 20));
    expect(samples).toBeGreaterThan(afterFirstPoll);
    expect(provider.polling).toBe(true);

    // Refreshing while nothing is interested does not start a loop.
    provider.setInterest([]);
    await new Promise((r) => setTimeout(r, 5));
    await provider.refreshSettings();
    expect(provider.polling).toBe(false);
    await provider.dispose();
  });

  it('derives snapshot fields', () => {
    expect(dayPartOf(new Date(2026, 0, 1, 3))).toBe('night');
    expect(dayPartOf(new Date(2026, 0, 1, 7))).toBe('early-morning');
    expect(dayPartOf(new Date(2026, 0, 1, 14))).toBe('afternoon');
    expect(dayPartOf(new Date(2026, 0, 1, 22))).toBe('late-evening');
    const thresholds = { idleThresholdMs: 120_000, appIdleThresholdMs: 300_000 };
    expect(toSnapshot({ ...base, idleMs: 200_000 }, thresholds, new Date(2026, 0, 1, 9, 5)).atKeyboard).toBe(false);
    // The two timers are read against their own thresholds: busy elsewhere for 6 minutes is at the
    // keyboard but not in the app.
    const busyElsewhere = toSnapshot({ ...base, idleMs: 0, appIdleMs: 360_000 }, thresholds, new Date(2026, 0, 1, 9, 5));
    expect(busyElsewhere).toMatchObject({ atKeyboard: true, inApp: false, appIdleMs: 360_000 });
    expect(toSnapshot({ ...base, appIdleMs: 60_000 }, thresholds, new Date(2026, 0, 1, 9, 5)).inApp).toBe(true);
  });
});

describe('samplers + watch parsing', () => {
  it('parses active window and now-playing outputs', () => {
    expect(parseActiveWindowOutput('{"title":"Inbox","app":"firefox","class":"Firefox"}')).toEqual({ title: 'Inbox', app: 'firefox', class: 'Firefox' });
    expect(parseActiveWindowOutput('Inbox\tfirefox\n')).toEqual({ title: 'Inbox', app: 'firefox' });
    expect(parseActiveWindowOutput('')).toBeNull();
    expect(parseHyprActiveWindow('{"address":"0x1","class":"kitty","title":"zsh","initialClass":"kitty"}')).toEqual({ title: 'zsh', app: 'kitty', class: 'kitty' });
    expect(parseHyprActiveWindow('{}')).toBeNull();
    expect(parseHyprActiveWindowEvent('firefox,Inbox — Mozilla Firefox')).toEqual({ title: 'Inbox — Mozilla Firefox', app: 'firefox', class: 'firefox' });
    expect(parseHyprActiveWindowEvent(',')).toBeNull();
    expect(parseNowPlayingOutput('{"title":"Blue","artist":"X","album":"","app":"spotify","status":"Playing"}')).toEqual({ title: 'Blue', artist: 'X', app: 'spotify', status: 'playing' });
    expect(parseNowPlayingOutput('{"title":"Blue","status":"Stopped"}')).toBeNull();
    expect(parseNowPlayingOutput('No players found')).toBeNull();
  });

  it('ignores dotfiles and partial downloads', () => {
    expect(shouldIgnoreFile('.hidden')).toBe(true);
    expect(shouldIgnoreFile('movie.mp4.part')).toBe(true);
    expect(shouldIgnoreFile('x.crdownload')).toBe(true);
    expect(shouldIgnoreFile('notes.txt~')).toBe(true);
    expect(shouldIgnoreFile('report.pdf')).toBe(false);
  });
});

describe('readLinuxBatteryPercent', () => {
  /** A /sys/class/power_supply tree: each entry is name → files. */
  function sysfs(devices: Record<string, Record<string, string>>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-power-'));
    for (const [name, files] of Object.entries(devices)) {
      fs.mkdirSync(path.join(root, name));
      for (const [file, value] of Object.entries(files)) fs.writeFileSync(path.join(root, name, file), `${value}\n`);
    }
    return root;
  }

  it('ignores peripheral batteries, which is all a desktop has', () => {
    // Verbatim from a desktop with a Logitech mouse: the only power_supply entry.
    const root = sysfs({ hidpp_battery_0: { type: 'Battery', scope: 'Device', capacity: '61', status: 'Discharging' } });
    expect(readLinuxBatteryPercent(root)).toBeNull();
  });

  it('reads the machine battery, with or without a scope file, and skips the mains adapter', () => {
    expect(readLinuxBatteryPercent(sysfs({ AC: { type: 'Mains', online: '1' }, BAT0: { type: 'Battery', capacity: '87' } }))).toBe(87);
    expect(readLinuxBatteryPercent(sysfs({ BAT0: { type: 'Battery', scope: 'System', capacity: '5' } }))).toBe(5);
    // A laptop with a wireless mouse plugged in: the laptop battery wins whichever comes first.
    expect(readLinuxBatteryPercent(sysfs({ hidpp_battery_0: { type: 'Battery', scope: 'Device', capacity: '61' }, BAT0: { type: 'Battery', capacity: '42' } }))).toBe(42);
  });

  it('clamps nonsense and returns null when there is nothing to read', () => {
    expect(readLinuxBatteryPercent(sysfs({ BAT0: { type: 'Battery', capacity: '140' } }))).toBe(100);
    expect(readLinuxBatteryPercent(sysfs({ BAT0: { type: 'Battery', capacity: 'n/a' } }))).toBeNull();
    expect(readLinuxBatteryPercent(sysfs({}))).toBeNull();
    expect(readLinuxBatteryPercent('/nope/does-not-exist')).toBeNull();
  });
});
