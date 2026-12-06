import { describe, expect, it } from 'vitest';
import type { TodoItem } from '@rp/shared';
import { syncCalls, wireItem } from './todo-sync.js';

const item = (id: string, extra: Partial<TodoItem> = {}): TodoItem => ({
  id,
  title: `Item ${id}`,
  proof: 'none',
  locked: false,
  status: 'open',
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  snoozedTimes: 0,
  ...extra,
});

describe('to-do wire shape', () => {
  it('keeps what the phone shows and clips long notes', () => {
    expect(wireItem(item('a', { notes: 'x'.repeat(5000), closedBy: 'desktop', proofPending: true }))).toEqual({
      id: 'a',
      title: 'Item a',
      notes: `${'x'.repeat(999)}…`,
      proof: 'none',
      locked: false,
      snoozedTimes: 0,
    });
  });

  it('splits a big list into one sync and then upserts, open items only', () => {
    const items = Array.from({ length: 200 }, (_, i) => item(`i${i}`, { notes: 'n'.repeat(900) }));
    items.push(item('closed', { status: 'done' }));
    const calls = syncCalls({ characterRef: 'p/v', items });
    expect(calls[0]!.method).toBe('sync');
    expect(calls.slice(1).every((c) => c.method === 'upsert')).toBe(true);
    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) expect(JSON.stringify(c.args).length).toBeLessThan(45_000);
    expect(calls.flatMap((c) => c.args.items.map((i) => i.id))).toEqual(items.slice(0, 200).map((i) => i.id));
    // An empty list is still one sync, so the phone clears it.
    expect(syncCalls({ characterRef: 'p/v', items: [] })).toEqual([{ method: 'sync', args: { characterRef: 'p/v', items: [] } }]);
  });
});
