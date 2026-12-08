/**
 * `sdk.ui`: OS notifications (with buttons: notify-actions.ts), confirm/choose/ask questions
 * answered in a window of their own, and the character's items in the tray menu (tray-menu.ts).
 */
import { randomUUID } from 'node:crypto';
import { BrowserWindow, Notification, dialog } from 'electron';
import type { ActionContext, CapabilityHandler, ChatMessage, ChatQuestion, HostEvent, Json, UiPromptAnswer, UiPromptRequest } from '@rp/shared';
import { RpError, characterRef, formatQuestionContent } from '@rp/shared';
import type { Logger } from '@rp/core';
import type { PendingPrompts } from '../prompts.js';
import { ACTION_WAIT_MAX_MS, LinuxActionNotifier, parseActions } from './notify-actions.js';
import type { ActionNotification, ActionNotifier } from './notify-actions.js';
import { parseTrayItems } from './tray-menu.js';
import type { NotificationCard } from '../notification-cards.js';
import type { TrayMenuStore } from './tray-menu.js';

/**
 * How much of the user's attention a notification asks for. Linux (libnotify) honours all three;
 * Windows honours the "stays until dismissed" part; macOS decides for itself.
 */
export type NotificationUrgency = 'low' | 'normal' | 'critical';

export const NOTIFY_TITLE_MAX = 100;
export const NOTIFY_BODY_MAX = 300;
export const CHOOSE_MIN_OPTIONS = 2;
export const CHOOSE_MAX_OPTIONS = 10;
export const NOTIFICATIONS_UNSUPPORTED_MESSAGE = 'OS notifications are not supported on this system (no notification service is available), so sdk.ui.notify cannot deliver anything; say it in the chat instead';

export interface UiHandlerDeps {
  prompts: PendingPrompts<UiPromptAnswer>;
  /** Deliver a question to a window (its own, or the main window's modal); false when none could. */
  deliver(request: UiPromptRequest): boolean;
  characterName(context: ActionContext): string;
  logger: Logger;
  /** Injectable for tests. */
  notify?: (title: string, body: string, urgency: NotificationUrgency) => void;
  /** Notifications with buttons; defaults to notify-send on Linux and Electron elsewhere. */
  actionNotifier?: ActionNotifier;
  /** Raise a host event (`notify-action`), scoped to the character through `data.characterRef`. */
  emit?: (event: HostEvent) => void;
  /** The characters' tray menu items (`tray.setMenu`). */
  trayMenu?: Pick<TrayMenuStore, 'set' | 'trayShown'>;
  /** Native pickers (Electron `dialog`); injectable for tests. */
  pickFiles?: (opts: { title?: string; filters?: Array<{ name: string; extensions: string[] }>; multiple?: boolean }) => Promise<string[] | null>;
  pickFolder?: (opts: { title?: string }) => Promise<string | null>;
  /** The quiet window after Stop (`safe-stop`): false drops the notification. */
  allowNotify?: (characterRef: string) => boolean;
  /**
   * `notify(..., { device: "phone" })`: show it on a paired phone (the companion's
   * `notifications.show`). Rejects with `device-offline` when the phone is not connected.
   */
  phoneNotify?: (
    device: string,
    n: { characterRef: string; title: string; body: string; actions?: Array<{ id: string; label: string }> },
  ) => Promise<{ notificationId: string; device: string; actions: boolean }>;
  /**
   * `notify(..., { threadId })`: the chat thread a notification is about, seen from the calling
   * session (undefined: that session; null: the main conversation). Null back for the main one.
   */
  threadOf?: (sessionId: string, threadId: unknown) => Promise<ThreadLabel | null>;
  /**
   * Record character questions (`confirm`/`choose`/`ask`) in the session transcript so they stay
   * shown in the conversation during and after the prompt window.
   */
  transcript?: QuestionTranscript;
  /**
   * Keep a notification with buttons in the conversation as a card the user can answer from
   * (notification-cards.ts), since the notification itself is gone in seconds.
   */
  cards?: { add(card: NotificationCard): Promise<unknown> };
}

/** Where `UiHandler` persists character questions into the conversation transcript. */
export interface QuestionTranscript {
  add(sessionId: string, question: ChatQuestion, origin: NonNullable<ChatMessage['origin']>): Promise<ChatMessage | undefined>;
  update(message: ChatMessage): Promise<void>;
}

/** What a notification needs to know about a chat thread (`sdk.chat.threads`). */
export interface ThreadLabel {
  id: string;
  title: string;
  muted?: boolean;
}

/** Pure: a notification title with the thread's title after it, within the title limit. */
export function titleWithThread(title: string, thread: ThreadLabel | null): string {
  if (!thread) return title;
  const full = `${title} · ${thread.title}`;
  return full.length > NOTIFY_TITLE_MAX ? `${full.slice(0, NOTIFY_TITLE_MAX - 1)}…` : full;
}

/** `opts.device`: undefined (or "desktop") for the desktop, else "phone" or a device id or name. */
function deviceOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === 'desktop') return undefined;
  if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone", "desktop" or a paired device id');
  return v.trim();
}

function clip(v: unknown, max: number, what: string): string {
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${what} must be a string`);
  const text = v.trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export class UiHandler implements CapabilityHandler {
  readonly moduleId = 'ui';

  constructor(private readonly deps: UiHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'notify': {
        const title = clip(args[0], NOTIFY_TITLE_MAX, 'title');
        if (title.length === 0) throw new RpError('INVALID_ARGUMENT', 'title must not be empty');
        const body = args[1] === undefined || args[1] === null ? '' : clip(args[1], NOTIFY_BODY_MAX, 'body');
        const opts = (args[2] && typeof args[2] === 'object' && !Array.isArray(args[2]) ? args[2] : {}) as Record<string, unknown>;
        const urgency = urgencyOf(opts['urgency']);
        const actions = parseActions(opts['actions']);
        const notificationId = randomUUID();
        const ref = characterRef(context.packId, context.characterId);
        // After Stop the character stays quiet for a while: nothing is shown, anywhere.
        if (this.deps.allowNotify && !this.deps.allowNotify(ref)) return { notificationId, actions: false, hushed: true };
        const device = deviceOf(opts['device']);
        // A thread the user muted shows nothing; any other thread is named in the title.
        const thread = this.deps.threadOf ? await this.deps.threadOf(context.sessionId, opts['threadId']) : null;
        if (thread?.muted) return { notificationId, actions: false, muted: true };
        const shownTitle = titleWithThread(title, thread);
        if (device) {
          if (!this.deps.phoneNotify) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
          const shown = await this.deps.phoneNotify(device, { characterRef: ref, title: shownTitle, body, ...(actions ? { actions } : {}) });
          if (actions) await this.keepInConversation(context, opts['threadId'], { notificationId: shown.notificationId, title, body, actions });
          return { notificationId: shown.notificationId, actions: shown.actions, device: shown.device };
        }
        if (!actions) {
          this.notify(shownTitle, body, urgency);
          return { notificationId, actions: false };
        }
        const shown = await this.notifyWithActions({
          title: shownTitle,
          body,
          urgency,
          actions,
          onAction: (action) =>
            this.deps.emit?.({ name: 'notify-action', data: { characterRef: ref, id: action.id, label: action.label, notificationId, ...(thread ? { threadId: thread.id } : {}) }, at: new Date().toISOString() }),
        });
        // Also when the notification could not carry its buttons: the card is then the only way to answer.
        await this.keepInConversation(context, opts['threadId'], { notificationId, title, body, actions });
        return { notificationId, actions: shown };
      }
      case 'tray.setMenu': {
        if (!this.deps.trayMenu) throw new RpError('CAPABILITY_FAILED', 'The tray menu is not available in this app');
        const items = parseTrayItems(args[0]);
        await this.deps.trayMenu.set(characterRef(context.packId, context.characterId), this.deps.characterName(context), items);
        return { shown: this.deps.trayMenu.trayShown };
      }
      case 'confirm': {
        const question = clip(args[0], 1000, 'question');
        return this.askInConversation({ kind: 'confirm', question }, context, (raw) =>
          typeof raw === 'boolean' ? { value: raw, status: 'answered', answer: raw } : { value: false, status: 'dismissed' },
        );
      }
      case 'choose': {
        const question = clip(args[0], 1000, 'question');
        const options = args[1];
        if (!Array.isArray(options) || options.length < CHOOSE_MIN_OPTIONS || options.length > CHOOSE_MAX_OPTIONS) {
          throw new RpError('INVALID_ARGUMENT', `options must be an array of ${CHOOSE_MIN_OPTIONS} to ${CHOOSE_MAX_OPTIONS} strings`);
        }
        const labels = options.map((o) => clip(o, 120, 'option'));
        return this.askInConversation({ kind: 'choose', question, options: labels }, context, (raw) =>
          typeof raw === 'string' && labels.includes(raw) ? { value: raw, status: 'answered', answer: raw } : { value: null, status: 'dismissed' },
        );
      }
      case 'ask': {
        const question = clip(args[0], 1000, 'question');
        const o = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
        return this.askInConversation(
          {
            kind: 'text',
            question,
            ...(typeof o['placeholder'] === 'string' ? { placeholder: o['placeholder'].slice(0, 200) } : {}),
            ...(typeof o['defaultValue'] === 'string' ? { defaultValue: o['defaultValue'].slice(0, 4000) } : {}),
            ...(o['multiline'] === true ? { multiline: true } : {}),
          },
          context,
          (raw) => {
            if (typeof raw !== 'string') return { value: null, status: 'dismissed' };
            const text = raw.trim().slice(0, 4000);
            return { value: text, status: 'answered', answer: text };
          },
        );
      }
      case 'pickFile': {
        const o = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}) as Record<string, unknown>;
        const filters = Array.isArray(o['filters'])
          ? (o['filters'] as unknown[]).flatMap((f) => {
              if (!f || typeof f !== 'object') return [];
              const r = f as Record<string, unknown>;
              if (typeof r['name'] !== 'string' || !Array.isArray(r['extensions'])) return [];
              return [{ name: r['name'], extensions: (r['extensions'] as unknown[]).filter((e): e is string => typeof e === 'string') }];
            })
          : undefined;
        const picker = this.deps.pickFiles ?? defaultPickFiles;
        const result = await picker({
          ...(typeof o['title'] === 'string' ? { title: o['title'].slice(0, 200) } : {}),
          ...(filters ? { filters } : {}),
          ...(o['multiple'] === true ? { multiple: true } : {}),
        });
        return result;
      }
      case 'pickFolder': {
        const o = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}) as Record<string, unknown>;
        const picker = this.deps.pickFolder ?? defaultPickFolder;
        return picker({ ...(typeof o['title'] === 'string' ? { title: o['title'].slice(0, 200) } : {}) });
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.ui.${method}`);
    }
  }

  private notify(title: string, body: string, urgency: NotificationUrgency): void {
    if (this.deps.notify) {
      this.deps.notify(title, body, urgency);
      return;
    }
    if (!Notification.isSupported()) {
      this.deps.logger.info(`[ui] notification (unsupported here): ${title} — ${body}`);
      throw new RpError('CAPABILITY_FAILED', NOTIFICATIONS_UNSUPPORTED_MESSAGE);
    }
    new Notification({ title, body, ...notificationOptions(urgency) }).show();
  }

  private actionNotifier: ActionNotifier | undefined;

  /** A notification with buttons; false when it had to be shown without them. */
  private async notifyWithActions(n: ActionNotification): Promise<boolean> {
    if (!this.deps.actionNotifier && this.deps.notify) {
      this.deps.notify(n.title, n.body, n.urgency);
      return false;
    }
    if (!this.deps.actionNotifier && !this.actionNotifier && !Notification.isSupported() && process.platform !== 'linux') {
      throw new RpError('CAPABILITY_FAILED', NOTIFICATIONS_UNSUPPORTED_MESSAGE);
    }
    this.actionNotifier ??= this.deps.actionNotifier ?? defaultActionNotifier((title, body, urgency) => this.notify(title, body, urgency), this.deps.logger);
    return this.actionNotifier.show(n);
  }

  /** Let go of notifications still waiting for a click (on quit). */
  dispose(): void {
    this.actionNotifier?.dispose();
  }

  /** A host-side yes/no question in the character's name (the same prompt as `sdk.ui.confirm`). */
  async confirmFor(question: string, context: ActionContext): Promise<boolean> {
    return (await this.ask({ kind: 'confirm', question: question.slice(0, 1000) }, context)) === true;
  }

  /**
   * Ask for a secret in a masked field (`sdk.secrets.request`). The answer goes back to the host
   * caller only — never to the character's code. `null` when dismissed or left empty.
   */
  async askSecret(question: string, placeholder: string | undefined, context: ActionContext): Promise<string | null> {
    const answer = await this.ask({ kind: 'text', question, secret: true, ...(placeholder ? { placeholder } : {}) }, context);
    return typeof answer === 'string' && answer.trim().length > 0 ? answer.trim() : null;
  }

  /** A yes/no question the host asks on a character's behalf (e.g. before a first public callback URL). */
  async askConfirm(question: string, context: ActionContext): Promise<boolean> {
    return (await this.ask({ kind: 'confirm', question }, context)) === true;
  }

  /** A notification with buttons, also kept in the conversation (best effort: the notification is out). */
  private async keepInConversation(context: ActionContext, threadId: unknown, n: { notificationId: string; title: string; body: string; actions: Array<{ id: string; label: string }> }): Promise<void> {
    if (!this.deps.cards) return;
    await this.deps.cards
      .add({
        characterRef: characterRef(context.packId, context.characterId),
        sessionId: context.sessionId,
        threadId,
        origin: originOf(context),
        notification: { notificationId: n.notificationId, title: n.title, body: n.body || n.title, actions: n.actions.map((a) => ({ id: a.id, label: a.label })) },
      })
      .catch((err: unknown) => this.deps.logger.warn('[ui] could not keep a notification in the conversation', err));
  }

  private ask(partial: Pick<UiPromptRequest, 'kind' | 'question' | 'options' | 'placeholder' | 'defaultValue' | 'multiline' | 'secret'>, context: ActionContext, promptId = randomUUID()): Promise<UiPromptAnswer> {
    const request: UiPromptRequest = {
      promptId,
      sessionId: context.sessionId,
      characterName: this.deps.characterName(context),
      ...partial,
    };
    return this.deps.prompts.ask(request.promptId, () => this.deps.deliver(request));
  }

  /**
   * Ask a character question (`confirm` / `choose` / `ask`) and keep it in the session's
   * conversation: appended as pending before the prompt opens, then updated with the user's
   * answer (or dismissal) once settled.
   */
  private async askInConversation<T extends Json>(
    partial: Pick<UiPromptRequest, 'kind' | 'question' | 'options' | 'placeholder' | 'defaultValue' | 'multiline'>,
    context: ActionContext,
    settle: (raw: UiPromptAnswer) => { value: T; status: 'answered'; answer: boolean | string } | { value: T; status: 'dismissed' },
  ): Promise<T> {
    const promptId = randomUUID();
    const initial: ChatQuestion = {
      promptId,
      kind: partial.kind,
      question: partial.question,
      ...(partial.options ? { options: partial.options } : {}),
      status: 'pending',
    };
    const recorded = this.deps.transcript
      ? await this.deps.transcript.add(context.sessionId, initial, originOf(context)).catch((err: unknown) => {
          this.deps.logger.warn('[ui] could not record question in conversation', err);
          return undefined;
        })
      : undefined;
    const raw = await this.ask(partial, context, promptId);
    const outcome = settle(raw);
    if (recorded && this.deps.transcript) {
      const next: ChatQuestion = outcome.status === 'answered' ? { ...initial, status: 'answered', answer: outcome.answer } : { ...initial, status: 'dismissed' };
      const updated: ChatMessage = { ...recorded, content: formatQuestionContent(next), question: next };
      await this.deps.transcript.update(updated).catch((err: unknown) => {
        this.deps.logger.warn('[ui] could not update question in conversation', err);
      });
    }
    return outcome.value;
  }
}

function originOf(context: ActionContext): NonNullable<ChatMessage['origin']> {
  switch (context.trigger.kind) {
    case 'llm':
      return 'llm';
    case 'timer':
      return 'timer';
    case 'event':
      return 'event';
    default:
      return 'behaviour';
  }
}

/** An unknown or missing urgency is `normal`: a character cannot make itself louder by typos. */
export function urgencyOf(value: unknown): NotificationUrgency {
  return value === 'low' || value === 'critical' ? value : 'normal';
}

/**
 * Map an urgency onto Electron's notification options. `critical` also keeps the notification
 * on screen until the user dismisses it (`timeoutType: 'never'`), which is what makes it worth
 * having; `low` is silent, so a character can leave a note without making a sound.
 */
export function notificationOptions(urgency: NotificationUrgency): { urgency: NotificationUrgency; silent: boolean; timeoutType: 'default' | 'never' } {
  return { urgency, silent: urgency === 'low', timeoutType: urgency === 'critical' ? 'never' : 'default' };
}

/** notify-send on Linux (Electron has no actions there), Electron's own actions on macOS and Windows. */
function defaultActionNotifier(plain: (title: string, body: string, urgency: NotificationUrgency) => void, logger: Logger): ActionNotifier {
  if (process.platform === 'linux') {
    return new LinuxActionNotifier({
      logger,
      fallback: (n) => {
        try {
          plain(n.title, n.body, n.urgency);
        } catch (err) {
          logger.warn('[ui] the notification could not be shown', err);
        }
      },
    });
  }
  return new ElectronActionNotifier();
}

/**
 * macOS / Windows: Electron's notification actions. Each notification is held until it closes (or
 * a day passes), or its events would be lost when it is garbage-collected.
 */
class ElectronActionNotifier implements ActionNotifier {
  private readonly held = new Set<Notification>();

  async show(n: ActionNotification): Promise<boolean> {
    const notification = new Notification({
      title: n.title,
      body: n.body,
      ...notificationOptions(n.urgency),
      actions: n.actions.map((a) => ({ type: 'button' as const, text: a.label })),
    });
    this.held.add(notification);
    const release = (): void => void this.held.delete(notification);
    setTimeout(release, ACTION_WAIT_MAX_MS).unref?.();
    notification.on('action', (details, legacyIndex) => {
      const index = typeof details?.actionIndex === 'number' ? details.actionIndex : legacyIndex;
      const action = n.actions[index];
      if (action) n.onAction(action);
      release();
    });
    notification.on('close', release);
    notification.show();
    return true;
  }

  dispose(): void {
    this.held.clear();
  }
}

async function defaultPickFiles(opts: { title?: string; filters?: Array<{ name: string; extensions: string[] }>; multiple?: boolean }): Promise<string[] | null> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible());
  const options: Electron.OpenDialogOptions = {
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.filters ? { filters: opts.filters } : {}),
    properties: opts.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths;
}

async function defaultPickFolder(opts: { title?: string }): Promise<string | null> {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible());
  const options: Electron.OpenDialogOptions = { ...(opts.title ? { title: opts.title } : {}), properties: ['openDirectory'] };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled || result.filePaths.length === 0 ? null : (result.filePaths[0] ?? null);
}
