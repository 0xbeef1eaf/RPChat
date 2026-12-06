import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { effectiveOpacity, type MediaLocalEvent } from './mediaState';
import { WIDGET_TRANSITION_MS, nextWidgetFrames, settleWidgetFrames, type WidgetEntry, type WidgetFrame } from './widget';

interface WidgetViewProps {
  entry: WidgetEntry;
  onEvent: (event: MediaLocalEvent) => void;
}

/**
 * `widget` page: title bar + sandboxed iframe (`allow-scripts` only) with parent↔iframe postMessage.
 * A page navigated to with a transition (`sdk.widgets.navigate`) comes in over the old one, which
 * stays for the length of the animation; only the newest page sends and receives messages.
 */
export function WidgetView({ entry, onEvent }: WidgetViewProps) {
  const { id, widget, options, revision, outbox, windowed, bare } = entry;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const clickThrough = Boolean(options.clickThrough);
  const [storedFrames, setFrames] = useState<WidgetFrame[]>(() => [{ revision, html: widget.html, phase: 'shown', transition: 'none' }]);
  // Derived during render, so the old page never blinks out before the new one is laid over it.
  const frames = nextWidgetFrames(storedFrames, revision, widget.html, entry.transition);
  if (frames !== storedFrames) setFrames(frames);
  const entering = frames[frames.length - 1]!;

  // End the transition after its animation (a timer: an iframe that is still loading must not hold it up).
  useEffect(() => {
    if (entering.phase !== 'enter' || entering.transition === 'none') return;
    const timer = window.setTimeout(() => setFrames((f) => settleWidgetFrames(f, entering.revision)), WIDGET_TRANSITION_MS[entering.transition] + 60);
    return () => window.clearTimeout(timer);
  }, [entering.phase, entering.revision, entering.transition]);

  // Messages from the iframe (origin is "null" because the sandbox has no allow-same-origin).
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frameRef.current || e.source !== frameRef.current.contentWindow) return;
      onEvent({ type: 'widget-message', id, data: e.data });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [id, onEvent]);

  // Deliver queued messages to the iframe.
  useEffect(() => {
    if (outbox.length === 0) return;
    const win = frameRef.current?.contentWindow;
    if (!win) return;
    let last = 0;
    for (const m of outbox) {
      win.postMessage(m.message, '*');
      last = m.seq;
    }
    onEvent({ type: 'widget-delivered', id, seq: last });
  }, [outbox, id, onEvent]);

  useLayoutEffect(() => {
    const r = boxRef.current?.getBoundingClientRect();
    if (r && r.width > 0 && r.height > 0) onEvent({ type: 'content-size', id, width: Math.ceil(r.width), height: Math.ceil(r.height) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, widget.width, widget.height, Boolean(widget.title)]);

  function stage(style?: CSSProperties) {
    return (
      <div className="widget-stage" style={style}>
        {frames.map((f) => {
          const current = f.revision === entering.revision;
          return (
            <iframe
              key={f.revision}
              ref={current ? frameRef : undefined}
              className={`widget-frame${f.phase === 'shown' ? '' : ` widget-${f.transition}-${f.phase}`}`}
              title={widget.title ?? 'Widget'}
              sandbox="allow-scripts"
              srcDoc={f.html}
              {...(current ? {} : { 'aria-hidden': true, tabIndex: -1 })}
            />
          );
        })}
      </div>
    );
  }

  // In a window of its own the widget is the whole window: the window carries the title, and only
  // the app closes it, so there is neither a title bar nor a close button.
  if (windowed) {
    return (
      <div ref={boxRef} className="widget-page windowed">
        {stage()}
      </div>
    );
  }

  // A bare overlay: the character's HTML is the whole surface, transparent where the page is.
  // Only the character closes it, so there is nothing to click but the page itself.
  if (bare) {
    const bareStyle: CSSProperties = {
      opacity: effectiveOpacity(options.opacity),
      pointerEvents: clickThrough ? 'none' : undefined,
    };
    return (
      <div ref={boxRef} className={`widget-page bare${clickThrough ? ' click-through' : ''}`} style={bareStyle}>
        {stage()}
      </div>
    );
  }

  const style: CSSProperties = {
    width: options.width ?? widget.width,
    opacity: effectiveOpacity(options.opacity),
    pointerEvents: clickThrough ? 'none' : undefined,
  };

  return (
    <div ref={boxRef} className={`widget-page${clickThrough ? ' click-through' : ''}`} style={style}>
      <div className="widget-title">
        <span className="widget-title-text">{widget.title ?? 'Widget'}</span>
        <button type="button" className="widget-close" aria-label="Close widget" onClick={() => onEvent({ type: 'dismiss', id })}>
          ✕
        </button>
      </div>
      {stage({ height: options.height ?? widget.height })}
    </div>
  );
}
