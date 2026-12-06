import type * as os from 'node:os';
import { describe, expect, it } from 'vitest';
import { isTailscaleIp, localIpv4s, tailscaleIp } from './host.js';

const iface = (address: string, family: 'IPv4' | 'IPv6' = 'IPv4'): os.NetworkInterfaceInfo =>
  ({ address, family, netmask: '255.255.255.255', mac: '00:00:00:00:00:00', internal: false, cidr: `${address}/32` }) as os.NetworkInterfaceInfo;

describe('tailscaleIp', () => {
  it('counts the address only when a local interface has it', async () => {
    const run = async () => '100.64.95.96\nfd7a:115c:a1e0::1\n';
    // Tailscale stopped: it still prints the last address, but no interface carries it.
    expect(await tailscaleIp({ run, interfaces: () => ({ lo: [iface('127.0.0.1')], eth0: [iface('192.168.1.5')] }) })).toBeNull();
    // Running: tailscale0 has it.
    expect(await tailscaleIp({ run, interfaces: () => ({ eth0: [iface('192.168.1.5')], tailscale0: [iface('100.64.95.96'), iface('fd7a:115c:a1e0::1', 'IPv6')] }) })).toBe('100.64.95.96');
  });

  it('is null without tailscale, or for addresses outside the tailnet range', async () => {
    const interfaces = () => ({ eth0: [iface('192.168.1.5')] });
    expect(await tailscaleIp({ run: async () => Promise.reject(new Error('ENOENT')), interfaces })).toBeNull();
    expect(await tailscaleIp({ run: async () => '192.168.1.5\n', interfaces })).toBeNull();
    expect(isTailscaleIp('100.128.0.1')).toBe(false);
  });

  it('lists IPv4 addresses only, and survives a failing interface list', () => {
    expect([...localIpv4s(() => ({ a: [iface('10.0.0.1'), iface('::1', 'IPv6')], b: undefined }))]).toEqual(['10.0.0.1']);
    expect(localIpv4s(() => {
      throw new Error('nope');
    }).size).toBe(0);
  });
});
