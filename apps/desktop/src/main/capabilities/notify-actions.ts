/**
 * Buttons on OS notifications (`sdk.ui.notify(title, body, { actions })`).
 *
 * Electron shows notification actions on macOS and Windows only. On Linux they go through the
 * freedesktop notification service instead, by way of `notify-send --action` (libnotify 0.8 or
 * newer): it shows the notification, stays running until it is closed, and prints the chosen
 * action's name. One short-lived process per notification with buttons, nothing else. Where that
 * is not possible (an older notify-send, a notification server without the `actions` capability,
 * no notify-send at all) the notification is shown without buttons and the caller is told.
 */
import { spawn } from 'node:child_process';
import { RpError } from '@rp/shared';
import type { Logger } from '@rp/core';

export interface NotificationAction {
  id: string;
  label: string;
}

export type ActionUrgency = 'low' | 'normal' | 'critical';

export interface ActionNotification {
  title: string;
  body: string;
  urgency: ActionUrgency;
  actions: NotificationAction[];
  /** Called with the action the user clicked (at most once). */
  onAction(action: NotificationAction): void;
}

/** Shows a notification with buttons; resolves with whether the buttons could be shown. */
export interface ActionNotifier {
  show(notification: ActionNotification): Promise<boolean>;
  dispose(): void;
}

export const ACTION_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
export const ACTIONS_MAX = 3;
export const ACTION_LABEL_MAX = 32;
/** A notification still waiting for a click after this long is let go (its buttons stop working). */
export const ACTION_WAIT_MAX_MS = 24 * 60 * 60 * 1000;
/** Notifications with buttons waiting at once; the oldest is let go beyond this. */
export const ACTION_WAITING_MAX = 20;

/**
 * Pure: the `actions` option checked and tidied; undefined when there are none. `default` is
 * refused: on Linux that name means "the body was clicked", not a button.
 */
export function parseActions(value: unknown): NotificationAction[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', 'actions must be an array of { id, label }');
  if (value.length === 0) return undefined;
  if (value.length > ACTIONS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${ACTIONS_MAX} actions per notification`);
  const seen = new Set<string>();
  return value.map((raw) => {
    const a = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = a['id'];
    if (typeof id !== 'string' || !ACTION_ID_RE.test(id) || id === 'default') {
      throw new RpError('INVALID_ARGUMENT', 'each action needs an id of 1-48 letters, digits or _ . : - (not "default")');
    }
    if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `action id "${id}" is used twice`);
    seen.add(id);
    const label = typeof a['label'] === 'string' ? a['label'].replace(/\s+/g, ' ').trim() : '';
    if (!label) throw new RpError('INVALID_ARGUMENT', `action "${id}" needs a label`);
    return { id, label: label.length > ACTION_LABEL_MAX ? `${label.slice(0, ACTION_LABEL_MAX - 1)}…` : label };
  });
}

/** Pure: the `notify-send` arguments for a notification with buttons. */
export function notifySendArgs(n: Pick<ActionNotification, 'title' | 'body' | 'urgency' | 'actions'>): string[] {
  return [
    '--app-name=rpchat',
    `--urgency=${n.urgency}`,
    // Like Electron's `timeoutType: 'never'` for a critical notification: it stays until dismissed.
    ...(n.urgency === 'critical' ? ['--expire-time=0'] : []),
    '--print-id',
    ...n.actions.map((a) => `--action=${a.id}=${a.label}`),
    '--',
    n.title,
    ...(n.body ? [n.body] : []),
  ];
}

/**
 * Pure: what `notify-send --print-id --action …` has printed so far: the server's notification id
 * (the first line), then the name of the action clicked, if any.
 */
export function parseNotifySendOutput(stdout: string): { serverId?: string; action?: string } {
  const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const out: { serverId?: string; action?: string } = {};
  let rest = lines;
  if (lines[0] !== undefined && /^\d+$/.test(lines[0])) {
    out.serverId = lines[0];
    rest = lines.slice(1);
  }
  if (rest[0] !== undefined) out.action = rest[0];
  return out;
}

/** Pure: whether `notify-send --help` lists `--action` (libnotify 0.8+). */
export function helpHasActions(help: string): boolean {
  return /--action[=\s]/.test(help);
}

/**
 * Pure: the capability list in `gdbus call … GetCapabilities` output (`(['actions', 'body'],)`).
 * Undefined when it cannot be read.
 */
export function parseGdbusCapabilities(output: string): string[] | undefined {
  const inner = /\(\s*\[(.*)\]\s*,?\s*\)/s.exec(output.trim());
  if (!inner) return undefined;
  return [...inner[1]!.matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]!);
}

export interface RunResult {
  code: number | null;
  stdout: string;
}

export interface LinuxActionNotifierDeps {
  logger: Pick<Logger, 'debug' | 'info' | 'warn'>;
  /** Run a command to completion (for the capability probes). */
  run?: (file: string, args: string[]) => Promise<RunResult>;
  /** Start `notify-send`; injectable for tests. */
  spawnNotifySend?: (args: string[]) => SpawnedNotifySend;
  /** The plain notification for when buttons are not possible. */
  fallback(n: ActionNotification): void;
}

/** The part of a child process the notifier uses. */
export interface SpawnedNotifySend {
  onStdout(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null) => void): void;
  onError(listener: (err: Error) => void): void;
  kill(): void;
}

/** Linux: buttons through `notify-send --action`, with a plain notification where that cannot work. */
export class LinuxActionNotifier implements ActionNotifier {
  private supported: Promise<boolean> | undefined;
  private readonly waiting = new Set<{ child: SpawnedNotifySend; timer: NodeJS.Timeout }>();

  constructor(private readonly deps: LinuxActionNotifierDeps) {}

  async show(n: ActionNotification): Promise<boolean> {
    if (!(await this.isSupported())) {
      this.deps.fallback(n);
      return false;
    }
    const child = (this.deps.spawnNotifySend ?? spawnNotifySend)(notifySendArgs(n));
    const entry = { child, timer: setTimeout(() => this.release(entry), ACTION_WAIT_MAX_MS) };
    entry.timer.unref?.();
    this.waiting.add(entry);
    if (this.waiting.size > ACTION_WAITING_MAX) this.release(this.waiting.values().next().value!);
    let stdout = '';
    let fired = false;
    child.onStdout((chunk) => {
      stdout += chunk;
      const { action } = parseNotifySendOutput(stdout);
      if (fired || action === undefined || !stdout.endsWith('\n')) return;
      const chosen = n.actions.find((a) => a.id === action);
      if (!chosen) return;
      fired = true;
      n.onAction(chosen);
    });
    return new Promise<boolean>((resolve) => {
      let settled = false;
      child.onError((err) => {
        this.release(entry);
        this.deps.logger.warn('[ui] notify-send could not run; showing the notification without buttons', err);
        this.supported = Promise.resolve(false);
        if (!settled) {
          settled = true;
          this.deps.fallback(n);
          resolve(false);
        }
      });
      child.onExit((code) => {
        this.release(entry);
        if (code !== 0 && code !== null) this.deps.logger.debug(`[ui] notify-send exited with ${code}`);
        if (!settled) {
          settled = true;
          resolve(code === 0);
        }
      });
      // A notification with buttons stays up waiting: once the server has taken it (its id is
      // printed), it is shown.
      child.onStdout(() => {
        if (!settled && parseNotifySendOutput(stdout).serverId !== undefined) {
          settled = true;
          resolve(true);
        }
      });
    });
  }

  /** Let every waiting notification go (on quit): their buttons stop doing anything. */
  dispose(): void {
    for (const entry of [...this.waiting]) this.release(entry);
  }

  private release(entry: { child: SpawnedNotifySend; timer: NodeJS.Timeout }): void {
    if (!this.waiting.delete(entry)) return;
    clearTimeout(entry.timer);
    entry.child.kill();
  }

  private isSupported(): Promise<boolean> {
    this.supported ??= this.probe();
    return this.supported;
  }

  private async probe(): Promise<boolean> {
    const run = this.deps.run ?? runToEnd;
    const help = await run('notify-send', ['--help']).catch(() => undefined);
    if (!help || !helpHasActions(help.stdout)) {
      this.deps.logger.info('[ui] notify-send with --action (libnotify 0.8+) is not available; notifications will have no buttons');
      return false;
    }
    const caps = await run('gdbus', [
      'call', '--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications',
      '--method', 'org.freedesktop.Notifications.GetCapabilities',
    ]).catch(() => undefined);
    const list = caps && caps.code === 0 ? parseGdbusCapabilities(caps.stdout) : undefined;
    // No gdbus, or an answer we cannot read: try anyway; the server shows the text either way.
    if (list && !list.includes('actions')) {
      this.deps.logger.info('[ui] the notification server does not show actions; notifications will have no buttons');
      return false;
    }
    return true;
  }
}

function runToEnd(file: string, args: string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (stdout += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
  });
}

function spawnNotifySend(args: string[]): SpawnedNotifySend {
  const child = spawn('notify-send', args, { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.setEncoding('utf8');
  return {
    onStdout: (listener) => void child.stdout.on('data', listener),
    onExit: (listener) => void child.on('exit', listener),
    onError: (listener) => void child.on('error', listener),
    kill: () => {
      if (child.exitCode === null && !child.killed) child.kill();
    },
  };
}
