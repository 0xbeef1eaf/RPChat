import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TailnetPath } from './TailnetPath';

describe('TailnetPath', () => {
  it('renders nothing without a path', () => {
    expect(renderToStaticMarkup(<TailnetPath path={undefined} />)).toBe('');
  });

  it('shows a direct LAN path', () => {
    const html = renderToStaticMarkup(<TailnetPath path={{ kind: 'direct', endpoint: '192.168.1.20:41641', at: '' }} />);
    expect(html).toContain('Direct over the LAN (192.168.1.20:41641)');
  });

  it('shows a DERP relay with the VPN hint, and drops the hint when compact', () => {
    const path = { kind: 'derp' as const, derpRegion: 'nyc', derpRegionName: 'New York City', at: '' };
    const full = renderToStaticMarkup(<TailnetPath path={path} />);
    expect(full).toContain('Relayed through Tailscale DERP (New York City, nyc)');
    expect(full).toContain('allow LAN connections');
    const compact = renderToStaticMarkup(<TailnetPath path={path} compact />);
    expect(compact).toContain('Relayed through Tailscale DERP');
    expect(compact).not.toContain('allow LAN connections');
  });
});
