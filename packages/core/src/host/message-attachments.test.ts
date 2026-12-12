import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ATTACHMENT_MAX_BYTES, chatAttachment, resolveAttachments, sendTelegramMedia, TELEGRAM_CAPTION_MAX, type MessageAttachment } from './message-attachments.js';

let dir: string;
let pack: string;
let home: string;

const locate = (asset: string): string => {
  if (asset.startsWith('home:')) {
    const file = path.resolve(home, asset.slice(5));
    if (!file.startsWith(home + path.sep)) throw new Error('the path leaves the character home');
    return file;
  }
  return path.join(pack, asset);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-attach-'));
  pack = path.join(dir, 'pack');
  home = path.join(dir, 'home');
  fs.mkdirSync(path.join(pack, 'img'), { recursive: true });
  fs.mkdirSync(path.join(home, 'voice'), { recursive: true });
  fs.writeFileSync(path.join(pack, 'img', 'a.png'), 'png');
  fs.writeFileSync(path.join(pack, 'img', 'b.jpg'), 'jpg');
  fs.writeFileSync(path.join(pack, 'clip.mp4'), 'mp4');
  fs.writeFileSync(path.join(pack, 'notes.txt'), 'txt');
  fs.writeFileSync(path.join(home, 'voice', 'line.wav'), 'wav');
  fs.writeFileSync(path.join(home, 'voice', 'line.ogg'), 'ogg');
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('resolveAttachments', () => {
  it('finds pack and home files, with their kind, mime and size', async () => {
    const got = await resolveAttachments(['img/a.png', 'home:voice/line.wav', { source: 'home', path: 'voice/line.ogg' }, 'clip.mp4'], locate);
    expect(got.map((a) => [a.source, a.path, a.kind, a.mime, a.bytes])).toEqual([
      ['pack', 'img/a.png', 'image', 'image/png', 3],
      ['home', 'voice/line.wav', 'audio', 'audio/wav', 3],
      ['home', 'voice/line.ogg', 'audio', 'audio/ogg', 3],
      ['pack', 'clip.mp4', 'video', 'video/mp4', 3],
    ]);
    expect(got[1]!.file).toBe(path.join(home, 'voice', 'line.wav'));
    expect(await resolveAttachments(undefined, locate)).toEqual([]);
  });

  it('refuses more than four, the wrong type, missing files, paths out of the home and files over the cap', async () => {
    const bad = (raw: unknown) => expect(resolveAttachments(raw, locate)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await bad(['img/a.png', 'img/a.png', 'img/a.png', 'img/a.png', 'img/a.png']);
    await bad('img/a.png');
    await bad(['notes.txt']);
    await bad(['img/missing.png']);
    await bad(['home:../pack/img/a.png']);
    await bad([42]);
    fs.writeFileSync(path.join(pack, 'big.png'), Buffer.alloc(ATTACHMENT_MAX_BYTES.image + 1));
    await expect(resolveAttachments(['big.png'], locate)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { reason: 'too-big' } });
  });

  it('gives the chat a blob id per root', async () => {
    const [p, h] = await resolveAttachments(['img/a.png', 'home:voice/line.wav'], locate);
    expect(chatAttachment(p!, 'pk', 'pk/luna')).toEqual({ kind: 'image', blob: 'pack:pk/img/a.png', mime: 'image/png', size: 3, name: 'a.png' });
    expect(chatAttachment(h!, 'pk', 'pk/luna').blob).toBe('home:pk%2Fluna/voice/line.wav');
  });
});

describe('sendTelegramMedia', () => {
  const target = { base: 'https://api.telegram.org/bot1:x', chatId: '42' };
  let calls: Array<{ url: string; form: FormData }>;
  let texts: Array<{ text: string; markup?: unknown }>;
  const fetchImpl = (async (url: string, init: { body: FormData }) => {
    calls.push({ url, form: init.body });
    const id = calls.length + 100;
    const result = url.endsWith('sendMediaGroup') ? [{ message_id: id }, { message_id: id + 1 }] : { message_id: id };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }) as unknown as typeof fetch;
  const sendText = async (text: string, markup?: unknown) => {
    texts.push({ text, ...(markup !== undefined ? { markup } : {}) });
    return { ok: true, messageId: '7' };
  };
  const files = (...assets: string[]): Promise<MessageAttachment[]> => resolveAttachments(assets, locate);

  beforeEach(() => {
    calls = [];
    texts = [];
  });

  it('sends one picture with sendPhoto, the text as its caption', async () => {
    const r = await sendTelegramMedia(target, 'Look!', await files('img/a.png'), { sendText, fetchImpl });
    expect(texts).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual(['https://api.telegram.org/bot1:x/sendPhoto']);
    const form = calls[0]!.form;
    expect(form.get('chat_id')).toBe('42');
    expect(form.get('caption')).toBe('Look!');
    expect((form.get('photo') as File).name).toBe('a.png');
    expect(r).toEqual({ ok: true, messageId: '101', attached: 1 });
  });

  it('sends several pictures and videos as one media group, in a forum topic', async () => {
    const r = await sendTelegramMedia({ ...target, topicId: 9 }, 'Us', await files('img/a.png', 'img/b.jpg', 'clip.mp4'), { sendText, fetchImpl });
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['sendMediaGroup']);
    const form = calls[0]!.form;
    expect(form.get('message_thread_id')).toBe('9');
    expect(JSON.parse(form.get('media') as string)).toEqual([
      { type: 'photo', media: 'attach://file0', caption: 'Us' },
      { type: 'photo', media: 'attach://file1' },
      { type: 'video', media: 'attach://file2' },
    ]);
    expect(form.get('file2')).toBeInstanceOf(Blob);
    expect(r).toMatchObject({ ok: true, attached: 3, messageId: '101' });
  });

  it('sends a video with sendVideo and a sound ready for it as a voice note', async () => {
    const r = await sendTelegramMedia(target, 'Hi', await files('clip.mp4', 'home:voice/line.ogg'), { sendText, fetchImpl });
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['sendVideo', 'sendVoice']);
    expect(calls[0]!.form.get('caption')).toBe('Hi');
    expect(calls[1]!.form.get('caption')).toBeNull();
    expect(r).toEqual({ ok: true, messageId: '101', attached: 2, audio: ['voice'] });
  });

  it('makes a wav a voice note when it can, and sends it with sendAudio when it cannot', async () => {
    const made: string[] = [];
    const toVoice = async () => {
      const d = fs.mkdtempSync(path.join(dir, 'note-'));
      const out = path.join(d, 'note.ogg');
      fs.writeFileSync(out, 'opus');
      made.push(out);
      return out;
    };
    const voiced = await sendTelegramMedia(target, 'Night', await files('home:voice/line.wav'), { sendText, fetchImpl, toVoice });
    expect(calls[0]!.url).toMatch(/sendVoice$/);
    const voice = calls[0]!.form.get('voice') as File;
    expect(voice.name).toBe('line.ogg');
    expect(voice.type).toBe('audio/ogg');
    expect(voiced.audio).toEqual(['voice']);
    expect(fs.existsSync(path.dirname(made[0]!))).toBe(false);

    calls = [];
    const plain = await sendTelegramMedia(target, 'Night', await files('home:voice/line.wav'), { sendText, fetchImpl, toVoice: async () => undefined });
    expect(calls[0]!.url).toMatch(/sendAudio$/);
    expect((calls[0]!.form.get('audio') as File).name).toBe('line.wav');
    expect(plain.audio).toEqual(['audio']);
  });

  it('sends a long text, or one with buttons, as a message of its own first', async () => {
    const long = 'x'.repeat(TELEGRAM_CAPTION_MAX + 1);
    const r = await sendTelegramMedia(target, long, await files('img/a.png'), { sendText, fetchImpl });
    expect(texts).toEqual([{ text: long }]);
    expect(calls[0]!.form.get('caption')).toBeNull();
    expect(r).toEqual({ ok: true, messageId: '7', attached: 1 });

    texts = [];
    const markup = { inline_keyboard: [[{ text: 'Yes', callback_data: 'rpb:y' }]] };
    await sendTelegramMedia(target, 'Pick', await files('img/a.png'), { sendText, fetchImpl, replyMarkup: markup });
    expect(texts).toEqual([{ text: 'Pick', markup }]);
  });

  it('reports what Telegram refused', async () => {
    const refusing = (async () => new Response('{"ok":false}', { status: 400 })) as unknown as typeof fetch;
    const r = await sendTelegramMedia(target, 'Hi', await files('img/a.png'), { sendText, fetchImpl: refusing });
    expect(r).toEqual({ ok: false, attached: 0 });
    const failing = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(sendTelegramMedia(target, 'Hi', await files('img/a.png'), { sendText, fetchImpl: failing })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
  });
});
