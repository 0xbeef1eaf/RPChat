import { describe, expect, it } from 'vitest';
import type { ActionContext, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { LockHandler, VERIFY_ALPHABET, VERIFY_CODE_LENGTH, verifyCode, verifyOverlay } from './lock.js';

const ctx = { packId: 'p', characterId: 'velvet', sessionId: 's', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } } as unknown as ActionContext;
const SESSION = { id: 'ls-1', mine: true, state: 'locked', endsAt: 1, maxEndsAt: 2 };

const NOW_MS = Date.parse('2026-12-08T12:00:00.000Z');

function handler(answer: unknown = SESSION) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown> }> = [];
  const todos: Array<{ ref: string; item: Record<string, Json> }> = [];
  const removed: string[] = [];
  const captures: Array<{ device: string; ref: string; opts: Record<string, unknown> }> = [];
  const h = new LockHandler({
    call: async (device, ability, method, args) => {
      calls.push({ device, ability, method, args });
      if (answer instanceof Error) throw answer;
      return answer;
    },
    addTodo: async (ref, item) => {
      todos.push({ ref, item });
      return { id: 't-1', created: true };
    },
    removeTodo: async (_ref, id) => void removed.push(id),
    capture: async (device, ref, opts) => {
      captures.push({ device, ref, opts: { ...opts } });
      return { asset: { source: 'home', path: 'companion/x.jpg' }, kind: 'photo', takenAt: '2026-12-07T10:00:00.000Z', device: 'Pixel 9', verified: true };
    },
    code: () => 'ABCDE',
    now: () => NOW_MS,
  });
  return { h, calls, todos, removed, captures };
}

describe('sdk.lock', () => {
  it('sends the calling character with each call and adds the device', async () => {
    const { h, calls } = handler();
    expect(await h.invoke('status', [], ctx)).toEqual({ ...SESSION, device: 'phone' });
    await h.invoke('freeze', [{ device: 'Pixel 9' }], ctx);
    await h.invoke('unfreeze', [], ctx);
    await h.invoke('release', [], ctx);
    await h.invoke('addTime', [90_000.4], ctx);
    await h.invoke('removeTime', [60_000, { device: 'Pixel 9' }], ctx);
    await h.invoke('setHidden', [true], ctx);
    expect(calls).toEqual([
      { device: 'phone', ability: 'lock', method: 'status', args: { characterRef: 'p/velvet' } },
      { device: 'Pixel 9', ability: 'lock', method: 'freeze', args: { characterRef: 'p/velvet' } },
      { device: 'phone', ability: 'lock', method: 'unfreeze', args: { characterRef: 'p/velvet' } },
      { device: 'phone', ability: 'lock', method: 'release', args: { characterRef: 'p/velvet' } },
      { device: 'phone', ability: 'lock', method: 'addTime', args: { characterRef: 'p/velvet', ms: 90_000 } },
      { device: 'Pixel 9', ability: 'lock', method: 'removeTime', args: { characterRef: 'p/velvet', ms: 60_000 } },
      { device: 'phone', ability: 'lock', method: 'setHidden', args: { characterRef: 'p/velvet', hidden: true } },
    ]);
  });

  it('refuses bad arguments without calling the phone', async () => {
    const { h, calls } = handler();
    for (const [m, a] of [
      ['addTime', [0]],
      ['addTime', ['1h']],
      ['removeTime', [366 * 86_400_000]],
      ['setHidden', ['yes']],
      ['propose', []],
      ['propose', [{ durationMs: 3_600_000, minMs: 60_000, maxMs: 120_000 }]],
      ['propose', [{ minMs: 120_000 }]],
      ['propose', [{ minMs: 120_000, maxMs: 60_000 }]],
      ['propose', [{ durationMs: 3_600_000, message: 'x'.repeat(301) }]],
      ['allowHygiene', [{ durationMs: 30_000 }]],
      ['allowHygiene', [{ durationMs: 600_000, withinMs: 2 * 86_400_000 }]],
      ['status', [{ device: '' }]],
      ['task', [{ title: 'x', penaltyMs: -1 }]],
    ] as Array<[string, Json[]]>) {
      await expect(h.invoke(m, a, ctx), `${m} ${JSON.stringify(a)}`).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(h.invoke('open', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
    expect(calls).toEqual([]);
  });

  it('proposes a fixed length or a range, with the options', async () => {
    const { h, calls } = handler({ proposalId: 'lp-1', state: 'pending' });
    expect(await h.invoke('propose', [{ minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: false, message: ' Lock up. ' }], ctx)).toEqual({ proposalId: 'lp-1', state: 'pending', device: 'phone' });
    await h.invoke('propose', [{ durationMs: 600_000 }], ctx);
    expect(calls.map((c) => c.args)).toEqual([
      { characterRef: 'p/velvet', minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: false, message: 'Lock up.' },
      { characterRef: 'p/velvet', durationMs: 600_000 },
    ]);
  });

  it('setSettings configures initialMs, unlockAt, min/max time, hidden, and requireKeyholder', async () => {
    const { h, calls } = handler({ settings: { initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: true }, session: null });
    const res = await h.invoke('setSettings', [{ initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: true }], ctx);
    expect(res).toMatchObject({ settings: { initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: true }, device: 'phone' });
    await h.invoke('setSettings', [{ durationMs: 1_800_000, device: 'Pixel 9' }], ctx);
    const unlockIso = '2026-12-10T18:00:00.000Z';
    await h.invoke('setSettings', [{ unlockAt: unlockIso, hidden: true }], ctx);
    expect(calls).toEqual([
      { device: 'phone', ability: 'lock', method: 'setSettings', args: { characterRef: 'p/velvet', initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000, hidden: true, requireKeyholder: true } },
      { device: 'Pixel 9', ability: 'lock', method: 'setSettings', args: { characterRef: 'p/velvet', initialMs: 1_800_000, minMs: 1_800_000, maxMs: 1_800_000 } },
      { device: 'phone', ability: 'lock', method: 'setSettings', args: { characterRef: 'p/velvet', unlockAt: Date.parse(unlockIso), hidden: true } },
    ]);
    await expect(h.invoke('setSettings', [{}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setSettings', [{ minMs: 7_200_000, maxMs: 3_600_000 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setSettings', [{ durationMs: 3_600_000, minMs: 60_000 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setSettings', [{ initialMs: 1_800_000, minMs: 3_600_000 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setSettings', [{ unlockAt: '2026-12-08T11:00:00.000Z' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('setInitialTime and propose accept a duration or a specific unlockAt date & time', async () => {
    const { h, calls } = handler({ settings: { minMs: 3_600_000, maxMs: 3_600_000, hidden: false, requireKeyholder: false }, clamped: false, session: null });
    const unlockIso = '2026-12-09T18:00:00.000Z';
    const unlockMs = Date.parse(unlockIso);
    await h.invoke('setInitialTime', [7_200_000], ctx);
    await h.invoke('setInitialTime', [unlockIso], ctx);
    await h.invoke('setInitialTime', [{ unlockAt: unlockMs, device: 'Pixel 9' }], ctx);
    await h.invoke('propose', [{ unlockAt: unlockIso, message: 'Until tomorrow evening' }], ctx);
    await h.invoke('propose', [{ initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000 }], ctx);
    expect(calls).toEqual([
      { device: 'phone', ability: 'lock', method: 'setInitialTime', args: { characterRef: 'p/velvet', ms: 7_200_000 } },
      { device: 'phone', ability: 'lock', method: 'setInitialTime', args: { characterRef: 'p/velvet', unlockAt: unlockMs } },
      { device: 'Pixel 9', ability: 'lock', method: 'setInitialTime', args: { characterRef: 'p/velvet', unlockAt: unlockMs } },
      { device: 'phone', ability: 'lock', method: 'propose', args: { characterRef: 'p/velvet', unlockAt: unlockMs, message: 'Until tomorrow evening' } },
      { device: 'phone', ability: 'lock', method: 'propose', args: { characterRef: 'p/velvet', initialMs: 5_400_000, minMs: 3_600_000, maxMs: 7_200_000 } },
    ]);
    await expect(h.invoke('setInitialTime', [1_000], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setInitialTime', ['2026-12-08T10:00:00.000Z'], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('setInitialTime', [{}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('allows a hygiene opening', async () => {
    const { h, calls } = handler();
    await h.invoke('allowHygiene', [{ durationMs: 900_000, withinMs: 1_800_000 }], ctx);
    await h.invoke('allowHygiene', [{ durationMs: 900_000 }], ctx);
    expect(calls.map((c) => c.args)).toEqual([
      { characterRef: 'p/velvet', durationMs: 900_000, withinMs: 1_800_000 },
      { characterRef: 'p/velvet', durationMs: 900_000 },
    ]);
  });

  it('adds a to-do item and links it as a task', async () => {
    const { h, calls, todos } = handler();
    const r = await h.invoke('task', [{ title: '20 squats', proof: { verify: 'return true;' }, penaltyMs: 3_600_000, rewardMs: 900_000, device: 'Pixel 9' }], ctx);
    expect(todos).toEqual([{ ref: 'p/velvet', item: { title: '20 squats', proof: { verify: 'return true;' } } }]);
    expect(calls).toEqual([{ device: 'Pixel 9', ability: 'lock', method: 'linkTask', args: { characterRef: 'p/velvet', todoId: 't-1', penaltyMs: 3_600_000, rewardMs: 900_000 } }]);
    expect(r).toEqual({ todoId: 't-1', session: { ...SESSION, device: 'Pixel 9' } });
  });

  it('takes the to-do item back when the phone will not link it', async () => {
    const { h, removed } = handler(new RpError('CAPABILITY_FAILED', 'no session', { reason: 'no-session' }));
    await expect(h.invoke('task', [{ title: 'Kneel' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
    expect(removed).toEqual(['t-1']);
  });

  it('asks for a verification photo with a fresh code in the viewfinder', async () => {
    const { h, captures } = handler();
    const r = (await h.invoke('verify', [{ facing: 'back', timeoutMs: 60_000 }], ctx)) as Record<string, unknown>;
    expect(r['code']).toBe('ABCDE');
    expect(r['capture']).toMatchObject({ verified: true, device: 'Pixel 9' });
    expect(captures).toEqual([{ device: 'phone', ref: 'p/velvet', opts: { kind: 'photo', facing: 'back', timeoutMs: 60_000, overlay: 'Write ABCDE on paper and show it next to the lock' } }]);
    await expect(h.invoke('verify', [{ facing: 'up' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('makes readable codes', () => {
    for (let i = 0; i < 50; i++) {
      const c = verifyCode();
      expect(c).toHaveLength(VERIFY_CODE_LENGTH);
      expect([...c].every((ch) => VERIFY_ALPHABET.includes(ch))).toBe(true);
    }
    expect(verifyOverlay('ABCDE').length).toBeLessThanOrEqual(120);
  });

  it('passes the phone refusal through', async () => {
    const { h } = handler(new RpError('PERMISSION_DENIED', 'not yours', { reason: 'not-keyholder' }));
    await expect(h.invoke('addTime', [60_000], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'not-keyholder' } });
  });
});
