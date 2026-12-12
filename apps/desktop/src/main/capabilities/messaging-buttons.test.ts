import { describe, expect, it } from 'vitest';
import type { ActionContext, MessagingChannel } from '@rp/shared';
import type { MessagingPhone } from './messaging.js';
import { MessagingHandler, buildMessageRequest, inlineKeyboard, parseButtons, readsReplies, telegramMessageId, textWithButtons } from './messaging.js';

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const LUNA = 'com.x.p/luna';
const own: MessagingChannel = { name: 'luna', kind: 'telegram', token: '111:aaa', chatId: '1001', character: LUNA };
const shared: MessagingChannel = { name: 'discord', kind: 'discord', url: 'https://discord.example/hook' };

function handler(channels: MessagingChannel[]) {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    sent.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }));
  }) as unknown as typeof fetch;
  const h = new MessagingHandler({ channels: async () => channels, runCommand: async () => ({ code: 0, stdout: '', stderr: '' }) as never, fetchImpl });
  return { h, sent };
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

  it('lays out the keyboard: short labels three to a row, long ones a row each', () => {
    const short = [1, 2, 3, 4].map((i) => ({ id: `b${i}`, label: `B${i}` }));
    expect(inlineKeyboard(short).inline_keyboard.map((r) => r.length)).toEqual([3, 1]);
    expect(inlineKeyboard(short).inline_keyboard[0]![0]).toEqual({ text: 'B1', callback_data: 'rpb:b1' });
    expect(inlineKeyboard(short, true).inline_keyboard[0]![0]!.callback_data).toBe('rpk:b1');
    expect(inlineKeyboard([{ id: 'a', label: 'Starting my loop now' }, { id: 'b', label: 'No' }]).inline_keyboard.map((r) => r.length)).toEqual([1, 1]);
    // Telegram's callback data limit is 64 bytes.
    expect(inlineKeyboard([{ id: 'x'.repeat(48), label: 'x' }]).inline_keyboard[0]![0]!.callback_data.length).toBeLessThanOrEqual(64);
  });

  it('lists the options under the text where buttons cannot be tapped', () => {
    expect(textWithButtons('Done?', [{ id: 'y', label: 'Done' }, { id: 'n', label: "Can't now" }])).toBe("Done?\n\n[Done]  [Can't now]");
  });

  it('puts the keyboard in the Telegram request and reads the message id back', () => {
    const req = buildMessageRequest(own, 'hi', inlineKeyboard([{ id: 'a', label: 'A' }]));
    expect(JSON.parse(req!.body!)).toEqual({ text: 'hi', chat_id: '1001', reply_markup: { inline_keyboard: [[{ text: 'A', callback_data: 'rpb:a' }]] } });
    expect(telegramMessageId({ ok: true, result: { message_id: 5 } })).toBe('5');
    expect(telegramMessageId({ ok: false })).toBeUndefined();
    expect(readsReplies(own)).toBe(true);
    expect(readsReplies({ ...own, receive: false })).toBe(false);
    expect(readsReplies({ ...own, character: undefined })).toBe(false);
  });

  it('notify: inline buttons in the own thread, with the message id', async () => {
    const { h, sent } = handler([own]);
    const result = await h.invoke('notify', ['Still in?', { buttons: [{ id: 'in', label: 'Still in' }], keepButtons: true }], ctx);
    expect(result).toEqual({ ok: true, messageId: '77', buttons: 'inline', channel: 'luna', attached: 0 });
    expect(sent[0]!.body).toMatchObject({ text: 'Still in?', reply_markup: { inline_keyboard: [[{ text: 'Still in', callback_data: 'rpk:in' }]] } });
  });

  it('send: text fallback on a channel taps cannot come back from', async () => {
    const { h, sent } = handler([own, shared, { ...own, name: 'muted', receive: false }]);
    expect(await h.invoke('send', ['discord', 'Ready?', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx)).toEqual({ ok: true, buttons: 'text', attached: 0 });
    expect(sent[0]!.body).toEqual({ content: 'Ready?\n\n[Yes]' });
    expect(await h.invoke('send', ['muted', 'Ready?', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx)).toEqual({ ok: true, messageId: '77', buttons: 'text', attached: 0 });
    expect(sent[1]!.body.reply_markup).toBeUndefined();
    // Without buttons the result is as before (plus Telegram's message id).
    expect(await h.invoke('send', ['discord', 'plain'], ctx)).toEqual({ ok: true, attached: 0 });
  });
});

describe('a connected phone takes personal messages', () => {
  function withPhone(channels: MessagingChannel[], opts: { connected?: boolean; fails?: boolean } = {}) {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    const shown: Array<{ device: string; m: Parameters<MessagingPhone['show']>[1] }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }));
    }) as unknown as typeof fetch;
    const phone: MessagingPhone = {
      device: () => (opts.connected === false ? undefined : { id: 'dev1', name: 'Pixel 9' }),
      show: async (device, m) => {
        if (opts.fails) throw new Error('device-offline');
        shown.push({ device, m });
        return { notificationId: 'n1', device: 'Pixel 9' };
      },
    };
    const h = new MessagingHandler({
      channels: async () => channels,
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }) as never,
      fetchImpl,
      phone,
      threadOf: async (_s, threadId) => (threadId === 'quiet' ? { sessionId: 's2', id: 'quiet', title: 'Quiet', muted: true } : threadId === 't1' ? { sessionId: 's1', id: 't1', title: 'Gym' } : null),
    });
    return { h, sent, shown };
  }

  it('notify goes to the phone, not Telegram, with tappable buttons', async () => {
    const { h, sent, shown } = withPhone([own]);
    const result = await h.invoke('notify', ['Still in?', { buttons: [{ id: 'in', label: 'Still in' }], threadId: 't1' }], ctx);
    expect(result).toEqual({ ok: true, channel: 'Pixel 9', kind: 'companion', messageId: 'n1', buttons: 'inline', attached: 0 });
    expect(sent).toEqual([]);
    expect(shown).toEqual([{ device: 'dev1', m: { characterRef: LUNA, text: 'Still in?', buttons: [{ id: 'in', label: 'Still in' }], thread: { sessionId: 's1', id: 't1', title: 'Gym' } } }]);
  });

  it('lists more than three buttons under the text, as Android shows only three', async () => {
    const { h, shown } = withPhone([own]);
    const buttons = [1, 2, 3, 4].map((i) => ({ id: `b${i}`, label: `B${i}` }));
    expect(await h.invoke('notify', ['Pick', { buttons }], ctx)).toMatchObject({ ok: true, buttons: 'text' });
    expect(shown[0]!.m).toEqual({ characterRef: LUNA, text: 'Pick\n\n[B1]  [B2]  [B3]  [B4]', thread: null });
  });

  it('works without a channel of its own, and a muted thread still sends nothing', async () => {
    const { h, shown } = withPhone([]);
    expect(await h.invoke('notify', ['Hi'], ctx)).toMatchObject({ ok: true, kind: 'companion' });
    expect(await h.invoke('notify', ['Hi', { threadId: 'quiet' }], ctx)).toEqual({ ok: false, channel: 'Pixel 9', kind: 'companion', muted: true, attached: 0 });
    expect(shown).toHaveLength(1);
  });

  it('falls back to Telegram when the phone cannot take it, and fails without a channel', async () => {
    const { h, sent } = withPhone([own], { fails: true });
    expect(await h.invoke('notify', ['Hi'], ctx)).toMatchObject({ ok: true, channel: 'luna', messageId: '77' });
    expect(sent).toHaveLength(1);
    await expect(withPhone([], { fails: true }).h.invoke('notify', ['Hi'], ctx)).rejects.toThrow('device-offline');
  });

  it('uses Telegram while no phone is connected', async () => {
    const { h, sent, shown } = withPhone([own], { connected: false });
    expect(await h.invoke('notify', ['Hi'], ctx)).toMatchObject({ ok: true, channel: 'luna' });
    expect(sent).toHaveLength(1);
    expect(shown).toEqual([]);
  });

  it('send: the own channel goes to the phone, a shared channel still goes out', async () => {
    const { h, sent, shown } = withPhone([own, shared]);
    expect(await h.invoke('send', ['luna', 'Hi'], ctx)).toMatchObject({ ok: true, kind: 'companion' });
    expect(await h.invoke('send', ['discord', 'Hi all'], ctx)).toMatchObject({ ok: true });
    expect(shown).toHaveLength(1);
    expect(sent.map((s) => s.url)).toEqual(['https://discord.example/hook']);
  });
});
