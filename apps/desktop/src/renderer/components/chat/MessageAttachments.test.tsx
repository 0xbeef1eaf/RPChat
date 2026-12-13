// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '@rp/shared';
import { MessageItem } from './MessageItem';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('a chat message with files', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (globalThis as { rp?: unknown }).rp;
  });

  it('plays a video clip inline from the URL the main process gives, and shows a picture', async () => {
    const asked: string[] = [];
    (globalThis as { rp?: unknown }).rp = {
      chat: {
        attachmentUrl: async (blob: string) => {
          asked.push(blob);
          return blob.endsWith('.mp4') ? 'rp-asset://home-0123456789ab/videos/a.mp4' : 'rp-asset://com.x.pack/media/wave.png';
        },
      },
    };
    const message: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: 'and moving ♡',
      createdAt: '2026-12-13T12:00:00.000Z',
      attachments: [
        { kind: 'video', blob: 'home:com.x.pack%2Fnyx/videos/a.mp4', mime: 'video/mp4', size: 4_700_000, name: 'a.mp4' },
        { kind: 'image', blob: 'pack:com.x.pack/media/wave.png', mime: 'image/png', size: 2048, name: 'wave.png' },
      ],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MessageItem message={message} characterName="Nyx" userName="You" streaming={false} />));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(asked).toEqual(['home:com.x.pack%2Fnyx/videos/a.mp4', 'pack:com.x.pack/media/wave.png']);
    const video = host.querySelector('video')!;
    expect(video.getAttribute('src')).toBe('rp-asset://home-0123456789ab/videos/a.mp4');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('aria-label')).toBe('Video · a.mp4, 4.5 MB');
    expect(host.querySelector('img.msg-attachment-image')!.getAttribute('src')).toBe('rp-asset://com.x.pack/media/wave.png');
    expect(host.textContent).toContain('and moving ♡');
    act(() => root.unmount());
  });

  it('offers a retry when a file cannot be fetched', async () => {
    let answer: string | null = null;
    (globalThis as { rp?: unknown }).rp = { chat: { attachmentUrl: async () => answer } };
    const message: ChatMessage = {
      id: 'm2',
      sessionId: 's1',
      role: 'assistant',
      content: '',
      createdAt: '2026-12-13T12:00:00.000Z',
      attachments: [{ kind: 'video', blob: 'home:com.x.pack%2Fnyx/videos/b.mp4', mime: 'video/mp4', size: 3_000_000, name: 'b.mp4' }],
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MessageItem message={message} characterName="Nyx" userName="You" streaming={false} />));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelector('video')).toBeNull();
    const retry = host.querySelector('button.msg-attachment-failed') as HTMLButtonElement;
    expect(retry.textContent).toContain('not loaded');
    answer = 'rp-asset://home-0123456789ab/videos/b.mp4';
    await act(async () => retry.click());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelector('video')!.getAttribute('src')).toBe(answer);
    act(() => root.unmount());
  });
});
