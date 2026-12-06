/** The gateway's ties to the machine: its static key in the secret store, and the Tailscale address. */
import { execFile } from 'node:child_process';
import { generateKeyPair, keyPairFromPrivate, fromBase64Url, toBase64Url } from '@rp/companion-protocol';
import type { KeyPair } from '@rp/companion-protocol';

/** Secret store owner and name of the desktop's static X25519 private key (never a character's). */
export const KEY_OWNER = 'rpchat:companion';
export const KEY_NAME = 'static-key';

export interface KeyStore {
  get(owner: string, name: string): Promise<string | undefined>;
  set(owner: string, name: string, value: string): Promise<void>;
}

/**
 * The desktop's static key pair: generated once, then read back from the secret store (encrypted
 * with the OS keyring where there is one). Losing it means pairing every phone again.
 */
export async function loadStaticKey(store: KeyStore): Promise<KeyPair> {
  const stored = await store.get(KEY_OWNER, KEY_NAME);
  if (stored) {
    try {
      const priv = fromBase64Url(stored);
      if (priv.length === 32) return keyPairFromPrivate(priv);
    } catch {
      /* fall through: unreadable, make a new one */
    }
  }
  const pair = generateKeyPair();
  await store.set(KEY_OWNER, KEY_NAME, toBase64Url(pair.privateKey));
  return pair;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Tailscale's CGNAT range, 100.64.0.0/10: anything else from `tailscale ip -4` is not trusted. */
export function isTailscaleIp(ip: string): boolean {
  const m = IPV4.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 100 && b >= 64 && b <= 127 && m.slice(1).every((x) => Number(x) <= 255);
}

/** `tailscale ip -4`: the first address in the tailnet range, or null (not installed, logged out, stopped). */
export function tailscaleIp(run: (cmd: string, args: string[]) => Promise<string> = execText): Promise<string | null> {
  return run('tailscale', ['ip', '-4'])
    .then((out) => out.split(/\s+/).map((s) => s.trim()).find(isTailscaleIp) ?? null)
    .catch(() => null);
}

function execText(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}
