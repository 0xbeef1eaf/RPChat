import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachmentUrl, parseAttachmentBlob } from './chat-attachments.js';

describe('chat attachments on the desktop', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-att-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('parses the blob ids messages keep', () => {
    expect(parseAttachmentBlob('home:com.x.pack%2Fnyx/videos/2026-12-13-ab.mp4')).toEqual({ source: 'home', ref: 'com.x.pack/nyx', rel: 'videos/2026-12-13-ab.mp4' });
    expect(parseAttachmentBlob('pack:com.x.pack/media/wave.png')).toEqual({ source: 'pack', packId: 'com.x.pack', rel: 'media/wave.png' });
    for (const bad of ['avatar:com.x/nyx', 'home:com.x.pack%2Fnyx/../../etc/passwd', 'pack:../x/a.png', 'home:nyx/a.mp4', 'home:%E0%A4%A/a.mp4']) expect(parseAttachmentBlob(bad), bad).toBeUndefined();
  });

  it('fetches a home clip from the server once and serves it from the home cache', async () => {
    const fetched: string[] = [];
    const deps = {
      homeDir: () => path.join(dir, 'home'),
      homeHost: () => 'home-0123456789ab',
      fetchHome: async (ref: string, rel: string, root: string) => {
        fetched.push(`${ref} ${rel}`);
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.alloc(5 * 1024 * 1024));
        return file;
      },
      ensurePack: async () => undefined,
    };
    const blob = 'home:com.x.pack%2Fnyx/videos/clip one.mp4';
    expect(await attachmentUrl(blob, deps)).toBe('rp-asset://home-0123456789ab/videos/clip%20one.mp4');
    expect(await attachmentUrl(blob, deps)).toBe('rp-asset://home-0123456789ab/videos/clip%20one.mp4');
    expect(fetched).toEqual(['com.x.pack/nyx videos/clip one.mp4']);
    expect(await attachmentUrl('home:com.x.pack%2Fnyx/videos/gone.mp4', { ...deps, fetchHome: async () => undefined })).toBeNull();
    expect(await attachmentUrl('pack:com.x.pack/media/a.mp4', deps)).toBe('rp-asset://com.x.pack/media/a.mp4');
  });
});
