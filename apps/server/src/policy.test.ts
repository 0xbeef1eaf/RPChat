import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PACK_INSTALL_OPEN_MAX_MS, ServerPolicyService } from './policy.js';

const LOCKED = `${JSON.stringify({ version: 1, app: { allowPackInstall: false } }, null, 2)}\n`;
const dirs: string[] = [];

function service(text: string | null = LOCKED): { svc: ServerPolicyService; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-policy-'));
  dirs.push(dir);
  const file = path.join(dir, 'policy.json');
  if (text !== null) fs.writeFileSync(file, text);
  return { svc: new ServerPolicyService(file), file };
}

afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('pack-install opening', () => {
  it('opens a frozen store in memory only, and closes it again', () => {
    const { svc, file } = service();
    const seen: boolean[] = [];
    svc.onChange((s) => seen.push(s.restrictions.allowPackInstall));
    expect(svc.current().restrictions.allowPackInstall).toBe(false);

    const opening = svc.openPackInstall('rp-packs tools (x)');
    expect(opening?.by).toBe('rp-packs tools (x)');
    expect(svc.current().restrictions.allowPackInstall).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(LOCKED);
    // A restart reads the file: still locked.
    expect(new ServerPolicyService(file).current().restrictions.allowPackInstall).toBe(false);

    expect(svc.closePackInstall()).toBe(true);
    expect(svc.closePackInstall()).toBe(false);
    expect(svc.current().restrictions.allowPackInstall).toBe(false);
    expect(svc.packInstallOpening()).toBeNull();
    expect(seen).toEqual([true, false]);
  });

  it('closes by itself when the time runs out, capped at 30 minutes', () => {
    vi.useFakeTimers();
    const { svc } = service();
    svc.openPackInstall('t', 10 * 60 * 60_000);
    vi.advanceTimersByTime(PACK_INSTALL_OPEN_MAX_MS - 1);
    expect(svc.current().restrictions.allowPackInstall).toBe(true);
    vi.advanceTimersByTime(1);
    expect(svc.current().restrictions.allowPackInstall).toBe(false);
  });

  it('stays open across a policy edit, and does nothing when installs are allowed', () => {
    const { svc } = service();
    svc.openPackInstall('t', 60_000);
    svc.setPolicy(LOCKED);
    expect(svc.current().restrictions.allowPackInstall).toBe(true);
    svc.closePackInstall();
    expect(service(null).svc.openPackInstall('t')).toBeNull();
    expect(() => svc.openPackInstall('t', -1)).toThrow(/forMs/);
  });
});
