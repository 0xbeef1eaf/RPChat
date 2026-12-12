import { describeTailnetPath, type TailnetPathStatus } from '@rp/shared';

/**
 * How the app's own tailnet node reaches the server: direct (over the LAN), relayed through a DERP
 * region, or not at all, with what to change when a VPN is likely in the way.
 */
export function TailnetPath({ path, compact = false }: { path: TailnetPathStatus | undefined; compact?: boolean }) {
  if (!path) return null;
  const d = describeTailnetPath(path);
  const color = d.ok ? (path.kind === 'direct' ? 'var(--success, #3fb950)' : 'var(--warning, #d29922)') : 'var(--danger, #e5534b)';
  return (
    <div className="small" data-testid="tailnet-path" style={{ marginTop: compact ? 0 : 4 }}>
      <strong>Connection path:</strong> <span style={{ color }}>{d.label}</span>
      {!compact && d.hint ? <div className="muted">{d.hint}</div> : null}
    </div>
  );
}
