import { randomUUID } from 'node:crypto';
import type { ChatMessage, CreateSessionInput, Session, SessionThread, Storage } from '@rp/shared';
import { RpError, castMemberOf, serializeError } from '@rp/shared';
import type { PackService } from './packs.js';
import type { PermissionService } from './permissions.js';
import type { TimerService } from './timers.js';
import type { BehaviourHooks, Clock, EngineEmitter, Logger } from '../types.js';

const PREVIEW_CHARS = 120;

/**
 * The title `create` gives a session the user did not name: character and pack as they read when
 * the session started. `followPackUpdate` re-renders it after a pack update, and recognises the
 * one it wrote from the one the user typed over it by comparing against this.
 */
export function autoSessionTitle(characterName: string, packName: string): string {
  return `${characterName} (${packName})`;
}

export type NewMessage = Omit<ChatMessage, 'id' | 'createdAt'> & Partial<Pick<ChatMessage, 'id' | 'createdAt'>>;

/** Session CRUD plus the single place where messages are appended/updated (persist + event + stats). */
export class SessionService {
  private behaviours: BehaviourHooks | undefined;
  private beforeRemove: ((session: Session) => Promise<void>) | undefined;
  private afterRemove: ((session: Session) => Promise<void>) | undefined;
  private afterReset: ((session: Session) => Promise<void>) | undefined;
  private afterCreate: ((session: Session) => Promise<void>) | undefined;

  constructor(
    private readonly storage: Pick<Storage, 'sessions' | 'messages' | 'state'>,
    private readonly packs: PackService,
    private readonly permissions: PermissionService,
    private readonly timers: TimerService,
    private readonly emitter: EngineEmitter,
    private readonly now: Clock,
    private readonly logger: Logger,
  ) {}

  setBehaviours(behaviours: BehaviourHooks): void {
    this.behaviours = behaviours;
  }

  /** Runs before a session is deleted (the Engine uses it for a final memory consolidation). Failures are logged. */
  setBeforeRemove(hook: (session: Session) => Promise<void>): void {
    this.beforeRemove = hook;
  }

  /** Runs after a session was deleted (the Engine removes its event subscriptions). */
  setAfterRemove(hook: (session: Session) => Promise<void>): void {
    this.afterRemove = hook;
  }

  /** Runs after `resetState` cleared the session's state (the Engine removes its event subscriptions). */
  setAfterReset(hook: (session: Session) => Promise<void>): void {
    this.afterReset = hook;
  }

  /** Runs after a session was created and its `onSessionStart` behaviour ran (the Engine recomputes event interest). Failures are logged. */
  setAfterCreate(hook: (session: Session) => Promise<void>): void {
    this.afterCreate = hook;
  }

  async list(): Promise<Session[]> {
    const sessions = await this.storage.sessions.list();
    return sessions.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  get(sessionId: string): Promise<Session | undefined> {
    return this.storage.sessions.get(sessionId);
  }

  async require(sessionId: string): Promise<Session> {
    const session = await this.storage.sessions.get(sessionId);
    if (!session) throw new RpError('NOT_FOUND', `Session "${sessionId}" does not exist`, { sessionId });
    return session;
  }

  /**
   * The character's main session, if it has one (newest first when older data holds several).
   * Threads (`Session.parentId`) never count: they hang under this one.
   */
  async forCharacter(characterRef: string): Promise<Session | undefined> {
    const all = (await this.storage.sessions.list()).filter((s) => s.characterRef === characterRef && !s.parentId);
    return all.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))[0];
  }

  /** The threads under a main session, oldest first (archived ones included). */
  async threadsOf(parentId: string): Promise<Session[]> {
    const all = (await this.storage.sessions.list()).filter((s) => s.parentId === parentId && s.thread);
    return all.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
  }

  /**
   * One chat per character: when the character already has a session it is returned as is
   * (no new greeting, no `onSessionStart`). Use `resetState` / `clearMessages` to start over.
   *
   * With `parentId` and `thread` it creates a thread under that main session instead (see
   * `ThreadService`, which checks the cap and the id): no greeting and no `onSessionStart`, since
   * the character opened it and is already in the middle of something.
   */
  async create(input: CreateSessionInput): Promise<Session> {
    const { pack, character } = this.packs.getCharacter(input.characterRef);
    if (input.parentId !== undefined || input.thread !== undefined) return this.createThread(input);
    const existing = await this.forCharacter(input.characterRef);
    if (existing) {
      this.logger.debug(`[sessions] ${input.characterRef} already has session ${existing.id}; returning it`);
      return existing;
    }
    const at = this.now().toISOString();
    const session: Session = {
      id: randomUUID(),
      characterRef: input.characterRef,
      title: input.title?.trim() || autoSessionTitle(character.definition.name, pack.manifest.name),
      createdAt: at,
      updatedAt: at,
      messageCount: 0,
    };
    if (input.scenario !== undefined) session.scenario = input.scenario;
    if (input.providerId !== undefined) session.providerId = input.providerId;
    if (input.model !== undefined) session.model = input.model;
    await this.storage.sessions.upsert(session);

    if (character.definition.greeting) {
      await this.addMessage({ sessionId: session.id, role: 'assistant', content: character.definition.greeting, origin: 'greeting' });
    }
    await this.runHook(session, 'onSessionStart');
    await this.runAfterCreate(session);
    return this.require(session.id);
  }

  private async createThread(input: CreateSessionInput): Promise<Session> {
    if (!input.parentId || !input.thread) throw new RpError('INVALID_ARGUMENT', 'A thread needs both parentId and thread');
    const parent = await this.require(input.parentId);
    if (parent.parentId) throw new RpError('INVALID_ARGUMENT', 'A thread cannot have threads of its own', { parentId: parent.id });
    if (parent.characterRef !== input.characterRef) throw new RpError('INVALID_ARGUMENT', 'A thread belongs to the same character as its main session');
    const at = this.now().toISOString();
    const session: Session = {
      id: randomUUID(),
      characterRef: input.characterRef,
      title: input.thread.title,
      parentId: parent.id,
      thread: { ...input.thread },
      createdAt: at,
      updatedAt: at,
      messageCount: 0,
    };
    // A thread runs on the same model as the conversation it came from.
    if (parent.providerId !== undefined) session.providerId = parent.providerId;
    if (parent.model !== undefined) session.model = parent.model;
    await this.storage.sessions.upsert(session);
    this.emitter.emit('chat', { type: 'session-updated', sessionId: session.id, session });
    await this.runAfterCreate(session);
    return this.require(session.id);
  }

  private async runAfterCreate(session: Session): Promise<void> {
    if (!this.afterCreate) return;
    try {
      await this.afterCreate(session);
    } catch (err) {
      this.logger.warn(`[sessions] after-create hook failed for ${session.id}`, err);
    }
  }

  async update(session: Session): Promise<Session> {
    const existing = await this.require(session.id);
    const next: Session = {
      ...existing,
      ...session,
      id: existing.id,
      characterRef: existing.characterRef,
      createdAt: existing.createdAt,
      // A session cannot become, or stop being, a thread through an update.
      ...(existing.parentId !== undefined ? { parentId: existing.parentId } : {}),
      messageCount: existing.messageCount,
      updatedAt: this.now().toISOString(),
    };
    if (existing.parentId === undefined) delete next.parentId;
    // The thread record changes only through `updateThread` (the character's API, mute and close).
    if (existing.thread) next.thread = existing.thread;
    else delete next.thread;
    await this.storage.sessions.upsert(next);
    return next;
  }

  /** Change a thread's record (title, note, archived, muted, topics…); its `id` stays. */
  async updateThread(sessionId: string, patch: Partial<SessionThread>): Promise<Session> {
    const existing = await this.require(sessionId);
    if (!existing.thread) throw new RpError('INVALID_ARGUMENT', `Session "${sessionId}" is not a thread`, { sessionId });
    const thread: SessionThread = { ...existing.thread, ...patch, id: existing.thread.id };
    for (const key of Object.keys(thread) as Array<keyof SessionThread>) if (thread[key] === undefined) delete thread[key];
    const next: Session = { ...existing, thread, title: thread.title, updatedAt: this.now().toISOString() };
    await this.storage.sessions.upsert(next);
    this.emitter.emit('chat', { type: 'session-updated', sessionId, session: next });
    return next;
  }

  async remove(sessionId: string): Promise<void> {
    const session = await this.storage.sessions.get(sessionId);
    if (!session) return;
    // A main session takes its threads with it.
    if (!session.parentId) for (const thread of await this.threadsOf(session.id)) await this.remove(thread.id);
    if (this.beforeRemove) {
      try {
        await this.beforeRemove(session);
      } catch (err) {
        this.logger.warn(`[sessions] before-remove hook failed for ${sessionId}`, err);
      }
    }
    if (!session.parentId) await this.runHook(session, 'onSessionEnd');
    await this.timers.removeForSession(sessionId);
    await this.storage.messages.removeForSession(sessionId);
    await this.storage.state.clear(`session:${sessionId}`);
    this.permissions.clearSession(sessionId);
    await this.storage.sessions.remove(sessionId);
    this.emitter.emit('chat', { type: 'session-removed', sessionId });
    if (this.afterRemove) {
      try {
        await this.afterRemove(session);
      } catch (err) {
        this.logger.warn(`[sessions] after-remove hook failed for ${sessionId}`, err);
      }
    }
  }

  messages(sessionId: string): Promise<ChatMessage[]> {
    return this.storage.messages.list(sessionId);
  }

  /** Persist a new message, refresh the session stats and emit `message-added`. */
  async addMessage(input: NewMessage): Promise<ChatMessage> {
    const message: ChatMessage = { ...input, id: input.id ?? randomUUID(), createdAt: input.createdAt ?? this.now().toISOString() };
    await this.storage.messages.append(message);
    await this.refreshStats(message.sessionId);
    this.emitter.emit('chat', { type: 'message-added', sessionId: message.sessionId, message });
    return message;
  }

  /** Delete one message from the history and emit `message-removed`. Unknown ids are ignored. */
  async removeMessage(sessionId: string, messageId: string): Promise<void> {
    const before = await this.storage.messages.list(sessionId);
    if (!before.some((m) => m.id === messageId)) return;
    await this.storage.messages.remove(sessionId, messageId);
    await this.refreshStats(sessionId);
    this.emitter.emit('chat', { type: 'message-removed', sessionId, messageId });
  }

  /**
   * Replace the text of one message in place and emit `message-updated`. Its id, role, timestamp,
   * actions, attachments and everything else stay as they were, so the history reads as if it had
   * always said this. Unknown ids are an error (`NOT_FOUND`), and so is empty text: delete the
   * message instead. Meant for messages already written; a reply still streaming will overwrite it.
   */
  async editMessage(sessionId: string, messageId: string, content: string): Promise<ChatMessage> {
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new RpError('INVALID_ARGUMENT', 'A message cannot be edited to empty text; delete it instead', { sessionId, messageId });
    }
    const message = (await this.storage.messages.list(sessionId)).find((m) => m.id === messageId);
    if (!message) throw new RpError('NOT_FOUND', `Message "${messageId}" does not exist in session "${sessionId}"`, { sessionId, messageId });
    const edited: ChatMessage = { ...message, content };
    await this.persistMessage(edited);
    this.emitter.emit('chat', { type: 'message-updated', sessionId, message: edited });
    return edited;
  }

  /** Delete every message of the session (the session record, its state, timers and memories stay). */
  async clearMessages(sessionId: string): Promise<void> {
    const session = await this.storage.sessions.get(sessionId);
    if (!session) throw new RpError('NOT_FOUND', `Session "${sessionId}" does not exist`, { sessionId });
    await this.storage.messages.removeForSession(sessionId);
    session.messageCount = 0;
    delete session.lastMessagePreview;
    session.updatedAt = this.now().toISOString();
    await this.storage.sessions.upsert(session);
    this.emitter.emit('chat', { type: 'messages-cleared', sessionId });
  }

  /**
   * Reset the session's runtime state without touching its messages: the `session:<id>` state scope
   * (sandbox scratch values, history summary, autonomy counters, consolidation marker), pending
   * timers, event subscriptions (via the reset hook) and the status line.
   */
  async resetState(sessionId: string): Promise<void> {
    const session = await this.require(sessionId);
    await this.timers.removeForSession(sessionId);
    await this.storage.state.clear(`session:${sessionId}`);
    this.permissions.clearSession(sessionId);
    if (this.afterReset) {
      try {
        await this.afterReset(session);
      } catch (err) {
        this.logger.warn(`[sessions] after-reset hook failed for ${sessionId}`, err);
      }
    }
    this.emitter.emit('chat', { type: 'status', sessionId, text: null });
    this.emitter.emit('chat', { type: 'session-reset', sessionId });
  }

  /** Persist a changed message and refresh the session stats (no event; callers emit `message-updated`). */
  async persistMessage(message: ChatMessage): Promise<void> {
    await this.storage.messages.update(message);
    await this.refreshStats(message.sessionId);
  }

  private async refreshStats(sessionId: string): Promise<void> {
    const session = await this.storage.sessions.get(sessionId);
    if (!session) return;
    const messages = await this.storage.messages.list(sessionId);
    const last = [...messages].reverse().find((m) => m.content.trim().length > 0);
    session.messageCount = messages.length;
    session.updatedAt = this.now().toISOString();
    if (last) {
      // In a group chat, who said it.
      const who = last.as ? castMemberOf(session.thread, last.as)?.name ?? last.as : undefined;
      session.lastMessagePreview = `${who ? `${who}: ` : ''}${last.content.replace(/\s+/g, ' ').trim()}`.slice(0, PREVIEW_CHARS);
    }
    await this.storage.sessions.upsert(session);
  }

  private async runHook(session: Session, hook: 'onSessionStart' | 'onSessionEnd'): Promise<void> {
    if (!this.behaviours || !this.packs.tryGetLoaded(session.characterRef.split('/')[0] ?? '')) return;
    try {
      await this.behaviours.run(session, hook);
    } catch (err) {
      this.logger.warn(`[sessions] ${hook} behaviour failed for ${session.characterRef}`, err);
      this.emitter.emit('chat', { type: 'error', sessionId: session.id, error: serializeError(err) });
    }
  }
}
