// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMediaItem } from '@rp/shared';
import { MediaPanel } from './MediaPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// No layout here: every tile counts as on screen at once.
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
  constructor(private readonly cb: (entries: Array<{ isIntersecting: boolean }>) => void) {}
  observe(): void {
    this.cb([{ isIntersecting: true }]);
  }
  disconnect(): void {}
};

const ITEMS: ChatMediaItem[] = [
  { blob: 'home:p%2Fnyx/companion/2026-12-14T10-00-00-000Z-aaaa.jpg', kind: 'image', mime: 'image/jpeg', size: 2048, name: 'selfie.jpg', at: '2026-12-14T10:00:00.000Z', from: 'user' },
  { blob: 'home:p%2Fnyx/companion/2026-12-14T09-00-00-000Z-bbbb.m4a', kind: 'audio', mime: 'audio/mp4', size: 9000, name: 'note.m4a', at: '2026-12-14T09:00:00.000Z', from: 'user' },
  { blob: 'pack:p/media/clip.mp4', kind: 'video', mime: 'video/mp4', size: 4_000_000, name: 'clip.mp4', at: '2026-12-13T09:00:00.000Z', from: 'character', sessionId: 's1', messageId: 'm1' },
];

describe('the Media tab', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (globalThis as { rp?: unknown }).rp;
  });

  it('lists what was shared, loads pictures at once and clips only when played, and filters', async () => {
    const asked: string[] = [];
    (globalThis as { rp?: unknown }).rp = {
      chat: {
        media: async (ref: string) => (ref === 'p/nyx' ? ITEMS : []),
        attachmentUrl: async (blob: string) => {
          asked.push(blob);
          return `rp-asset://x/${blob.slice(blob.lastIndexOf('/') + 1)}`;
        },
      },
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MediaPanel characterRef="p/nyx" characterName="Nyx" onClose={() => undefined} />));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(host.querySelectorAll('.media-tile')).toHaveLength(3);
    // Only the picture is fetched until a clip is played.
    expect(asked).toEqual([ITEMS[0]!.blob]);
    expect(host.querySelector('img.media-tile-image')!.getAttribute('src')).toBe('rp-asset://x/2026-12-14T10-00-00-000Z-aaaa.jpg');
    const play = host.querySelector<HTMLButtonElement>('.media-tile-video .media-tile-play')!;
    await act(async () => play.click());
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(asked).toContain('pack:p/media/clip.mp4');
    expect(host.querySelector('video')!.getAttribute('src')).toBe('rp-asset://x/clip.mp4');

    const videos = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Videos')!;
    await act(async () => videos.click());
    expect(host.querySelectorAll('.media-tile')).toHaveLength(1);
    const all = [...host.querySelectorAll('button')].find((b) => b.textContent === 'All')!;
    await act(async () => all.click());
    const select = host.querySelector('select')!;
    await act(async () => {
      select.value = 'user';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect([...host.querySelectorAll('.media-tile')].every((t) => t.getAttribute('data-from') === 'user')).toBe(true);
    expect(host.querySelectorAll('.media-tile')).toHaveLength(2);
    act(() => root.unmount());
  });

  it('says so when nothing was shared', async () => {
    (globalThis as { rp?: unknown }).rp = { chat: { media: async () => [], attachmentUrl: async () => null } };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<MediaPanel characterRef="p/nyx" characterName="Nyx" onClose={() => undefined} />));
    await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(host.textContent).toContain('Nothing shared yet.');
    act(() => root.unmount());
  });
});
