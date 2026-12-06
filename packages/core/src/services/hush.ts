/**
 * The quiet window after the user presses Stop (`safe-stop`, docs/spec/companion.md §6.4).
 *
 * For 15 minutes every character is hushed: its notifications (desktop and phone) are dropped and
 * its wakes are paused. Each character may still run exactly **one** `priority: "high"` wake in
 * the window, so it can offer aftercare. A second Stop starts a fresh window, with a fresh
 * allowance.
 *
 * The window and the used high wakes are saved in storage (`state` scope `host`, key `hush`), so a
 * restart of the app inside the 15 minutes keeps the characters quiet. `load()` reads it back
 * at engine start.
 */
import type { Json, Storage } from '@rp/shared';
import type { Clock } from '../types.js';

/** Where the window is saved: `storage.state` scope and key. */
export const HUSH_SCOPE = 'host';
export const HUSH_KEY = 'hush';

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
  /** Keeps the window across a restart. Without it the window lives in memory only. */
  store?: Pick<Storage['state'], 'get' | 'set' | 'delete'>;
  logger?: { warn(msg: string, err?: unknown): void };
}

export class HushService {
  private window: { since: number; until: number; by: string } | undefined;
  /** Characters that used their one high wake in the current window. */
  private readonly highWakeUsed = new Set<string>();

  /** Saves run one after another, so the stored state is always the latest. */
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly o: HushServiceOptions) {}

  /** Reads a window saved before a restart. A window that has ended meanwhile is dropped. */
  async load(): Promise<void> {
    const store = this.o.store;
    if (!store) return;
    let raw: Json | undefined;
    try {
      raw = await store.get(HUSH_SCOPE, HUSH_KEY);
    } catch (err) {
      this.o.logger?.warn('[hush] reading the saved window failed', err);
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const { since, until, by, highWakeUsed } = raw as Record<string, Json>;
    if (typeof since !== 'number' || typeof until !== 'number' || typeof by !== 'string') return;
    if (this.nowMs() >= until) {
      this.persist();
      return;
    }
    this.window = { since, until, by };
    this.highWakeUsed.clear();
    if (Array.isArray(highWakeUsed)) for (const ref of highWakeUsed) if (typeof ref === 'string') this.highWakeUsed.add(ref);
  }

  /** Resolves once every change so far is saved (tests, shutdown). */
  flush(): Promise<void> {
    return this.saving;
  }

  private persist(): void {
    const store = this.o.store;
    if (!store) return;
    const w = this.window;
    const value: Json | undefined = w ? { since: w.since, until: w.until, by: w.by, highWakeUsed: [...this.highWakeUsed] } : undefined;
    this.saving = this.saving
      .then(() => (value ? store.set(HUSH_SCOPE, HUSH_KEY, value) : store.delete(HUSH_SCOPE, HUSH_KEY)))
      .catch((err: unknown) => this.o.logger?.warn('[hush] saving the window failed', err));
  }

  private nowMs(): number {
    return this.o.now().getTime();
  }

  /** Start (or restart) the window for every character. */
  start(by: string): HushState {
    const since = this.nowMs();
    this.window = { since, until: since + (this.o.durationMs ?? HUSH_MS), by };
    this.highWakeUsed.clear();
    this.persist();
    return this.state()!;
  }

  /** End the window now (tests, or a later "all clear"). */
  clear(): void {
    const had = this.window !== undefined;
    this.window = undefined;
    this.highWakeUsed.clear();
    if (had) this.persist();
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
    this.persist();
    return true;
  }
}
