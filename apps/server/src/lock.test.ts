import { describe, expect, it } from 'vitest';
import type { TodoStore } from '@rp/core';
import type { ActionContext } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import { PHONE_PROXY_MODULES, serverLockHandler } from './remote-handlers.js';

const ctx = { packId: 'p', characterId: 'nyx', sessionId: 's', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } } as unknown as ActionContext;

function setup(online = true) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown> }> = [];
  const gw = {
    phoneDevice: (device: string) => (device === 'phone' ? { id: 'dev-1', name: 'Pixel', online, lastSeen: null } : undefined),
    call: async (device: string, ability: string, method: string, args: Record<string, unknown>) => {
      calls.push({ device, ability, method, args });
      return { id: 'ls-1', mine: true };
    },
  } as unknown as ClientGateway;
  const todo = {} as TodoStore;
  return { calls, handler: serverLockHandler(() => gw, todo, undefined) };
}

describe('sdk.lock on the server', () => {
  it('is not forwarded as it is', () => {
    expect(PHONE_PROXY_MODULES).not.toContain('lock');
  });

  it('turns addTime(ms), removeTime(ms) and setHidden(b) into the fields the phone reads', async () => {
    const { calls, handler } = setup();
    await handler.invoke('addTime', [7_200_000], ctx);
    await handler.invoke('removeTime', [60_000], ctx);
    await handler.invoke('setHidden', [true], ctx);
    await handler.invoke('setInitialTime', [3_600_000], ctx);
    expect(calls).toEqual([
      { device: 'dev-1', ability: 'lock', method: 'addTime', args: { characterRef: 'p/nyx', ms: 7_200_000 } },
      { device: 'dev-1', ability: 'lock', method: 'removeTime', args: { characterRef: 'p/nyx', ms: 60_000 } },
      { device: 'dev-1', ability: 'lock', method: 'setHidden', args: { characterRef: 'p/nyx', hidden: true } },
      { device: 'dev-1', ability: 'lock', method: 'setInitialTime', args: { characterRef: 'p/nyx', ms: 3_600_000 } },
    ]);
  });

  it('still takes the object form ({ ms } / { hidden })', async () => {
    const { calls, handler } = setup();
    await handler.invoke('addTime', [{ ms: 7_200_000 }], ctx);
    await handler.invoke('setHidden', [{ hidden: false }], ctx);
    expect(calls.map((c) => c.args)).toEqual([
      { characterRef: 'p/nyx', ms: 7_200_000 },
      { characterRef: 'p/nyx', hidden: false },
    ]);
  });

  it('answers with the device and refuses an offline phone', async () => {
    const { handler } = setup();
    expect(await handler.invoke('status', [], ctx)).toEqual({ id: 'ls-1', mine: true, device: 'phone' });
    const offline = setup(false);
    await expect(offline.handler.invoke('addTime', [60_000], ctx)).rejects.toThrow(RpError);
    expect(offline.calls).toEqual([]);
  });
});
