import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage, Session } from '@rp/shared';
import { listChatMedia } from './chat-media.js';

describe('chat:media', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('lists the character’s companion folder and its messages’ files, and nothing of other characters', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-media-'));
    dirs.push(home);
    fs.mkdirSync(path.join(home, 'companion'));
    fs.writeFileSync(path.join(home, 'companion', '2026-12-14T10-00-00-000Z-aaaa.jpg'), 'x');
    fs.writeFileSync(path.join(home, 'companion', '2026-12-14T11-00-00-000Z-bbbb.m4a'), 'xy');
    fs.writeFileSync(path.join(home, 'companion', 'notes.txt'), 'not media');
    const sessions = [
      { id: 's1', characterRef: 'p/nyx' },
      { id: 's2', characterRef: 'p/other' },
    ] as Session[];
    const messages: Record<string, ChatMessage[]> = {
      s1: [{ id: 'a1', sessionId: 's1', role: 'assistant', content: '', createdAt: '2026-12-13T00:00:00.000Z', attachments: [{ kind: 'image', blob: 'pack:p/a.png', mime: 'image/png', size: 1, name: 'a.png' }] }],
      s2: [{ id: 'a2', sessionId: 's2', role: 'assistant', content: '', createdAt: '2026-12-13T00:00:00.000Z', attachments: [{ kind: 'image', blob: 'pack:p/b.png', mime: 'image/png', size: 1, name: 'b.png' }] }],
    };
    const items = await listChatMedia({ sessions: { list: async () => sessions, messages: async (id) => messages[id] ?? [] }, homeDir: () => home }, 'p/nyx');
    expect(items.map((i) => [i.name, i.kind, i.from, i.size])).toEqual([
      ['2026-12-14T11-00-00-000Z-bbbb.m4a', 'audio', 'user', 2],
      ['2026-12-14T10-00-00-000Z-aaaa.jpg', 'image', 'user', 1],
      ['a.png', 'image', 'character', 1],
    ]);
  });

  it('is empty for a character with no folder and no messages', async () => {
    expect(await listChatMedia({ sessions: { list: async () => [], messages: async () => [] }, homeDir: () => path.join(os.tmpdir(), 'no-such-home-xyz') }, 'p/nyx')).toEqual([]);
  });
});
