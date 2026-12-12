import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessagingHandler, parseButtons, textWithButtons, type MessagingHandlerDeps, type MessagingPhone } from './messaging.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const LUNA = 'com.x.p/luna';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-msg-'));
  fs.mkdirSync(path.join(dir, 'pack', 'img'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pack', 'img', 'a.png'), 'png');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function setup(opts: { phone?: 'connected' | 'fails' | 'none'; desktop?: boolean } = {}) {
  const shown: Array<{ device: string; m: Parameters<MessagingPhone['show']>[1] }> = [];
  const desktop: Array<{ characterRef: string; text: string; thread: unknown }> = [];
  const phoneState = opts.phone ?? 'connected';
  const deps: MessagingHandlerDeps = {
    phone: {
      device: () => (phoneState === 'none' ? undefined : { id: 'dev1', name: 'Pixel 9' }),
      show: async (device, m) => {
        if (phoneState === 'fails') throw new Error('device-offline');
        shown.push({ device, m });
        return { notificationId: 'n1', device: 'Pixel 9' };
      },
    },
    threadOf: async (_s, threadId) => (threadId === 'quiet' ? { sessionId: 's2', id: 'quiet', title: 'Quiet', muted: true } : threadId === 't1' ? { sessionId: 's1', id: 't1', title: 'Gym' } : null),
    locate: (asset) => path.join(dir, 'pack', asset),
    ...(opts.desktop === false ? {} : { desktop: async (m: { characterRef: string; text: string; thread: unknown }) => void desktop.push(m) }),
  };
  return { h: new MessagingHandler(deps), shown, desktop };
}

describe('message buttons', () => {
  it('checks the buttons option', () => {
    expect(parseButtons(undefined)).toBeUndefined();
    expect(parseButtons([])).toBeUndefined();
    expect(parseButtons([{ id: 'done', label: ' Done ' }])).toEqual([{ id: 'done', label: 'Done' }]);
    expect(parseButtons([{ id: 'a', label: 'x'.repeat(50) }])![0]!.label).toHaveLength(40);
    expect(() => parseButtons([{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }])).toThrow(/twice/);
    expect(() => parseButtons([{ id: 'x'.repeat(49), label: 'A' }])).toThrow();
    expect(() => parseButtons([{ id: 'a' }])).toThrow(/label/);
    expect(() => parseButtons(Array.from({ length: 9 }, (_, i) => ({ id: `b${i}`, label: 'B' })))).toThrow(/at most 8/);
  });

  it('lists the options under the text where buttons cannot be tapped', () => {
    expect(textWithButtons('Pick', [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }])).toBe('Pick\n\n[A]  [B]');
  });
});

describe('notify', () => {
  it('goes to the phone with tappable buttons and the thread', async () => {
    const { h, shown, desktop } = setup();
    const result = await h.invoke('notify', ['Still in?', { buttons: [{ id: 'in', label: 'Still in' }], threadId: 't1' }], ctx);
    expect(result).toEqual({ ok: true, channel: 'Pixel 9', kind: 'companion', messageId: 'n1', buttons: 'inline', tappable: 1, attached: 0 });
    expect(shown).toEqual([{ device: 'dev1', m: { characterRef: LUNA, text: 'Still in?', buttons: [{ id: 'in', label: 'Still in' }], thread: { sessionId: 's1', id: 't1', title: 'Gym' } } }]);
    expect(desktop).toEqual([]);
  });

  it('lists more than three buttons under the text, as Android shows only three', async () => {
    const { h, shown } = setup();
    const buttons = [1, 2, 3, 4].map((i) => ({ id: `b${i}`, label: `B${i}` }));
    expect(await h.invoke('notify', ['Pick', { buttons }], ctx)).toMatchObject({ ok: true, buttons: 'text', tappable: 0 });
    expect(shown[0]!.m).toEqual({ characterRef: LUNA, text: 'Pick\n\n[B1]  [B2]  [B3]  [B4]', thread: null });
  });

  it('sends nothing for a muted thread', async () => {
    const { h, shown } = setup();
    expect(await h.invoke('notify', ['Hi', { threadId: 'quiet' }], ctx)).toEqual({ ok: false, channel: 'Pixel 9', kind: 'companion', muted: true, attached: 0 });
    expect(shown).toEqual([]);
  });

  it('shows a desktop notification without a phone, or when the phone cannot take it', async () => {
    const none = setup({ phone: 'none' });
    expect(await none.h.invoke('notify', ['Hi', { buttons: [{ id: 'a', label: 'A' }] }], ctx)).toEqual({ ok: true, channel: 'desktop', kind: 'desktop', buttons: 'text', tappable: 0, attached: 0 });
    expect(none.desktop).toEqual([{ characterRef: LUNA, text: 'Hi\n\n[A]', thread: null }]);
    const fails = setup({ phone: 'fails' });
    expect(await fails.h.invoke('notify', ['Hi'], ctx)).toMatchObject({ ok: true, kind: 'desktop' });
    await expect(setup({ phone: 'fails', desktop: false }).h.invoke('notify', ['Hi'], ctx)).rejects.toThrow('device-offline');
    expect(await setup({ phone: 'none', desktop: false }).h.invoke('notify', ['Hi'], ctx)).toEqual({ ok: false, attached: 0, reason: 'no-connected-client' });
  });

  it('checks attachments first, and says the files stay behind', async () => {
    const { h, shown } = setup();
    expect(await h.invoke('notify', ['Hi', { attach: ['img/a.png'] }], ctx)).toEqual({ ok: true, channel: 'Pixel 9', kind: 'companion', messageId: 'n1', attached: 0, reason: 'phone-needs-server' });
    await expect(h.invoke('notify', ['Hi', { attach: ['img/missing.png'] }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(shown).toHaveLength(1);
    expect(await setup({ phone: 'none' }).h.invoke('notify', ['Hi', { attach: ['img/a.png'] }], ctx)).toMatchObject({ kind: 'desktop', attached: 0, reason: 'desktop-notification' });
  });
});

describe('channels and send', () => {
  it('lists the phone while one is connected, and the desktop', async () => {
    expect(await setup().h.invoke('channels', [], ctx)).toEqual([{ name: 'phone', kind: 'companion' }, { name: 'desktop', kind: 'desktop' }]);
    expect(await setup({ phone: 'none' }).h.invoke('channels', [], ctx)).toEqual([{ name: 'desktop', kind: 'desktop' }]);
  });

  it('sends to the named channel only, and NOT_FOUND for any other name', async () => {
    const { h, shown, desktop } = setup();
    expect(await h.invoke('send', ['phone', 'Hi'], ctx)).toMatchObject({ ok: true, kind: 'companion' });
    expect(await h.invoke('send', ['desktop', 'Hi'], ctx)).toMatchObject({ ok: true, kind: 'desktop' });
    expect(shown).toHaveLength(1);
    expect(desktop).toHaveLength(1);
    await expect(h.invoke('send', ['telegram', 'Hi'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(setup({ phone: 'none' }).h.invoke('send', ['phone', 'Hi'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(setup({ phone: 'fails' }).h.invoke('send', ['phone', 'Hi'], ctx)).rejects.toThrow('device-offline');
  });
});
