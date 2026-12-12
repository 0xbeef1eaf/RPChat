import type * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { describeNetworkChange, networkSignature, watchNetworkChanges } from './network-watch.js';

type Ifaces = ReturnType<typeof os.networkInterfaces>;

function iface(address: string, family: 'IPv4' | 'IPv6' = 'IPv4', internal = false): os.NetworkInterfaceInfo {
  return { address, family, internal, netmask: '', mac: '00:00:00:00:00:00', cidr: null } as os.NetworkInterfaceInfo;
}

describe('network-watch', () => {
  it('ignores loopback and link-local addresses', () => {
    const sig = networkSignature({
      lo: [iface('127.0.0.1', 'IPv4', true)],
      wlan0: [iface('192.168.1.5'), iface('fe80::1', 'IPv6')],
    });
    expect(sig).toBe('wlan0/192.168.1.5');
  });

  it('describes a VPN coming up', () => {
    expect(describeNetworkChange('wlan0/192.168.1.5', 'proton0/10.2.0.2,wlan0/192.168.1.5')).toBe('+proton0/10.2.0.2');
  });

  it('calls back when the interfaces change, once per change', async () => {
    let current: Ifaces = { wlan0: [iface('192.168.1.5')] };
    const seen: string[] = [];
    const stop = watchNetworkChanges((d) => seen.push(d), { intervalMs: 10, getInterfaces: () => current });
    await new Promise((r) => setTimeout(r, 40));
    expect(seen).toEqual([]);
    current = { wlan0: [iface('192.168.1.5')], proton0: [iface('10.2.0.2')] };
    await new Promise((r) => setTimeout(r, 60));
    stop();
    expect(seen).toEqual(['+proton0/10.2.0.2']);
  });
});
