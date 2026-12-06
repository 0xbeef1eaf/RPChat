/**
 * Reliable delivery over a connection that may drop. One Outbox per peer and direction pair
 * (the desktop keeps one per device, the phone one for its desktop), persisted between runs.
 *
 * The rules (the README states them for the Dart side too):
 * - Every frame gets the next seq (1, 2, 3, …), across reconnects and restarts.
 * - Reliable frame types (FRAME_INFO[t].reliable: send, event) stay in the outbox until the peer
 *   acks a seq at or above theirs. On reconnect they are sent again, in order, with their
 *   original seq, after hello/welcome.
 * - Other frames are sent once and forgotten.
 * - `ack` on any frame (and the ack frame) is the highest reliable seq received.
 * - A reliable frame whose seq is at or below that is a repeat: it is acked but not delivered.
 * - An event whose id was seen before is also not delivered (it may come back under a new seq if
 *   the phone lost its outbox state).
 */
import { FRAME_INFO, type AckFrame, type EventFrame, type Frame } from './generated/frames.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A frame body: everything but seq and ack, which the outbox fills in. */
export type OutgoingFrame = DistributiveOmit<Frame, 'seq' | 'ack'>;

export interface OutboxState {
  /** The seq the next frame gets. */
  nextSeq: number;
  /** The highest reliable seq received from the peer. */
  lastReceived: number;
  /** Reliable frames not acked yet, in seq order. */
  pending: Frame[];
  /** Recently seen event ids, oldest first. */
  recentEventIds: string[];
}

export class OutboxFullError extends Error {
  override name = 'OutboxFullError';
}

export interface OutboxOptions {
  state?: OutboxState;
  /** The most unacked reliable frames kept (default 10000). Beyond it send() throws. */
  maxPending?: number;
  /** How many event ids to remember for deduplication (default 4096). */
  eventIdMemory?: number;
}

export class Outbox {
  #nextSeq: number;
  #lastReceived: number;
  #lastAckSent: number;
  #pending: Frame[];
  #eventIds: string[];
  #eventIdSet: Set<string>;
  readonly #maxPending: number;
  readonly #eventIdMemory: number;

  constructor(opts: OutboxOptions = {}) {
    const s = opts.state;
    this.#nextSeq = s?.nextSeq ?? 1;
    this.#lastReceived = s?.lastReceived ?? 0;
    this.#lastAckSent = 0;
    this.#pending = [...(s?.pending ?? [])];
    this.#eventIds = [...(s?.recentEventIds ?? [])];
    this.#eventIdSet = new Set(this.#eventIds);
    this.#maxPending = opts.maxPending ?? 10000;
    this.#eventIdMemory = opts.eventIdMemory ?? 4096;
  }

  /** The highest reliable seq received: the value of `ack` on outgoing frames. */
  get lastReceived(): number {
    return this.#lastReceived;
  }

  /** True when reliable frames came in that the peer has not been told about. */
  get needsAck(): boolean {
    return this.#lastReceived > this.#lastAckSent;
  }

  /** Reliable frames waiting for an ack. */
  get pendingCount(): number {
    return this.#pending.length;
  }

  #header(): { ack?: number } {
    if (this.#lastReceived === 0) return {};
    this.#lastAckSent = this.#lastReceived;
    return { ack: this.#lastReceived };
  }

  /** Gives a frame its seq and ack, keeps it if reliable, and returns it for sending. */
  send(frame: OutgoingFrame): Frame {
    const reliable = FRAME_INFO[frame.t].reliable;
    if (reliable && this.#pending.length >= this.#maxPending) throw new OutboxFullError(`outbox full (${this.#maxPending} unacked frames)`);
    const { t, ...rest } = frame;
    const out = { t, seq: this.#nextSeq++, ...this.#header(), ...rest } as Frame;
    if (reliable) this.#pending.push(out);
    return out;
  }

  /** An explicit ack frame, for when nothing else is going out. */
  ackFrame(): AckFrame {
    this.#lastAckSent = this.#lastReceived;
    return { t: 'ack', seq: this.#nextSeq++, ack: this.#lastReceived };
  }

  /** The peer acked everything up to `upTo`. */
  acked(upTo: number): void {
    while (this.#pending.length && this.#pending[0]!.seq <= upTo) this.#pending.shift();
  }

  /** The unacked reliable frames to send again after hello/welcome, with a fresh ack. */
  replay(): Frame[] {
    const h = this.#header();
    return this.#pending.map((f) => ({ ...f, ...h }) as Frame);
  }

  /**
   * Processes an incoming frame: applies its ack, and decides whether to deliver it.
   * Returns false for a repeat (by seq, or by event id).
   */
  receive(frame: Frame): boolean {
    if (frame.ack !== undefined) this.acked(frame.ack);
    if (!FRAME_INFO[frame.t].reliable) return true;
    if (frame.seq <= this.#lastReceived) return false;
    this.#lastReceived = frame.seq;
    if (frame.t === 'event') return this.#rememberEvent(frame);
    return true;
  }

  #rememberEvent(frame: EventFrame): boolean {
    if (this.#eventIdSet.has(frame.id)) return false;
    this.#eventIds.push(frame.id);
    this.#eventIdSet.add(frame.id);
    while (this.#eventIds.length > this.#eventIdMemory) this.#eventIdSet.delete(this.#eventIds.shift()!);
    return true;
  }

  /** What to persist. Restore with `new Outbox({ state })`. */
  state(): OutboxState {
    return { nextSeq: this.#nextSeq, lastReceived: this.#lastReceived, pending: [...this.#pending], recentEventIds: [...this.#eventIds] };
  }
}
