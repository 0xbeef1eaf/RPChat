/**
 * The quiet window after the user presses Stop (`safe-stop`, docs/spec/companion.md §6.4).
 *
 * For 15 minutes every character is hushed: its notifications (desktop and phone) are dropped and
 * its wakes are paused. Each character may still run exactly **one** `priority: "high"` wake in
 * the window, so it can offer aftercare. A second Stop starts a fresh window, with a fresh
 * allowance.
 *
 * The state is in memory only. A restart ends the window early; that errs on the side of a
 * character being able to speak again, never on toys or media starting again (those were stopped
 * by the host, not by the hush).
 */
import type { Clock } from '../types.js';

/** How long a Stop keeps the characters quiet. */
export const HUSH_MS = 15 * 60_000;

export interface HushState {
  /** When the window started (ISO). */
  since: string;
  /** When it ends (ISO). */
  until: string;
  /** Who pressed Stop: `phone`, `desktop`, … */
  by: string;
}

export interface HushServiceOptions {
  now: Clock;
  durationMs?: number;
}

export class HushService {
  private window: { since: number; until: number; by: string } | undefined;
  /** Characters that used their one high wake in the current window. */
  private readonly highWakeUsed = new Set<string>();

  constructor(private readonly o: HushServiceOptions) {}

  private nowMs(): number {
    return this.o.now().getTime();
  }

  /** Start (or restart) the window for every character. */
  start(by: string): HushState {
    const since = this.nowMs();
    this.window = { since, until: since + (this.o.durationMs ?? HUSH_MS), by };
    this.highWakeUsed.clear();
    return this.state()!;
  }

  /** End the window now (tests, or a later "all clear"). */
  clear(): void {
    this.window = undefined;
    this.highWakeUsed.clear();
  }

  /** The current window, or null when nothing is hushed. */
  state(): HushState | null {
    const w = this.window;
    if (!w) return null;
    if (this.nowMs() >= w.until) {
      this.clear();
      return null;
    }
    return { since: new Date(w.since).toISOString(), until: new Date(w.until).toISOString(), by: w.by };
  }

  /** Whether this character is hushed right now. */
  active(_characterRef: string): boolean {
    return this.state() !== null;
  }

  /** Notifications (desktop and phone): false while hushed. */
  allowNotify(characterRef: string): boolean {
    return !this.active(characterRef);
  }

  /**
   * Whether a wake may run. Outside a window, always. Inside one, only the character's first
   * `high` wake, which this call uses up.
   */
  allowWake(characterRef: string, priority: 'normal' | 'high' = 'normal'): boolean {
    if (!this.active(characterRef)) return true;
    if (priority !== 'high' || this.highWakeUsed.has(characterRef)) return false;
    this.highWakeUsed.add(characterRef);
    return true;
  }
}
