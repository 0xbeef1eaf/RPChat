import { describe, expect, it } from 'vitest';
import type { ActionContext, Json } from '@rp/shared';
import { PhoneHandler, captureOptions, type CaptureOptions } from './phone.js';

describe('sdk.phone.capture countdownSeconds', () => {
  it('takes whole seconds 0..30', () => {
    expect(captureOptions({ countdownSeconds: 5 }).countdownSeconds).toBe(5);
    expect(captureOptions({ countdownSeconds: 0 }).countdownSeconds).toBe(0);
    expect(captureOptions({})).not.toHaveProperty('countdownSeconds');
    for (const bad of [-1, 31, 1.5, '3']) expect(() => captureOptions({ countdownSeconds: bad })).toThrow(/countdownSeconds must be a whole number from 0 to 30/);
  });

  it('is passed on to the capture', async () => {
    const seen: CaptureOptions[] = [];
    const handler = new PhoneHandler({
      capture: async (_device, _ref, opts) => {
        seen.push(opts);
        return { asset: { source: 'home', path: 'companion/a.jpg' }, kind: 'photo', takenAt: '', device: 'Pixel', verified: true } as never;
      },
    });
    const ctx = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } } as ActionContext;
    await handler.invoke('capture', [{ countdownSeconds: 10 } as Json], ctx);
    expect(seen[0]).toMatchObject({ kind: 'photo', countdownSeconds: 10 });
  });
});
