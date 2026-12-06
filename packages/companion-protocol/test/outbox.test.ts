import { describe, expect, it } from 'vitest';
import { Outbox, OutboxFullError, type OutgoingFrame } from '../src/outbox.js';
import type { Frame } from '../src/generated/frames.js';

const send = (n: number): OutgoingFrame => ({ t: 'send', sessionId: 's', clientMessageId: `c${n}`, text: `m${n}` });
const event = (id: string): OutgoingFrame => ({ t: 'event', id, name: 'safe-stop', data: { source: 'app' }, at: 1 });
const ping: OutgoingFrame = { t: 'ping', time: 1 };

describe('Outbox', () => {
  it('numbers every frame and keeps only reliable ones', () => {
    const o = new Outbox();
    const a = o.send(ping);
    const b = o.send(send(1));
    const c = o.send(event('e1'));
    expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
    expect(o.pendingCount).toBe(2);
    expect(Object.keys(b).slice(0, 2)).toEqual(['t', 'seq']);
  });

  it('drops frames once acked, by piggyback or ack frame', () => {
    const o = new Outbox();
    o.send(send(1));
    o.send(send(2));
    o.send(send(3));
    o.receive({ t: 'pong', seq: 1, ack: 2, time: 1 });
    expect(o.replay().map((f) => f.seq)).toEqual([3]);
    o.receive({ t: 'ack', seq: 2, ack: 3 });
    expect(o.pendingCount).toBe(0);
  });

  it('replays unacked reliable frames with their seq and a fresh ack, never ephemeral ones', () => {
    const phone = new Outbox();
    const desk = new Outbox();
    const hello1 = phone.send({ t: 'hello', deviceId: 'd', name: 'P', platform: 'android', appVersion: '1', protocol: 1, abilities: [] });
    const ev = phone.send(event('e1'));
    phone.send({ t: 'presence', foreground: true, chatVisible: null, screenOn: true });
    // Connection drops before anything arrives. Reconnect: hello first, then the replay.
    expect(desk.receive(hello1)).toBe(true);
    desk.send({ t: 'welcome', name: 'D', protocol: 1, characters: [], serverTime: 1 });
    const hello2 = phone.send({ t: 'hello', deviceId: 'd', name: 'P', platform: 'android', appVersion: '1', protocol: 1, abilities: [] });
    const replay = phone.replay();
    expect(replay.map((f) => [f.t, f.seq])).toEqual([['event', ev.seq]]);
    expect(desk.receive(hello2)).toBe(true);
    // The replayed event has a lower seq than hello2, and is still delivered: only reliable seqs dedupe.
    expect(desk.receive(replay[0]!)).toBe(true);
    expect(desk.lastReceived).toBe(ev.seq);
    expect(desk.needsAck).toBe(true);
    const ack = desk.ackFrame();
    expect(ack.ack).toBe(ev.seq);
    expect(desk.needsAck).toBe(false);
    phone.receive(ack);
    expect(phone.pendingCount).toBe(0);
  });

  it('delivers a repeated reliable frame once', () => {
    const phone = new Outbox();
    const desk = new Outbox();
    const f = phone.send(send(1));
    expect(desk.receive(f)).toBe(true);
    expect(desk.receive(phone.replay()[0]!)).toBe(false);
    expect(desk.lastReceived).toBe(f.seq);
  });

  it('dedupes events by id even under a new seq', () => {
    const desk = new Outbox();
    const a = new Outbox().send(event('e1'));
    const b: Frame = { ...a, seq: a.seq + 10 };
    expect(desk.receive(a)).toBe(true);
    expect(desk.receive(b)).toBe(false);
    expect(desk.lastReceived).toBe(b.seq);
  });

  it('forgets the oldest event ids beyond its memory', () => {
    const desk = new Outbox({ eventIdMemory: 2 });
    const src = new Outbox();
    for (const id of ['a', 'b', 'c']) desk.receive(src.send(event(id)));
    expect(desk.state().recentEventIds).toEqual(['b', 'c']);
  });

  it('piggybacks the ack on outgoing frames', () => {
    const o = new Outbox();
    expect(o.send(ping).ack).toBeUndefined();
    o.receive({ t: 'send', seq: 4, sessionId: 's', clientMessageId: 'c', text: 'x' });
    expect(o.send(ping).ack).toBe(4);
    expect(o.needsAck).toBe(false);
  });

  it('survives a restart through its state', () => {
    const o = new Outbox();
    o.send(send(1));
    o.receive({ t: 'event', seq: 3, id: 'e9', name: 'safe-stop', data: { source: 'app' }, at: 1 });
    const back = new Outbox({ state: JSON.parse(JSON.stringify(o.state())) });
    expect(back.send(ping).seq).toBe(2);
    expect(back.lastReceived).toBe(3);
    expect(back.replay().map((f) => f.seq)).toEqual([1]);
    expect(back.receive({ t: 'event', seq: 9, id: 'e9', name: 'safe-stop', data: { source: 'app' }, at: 1 })).toBe(false);
  });

  it('refuses to grow past maxPending', () => {
    const o = new Outbox({ maxPending: 1 });
    o.send(send(1));
    expect(() => o.send(send(2))).toThrow(OutboxFullError);
    expect(() => o.send(ping)).not.toThrow();
  });
});
