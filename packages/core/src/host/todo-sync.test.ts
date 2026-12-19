import { describe, expect, it } from 'vitest';
import type { TodoItem } from '@rp/shared';
import { TodoPhoneSync, syncCalls, wireItem } from './todo-sync.js';

const item = (id: string, extra: Partial<TodoItem> = {}): TodoItem => ({
  id,
  title: `Item ${id}`,
  locked: false,
  status: 'open',
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  snoozedTimes: 0,
  ...extra,
});

describe('to-do wire shape', () => {
  it('keeps what the phone shows and clips long notes', () => {
    expect(wireItem(item('a', { notes: 'x'.repeat(5000), closedBy: 'desktop' }))).toEqual({
      id: 'a',
      title: 'Item a',
      notes: `${'x'.repeat(999)}…`,
      locked: false,
      snoozedTimes: 0,
    });
    // A proof item: what it wants, whether it is being checked, why the last check failed. Never verify.
    const proofed = item('p', { proof: { label: 'a photo', verify: { code: 'return true;' } }, status: 'checking', checkFailed: { why: 'blurry', at: '' } });
    expect(wireItem(proofed)).toMatchObject({ proof: { label: 'a photo' }, checking: true, checkFailed: 'blurry' });
    expect(JSON.stringify(wireItem(proofed))).not.toContain('return true');
    expect(syncCalls({ characterRef: 'p/v', items: [proofed] })[0]!.args.items.map((i) => i.id)).toEqual(['p']);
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

describe('TodoPhoneSync.resyncAll', () => {
  it('sends every live phone the current lists and has it drop the rest (a pack disabled)', async () => {
    let lists = [
      { characterRef: 'p/nyx', items: [item('a')] },
      { characterRef: 'p/maddy', items: [item('b')] },
    ];
    const calls: Array<[string, string, unknown]> = [];
    const sync = new TodoPhoneSync({
      lists: async () => lists,
      list: async (ref) => lists.find((l) => l.characterRef === ref) ?? { characterRef: ref, items: [] },
      gateway: { liveDevices: (ability) => (ability === 'todo' ? ['phone1'] : []), call: async (d, _a, m, args) => void calls.push([d, m, args]) },
      logger: { debug: () => undefined },
    });
    lists = lists.filter((l) => l.characterRef !== 'p/nyx');
    await sync.resyncAll();
    expect(calls[0]).toEqual(['phone1', 'retain', { characterRefs: ['p/maddy'] }]);
    expect(calls.slice(1).map(([, m, a]) => [m, (a as { characterRef: string }).characterRef])).toEqual([['sync', 'p/maddy']]);
  });
});
