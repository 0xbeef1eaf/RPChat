import { memo, useState } from 'react';
import type { ChatMessage, ChatNotification, ChatQuestion, UiPromptAnswer } from '@rp/shared';
import { formatTime } from '../../lib/format';
import { Avatar } from '../common/Avatar';
import { Markdown } from '../common/Markdown';
import { ActionCard } from './ActionCard';
import { MessageAttachments } from './MessageAttachments';
import { TypingDots } from './TypingDots';

/** Who a group-chat message is from, when not the character (`ChatMessage.as`). */
export interface Speaker {
  name: string;
  avatarUrl?: string;
  color?: string;
}

interface MessageItemProps {
  message: ChatMessage;
  characterName: string;
  avatarUrl?: string;
  /** A cast member said it (`ChatMessage.as`): shown under their name and picture. */
  speaker?: Speaker;
  userName: string;
  /** Text is still arriving for this message. */
  streaming: boolean;
  /** Delete this message from the history (hidden while streaming). */
  onDelete?: (messageId: string) => void;
  /** Replace this message's text (server admins only; hidden while streaming). Resolves whether it saved. */
  onEdit?: (messageId: string, text: string) => Promise<boolean>;
  /** Generate this reply again (only given for the last one, and never while streaming). */
  onRetry?: () => void;
  /** A tap on one of the message's buttons (`ChatMessage.buttons`). */
  onButton?: (messageId: string, buttonId: string) => void;
  /** Answer a pending `sdk.ui` question inline from the conversation. */
  onAnswerQuestion?: (promptId: string, answer: UiPromptAnswer) => void;
}

function originLabel(origin: ChatMessage['origin']): string | null {
  switch (origin) {
    case 'behaviour':
      return 'script';
    case 'timer':
      return null; // an unprompted message reads like one; no badge
    case 'greeting':
      return 'greeting';
    default:
      return null;
  }
}

/** True while a streaming assistant message is waiting for text (and not running an action). */
export function isMessageTyping(message: ChatMessage, streaming: boolean): boolean {
  if (!streaming || message.role !== 'assistant' || message.question || message.notification) return false;
  if (message.content.trim().length > 0) return false;
  if (message.attachments?.length) return false;
  return !(message.actions ?? []).some((a) => !a.result);
}

export const MessageItem = memo(function MessageItem({ message, characterName: ownName, avatarUrl: ownAvatar, speaker, userName, streaming, onDelete, onEdit, onRetry, onButton, onAnswerQuestion }: MessageItemProps) {
  const characterName = speaker?.name ?? ownName;
  const avatarUrl = speaker ? speaker.avatarUrl : ownAvatar;
  const [editing, setEditing] = useState(false);
  const editable = Boolean(onEdit) && !streaming && !message.question && !message.notification;
  const editButton =
    editable && !editing ? (
      <button type="button" className="msg-action" title="Edit the text of this message (server admin)" aria-label="Edit message" onClick={() => setEditing(true)}>
        ✎
      </button>
    ) : null;
  const editor =
    editing && onEdit ? (
      <MessageEditor
        initial={message.content}
        onCancel={() => setEditing(false)}
        onSave={async (text) => {
          if (await onEdit(message.id, text)) setEditing(false);
        }}
      />
    ) : null;
  const deleteButton =
    onDelete && !streaming ? (
      <button type="button" className="msg-delete" title="Delete this message from the history" aria-label="Delete message" onClick={() => onDelete(message.id)}>
        ×
      </button>
    ) : null;
  const retryButton =
    onRetry && !streaming ? (
      <button
        type="button"
        className="msg-action"
        title={`Discard this reply and let ${ownName} answer again. Anything it already did — pictures, memories, timers — stays.`}
        aria-label="Regenerate this reply"
        onClick={onRetry}
      >
        ↻
      </button>
    ) : null;
  if (message.kind === 'emote') {
    return (
      <div className="msg msg-emote">
        <div className="msg-body">
          <div className="emote">
            {characterName} {editor ? null : message.content}
            {retryButton}
            {editButton}
            {deleteButton}
          </div>
          {editor}
        </div>
      </div>
    );
  }

  const isUser = message.role === 'user';
  const isSystem = message.role === 'system';
  const actions = message.actions ?? [];
  const origin = originLabel(message.origin);
  const hasText = message.content.trim().length > 0;
  const typing = isMessageTyping(message, streaming);

  return (
    <div className={`msg msg-${message.role}`}>
      {isUser ? null : isSystem ? <span className="avatar" aria-hidden="true">i</span> : <Avatar name={characterName} url={avatarUrl} {...(speaker?.color ? { color: speaker.color } : {})} />}
      <div className="msg-body">
        <div className="msg-meta">
          <span style={speaker?.color && !isUser && !isSystem ? { color: speaker.color } : undefined}>{isUser ? userName : isSystem ? 'System' : characterName}</span>
          {message.question || message.notification ? <span className="badge">question</span> : null}
          {origin ? <span className="badge">{origin}</span> : null}
          {message.via ? (
            <span className="badge" title={`Sent from the "${message.via.channel}" channel; the reply went back there too`}>
              via {message.via.kind === 'companion' ? 'phone' : message.via.kind}
              {message.via.photos?.length ? ` · ${message.via.photos.length} photo${message.via.photos.length === 1 ? '' : 's'}` : ''}
            </span>
          ) : null}
          {message.sentVia ? (
            <span className="badge" title={`Also sent to the "${message.sentVia.channel}" channel`}>
              sent to {message.sentVia.kind === 'companion' ? 'phone' : message.sentVia.kind}
            </span>
          ) : null}
          <span>{formatTime(message.createdAt)}</span>
          {message.usage ? (
            <span title="input / output tokens">
              {message.usage.inputTokens}↑ {message.usage.outputTokens}↓
            </span>
          ) : null}
          {retryButton}
          {editButton}
          {deleteButton}
        </div>
        {actions.length > 0 ? (
          <div className="actions">
            {actions.map((a) => (
              <ActionCard key={a.id} action={a} />
            ))}
          </div>
        ) : null}
        {editor ? (
          editor
        ) : message.question ? (
          <QuestionBubble question={message.question} onAnswer={onAnswerQuestion} />
        ) : message.notification ? (
          <NotificationBubble notification={message.notification} />
        ) : hasText ? (
          <div className={streaming ? 'bubble streaming-caret' : 'bubble'}>
            {isUser ? <div className="md" style={{ whiteSpace: 'pre-wrap' }}>{message.content}</div> : <Markdown source={message.content} />}
          </div>
        ) : typing ? (
          <div className="bubble typing-bubble" role="status" aria-label={`${characterName} is typing`}>
            <TypingDots />
          </div>
        ) : null}
        {message.attachments?.length ? <MessageAttachments attachments={message.attachments} /> : null}
        {message.tapped && message.buttons?.length && message.role === 'assistant' ? (
          <div className="msg-buttons" role="group" aria-label="Your answer">
            {message.buttons.map((b) =>
              b.id === message.tapped?.id ? (
                <span key={b.id} className="btn btn-sm msg-button-tapped" aria-current="true">
                  ✓ {b.label}
                </span>
              ) : (
                <button key={b.id} type="button" className="btn btn-sm msg-button-other" disabled>
                  {b.label}
                </button>
              ),
            )}
          </div>
        ) : message.buttons?.length && message.role === 'assistant' ? (
          <div className="msg-buttons" role="group" aria-label="Answer with a button">
            {message.buttons.map((b) => (
              <button key={b.id} type="button" className="btn btn-sm" disabled={!onButton} onClick={() => onButton?.(message.id, b.id)}>
                {b.label}
              </button>
            ))}
          </div>
        ) : null}
        {message.error ? (
          <div className="msg-error">
            {message.error.code}: {message.error.message}
          </div>
        ) : null}
      </div>
    </div>
  );
});

/** The inline editor for a message's text: Save (or Ctrl+Enter) sends it, Cancel (or Escape) drops it. */
function MessageEditor({ initial, onSave, onCancel }: { initial: string; onSave: (text: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const canSave = !busy && text.trim().length > 0 && text !== initial;
  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    try {
      await onSave(text);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="msg-editor">
      <textarea
        aria-label="Message text"
        value={text}
        rows={Math.min(12, Math.max(3, text.split('\n').length + 1))}
        autoFocus
        disabled={busy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
          else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void save();
        }}
      />
      <div className="msg-editor-actions">
        <button type="button" className="btn btn-sm btn-primary" disabled={!canSave} onClick={() => void save()}>
          Save
        </button>
        <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/**
 * A notification with buttons kept in the conversation. Until it is answered its buttons are the
 * message's own (drawn below it like any chat buttons); then the pick is shown here.
 */
function NotificationBubble({ notification: n }: { notification: ChatNotification }) {
  return (
    <div className={`bubble question-bubble${n.chosen ? '' : ' question-pending'}`}>
      <Markdown source={n.body} />
      {n.chosen ? (
        <>
          <div className="question-options">
            {n.actions.map((a) => {
              const chosen = a.id === n.chosen?.id;
              return (
                <span key={a.id} className={chosen ? 'question-option question-option-selected' : 'question-option'}>
                  {chosen ? '✓ ' : ''}
                  {a.label}
                </span>
              );
            })}
          </div>
          {n.chosen.by === 'phone' ? <div className="question-status">Answered on the phone</div> : null}
        </>
      ) : null}
    </div>
  );
}

/** A persisted `sdk.ui.confirm` / `choose` / `ask` question and its answer. */
function QuestionBubble({ question: q, onAnswer }: { question: ChatQuestion; onAnswer?: (promptId: string, answer: UiPromptAnswer) => void }) {
  const pending = q.status === 'pending';
  const canAnswer = pending && Boolean(onAnswer);
  const answered = q.status === 'answered';
  const dismissed = q.status === 'dismissed';

  return (
    <div className={`bubble question-bubble${pending ? ' question-pending' : ''}`}>
      <p className="question-text">{q.question}</p>
      {q.kind === 'confirm' ? (
        canAnswer ? (
          <div className="question-actions" role="group" aria-label="Answer question">
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onAnswer?.(q.promptId, true)}>
              Yes
            </button>
            <button type="button" className="btn btn-sm" onClick={() => onAnswer?.(q.promptId, false)}>
              No
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onAnswer?.(q.promptId, null)}>
              Dismiss
            </button>
          </div>
        ) : (
          <div className="question-options">
            {(['Yes', 'No'] as const).map((label) => {
              const chosen = answered && (label === 'Yes' ? q.answer === true : q.answer === false);
              return (
                <span key={label} className={chosen ? 'question-option question-option-selected' : 'question-option'}>
                  {chosen ? '✓ ' : ''}
                  {label}
                </span>
              );
            })}
          </div>
        )
      ) : q.kind === 'choose' ? (
        canAnswer ? (
          <div className="question-actions" role="group" aria-label="Choose an option">
            {(q.options ?? []).map((opt, i) => (
              <button key={`${i}-${opt}`} type="button" className="btn btn-sm" onClick={() => onAnswer?.(q.promptId, opt)}>
                {opt}
              </button>
            ))}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onAnswer?.(q.promptId, null)}>
              None of these
            </button>
          </div>
        ) : (
          <div className="question-options">
            {(q.options ?? []).map((opt, i) => {
              const chosen = answered && q.answer === opt;
              return (
                <span key={`${i}-${opt}`} className={chosen ? 'question-option question-option-selected' : 'question-option'}>
                  {chosen ? '✓ ' : ''}
                  {opt}
                </span>
              );
            })}
          </div>
        )
      ) : answered ? (
        <div className="question-answer">{typeof q.answer === 'string' && q.answer.length > 0 ? q.answer : <span className="muted">(empty)</span>}</div>
      ) : null}
      {pending ? (
        <div className="question-status">
          <span className="spinner" /> Waiting for answer…
        </div>
      ) : dismissed ? (
        <div className="question-status">Dismissed</div>
      ) : null}
    </div>
  );
}
