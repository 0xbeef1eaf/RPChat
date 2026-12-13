import { useEffect, useState } from 'react';
import type { ChatAttachment } from '@rp/shared';
import { api } from '../../api';

/**
 * Files a character sent with a message (`sdk.chat.say` / `sdk.messaging` attach): pictures shown
 * in the bubble, sounds and video clips with the browser's own player, inline. Each is fetched from
 * the server by its blob id the first time it is shown and then played from the local cache.
 */
export function MessageAttachments({ attachments }: { attachments: ChatAttachment[] }) {
  return (
    <div className="msg-attachments">
      {attachments.map((a) => (
        <Attachment key={a.blob} attachment={a} />
      ))}
    </div>
  );
}

function sizeLabel(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

function Attachment({ attachment: a }: { attachment: ChatAttachment }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setUrl(undefined);
    api()
      .chat.attachmentUrl(a.blob)
      .then((u) => live && setUrl(u))
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [a.blob, attempt]);

  const label = `${a.kind === 'video' ? 'Video' : a.kind === 'audio' ? 'Sound' : 'Picture'} · ${a.name ? `${a.name}, ` : ''}${sizeLabel(a.size)}`;
  if (url === undefined) {
    return (
      <div className="msg-attachment msg-attachment-loading" role="status">
        <span className="spinner" /> {label}
      </div>
    );
  }
  if (url === null) {
    return (
      <button type="button" className="msg-attachment msg-attachment-failed btn btn-sm btn-ghost" title="Fetch it from the server again" onClick={() => setAttempt((n) => n + 1)}>
        {label}: not loaded · retry
      </button>
    );
  }
  if (a.kind === 'video') {
    return <video className="msg-attachment msg-attachment-video" src={url} controls playsInline preload="metadata" aria-label={label} title={label} />;
  }
  if (a.kind === 'audio') {
    return <audio className="msg-attachment msg-attachment-audio" src={url} controls preload="metadata" aria-label={label} title={label} />;
  }
  return (
    <a href={url} target="_blank" rel="noreferrer" title={label}>
      <img className="msg-attachment msg-attachment-image" src={url} alt={a.name || 'Picture'} loading="lazy" />
    </a>
  );
}
