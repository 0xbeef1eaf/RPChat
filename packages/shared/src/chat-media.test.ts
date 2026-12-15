import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './chat.js';
import { collectChatMedia, homeBlobId } from './chat-media.js';

const REF = 'com.x.pack/nyx';
const file = (name: string, mime: string, modifiedAt = '2026-12-15T00:00:00.000Z') => ({ path: `companion/${name}`, bytes: 100, modifiedAt, mime });

describe('collectChatMedia', () => {
  it('collects the user’s phone media and the character’s attachments, newest first, without repeats', () => {
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        sessionId: 's1',
        role: 'user',
        content: '[photo: companion/2026-12-10T08-00-00-000Z-aaaa.jpg]',
        createdAt: '2026-12-10T08:00:05.000Z',
        via: { kind: 'companion', channel: 'Pixel', photos: ['companion/2026-12-10T08-00-00-000Z-aaaa.jpg', 'companion/gone.jpg'] },
      },
      {
        id: 'a1',
        sessionId: 's1',
        role: 'assistant',
        content: 'look',
        createdAt: '2026-12-11T08:00:00.000Z',
        attachments: [{ kind: 'video', blob: 'pack:com.x.pack/media/clip.mp4', mime: 'video/mp4', size: 5, name: 'clip.mp4' }],
      },
      {
        id: 'a2',
        sessionId: 's2',
        role: 'assistant',
        content: 'again',
        createdAt: '2026-12-12T08:00:00.000Z',
        attachments: [{ kind: 'video', blob: 'pack:com.x.pack/media/clip.mp4', mime: 'video/mp4', size: 5, name: 'clip.mp4' }],
      },
    ];
    const homeFiles = [
      file('2026-12-10T08-00-00-000Z-aaaa.jpg', 'image/jpeg'),
      file('2026-12-13T09-30-00-000Z-bbbb.m4a', 'audio/mp4'),
      file('selfie.jpg', 'image/jpeg', '2026-12-09T00:00:00.000Z'),
    ];
    const items = collectChatMedia({ characterRef: REF, messages, homeFiles });
    expect(items.map((i) => [i.name, i.from, i.at])).toEqual([
      ['2026-12-13T09-30-00-000Z-bbbb.m4a', 'user', '2026-12-13T09:30:00.000Z'],
      ['clip.mp4', 'character', '2026-12-11T08:00:00.000Z'],
      ['2026-12-10T08-00-00-000Z-aaaa.jpg', 'user', '2026-12-10T08:00:05.000Z'],
      ['selfie.jpg', 'user', '2026-12-09T00:00:00.000Z'],
    ]);
    expect(items[2]).toMatchObject({ blob: homeBlobId(REF, 'companion/2026-12-10T08-00-00-000Z-aaaa.jpg'), messageId: 'u1', kind: 'image' });
    expect(items[0]!.blob).toBe('home:com.x.pack%2Fnyx/companion/2026-12-13T09-30-00-000Z-bbbb.m4a');
  });

  it('keeps only the newest max items', () => {
    const homeFiles = Array.from({ length: 5 }, (_, n) => file(`2026-12-0${n + 1}T00-00-00-000Z-x.jpg`, 'image/jpeg'));
    expect(collectChatMedia({ characterRef: REF, messages: [], homeFiles, max: 2 }).map((i) => i.name)).toEqual(['2026-12-05T00-00-00-000Z-x.jpg', '2026-12-04T00-00-00-000Z-x.jpg']);
  });
});
