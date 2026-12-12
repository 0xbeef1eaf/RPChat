import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, MessagingChannel } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessagingHandler, telegramTarget } from './messaging.js';

const ctx = { packId: 'com.x.p', characterId: 'luna', sessionId: 's1', trigger: { kind: 'llm' } } as unknown as ActionContext;
const luna = 'com.x.p/luna';

let dir: string;
let sent: Array<{ url: string; body: unknown }>;

const fetchImpl = (async (url: string, init: RequestInit) => {
  sent.push({ url, body: init.body });
  return new Response(JSON.stringify({ ok: true, result: { message_id: 50 + sent.length } }), { status: 200 });
}) as unknown as typeof fetch;

function handler(channels: MessagingChannel[], phone = false): MessagingHandler {
  return new MessagingHandler({
    channels: async () => channels,
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    fetchImpl,
    locate: (asset) => (asset.startsWith('home:') ? path.join(dir, 'home', asset.slice(5)) : path.join(dir, 'pack', asset)),
    toVoice: async () => undefined,
    ...(phone
      ? {
          phone: {
            device: () => ({ id: 'ph1', name: 'Pixel' }),
            show: async () => ({ notificationId: 'n1', device: 'Pixel' }),
          },
        }
      : {}),
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-msg-attach-'));
  fs.mkdirSync(path.join(dir, 'pack', 'img'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', 'voice'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pack', 'img', 'a.png'), 'png');
  fs.writeFileSync(path.join(dir, 'home', 'voice', 'note.wav'), 'wav');
  sent = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('messaging attach', () => {
  const own: MessagingChannel = { name: 'luna-bot', kind: 'telegram', token: '111:luna', chatId: '42', character: luna };

  it('notify sends a picture and a voice note to the own Telegram thread, the text as the caption', async () => {
    const r = await handler([own]).invoke('notify', ['Look at this', { attach: ['img/a.png', 'home:voice/note.wav'] }], ctx);
    expect(r).toEqual({ ok: true, channel: 'luna-bot', messageId: '51', attached: 2 });
    expect(sent.map((s) => s.url)).toEqual(['https://api.telegram.org/bot111:luna/sendPhoto', 'https://api.telegram.org/bot111:luna/sendAudio']);
    const photo = sent[0]!.body as FormData;
    expect(photo.get('chat_id')).toBe('42');
    expect(photo.get('caption')).toBe('Look at this');
  });

  it('with buttons, the text and its keyboard go first as a message of their own', async () => {
    const r = await handler([own]).invoke('notify', ['Like it?', { attach: ['img/a.png'], buttons: [{ id: 'y', label: 'Yes' }] }], ctx);
    expect(sent.map((s) => s.url.split('/').pop())).toEqual(['sendMessage', 'sendPhoto']);
    expect(JSON.parse(String(sent[0]!.body))).toMatchObject({ text: 'Like it?', reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'rpb:y' }]] } });
    expect(r).toEqual({ ok: true, channel: 'luna-bot', messageId: '51', buttons: 'inline', attached: 1 });
  });

  it('send to a channel that cannot carry files sends the text alone and says why', async () => {
    const r = await handler([{ name: 'hook', kind: 'slack', url: 'https://hooks.slack.com/x' }]).invoke('send', ['hook', 'Hi', { attach: ['img/a.png'] }], ctx);
    expect(r).toEqual({ ok: true, attached: 0, reason: 'channel-cannot-attach' });
    expect(sent).toHaveLength(1);
  });

  it('refuses missing files before sending anything', async () => {
    await expect(handler([own]).invoke('notify', ['Hi', { attach: ['img/missing.png'] }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler([own]).invoke('notify', ['Hi', { attach: ['img/a.png', 'img/a.png', 'img/a.png', 'img/a.png', 'img/a.png'] }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(sent).toEqual([]);
  });

  it('on a phone connected to this desktop the files stay behind, saying so', async () => {
    const r = await handler([own], true).invoke('notify', ['Hi', { attach: ['img/a.png'] }], ctx);
    expect(r).toEqual({ ok: true, channel: 'Pixel', kind: 'companion', messageId: 'n1', attached: 0, reason: 'phone-needs-server' });
  });

  it('finds the Bot API base and chat of new and older Telegram channels', () => {
    expect(telegramTarget(own, 7)).toEqual({ base: 'https://api.telegram.org/bot111:luna', chatId: '42', topicId: 7 });
    expect(telegramTarget({ name: 't', kind: 'telegram', url: 'https://api.telegram.org/bot9:X/sendMessage?chat_id=5' })).toEqual({ base: 'https://api.telegram.org/bot9:X', chatId: '5' });
    expect(telegramTarget({ name: 't', kind: 'telegram', token: '111:luna' })).toBeUndefined();
    expect(telegramTarget({ name: 't', kind: 'telegram', token: 'nope', chatId: '1' })).toBeUndefined();
  });
});
