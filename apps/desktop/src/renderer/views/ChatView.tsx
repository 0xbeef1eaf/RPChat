import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { CHAT_ZOOM_MAX, CHAT_ZOOM_MIN, CHAT_ZOOM_STEP, speakerName, threadReadOnly } from '@rp/shared';
import type { UiPromptAnswer } from '@rp/shared';
import { ConfirmDialog } from '../components/common/Modal';
import { EmptyState } from '../components/common/EmptyState';
import { CharacterStatus } from '../components/chat/CharacterStatus';
import { Composer } from '../components/chat/Composer';
import { EventsDrawer } from '../components/chat/EventsDrawer';
import { MessageList } from '../components/chat/MessageList';
import { ModelTrafficDrawer } from '../components/chat/ModelTrafficDrawer';
import { SessionPanel } from '../components/chat/SessionPanel';
import { TodoPanel, useTodoList } from '../components/chat/TodoPanel';
import { MediaPanel } from '../components/chat/MediaPanel';
import { CalendarPanel, useCharacterCalendar } from '../components/chat/CalendarPanel';
import { CharacterSettingsPanel } from '../components/chat/CharacterSettingsPanel';
import { Avatar } from '../components/common/Avatar';
import { TypingDots } from '../components/chat/TypingDots';
import { ZoomControl } from '../components/chat/ZoomControl';
import { abortTurn, tapButton, clearHistory, closeAllMedia, deleteMessage, deleteSession, editMessage, navigate, openMemories, resetSessionState, respondUiPrompt, retryTurn, saveSession, sendMessage, setChatZoom, setDraft, unqueueMessage } from '../store/actions';
import { runtimeFor } from '../store/state';
import { appStore, useAppState } from '../store/store';

export function ChatView() {
  const activeSessionId = useAppState((s) => s.activeSessionId);
  const sessions = useAppState((s) => s.sessions);
  const characters = useAppState((s) => s.characters);
  const settings = useAppState((s) => s.settings);
  const messages = useAppState((s) => (activeSessionId ? s.messages[activeSessionId] : undefined));
  const runtime = useAppState((s) => runtimeFor(s, activeSessionId));
  const [panelOpen, setPanelOpen] = useState(false);
  const [eventsOpen, setEventsOpen] = useState(false);
  const [trafficOpen, setTrafficOpen] = useState(false);
  const [todoOpen, setTodoOpen] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [mediaOpen, setMediaOpen] = useState(false);
  const [charSettingsOpen, setCharSettingsOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  const zoom = settings?.chatZoom ?? 1;

  // Ctrl/Cmd +/-/0 resize the transcript, as in a browser (the digits 1-6 switch views).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const step = e.key === '+' || e.key === '=' ? CHAT_ZOOM_STEP : e.key === '-' || e.key === '_' ? -CHAT_ZOOM_STEP : null;
      if (step === null && e.key !== '0') return;
      e.preventDefault();
      void setChatZoom(step === null ? 1 : zoom + step);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [zoom]);

  const restrictions = useAppState((s) => s.restrictions);
  // Editing a message's text is for server admins (`sessions:editMessage` is admin-only).
  const isServerAdmin = useAppState((s) => s.serverStatus?.state === 'connected' && s.serverStatus.isAdmin === true);
  const session = useMemo(() => sessions.find((s) => s.id === activeSessionId), [sessions, activeSessionId]);
  // A locked thread open for an answer closes again at openUntil: draw again then.
  const [now, setNow] = useState(() => Date.now());
  const openUntil = session?.thread?.locked ? session.thread.openUntil : undefined;
  useEffect(() => {
    setNow(Date.now());
    const at = openUntil ? Date.parse(openUntil) - Date.now() : NaN;
    if (!(at > 0)) return;
    const t = setTimeout(() => setNow(Date.now()), Math.min(at + 200, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [openUntil, session?.thread?.openReplies]);
  // Read once per session rather than subscribed: the composer owns the text while it is typed.
  const initialDraft = useMemo(() => (activeSessionId ? (appStore.getState().drafts[activeSessionId] ?? '') : ''), [activeSessionId]);
  // `requireCharacterSession` keeps a conversation open, so the last one may not be deleted either.
  const canDeleteSession = restrictions.allowDeleteSession && !(restrictions.requireCharacterSession && sessions.length <= 1);
  const character = useMemo(() => (session ? characters.find((c) => c.ref === session.characterRef) : undefined), [characters, session]);

  const providersConfigured = (settings?.providers.length ?? 0) > 0;
  const onSend = useCallback((text: string) => session && sendMessage(session.id, text), [session]);
  const onAbort = useCallback(() => session && abortTurn(session.id), [session]);
  const onUnqueue = useCallback(
    (messageId: string) => {
      if (session) void unqueueMessage(session.id, messageId);
    },
    [session],
  );
  // Returns void and keeps its identity, so the memoised message it is handed does not re-render.
  const onRetry = useCallback(() => {
    if (session) void retryTurn(session.id);
  }, [session]);
  const onAnswerQuestion = useCallback((promptId: string, answer: UiPromptAnswer) => {
    void respondUiPrompt(promptId, answer);
  }, []);

  if (!session) {
    const hasCharacters = characters.length > 0;
    return (
      <div className="view">
        <EmptyState
          title={hasCharacters ? 'Pick a character' : 'No packs installed'}
          actions={
            hasCharacters ? undefined : (
              <button type="button" className="btn btn-primary" onClick={() => navigate('packs')}>
                Install a pack
              </button>
            )
          }
        >
          {hasCharacters
            ? 'Choose a character in the sidebar and press + to start a new chat, or continue a previous session.'
            : 'Characters come from packs. Install a .rppack file or a pack folder to get started.'}
          {!providersConfigured ? (
            <p style={{ marginTop: 10 }}>
              You also need an LLM provider:{' '}
              <button type="button" className="btn btn-sm" onClick={() => navigate('settings')}>
                Open settings
              </button>
            </p>
          ) : null}
        </EmptyState>
      </div>
    );
  }

  const characterName = character?.name ?? session.characterRef.split('/').pop() ?? 'Character';
  const readOnly = threadReadOnly(session.thread, now);
  const running = runtime.turnId !== null;
  const showTraffic = settings?.debug.showModelTraffic === true;

  return (
    // --chat-zoom scales the transcript and the composer; the header keeps its own size.
    <div className="chat" style={{ '--chat-zoom': zoom } as CSSProperties}>
      <header className="chat-header">
        <Avatar name={characterName} url={character?.avatarUrl} />
        <div className="item-text">
          <div className="item-title">
            {session.thread ? <span title="A thread of this character">{session.thread.icon ?? '#'} </span> : null}
            {session.title}
          </div>
          <div className="item-sub row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <span>
              {characterName}
              {character ? ` · ${character.packName}` : ' · pack not installed'}
              {session.model ? ` · ${session.model}` : ''}
            </span>
            {running ? <span className="typing-label">typing…</span> : null}
            {character ? <CharacterStatus characterRef={session.characterRef} /> : null}
          </div>
        </div>
        <ZoomControl zoom={zoom} min={CHAT_ZOOM_MIN} max={CHAT_ZOOM_MAX} step={CHAT_ZOOM_STEP} onChange={(v) => void setChatZoom(v)} />
        <button type="button" className="btn btn-sm" onClick={() => setEventsOpen((v) => !v)} aria-expanded={eventsOpen} title="Host events this character subscribed to">
          Events
        </button>
        {showTraffic ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setTrafficOpen((v) => !v)}
            aria-expanded={trafficOpen}
            title="Every request sent to the model for this session and its response (Settings → General → Debug)"
          >
            Model traffic
            {runtime.exchanges.length > 0 ? <span className="badge badge-accent">{runtime.exchanges.length}</span> : null}
          </button>
        ) : null}
        {character ? <CalendarButton characterRef={session.characterRef} open={calendarOpen} onToggle={() => setCalendarOpen((v) => !v)} /> : null}
        {character ? <TodoButton characterRef={session.characterRef} open={todoOpen} onToggle={() => setTodoOpen((v) => !v)} /> : null}
        {character ? (
          <button type="button" className="btn btn-sm" onClick={() => setMediaOpen((v) => !v)} aria-expanded={mediaOpen} title={`Pictures, videos and voice notes shared with ${characterName}`}>
            Media
          </button>
        ) : null}
        {character ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setCharSettingsOpen((v) => !v)}
            aria-expanded={charSettingsOpen}
            title={`Permissions for ${characterName}`}
          >
            Permissions
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => openMemories({ characterRef: session.characterRef, sessionId: session.id })}
          title={`What ${characterName} remembers about you`}
        >
          Memories
        </button>
        {restrictions.allowCloseMedia ? (
          <button type="button" className="btn btn-sm" onClick={closeAllMedia} title="Close every open media window">
            Close media
          </button>
        ) : null}
        {restrictions.allowDeleteHistory ? (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setConfirmClear(true)}
            disabled={!messages || messages.length === 0}
            title="Delete every message in this session; memories, timers and state stay"
          >
            Clear history
          </button>
        ) : null}
        <button type="button" className="btn btn-sm" onClick={() => setPanelOpen((v) => !v)} aria-expanded={panelOpen}>
          Session settings
        </button>
      </header>
      {calendarOpen && character ? <CalendarPanel characterRef={session.characterRef} characterName={characterName} onClose={() => setCalendarOpen(false)} /> : null}
      {mediaOpen && character ? <MediaPanel characterRef={session.characterRef} characterName={characterName} onClose={() => setMediaOpen(false)} /> : null}
      {todoOpen && character ? <TodoPanel characterRef={session.characterRef} characterName={characterName} onClose={() => setTodoOpen(false)} /> : null}
      {charSettingsOpen && character ? <CharacterSettingsPanel characterRef={session.characterRef} characterName={characterName} onClose={() => setCharSettingsOpen(false)} /> : null}
      {eventsOpen ? <EventsDrawer sessionId={session.id} onClose={() => setEventsOpen(false)} /> : null}
      {showTraffic && trafficOpen ? <ModelTrafficDrawer sessionId={session.id} onClose={() => setTrafficOpen(false)} /> : null}
      {panelOpen ? (
        <SessionPanel
          session={session}
          providers={settings?.providers ?? []}
          onSave={saveSession}
          onDelete={canDeleteSession ? () => setConfirmDelete(true) : undefined}
          onReset={restrictions.allowResetState ? () => setConfirmReset(true) : undefined}
          onClose={() => setPanelOpen(false)}
        />
      ) : null}
      <MessageList
        messages={messages}
        characterName={characterName}
        avatarUrl={character?.avatarUrl}
        userName={settings?.userDisplayName || 'You'}
        turnRunning={running}
        activeTurnId={runtime.turnId}
        error={runtime.error}
        markers={runtime.eventMarkers}
        onDeleteMessage={restrictions.allowDeleteHistory ? (messageId) => void deleteMessage(session.id, messageId) : undefined}
        {...(isServerAdmin ? { onEditMessage: (messageId: string, text: string) => editMessage(session.id, messageId, text) } : {})}
        onRetry={onRetry}
        onButton={(messageId, buttonId) => void tapButton(session.id, messageId, buttonId)}
        onAnswerQuestion={onAnswerQuestion}
        {...(session.thread?.cast?.length ? { cast: session.thread.cast, typingAs: runtime.typingAs ?? null } : {})}
      />
      <div className="status-line" aria-live="polite">
        {runtime.status ? (
          <>
            {running ? <span className="spinner" /> : null}
            <span>{runtime.status}</span>
          </>
        ) : running ? (
          <>
            <TypingDots size="sm" />
            <span>{speakerName(session.thread, runtime.typingAs ?? undefined, characterName)} is typing…</span>
          </>
        ) : null}
      </div>
      {!providersConfigured ? (
        <div className="callout callout-warning small" style={{ margin: '0 18px 8px' }}>
          No LLM provider is configured.{' '}
          <button type="button" className="btn btn-sm" onClick={() => navigate('settings')}>
            Add one in Settings
          </button>
        </div>
      ) : null}
      <Composer
        sessionKey={session.id}
        disabled={!providersConfigured || !character}
        running={running}
        onSend={onSend}
        onAbort={onAbort}
        canAbort={restrictions.allowStopGeneration}
        queued={runtime.queued}
        onUnqueue={onUnqueue}
        draft={initialDraft}
        onDraftChange={(text) => setDraft(session.id, text)}
        {...(readOnly ? { readOnly: 'Read only. You can write here when you are asked something.' } : {})}
      />
      {confirmReset ? (
        <ConfirmDialog
          title="Reset session state?"
          message={
            <>
              This forgets what <strong>{characterName}</strong> stored for this session (scratch state, pending timers, event subscriptions,
              the rolling history summary and the status line). Messages, long-term state and memories stay.{' '}
              {restrictions.allowStopGeneration ? 'A running reply is stopped.' : 'A reply already being written has to finish first.'}
            </>
          }
          confirmLabel="Reset"
          danger
          onCancel={() => setConfirmReset(false)}
          onConfirm={() => {
            setConfirmReset(false);
            setPanelOpen(false);
            void resetSessionState(session.id);
          }}
        />
      ) : null}
      {confirmClear ? (
        <ConfirmDialog
          title="Clear history?"
          message={
            <>
              This deletes every message in <strong>{session.title}</strong>. The character keeps its memories, timers and state; only the
              conversation is removed. This cannot be undone.
            </>
          }
          confirmLabel="Clear"
          danger
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => {
            setConfirmClear(false);
            void clearHistory(session.id);
          }}
        />
      ) : null}
      {confirmDelete ? (
        <ConfirmDialog
          title="Delete session?"
          message={
            <>
              This removes <strong>{session.title}</strong> and its messages. This cannot be undone.
            </>
          }
          confirmLabel="Delete"
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            setPanelOpen(false);
            void deleteSession(session.id);
          }}
        />
      ) : null}
    </div>
  );
}

/** "To-do" in the chat header, with the open count. */
function TodoButton({ characterRef, open, onToggle }: { characterRef: string; open: boolean; onToggle: () => void }) {
  const { list } = useTodoList(characterRef);
  const count = list?.items.filter((i) => i.status === 'open').length ?? 0;
  return (
    <button type="button" className="btn btn-sm" onClick={onToggle} aria-expanded={open} title="The character's to-do list for you (sdk.todo)">
      To-do
      {count > 0 ? <span className="badge badge-accent">{count}</span> : null}
    </button>
  );
}

/** "Calendar" in the chat header, with the event count. */
function CalendarButton({ characterRef, open, onToggle }: { characterRef: string; open: boolean; onToggle: () => void }) {
  const { events } = useCharacterCalendar(characterRef);
  const count = events?.length ?? 0;
  return (
    <button type="button" className="btn btn-sm" onClick={onToggle} aria-expanded={open} title="This character's calendar">
      Calendar
      {count > 0 ? <span className="badge badge-accent">{count}</span> : null}
    </button>
  );
}
