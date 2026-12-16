import { useEffect, useRef, type CSSProperties } from 'react';
import { isVideoAvatarUrl } from '../../media/avatar';
import { keepPlaying } from '../../media/playback';

interface AvatarProps {
  name: string;
  url?: string;
  size?: 'md' | 'lg';
  /** The circle's colour behind the initial (a group-chat cast member's). */
  color?: string;
}

/** Avatar image from an `rp-asset://` URL, or the character's initial when there is none. */
export function Avatar({ name, url, size = 'md', color }: AvatarProps) {
  const cls = size === 'lg' ? 'avatar avatar-lg' : 'avatar';
  if (url) return <AvatarMedia className={cls} url={url} />;
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span className={cls} aria-hidden="true" style={color ? { background: color, color: '#fff' } : undefined}>
      {initial}
    </span>
  );
}

interface AvatarMediaProps {
  url: string;
  className?: string;
  style?: CSSProperties;
}

/** An avatar or expression file: an `<img>`, or a webm animation playing muted on a loop. */
export function AvatarMedia({ url, className, style }: AvatarMediaProps) {
  if (isVideoAvatarUrl(url)) return <LoopingVideo url={url} className={className} style={style} />;
  return <img className={className} style={style} src={url} alt="" draggable={false} />;
}

/**
 * A webm avatar that never stays stopped: `keepPlaying` starts it again after any pause, an end, or
 * a frozen frame. A file that cannot play just shows whatever frame it has — nothing to report here.
 */
function LoopingVideo({ url, className, style }: AvatarMediaProps) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = keepPlaying(el, () => undefined);
    return () => watch.cancel();
  }, [url]);
  return (
    <video
      ref={ref}
      className={className}
      style={style}
      src={url}
      loop
      muted
      playsInline
      disablePictureInPicture
      disableRemotePlayback
      aria-hidden="true"
      onContextMenu={(e) => e.preventDefault()}
    />
  );
}
