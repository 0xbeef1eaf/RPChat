import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { assetFile } from './routing.js';

const context = { packId: 'com.example.pack', characterId: 'luna' } as ActionContext;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function roots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-routing-'));
  dirs.push(base);
  const pack = path.join(base, 'pack');
  const home = path.join(base, 'home');
  fs.mkdirSync(pack);
  fs.mkdirSync(path.join(home, 'voice'), { recursive: true });
  return { pack, home, files: { packRoot: () => pack, homeDir: () => home } };
}

describe('assetFile', () => {
  it('finds a home file named the way the dispatcher passes a home AssetRef (home:<path>)', () => {
    const { home, files } = roots();
    expect(assetFile('home:voice/a.wav', context, files)).toEqual({ file: path.join(home, 'voice/a.wav'), mime: 'audio/wav' });
    expect(assetFile({ source: 'home', path: 'voice/a.wav' }, context, files).file).toBe(path.join(home, 'voice/a.wav'));
  });

  it('keeps a plain path in the pack and a home path inside the home', () => {
    const { pack, files } = roots();
    expect(assetFile('sounds/a.mp3', context, files).file).toBe(path.join(pack, 'sounds/a.mp3'));
    expect(() => assetFile('home:../x.wav', context, files)).toThrow(/leaves the character home/);
    expect(() => assetFile('remote:a/b/c', context, files)).toThrow(/remote media item/);
  });
});
