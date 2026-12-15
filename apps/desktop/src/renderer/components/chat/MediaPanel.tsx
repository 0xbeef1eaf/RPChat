import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { ChatMediaItem, ChatMediaKind } from '@rp/shared';
import { api, errorMessage } from '../../api';
import { formatRelative } from '../../lib/format';

/**
 * The Media tab of a conversation (`chat:media`): every picture, video and voice note shared
 * between the user and the character, newest first. Pictures load when they scroll into view;
 * videos and sounds only when played, so opening the tab does not pull every clip into the cache.
 */
type KindFilter = 'all' | ChatMediaKind;
type FromFilter = 'all' | ChatMediaItem['from'];

const KIND_LABEL: Record<KindFilter, string> = { all: 'All', image: 'Pictures', video: 'Videos', audio: 'Voice & sound' };
const PAGE = 48;

function sizeLabel(bytes?: number): string {
  if (bytes === undefined) return '';
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

export function useChatMedia(characterRef: string): { items: ChatMediaItem[] | null; error: string | null; reload: () => Promise<void> } {
  const [items, setItems] = useState<ChatMediaItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setItems(await api().chat.media(characterRef));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [characterRef]);
  useEffect(() => {
    setItems(null);
    void reload();
  }, [reload]);
  return { items, error, reload };
}

interface MediaPanelProps {
  characterRef: string;
  characterName: string;
  onClose: () => void;
}

export function MediaPanel({ characterRef, characterName, onClose }: MediaPanelProps) {
  const { items, error, reload } = useChatMedia(characterRef);
  const [kind, setKind] = useState<KindFilter>('all');
  const [from, setFrom] = useState<FromFilter>('all');
  const [shown, setShown] = useState(PAGE);
  const visible = (items ?? []).filter((i) => (kind === 'all' || i.kind === kind) && (from === 'all' || i.from === from));

  return (
    <div className="session-panel">
      <div className="session-panel-inner">
        <div className="row">
          <h3 className="grow">Shared with {characterName}</h3>
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => void reload()}>
            Refresh
          </button>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }} role="toolbar" aria-label="Filter media">
          {(Object.keys(KIND_LABEL) as KindFilter[]).map((k) => (
            <button key={k} type="button" className={`btn btn-sm${kind === k ? ' btn-primary' : ' btn-ghost'}`} aria-pressed={kind === k} onClick={() => setKind(k)}>
              {KIND_LABEL[k]}
            </button>
          ))}
          <span className="grow" />
          <select value={from} style={{ width: 200 }} onChange={(e) => setFrom(e.target.value as FromFilter)} aria-label="Shared by">
            <option value="all">From both of you</option>
            <option value="user">From you</option>
            <option value="character">From {characterName}</option>
          </select>
        </div>
        {error ? <div className="callout callout-danger small">{error}</div> : null}
        {items === null ? (
          <div className="row muted small">
            <span className="spinner" /> Loading…
          </div>
        ) : visible.length === 0 ? (
          <p className="muted small">{items.length === 0 ? 'Nothing shared yet.' : 'Nothing of this kind.'}</p>
        ) : (
          <>
            <div className="media-grid">
              {visible.slice(0, shown).map((item) => (
                <MediaTile key={item.blob} item={item} characterName={characterName} />
              ))}
            </div>
            {visible.length > shown ? (
              <button type="button" className="btn btn-sm" onClick={() => setShown((n) => n + PAGE)}>
                Show more ({visible.length - shown})
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

/** The `rp-asset://` URL of a blob, fetched once `want` turns true. undefined: not yet; null: failed. */
function useBlobUrl(blob: string, want: boolean): { url: string | null | undefined; retry: () => void } {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!want) return;
    let live = true;
    setUrl(undefined);
    api()
      .chat.attachmentUrl(blob)
      .then((u) => live && setUrl(u))
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [blob, want, attempt]);
  return { url, retry: () => setAttempt((n) => n + 1) };
}

/** True once the element has come near the viewport (and stays true). */
function useSeen<T extends Element>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen || !ref.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setSeen(true);
    }, { rootMargin: '200px' });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [seen]);
  return [ref, seen];
}

function MediaTile({ item, characterName }: { item: ChatMediaItem; characterName: string }) {
  const [ref, seen] = useSeen<HTMLDivElement>();
  const [play, setPlay] = useState(false);
  const want = item.kind === 'image' ? seen : play;
  const { url, retry } = useBlobUrl(item.blob, want);
  const who = item.from === 'user' ? 'You' : characterName;
  const caption = `${who} · ${formatRelative(item.at)}${item.size !== undefined ? ` · ${sizeLabel(item.size)}` : ''}`;
  const label = `${item.kind === 'video' ? 'Video' : item.kind === 'audio' ? 'Voice note' : 'Picture'} from ${who}: ${item.name}`;

  let body: ReactNode;
  if (!want) {
    body = (
      <button type="button" className="media-tile-play" onClick={() => setPlay(true)} aria-label={`Play ${label}`} title={item.name}>
        {item.kind === 'video' ? '▶ Video' : '▶ Voice note'}
      </button>
    );
  } else if (url === undefined) {
    body = (
      <div className="media-tile-placeholder" role="status">
        <span className="spinner" />
      </div>
    );
  } else if (url === null) {
    body = (
      <button type="button" className="media-tile-placeholder btn btn-sm btn-ghost" onClick={retry} title="Fetch it from the server again">
        Not loaded · retry
      </button>
    );
  } else if (item.kind === 'video') {
    body = <video className="media-tile-video" src={url} controls autoPlay playsInline preload="metadata" aria-label={label} />;
  } else if (item.kind === 'audio') {
    body = <audio className="media-tile-sound" src={url} controls autoPlay preload="metadata" aria-label={label} />;
  } else {
    body = (
      <a href={url} target="_blank" rel="noreferrer" title={item.name}>
        <img className="media-tile-image" src={url} alt={label} loading="lazy" />
      </a>
    );
  }
  return (
    <div ref={ref} className={`media-tile media-tile-${item.kind}`} data-from={item.from}>
      {body}
      <span className="media-tile-caption small muted" title={new Date(item.at).toLocaleString()}>
        {caption}
      </span>
    </div>
  );
}
