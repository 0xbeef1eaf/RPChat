/**
 * `sdk.ui.notify` urgency: what a character asks for has to reach the OS notification, and a
 * value it made up must not make it louder than `normal`.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ActionContext, ChatMessage, ChatQuestion, HostEvent, UiPromptRequest } from '@rp/shared';
import { formatQuestionContent } from '@rp/shared';
import type { ActionNotification } from './notify-actions.js';
import { PendingPrompts } from '../prompts.js';
import { UiHandler, notificationOptions, urgencyOf } from './ui.js';
import type { NotificationUrgency, QuestionTranscript } from './ui.js';

vi.mock('electron', () => ({
  Notification: { isSupported: () => false },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
}));

const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

function handlerRecording(shown: Array<{ title: string; body: string; urgency: NotificationUrgency }>): UiHandler {
  return new UiHandler({
    prompts: new PendingPrompts({ fallback: null }),
    deliver: () => false,
    characterName: () => 'Luna',
    logger,
    notify: (title, body, urgency) => shown.push({ title, body, urgency }),
  });
}

describe('ui.notify urgency', () => {
  it('passes the requested urgency through and defaults to normal', async () => {
    const shown: Array<{ title: string; body: string; urgency: NotificationUrgency }> = [];
    const ui = handlerRecording(shown);
    await ui.invoke('notify', ['Luna', 'tea is ready'], ctx);
    await ui.invoke('notify', ['Luna', 'the song changed', { urgency: 'low' }], ctx);
    await ui.invoke('notify', ['Luna', 'your train leaves in 5 minutes', { urgency: 'critical' }], ctx);
    expect(shown.map((n) => n.urgency)).toEqual(['normal', 'low', 'critical']);
  });

  it('falls back to normal for anything it does not know', async () => {
    const shown: Array<{ title: string; body: string; urgency: NotificationUrgency }> = [];
    const ui = handlerRecording(shown);
    await ui.invoke('notify', ['Luna', 'hi', { urgency: 'URGENT!!' }], ctx);
    await ui.invoke('notify', ['Luna', 'hi', { urgency: 9 }], ctx);
    await ui.invoke('notify', ['Luna', 'hi', 'critical'], ctx);
    expect(shown.map((n) => n.urgency)).toEqual(['normal', 'normal', 'normal']);
    expect(urgencyOf(undefined)).toBe('normal');
  });

  it('keeps a critical notification on screen and a low one silent', () => {
    expect(notificationOptions('normal')).toEqual({ urgency: 'normal', silent: false, timeoutType: 'default' });
    expect(notificationOptions('low')).toEqual({ urgency: 'low', silent: true, timeoutType: 'default' });
    expect(notificationOptions('critical')).toEqual({ urgency: 'critical', silent: false, timeoutType: 'never' });
  });
});

describe('ui.notify actions and tray.setMenu', () => {
  it('hands actions to the notifier and raises notify-action for the character with the notification id', async () => {
    const events: HostEvent[] = [];
    let shown: ActionNotification | undefined;
    const ui = new UiHandler({
      prompts: new PendingPrompts({ fallback: null }),
      deliver: () => false,
      characterName: () => 'Luna',
      logger,
      emit: (e) => events.push(e),
      actionNotifier: { show: async (n) => ((shown = n), true), dispose: () => undefined },
    });
    const result = (await ui.invoke('notify', ['Luna', 'Stretch?', { actions: [{ id: 'done', label: 'Done' }, { id: 'snooze', label: 'Snooze 30 min' }] }], ctx)) as { notificationId: string; actions: boolean };
    expect(result.actions).toBe(true);
    expect(shown!.actions).toEqual([{ id: 'done', label: 'Done' }, { id: 'snooze', label: 'Snooze 30 min' }]);
    shown!.onAction(shown!.actions[1]!);
    expect(events).toMatchObject([{ name: 'notify-action', data: { characterRef: 'com.x.p/luna', id: 'snooze', label: 'Snooze 30 min', notificationId: result.notificationId } }]);
  });

  it('returns a notification id without actions too, and refuses bad actions', async () => {
    const ui = handlerRecording([]);
    expect(await ui.invoke('notify', ['Luna', 'hi'], ctx)).toMatchObject({ actions: false, notificationId: expect.any(String) });
    await expect(ui.invoke('notify', ['Luna', 'hi', { actions: [{ id: 'default', label: 'x' }] }], ctx)).rejects.toThrow(/default/);
  });

  it('sets the character’s tray items under its name', async () => {
    const set = vi.fn(async () => undefined);
    const ui = new UiHandler({ prompts: new PendingPrompts({ fallback: null }), deliver: () => false, characterName: () => 'Luna', logger, trayMenu: { set, trayShown: true } });
    expect(await ui.invoke('tray.setMenu', [[{ id: 'stop', label: 'I need to stop' }, { id: 'task', label: 'Give me a task', enabled: false }]], ctx)).toEqual({ shown: true });
    expect(set).toHaveBeenCalledWith('com.x.p/luna', 'Luna', [{ id: 'stop', label: 'I need to stop', enabled: true }, { id: 'task', label: 'Give me a task', enabled: false }]);
  });
});

describe('ui.notify on the phone and after Stop', () => {
  it('sends { device: "phone" } to the companion with the character and actions', async () => {
    const shown: Array<{ title: string; body: string; urgency: NotificationUrgency }> = [];
    const phoneNotify = vi.fn(async () => ({ notificationId: 'n1', device: 'Pixel 9', actions: true }));
    const ui = new UiHandler({ prompts: new PendingPrompts({ fallback: null }), deliver: () => false, characterName: () => 'Luna', logger, notify: (title, body, urgency) => shown.push({ title, body, urgency }), phoneNotify });
    expect(await ui.invoke('notify', ['Luna', 'Done?', { device: 'phone', actions: [{ id: 'yes', label: 'Yes' }] }], ctx)).toEqual({ notificationId: 'n1', actions: true, device: 'Pixel 9' });
    expect(phoneNotify).toHaveBeenCalledWith('phone', { characterRef: 'com.x.p/luna', title: 'Luna', body: 'Done?', actions: [{ id: 'yes', label: 'Yes' }] });
    expect(shown).toEqual([]);
    // device: "desktop" is the desktop.
    await ui.invoke('notify', ['Luna', 'here', { device: 'desktop' }], ctx);
    expect(shown).toHaveLength(1);
    await expect(ui.invoke('notify', ['Luna', 'x', { device: 42 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('passes on device-offline', async () => {
    const offline = Object.assign(new Error('Pixel 9 is offline'), { code: 'CAPABILITY_FAILED', details: { reason: 'device-offline', lastSeen: '2026-01-01T00:00:00.000Z' } });
    const ui = new UiHandler({ prompts: new PendingPrompts({ fallback: null }), deliver: () => false, characterName: () => 'Luna', logger, phoneNotify: async () => Promise.reject(offline) });
    await expect(ui.invoke('notify', ['Luna', 'x', { device: 'phone' }], ctx)).rejects.toMatchObject({ details: { reason: 'device-offline' } });
  });

  it('shows nothing, on either device, while the character is hushed', async () => {
    const shown: Array<{ title: string; body: string; urgency: NotificationUrgency }> = [];
    const phoneNotify = vi.fn(async () => ({ notificationId: 'n1', device: 'Pixel 9', actions: false }));
    let hushed = true;
    const ui = new UiHandler({ prompts: new PendingPrompts({ fallback: null }), deliver: () => false, characterName: () => 'Luna', logger, notify: (title, body, urgency) => shown.push({ title, body, urgency }), phoneNotify, allowNotify: () => !hushed });
    expect(await ui.invoke('notify', ['Luna', 'x'], ctx)).toMatchObject({ actions: false, hushed: true });
    expect(await ui.invoke('notify', ['Luna', 'x', { device: 'phone' }], ctx)).toMatchObject({ hushed: true });
    expect(shown).toEqual([]);
    expect(phoneNotify).not.toHaveBeenCalled();
    hushed = false;
    await ui.invoke('notify', ['Luna', 'x'], ctx);
    expect(shown).toHaveLength(1);
  });
});

describe('ui.notify with threadId', () => {
  it('names the thread in the title, on the desktop and the phone, and shows nothing for a muted thread', async () => {
    const shown: Array<{ title: string; body: string; urgency: NotificationUrgency }> = [];
    const phoneNotify = vi.fn(async () => ({ notificationId: 'n1', device: 'Pixel 9', actions: false }));
    const threads: Record<string, { id: string; title: string; muted?: boolean }> = { course: { id: 'course', title: 'Trigger Course' }, quiet: { id: 'quiet', title: 'Quiet', muted: true } };
    const asked: unknown[] = [];
    const ui = new UiHandler({
      prompts: new PendingPrompts({ fallback: null }),
      deliver: () => false,
      characterName: () => 'Luna',
      logger,
      notify: (title, body, urgency) => shown.push({ title, body, urgency }),
      phoneNotify,
      threadOf: async (_sessionId, threadId) => (asked.push(threadId), typeof threadId === 'string' ? threads[threadId]! : null),
    });
    await ui.invoke('notify', ['Luna', 'Lesson 3 is ready', { threadId: 'course' }], ctx);
    expect(shown.at(-1)!.title).toBe('Luna · Trigger Course');
    await ui.invoke('notify', ['Luna', 'x', { threadId: 'course', device: 'phone' }], ctx);
    expect(phoneNotify).toHaveBeenCalledWith('phone', expect.objectContaining({ title: 'Luna · Trigger Course' }));
    await ui.invoke('notify', ['Luna', 'main'], ctx);
    expect(shown.at(-1)!.title).toBe('Luna');
    expect(asked).toEqual(['course', 'course', undefined]);
    const count = shown.length;
    expect(await ui.invoke('notify', ['Luna', 'x', { threadId: 'quiet' }], ctx)).toMatchObject({ actions: false, muted: true });
    expect(shown).toHaveLength(count);
  });
});

describe('ui.confirm / choose / ask persisted in conversation', () => {
  function setup() {
    const prompts = new PendingPrompts<boolean | string | null>({ fallback: null });
    const delivered: UiPromptRequest[] = [];
    const added: ChatMessage[] = [];
    const updated: ChatMessage[] = [];
    const transcript: QuestionTranscript = {
      add: async (sessionId, question: ChatQuestion, origin) => {
        const message: ChatMessage = {
          id: `msg-${added.length + 1}`,
          sessionId,
          role: 'assistant',
          content: formatQuestionContent(question),
          createdAt: '2026-01-01T00:00:00.000Z',
          origin,
          question,
        };
        added.push(message);
        return message;
      },
      update: async (message) => {
        updated.push(message);
      },
    };
    const ui = new UiHandler({
      prompts,
      deliver: (req) => {
        delivered.push(req);
        return true;
      },
      characterName: () => 'Luna',
      transcript,
      logger,
    });
    return { prompts, delivered, added, updated, ui };
  }

  it('adds confirm as pending while waiting, then updates with Yes, No, or Dismissed', async () => {
    const { prompts, delivered, added, updated, ui } = setup();

    const p1 = ui.invoke('confirm', ['Play the song?'], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(added[0]!.question).toEqual({ promptId: delivered[0]!.promptId, kind: 'confirm', question: 'Play the song?', status: 'pending' });
    expect(added[0]!.content).toBe('Play the song?');
    prompts.respond(delivered[0]!.promptId, true);
    expect(await p1).toBe(true);
    expect(updated[0]!.question).toMatchObject({ kind: 'confirm', status: 'answered', answer: true });
    expect(updated[0]!.content).toBe('Play the song?\n\n> Yes');

    const p2 = ui.invoke('confirm', ['Another?'], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    prompts.respond(delivered[1]!.promptId, false);
    expect(await p2).toBe(false);
    expect(updated[1]!.question).toMatchObject({ kind: 'confirm', status: 'answered', answer: false });
    expect(updated[1]!.content).toBe('Another?\n\n> No');

    const p3 = ui.invoke('confirm', ['Dismissed?'], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    prompts.respond(delivered[2]!.promptId, null);
    expect(await p3).toBe(false);
    expect(updated[2]!.question).toMatchObject({ kind: 'confirm', status: 'dismissed' });
    expect(updated[2]!.content).toBe('Dismissed?\n\n> *Dismissed*');
  });

  it('records choose with its options and chosen answer, or Dismissed', async () => {
    const { prompts, delivered, added, updated, ui } = setup();

    const p1 = ui.invoke('choose', ['Drink?', ['tea', 'coffee', 'water']], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(added[0]!.question).toEqual({ promptId: delivered[0]!.promptId, kind: 'choose', question: 'Drink?', options: ['tea', 'coffee', 'water'], status: 'pending' });
    prompts.respond(delivered[0]!.promptId, 'tea');
    expect(await p1).toBe('tea');
    expect(updated[0]!.question).toMatchObject({ kind: 'choose', options: ['tea', 'coffee', 'water'], status: 'answered', answer: 'tea' });
    expect(updated[0]!.content).toBe('Drink?\n\n> tea');

    const p2 = ui.invoke('choose', ['Snack?', ['apple', 'cake']], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    prompts.respond(delivered[1]!.promptId, null);
    expect(await p2).toBeNull();
    expect(updated[1]!.question).toMatchObject({ kind: 'choose', status: 'dismissed' });
  });

  it('records ask with trimmed text (multiline quoted), empty answer, or Dismissed', async () => {
    const { prompts, delivered, updated, ui } = setup();

    const p1 = ui.invoke('ask', ['Cat name?'], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    prompts.respond(delivered[0]!.promptId, '  Miso\nJr  ');
    expect(await p1).toBe('Miso\nJr');
    expect(updated[0]!.question).toMatchObject({ kind: 'text', status: 'answered', answer: 'Miso\nJr' });
    expect(updated[0]!.content).toBe('Cat name?\n\n> Miso\n> Jr');

    const p2 = ui.invoke('ask', ['Optional note?'], ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    prompts.respond(delivered[1]!.promptId, '   ');
    expect(await p2).toBe('');
    expect(updated[1]!.question).toMatchObject({ kind: 'text', status: 'answered', answer: '' });
    expect(updated[1]!.content).toBe('Optional note?\n\n> *(empty)*');
  });

  it('does not record host-side security prompts (confirmFor, askConfirm, askSecret)', async () => {
    const { prompts, delivered, added, updated, ui } = setup();

    const p1 = ui.confirmFor('Allow origin?', ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    prompts.respond(delivered[0]!.promptId, true);
    expect(await p1).toBe(true);

    const p2 = ui.askConfirm('Give public address?', ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(2));
    prompts.respond(delivered[1]!.promptId, false);
    expect(await p2).toBe(false);

    const p3 = ui.askSecret('Paste API token', undefined, ctx);
    await vi.waitFor(() => expect(delivered).toHaveLength(3));
    prompts.respond(delivered[2]!.promptId, 'super-secret-token');
    expect(await p3).toBe('super-secret-token');

    expect(added).toEqual([]);
    expect(updated).toEqual([]);
  });
});

describe('ui.notify with buttons kept in the conversation', () => {
  it('adds a card for a notification with actions, on the desktop and on the phone, and none for a plain one', async () => {
    const cards: unknown[] = [];
    const phoneNotify = vi.fn(async () => ({ notificationId: 'phone-n1', device: 'Pixel', actions: true }));
    const ui = new UiHandler({
      prompts: new PendingPrompts({ fallback: null }),
      deliver: () => false,
      characterName: () => 'Luna',
      logger,
      notify: () => undefined,
      actionNotifier: { show: async () => true, dispose: () => undefined },
      phoneNotify,
      cards: { add: async (card) => void cards.push(card) },
    });
    await ui.invoke('notify', ['Luna', 'just saying hi'], ctx);
    const desk = (await ui.invoke('notify', ['Luna', 'tea?', { actions: [{ id: 'y', label: 'yes' }, { id: 'n', label: 'no' }] }], ctx)) as { notificationId: string };
    await ui.invoke('notify', ['Luna', 'walk?', { device: 'phone', threadId: 't1', actions: [{ id: 'go', label: 'go' }] }], ctx);
    expect(cards).toEqual([
      { characterRef: 'com.x.p/luna', sessionId: 's', threadId: undefined, origin: 'llm', notification: { notificationId: desk.notificationId, title: 'Luna', body: 'tea?', actions: [{ id: 'y', label: 'yes' }, { id: 'n', label: 'no' }] } },
      { characterRef: 'com.x.p/luna', sessionId: 's', threadId: 't1', origin: 'llm', notification: { notificationId: 'phone-n1', title: 'Luna', body: 'walk?', actions: [{ id: 'go', label: 'go' }] } },
    ]);
  });

  it('keeps no card when the notification was never shown (hushed)', async () => {
    const cards: unknown[] = [];
    const ui = new UiHandler({ prompts: new PendingPrompts({ fallback: null }), deliver: () => false, characterName: () => 'Luna', logger, notify: () => undefined, allowNotify: () => false, cards: { add: async (card) => void cards.push(card) } });
    await ui.invoke('notify', ['Luna', 'tea?', { actions: [{ id: 'y', label: 'yes' }] }], ctx);
    expect(cards).toEqual([]);
  });
});
