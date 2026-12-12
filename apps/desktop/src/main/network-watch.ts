/**
 * Notices when this machine's network changes (a VPN coming up or going down, Wi-Fi switching, a
 * cable unplugged) by polling `os.networkInterfaces()`. A VPN such as ProtonVPN adds a tunnel
 * interface and reroutes traffic, which can strand the app's tailnet path to the server; the
 * server client uses this to re-path and probe its connection straight away.
 */
import * as os from 'node:os';

type Interfaces = ReturnType<typeof os.networkInterfaces>;

/** A stable summary of the external interfaces and their addresses; it changes when the network does. */
export function networkSignature(ifaces: Interfaces): string {
  const parts: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs ?? []) {
      if (a.internal) continue;
      // Link-local IPv6 addresses come and go with no change in reachability.
      if (a.family === 'IPv6' && /^fe80:/i.test(a.address)) continue;
      parts.push(`${name}/${a.address}`);
    }
  }
  return parts.sort().join(',');
}

/** What changed between two signatures, for the log: `+proton0/10.2.0.2 -wlan0/192.168.1.5`. */
export function describeNetworkChange(before: string, after: string): string {
  const a = new Set(before ? before.split(',') : []);
  const b = new Set(after ? after.split(',') : []);
  const added = [...b].filter((x) => !a.has(x)).map((x) => `+${x}`);
  const removed = [...a].filter((x) => !b.has(x)).map((x) => `-${x}`);
  return [...added, ...removed].join(' ') || 'no address change';
}

export interface NetworkWatchOptions {
  intervalMs?: number;
  getInterfaces?: () => Interfaces;
}

/**
 * Calls `onChange` (with a short description) whenever the network signature changes. Returns a
 * function that stops watching.
 */
export function watchNetworkChanges(onChange: (description: string) => void, opts: NetworkWatchOptions = {}): () => void {
  const get = opts.getInterfaces ?? os.networkInterfaces;
  const read = (): string | undefined => {
    try {
      return networkSignature(get());
    } catch {
      return undefined;
    }
  };
  let last = read() ?? '';
  const timer = setInterval(() => {
    const next = read();
    if (next === undefined || next === last) return;
    const desc = describeNetworkChange(last, next);
    last = next;
    onChange(desc);
  }, opts.intervalMs ?? 3_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
