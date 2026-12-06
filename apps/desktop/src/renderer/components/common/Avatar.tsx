import type { CSSProperties } from 'react';
import { isVideoAvatarUrl } from '../../media/avatar';

interface AvatarProps {
  name: string;
  url?: string;
  size?: 'md' | 'lg';
}

/** Avatar image from an `rp-asset://` URL, or the character's initial when there is none. */
export function Avatar({ name, url, size = 'md' }: AvatarProps) {
  const cls = size === 'lg' ? 'avatar avatar-lg' : 'avatar';
  if (url) return <AvatarMedia className={cls} url={url} />;
  const initial = name.trim().charAt(0).toUpperCase() || '?';
  return (
    <span className={cls} aria-hidden="true">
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
  if (isVideoAvatarUrl(url)) {
    return <video className={className} style={style} src={url} autoPlay loop muted playsInline disablePictureInPicture aria-hidden="true" />;
  }
  return <img className={className} style={style} src={url} alt="" draggable={false} />;
}
