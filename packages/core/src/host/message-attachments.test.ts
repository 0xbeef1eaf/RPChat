import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ATTACHMENT_MAX_BYTES, chatAttachment, resolveAttachments } from './message-attachments.js';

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
