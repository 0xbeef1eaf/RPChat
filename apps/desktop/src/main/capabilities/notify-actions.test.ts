import { describe, expect, it } from 'vitest';
import type { ActionNotification, SpawnedNotifySend } from './notify-actions.js';
import { LinuxActionNotifier, helpHasActions, notifySendArgs, parseActions, parseGdbusCapabilities, parseNotifySendOutput } from './notify-actions.js';

const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined };

describe('notification actions', () => {
  it('checks the actions option', () => {
    expect(parseActions(undefined)).toBeUndefined();
    expect(parseActions([])).toBeUndefined();
    expect(parseActions([{ id: 'snooze', label: '  Snooze\n30 min ' }])).toEqual([{ id: 'snooze', label: 'Snooze 30 min' }]);
    expect(parseActions([{ id: 'a', label: 'x'.repeat(50) }])![0]!.label).toHaveLength(32);
    expect(() => parseActions([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }])).toThrow(/twice/);
    expect(() => parseActions([{ id: 'has space', label: 'A' }])).toThrow();
    expect(() => parseActions([{ id: 'default', label: 'A' }])).toThrow();
    expect(() => parseActions([1, 2, 3, 4].map((i) => ({ id: `a${i}`, label: 'A' })))).toThrow(/at most 3/);
  });

  it('builds the notify-send command', () => {
    const actions = [{ id: 'done', label: 'Done' }, { id: 'snooze', label: 'Snooze = 30' }];
    expect(notifySendArgs({ title: '-Luna', body: 'Stretch?', urgency: 'normal', actions })).toEqual([
      '--app-name=rpchat', '--urgency=normal', '--print-id', '--action=done=Done', '--action=snooze=Snooze = 30', '--', '-Luna', 'Stretch?',
    ]);
    expect(notifySendArgs({ title: 'T', body: '', urgency: 'critical', actions })).toEqual([
      '--app-name=rpchat', '--urgency=critical', '--expire-time=0', '--print-id', '--action=done=Done', '--action=snooze=Snooze = 30', '--', 'T',
    ]);
  });

  it('reads notify-send output, the id first and then the action', () => {
    expect(parseNotifySendOutput('')).toEqual({});
    expect(parseNotifySendOutput('17\n')).toEqual({ serverId: '17' });
    expect(parseNotifySendOutput('17\nsnooze\n')).toEqual({ serverId: '17', action: 'snooze' });
  });

  it('reads the probes', () => {
    expect(helpHasActions('  -A, --action=[NAME=]Text...       Specifies the actions')).toBe(true);
    expect(helpHasActions('  -u, --urgency=LEVEL')).toBe(false);
    expect(parseGdbusCapabilities("(['actions', 'body', 'persistence'],)\n")).toEqual(['actions', 'body', 'persistence']);
    expect(parseGdbusCapabilities('([],)')).toEqual([]);
    expect(parseGdbusCapabilities('Error: no such name')).toBeUndefined();
  });
});

class FakeChild implements SpawnedNotifySend {
  stdout: Array<(chunk: string) => void> = [];
  exit: Array<(code: number | null) => void> = [];
  error: Array<(err: Error) => void> = [];
  killed = false;
  onStdout(l: (chunk: string) => void): void {
    this.stdout.push(l);
  }
  onExit(l: (code: number | null) => void): void {
    this.exit.push(l);
  }
  onError(l: (err: Error) => void): void {
    this.error.push(l);
  }
  kill(): void {
    this.killed = true;
  }
  print(text: string): void {
    for (const l of this.stdout) l(text);
  }
}

function notification(onAction: (id: string) => void): ActionNotification {
  return { title: 'Luna', body: 'Stretch?', urgency: 'normal', actions: [{ id: 'done', label: 'Done' }, { id: 'snooze', label: 'Snooze' }], onAction: (a) => onAction(a.id) };
}

describe('LinuxActionNotifier', () => {
  const probes = (help: string, caps: string) => async (file: string) => ({ code: 0, stdout: file === 'notify-send' ? help : caps });

  it('shows buttons through notify-send and reports the click once', async () => {
    const child = new FakeChild();
    const clicked: string[] = [];
    let args: string[] = [];
    const notifier = new LinuxActionNotifier({ logger, run: probes('--action=[NAME=]Text', "(['actions'],)"), spawnNotifySend: (a) => ((args = a), child), fallback: () => clicked.push('fallback') });
    const shown = notifier.show(notification((id) => clicked.push(id)));
    await new Promise((r) => setTimeout(r, 0));
    child.print('17\n');
    expect(await shown).toBe(true);
    expect(args).toContain('--action=snooze=Snooze');
    child.print('snoo');
    child.print('ze\n');
    child.print('done\n');
    expect(clicked).toEqual(['snooze']);
    notifier.dispose();
    expect(child.killed).toBe(true);
  });

  it('falls back to a plain notification without action support', async () => {
    for (const [help, caps] of [['-u, --urgency', "(['actions'],)"], ['--action=X', "(['body'],)"]] as const) {
      const fell: string[] = [];
      const notifier = new LinuxActionNotifier({ logger, run: probes(help, caps), spawnNotifySend: () => new FakeChild(), fallback: (n) => fell.push(n.title) });
      expect(await notifier.show(notification(() => undefined))).toBe(false);
      expect(fell).toEqual(['Luna']);
    }
  });

  it('falls back when notify-send cannot start, and stops trying it', async () => {
    const child = new FakeChild();
    const fell: string[] = [];
    let spawned = 0;
    const notifier = new LinuxActionNotifier({ logger, run: probes('--action=X', "(['actions'],)"), spawnNotifySend: () => (spawned++, child), fallback: (n) => fell.push(n.title) });
    const shown = notifier.show(notification(() => undefined));
    await new Promise((r) => setTimeout(r, 0));
    for (const l of child.error) l(new Error('ENOENT'));
    expect(await shown).toBe(false);
    expect(await notifier.show(notification(() => undefined))).toBe(false);
    expect(spawned).toBe(1);
    expect(fell).toEqual(['Luna', 'Luna']);
  });
});
