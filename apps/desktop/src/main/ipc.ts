/**
 * Implements every `IpcApi` method as `ipcMain.handle('<ns>:<method>')`,
 * validates the sender (only our windows) and forwards engine events to the
 * main window on the `IPC_EVENT_CHANNELS`.
 */
import { dialog, ipcMain, shell } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs';
import { mimeFor } from '@rp/pack';
import type {
  BrowserBlock,
  AppSettings,
  CharacterCalendarEvent,
  CommandTemplate,
  CliInstallNotice,
  CommandTemplates,
  CompanionPushInput,
  CreateSessionInput,
  EmbeddingStatus,
  IpcApi,
  Json,
  MediaWindowEvent,
  MemoryEntry,
  MemoryImportance,
  PermissionDecision,
  PolicySnapshot,
  ProviderConfig,
  Session,
  UiPromptAnswer,
  UiSnapshot,
} from '@rp/shared';
import { IPC_EVENT_CHANNELS, RpError, formatQuestionContent, parseCharacterRef } from '@rp/shared';
import { PINNED_MESSAGE } from './browser/bridge.js';
import type { Engine, Logger } from '@rp/core';
import { chatButtonEvent } from './chat-buttons.js';
import { resolveAssetUrl } from './asset-protocol.js';
import { webcalUrl } from './capabilities/own-calendar.js';
import { LAUNCHING_TEMPLATES, notConfigured } from './commands.js';
import type { AppServices } from './engine.js';
import { phase2, unavailable } from './phase2.js';
import { UI_SNAPSHOT_MAX_BYTES, parseUiSnapshot } from './session-state.js';
import type { ChainAuthor } from './system/chain-author.js';
import { isRestrictable, refusalFor, refusalForStoppingTurn, stopsRunningTurn } from './system/restrictions.js';
import type { WindowManager } from './windows.js';

/** The memory service surface main needs (`engine.memories`, added by @rp/core). */
export interface MemoryServiceLike {
  list(characterRef: string): Promise<MemoryEntry[]>;
  add(characterRef: string, text: string, options?: { tags?: string[]; importance?: number; source?: 'user' | 'character' | 'consolidation'; sessionId?: string }): Promise<MemoryEntry>;
  update(entry: Pick<MemoryEntry, 'id'> & Partial<Pick<MemoryEntry, 'text' | 'tags' | 'importance'>>): Promise<MemoryEntry>;
  remove(id: string): Promise<unknown>;
  search(characterRef: string, query: string, limit?: number, options?: { touch?: boolean }): Promise<MemoryEntry[]>;
  consolidate(sessionId: string, options?: { auto?: boolean }): Promise<MemoryEntry[]>;
}

/** The embedding service surface main needs (`engine.embeddings`, added by @rp/core). */
export interface EmbeddingServiceLike {
  check(): Promise<EmbeddingStatus>;
}

export function embeddingsOf(engine: Engine): EmbeddingServiceLike {
  const service = (engine as unknown as { embeddings?: EmbeddingServiceLike }).embeddings;
  if (!service) throw new RpError('INTERNAL', 'The embedding service is not available in this build');
  return service;
}

/**
 * What semantic ranking is doing, from both halves: core knows whether it can embed at all, and
 * only main knows whether the on-device model is downloaded, downloading or missing.
 */
async function embeddingStatus(services: AppServices): Promise<EmbeddingStatus> {
  const status = await embeddingsOf(services.engine).check();
  return { ...status, install: await services.embedModel.currentStatus() };
}

export function memoriesOf(engine: Engine): MemoryServiceLike {
  const service = (engine as unknown as { memories?: MemoryServiceLike }).memories;
  if (!service) throw new RpError('INTERNAL', 'The memory service is not available in this build');
  return service;
}

type Handlers = { [NS in keyof IpcApi]: { [M in keyof IpcApi[NS]]?: IpcApi[NS][M] extends (...args: infer A) => infer R ? (event: IpcMainInvokeEvent, ...args: A) => R : never } };

export interface RegisterIpcOptions {
  services: AppServices;
  windows: WindowManager;
  logger: Logger;
  version: string;
  /** The UI reports which session's chat is on screen (null on any other view). */
  setVisibleSession?: (sessionId: string | null) => void;
  /** Where the main window's UI is, kept by index.ts for session-state.ts. */
  uiState?: { get(): UiSnapshot | null; set(snapshot: UiSnapshot): void };
  /** `rpchat --install-pack` notices held for the main window (install-pack-flag.ts `CliNoticeQueue.take`). */
  takeCliNotices?: () => CliInstallNotice[];
}

const COMMAND_NAMES: ReadonlySet<string> = new Set<keyof CommandTemplates>([
  'wallpaper', 'browser', 'activeWindow', 'nowPlaying', 'callState', 'mediaControl', 'screenshot', 'tts', 'stt', 'sttFile', 'launch', 'volumeSet', 'volumeGet', 'brightness', 'webcamImage', 'webcamVideo',
]);

function requireString(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty string`);
  return v;
}

export function registerIpc(opts: RegisterIpcOptions): () => void {
  const { services, windows, logger } = opts;
  const { engine } = services;

  const calendarOwner = (ref: string) => {
    const { packId, characterId } = parseCharacterRef(ref);
    let characterName = characterId;
    try {
      characterName = engine.packs.getCharacter(ref).character.definition.name;
    } catch {
      /* fallback */
    }
    return { packId, characterId, characterName };
  };

  const listCharacterCalendar = async (ref: string): Promise<CharacterCalendarEvent[]> => {
    const owner = calendarOwner(ref);
    const events = await services.ownCalendars.list(owner);
    return events
      .filter((e) => !e.hidden)
      .map((e) => ({
        id: e.id,
        title: e.title,
        start: e.start,
        ...(e.end ? { end: e.end } : {}),
        allDay: e.allDay,
        ...(e.description ? { description: e.description } : {}),
        ...(e.discreetTitle ? { discreetTitle: e.discreetTitle } : {}),
        ...(e.answers ? { answers: e.answers.map((a) => ({ ...a })) } : {}),
      }));
  };

  const handlers: Handlers = {
    server: {
      status: async () => ({ state: 'connected', paired: true, serverName: 'Local (smoke)', endpoints: [], isAdmin: true }),
      setClientAdmin: async () => false,
    },
    app: {
      version: async () => opts.version,
      windowKind: async (event) => windows.kindOf(event.sender) ?? 'main',
      openPath: async (_e, target) => {
        const error = await shell.openPath(requireString(target, 'path'));
        if (error) throw new RpError('CAPABILITY_FAILED', error);
      },
      setVisibleSession: async (_e, sessionId) => {
        opts.setVisibleSession?.(typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null);
      },
      // The app's idle timer, fed by the renderer: keys, clicks, wheel and focus in our own
      // windows. The machine-wide timer cannot stand in for it — reading the chat without touching
      // anything looks idle to the compositor, and typing in another app does not look idle at all.
      activity: async (_e, kind) => {
        services.senses.activity.mark(kind === 'focus' ? 'window focused' : 'input in the app');
      },
      uiState: async () => opts.uiState?.get() ?? null,
      saveUiState: async (event, snapshot) => {
        // Only the main window's UI has a place to remember; a prompt or media page has none.
        if (windows.kindOf(event.sender) !== 'main') return;
        const parsed = parseUiSnapshot(snapshot);
        if (!parsed) throw new RpError('INVALID_ARGUMENT', 'Not a UI snapshot');
        if (JSON.stringify(parsed).length > UI_SNAPSHOT_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `The UI snapshot is larger than ${UI_SNAPSHOT_MAX_BYTES} bytes`);
        opts.uiState?.set(parsed);
      },
      restrictions: async () => (await services.policy.current()).restrictions,
      readAsset: async (_e, url) => {
        let target: { file: string; relativePath: string } | undefined;
        try {
          target = resolveAssetUrl(requireString(url, 'url'), { packRootFor: services.packRootFor });
        } catch {
          // PATH_ESCAPE and friends: the same answer as a URL that names nothing.
          return null;
        }
        if (!target) return null;
        try {
          const data = await fs.promises.readFile(target.file);
          // `readFile` hands back a Buffer over a pooled ArrayBuffer: copy out just this file's bytes.
          return { mime: mimeFor(target.relativePath), data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer };
        } catch {
          return null;
        }
      },
    },
    packs: {
      list: () => engine.packs.list(),
      pickInstallSource: async (event, kind) => {
        const parent = windows.getMainWindow();
        const options: Electron.OpenDialogOptions =
          kind === 'directory'
            ? { title: 'Choose a pack directory', properties: ['openDirectory'] }
            : { title: 'Choose a pack file', properties: ['openFile'], filters: [{ name: 'rpchat packs', extensions: ['rppack', 'zip'] }] };
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        void event;
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      inspect: (_e, sourcePath) => {
        const inspect = phase2(engine).packs.inspect;
        if (!inspect) throw unavailable('engine.packs.inspect');
        return inspect.call(engine.packs, requireString(sourcePath, 'sourcePath'));
      },
      install: (_e, sourcePath) => engine.packs.install(requireString(sourcePath, 'sourcePath')),
      uninstall: (_e, packId) => engine.packs.uninstall(requireString(packId, 'packId')),
      exportPack: (_e, packId, destinationFile) => engine.packs.exportPack(requireString(packId, 'packId'), requireString(destinationFile, 'destinationFile')),
      // Only the main window shows these; any other page asking gets nothing and changes nothing.
      takeCliNotices: async (event) => (windows.kindOf(event.sender) === 'main' ? (opts.takeCliNotices?.() ?? []) : []),
    },
    capabilities: {
      list: async () => engine.capabilities.list(),
      typings: async () => engine.capabilities.typings(),
    },
    characters: {
      list: async () => engine.packs.characters(),
      status: async (_e, characterRef) => {
        const ref = requireString(characterRef, 'characterRef');
        const p = phase2(engine);
        if (!p.mood || !p.routine) throw unavailable('engine.mood / engine.routine');
        const [mood, routine, routineEntries] = await Promise.all([p.mood.get(ref), p.routine.status(ref), p.routine.entries(ref)]);
        return { mood, routine, routineEntries };
      },
      resetState: async (_e, characterRef) => {
        const ref = requireString(characterRef, 'characterRef');
        // The reset aborts a reply in flight, like the session-level ones; the generic check only
        // knows channels that take a session id, so this one asks about the character's sessions.
        const sessions = await engine.sessions.list();
        if (sessions.some((s) => s.characterRef === ref && engine.chat.isRunning(s.id))) {
          const state = await services.policy.current();
          const refusal = refusalForStoppingTurn(state.restrictions, state.managedBy);
          if (refusal) throw new RpError('PERMISSION_DENIED', refusal);
        }
        await services.toys.stopAll();
        await engine.resetCharacter(ref);
        // A reset starts the character over: the credentials it stored go with its state.
        await services.secrets.clearOwner(ref);
        await services.trayMenu.clearOwner(ref);
        await services.todo.clearOwner(ref).catch((err) => logger.warn('[todo] could not empty the to-do list on reset', err));
        const { packId, characterId } = parseCharacterRef(ref);
        await services.ownCalendars.clearOwner(packId, characterId).catch((err) => logger.warn('[calendar] could not empty the calendar on reset', err));
        await services.webCallbacks.clearOwner(ref);
      },
    },
    events: {
      list: async (_e, sessionId) => {
        const subs = phase2(engine).subscriptions;
        if (!subs) throw unavailable('engine.subscriptions');
        return subs.list(typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : undefined);
      },
      remove: async (_e, id) => {
        const subs = phase2(engine).subscriptions;
        if (!subs) throw unavailable('engine.subscriptions');
        await subs.remove(requireString(id, 'id'));
      },
    },
    senses: {
      snapshot: () => services.senses.provider.snapshot(),
      ownCalendars: async () =>
        (await services.ownCalendars.all()).map((f) => {
          const url = services.ownCalendarUrl(f.token);
          return { packId: f.packId, characterId: f.characterId, name: f.name, events: f.events.length, url, webcalUrl: webcalUrl(url), file: services.ownCalendars.icsPath(f.packId, f.characterId) };
        }),
    },
    todo: {
      list: async (_e, characterRef) => services.todo.list(requireString(characterRef, 'characterRef')),
      act: async (_e, characterRef, id, action) => {
        const ref = requireString(characterRef, 'characterRef');
        if (action !== 'done' && action !== 'snooze' && action !== 'decline' && action !== 'open') throw new RpError('INVALID_ARGUMENT', 'action must be done, snooze, decline or open');
        await services.todo.act(ref, requireString(id, 'id'), action, { by: 'desktop' });
        return services.todo.list(ref);
      },
      remove: async (_e, characterRef, id) => {
        const ref = requireString(characterRef, 'characterRef');
        await services.todo.userRemove(ref, requireString(id, 'id'));
        return services.todo.list(ref);
      },
    },
    calendar: {
      list: async (_e, characterRef) => listCharacterCalendar(requireString(characterRef, 'characterRef')),
      create: async (_e, characterRef, input) => {
        const ref = requireString(characterRef, 'characterRef');
        if (!input || typeof input !== 'object') throw new RpError('INVALID_ARGUMENT', 'input must be an object');
        const owner = calendarOwner(ref);
        const created = await services.ownCalendars.create(owner, input as unknown as Json);
        const change: Record<string, Json> = {
          title: input.title,
          from: input.start,
          ...(input.end ? { until: input.end } : {}),
          ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
          ...(input.description ? { description: input.description } : {}),
        };
        engine.hostEvents.emit({ name: 'calendar-edit', data: { characterRef: ref, kind: 'event', id: created.id, change, by: 'desktop' }, at: new Date().toISOString() });
        return listCharacterCalendar(ref);
      },
      update: async (_e, characterRef, id, patch) => {
        const ref = requireString(characterRef, 'characterRef');
        const eventId = requireString(id, 'id');
        if (!patch || typeof patch !== 'object') throw new RpError('INVALID_ARGUMENT', 'patch must be an object');
        const owner = calendarOwner(ref);
        await services.ownCalendars.update(owner, eventId, patch as unknown as Json);
        const change: Record<string, Json> = {
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.start !== undefined ? { from: patch.start } : {}),
          ...(patch.end ? { until: patch.end } : {}),
          ...(patch.allDay !== undefined ? { allDay: patch.allDay } : {}),
          ...(patch.description ? { description: patch.description } : {}),
        };
        engine.hostEvents.emit({ name: 'calendar-edit', data: { characterRef: ref, kind: 'event', id: eventId, change, by: 'desktop' }, at: new Date().toISOString() });
        return listCharacterCalendar(ref);
      },
      remove: async (_e, characterRef, id) => {
        const ref = requireString(characterRef, 'characterRef');
        const eventId = requireString(id, 'id');
        const owner = calendarOwner(ref);
        const removed = await services.ownCalendars.deleteByUser(owner, eventId);
        if (removed) {
          const at = new Date().toISOString();
          engine.hostEvents.emit({
            name: 'calendar-deleted',
            data: { characterRef: ref, eventId: removed.id, title: removed.title, by: 'desktop' },
            at,
          });
          engine.hostEvents.emit({
            name: 'calendar-edit',
            data: { characterRef: ref, kind: 'event', id: removed.id, change: { remove: true }, by: 'desktop' },
            at,
          });
        }
        return listCharacterCalendar(ref);
      },
      answer: async (_e, characterRef, eventId, answerId) => {
        const ref = requireString(characterRef, 'characterRef');
        const eId = requireString(eventId, 'eventId');
        const aId = requireString(answerId, 'answerId');
        const { packId, characterId } = parseCharacterRef(ref);
        const ev = await services.ownCalendars.event(packId, characterId, eId);
        const ans = ev && !ev.hidden ? ev.answers?.find((a) => a.id === aId) : undefined;
        if (!ev || !ans) throw new RpError('NOT_FOUND', 'That calendar event or answer is no longer there');
        engine.hostEvents.emit({ name: 'calendar-answer', data: { characterRef: ref, eventId: eId, id: aId, label: ans.label, title: ev.title, by: 'desktop' }, at: new Date().toISOString() });
      },
    },
    companion: {
      status: () => services.companion.status(),
      pair: () => services.companion.pair(),
      cancelPairing: async () => services.companion.cancelPairing(),
      revoke: async (_e, deviceId) => {
        const id = requireString(deviceId, 'deviceId');
        // Revoking a phone releases everything the policy holds on it, so it goes with unpairing.
        const { policy, managedBy } = await services.policy.current();
        if (policy?.companion?.allowUnpair === false) throw new RpError('PERMISSION_DENIED', `Revoking a phone is disabled by the system policy${managedBy ? ` (managed by ${managedBy})` : ''}`);
        services.companion.revoke(id);
        return services.companion.status();
      },
      setPush: (_e, input: CompanionPushInput) => {
        if (!input || typeof input !== 'object') throw new RpError('INVALID_ARGUMENT', 'push credentials must be an object');
        return services.companion.setPush(input);
      },
      // The token goes into the secret store and is never sent back: the status only says whether one is set.
      setCloudflareToken: async (_e, token) => {
        if (token !== null && typeof token !== 'string') throw new RpError('INVALID_ARGUMENT', 'token must be a string or null');
        await services.companionTunnel.setToken(token);
        return services.companion.status();
      },
      setupCloudflare: async (_e, domain) => {
        if (domain !== undefined && domain !== null && typeof domain !== 'string') throw new RpError('INVALID_ARGUMENT', 'domain must be a string');
        await services.companionTunnel.setup(domain || undefined);
        return services.companion.status();
      },
      newCloudflareAddress: async () => {
        await services.companionTunnel.newAddress();
        return services.companion.status();
      },
      installCloudflared: async () => {
        await services.companionTunnel.install();
        return services.companion.status();
      },
    },
    toys: {
      status: () => services.toys.status(),
      stopAll: () => services.toys.stopAll(),
    },
    sessions: {
      list: () => engine.sessions.list(),
      create: (_e, input: CreateSessionInput) => engine.sessions.create(input),
      get: (_e, sessionId) => engine.sessions.get(requireString(sessionId, 'sessionId')),
      update: (_e, session: Session) => engine.sessions.update(session),
      remove: async (_e, sessionId) => {
        const id = requireString(sessionId, 'sessionId');
        // `requireCharacterSession` keeps the app inside a conversation, so the last one may not go.
        const { restrictions, managedBy } = await services.policy.current();
        if (restrictions.requireCharacterSession) {
          const sessions = (await engine.sessions.list()).filter((x) => !x.parentId);
          if (sessions.length <= 1 && sessions.some((x) => x.id === id)) {
            throw new RpError('PERMISSION_DENIED', `The system policy${managedBy ? ` (managed by ${managedBy})` : ''} keeps a conversation open: the last session cannot be deleted`);
          }
        }
        return engine.sessions.remove(id);
      },
      messages: async (_e, sessionId) => {
        const id = requireString(sessionId, 'sessionId');
        const list = await engine.sessions.messages(id);
        let changed = false;
        const out = list.map((m) => {
          if (m.question?.status === 'pending' && !services.uiPrompts.has(m.question.promptId)) {
            changed = true;
            const dismissed = { ...m.question, status: 'dismissed' as const };
            return { ...m, content: formatQuestionContent(dismissed), question: dismissed };
          }
          return m;
        });
        if (changed) {
          for (let i = 0; i < out.length; i++) {
            if (out[i] !== list[i]) await engine.sessions.persistMessage(out[i]!);
          }
        }
        return out;
      },
      removeMessage: (_e, sessionId, messageId) => engine.chat.removeMessage(requireString(sessionId, 'sessionId'), requireString(messageId, 'messageId')),
      clearMessages: (_e, sessionId) => engine.chat.clearMessages(requireString(sessionId, 'sessionId')),
      resetState: async (_e, sessionId) => {
        await services.toys.stopAll();
        return engine.chat.resetState(requireString(sessionId, 'sessionId'));
      },
      setThreadMuted: (_e, sessionId, muted) => engine.threads.setMuted(requireString(sessionId, 'sessionId'), muted === true),
      closeThread: (_e, sessionId) => engine.threads.close(requireString(sessionId, 'sessionId')),
    },
    chat: {
      send: (_e, sessionId, text) => {
        services.senses.activity.mark('message sent');
        return engine.chat.send(requireString(sessionId, 'sessionId'), text);
      },
      retry: (_e, sessionId) => engine.chat.retry(requireString(sessionId, 'sessionId')),
      abort: (_e, sessionId) => engine.chat.abort(requireString(sessionId, 'sessionId')),
      queued: async (_e, sessionId) => engine.chat.queued(requireString(sessionId, 'sessionId')),
      unqueue: (_e, sessionId, messageId) => engine.chat.unqueue(requireString(sessionId, 'sessionId'), requireString(messageId, 'messageId')),
      tapButton: async (_e, sessionId, messageId, buttonId) => {
        const id = requireString(sessionId, 'sessionId');
        const session = await engine.sessions.require(id);
        const message = (await engine.sessions.messages(id)).find((m) => m.id === requireString(messageId, 'messageId'));
        const event = message ? chatButtonEvent(session, message, requireString(buttonId, 'buttonId'), { kind: 'chat', channel: 'app' }) : undefined;
        if (!event) throw new RpError('NOT_FOUND', 'That button is no longer there', { sessionId: id, messageId, buttonId });
        services.senses.activity.mark('button tapped');
        engine.hostEvents.emit(event);
      },
    },
    permissions: {
      respond: async (_e, requestId, decision: PermissionDecision) => {
        const valid: PermissionDecision[] = ['allow-once', 'allow-session', 'deny'];
        const answer = valid.includes(decision) ? decision : 'deny';
        // Answering a permission question happens in a window of its own, which the renderer's
        // activity ping does not cover — and it is unmistakably the user being here.
        services.senses.activity.mark('permission answered');
        if (!services.permissionPrompts.respond(requireString(requestId, 'requestId'), answer)) {
          logger.debug(`[ipc] permissions.respond for unknown request ${requestId}`);
        }
      },
    },
    settings: {
      get: () => engine.settings.get(),
      managed: async () => (await services.policy.current()).managed,
      update: async (_e, patch: Partial<AppSettings>) => {
        const next = await engine.settings.update(patch ?? {});
        if (patch && patch.displayBackend !== undefined) {
          await services.selectBackend(next.displayBackend).catch((err) => logger.warn('[display] backend switch failed', err));
        }
        if (patch && patch.senses !== undefined) await services.senses.refresh().catch((err) => logger.warn('[senses] refresh failed', err));
        if (patch && patch.updates !== undefined) services.updates.refreshSchedule();
        if (patch && patch.messaging !== undefined) await services.telegram.refresh().catch((err) => logger.warn('[telegram] refresh failed', err));
        return next;
      },
      testProvider: (_e, config: ProviderConfig) => engine.settings.testProvider(config),
      listModels: (_e, config: ProviderConfig) => engine.settings.listModels(config),
      testCommand: async (_e, name: keyof CommandTemplates, template: CommandTemplate) => {
        if (!COMMAND_NAMES.has(name)) throw new RpError('INVALID_ARGUMENT', `Unknown command template "${String(name)}"`);
        const tpl: CommandTemplate = template && typeof template === 'object' ? template : { command: '' };
        const effective = tpl.command && tpl.command.trim().length > 0 ? tpl : { ...services.commands.defaults()[name], ...(tpl.timeoutMs ? { timeoutMs: tpl.timeoutMs } : {}) };
        if (!effective.command || effective.command.trim().length === 0) {
          throw notConfigured(name);
        }
        const vars = {
          file: await services.sampleImage(),
          url: 'https://example.com',
          seconds: '3',
          durationMs: '3000',
          monitor: '',
          reason: 'test',
          devices: 'both',
          newWindow: '',
          text: 'Hello from rpchat',
          level: '50',
          on: '0',
          onWord: 'false',
          theme: 'dark',
          darkMode: 'true',
          app: 'true',
          args: '',
          combo: 'shift',
          x: '10',
          y: '10',
          button: 'left',
          buttonNum: '1',
          buttonHex: '0xC0',
          rate: '',
          voice: '',
        };
        // A browser (or an app) the test just opened keeps running: wait for it to start, not to
        // finish, or the test would hang until the user closes it — and then be SIGKILLed.
        if (LAUNCHING_TEMPLATES.has(name)) {
          const launched = await services.commands.launchTemplate(effective, vars, `test:${name}`);
          return { code: launched.code, stdout: launched.stdout, stderr: launched.stderr };
        }
        return services.commands.runTemplate(effective, vars, `test:${name}`);
      },
      defaultCommands: async () => services.commands.defaults(),
      telegramChats: (_e, token: string) => services.telegramChats(requireString(token, 'token')),
      webCallbacks: () => services.webCallbacks.status(),
      revokeWebCallback: async (_e, characterRef: string, id: string) => {
        await services.webCallbacks.revokeByUser(requireString(characterRef, 'characterRef'), requireString(id, 'id'));
        return services.webCallbacks.status();
      },
    },
    audit: {
      list: (_e, options) => engine.audit.list(options ?? {}),
    },
    sandbox: {
      run: (_e, request) => {
        if (!request || typeof request !== 'object') throw new RpError('INVALID_ARGUMENT', 'request must be an object');
        return engine.sandbox.run(request);
      },
      cancel: (_e, runId) => engine.sandbox.cancel(requireString(runId, 'runId')),
    },
    memories: {
      list: (_e, characterRef) => memoriesOf(engine).list(requireString(characterRef, 'characterRef')),
      add: (_e, characterRef, text, options) => {
        const o = options && typeof options === 'object' ? options : {};
        const addOptions: { tags?: string[]; importance?: MemoryImportance; source: 'user' } = { source: 'user' };
        if (Array.isArray(o.tags)) addOptions.tags = o.tags;
        if (typeof o.importance === 'number') addOptions.importance = o.importance;
        return memoriesOf(engine).add(requireString(characterRef, 'characterRef'), requireString(text, 'text'), addOptions);
      },
      update: (_e, entry: MemoryEntry) => {
        if (!entry || typeof entry !== 'object') throw new RpError('INVALID_ARGUMENT', 'entry must be an object');
        return memoriesOf(engine).update(entry);
      },
      remove: async (_e, id) => {
        await memoriesOf(engine).remove(requireString(id, 'id'));
      },
      search: (_e, characterRef, query, limit) =>
        memoriesOf(engine).search(requireString(characterRef, 'characterRef'), requireString(query, 'query'), typeof limit === 'number' ? limit : 10, {
          touch: false,
        }),
      consolidate: (_e, sessionId) => memoriesOf(engine).consolidate(requireString(sessionId, 'sessionId'), { auto: false }),
      embeddingStatus: () => embeddingStatus(services),
      embeddingInstall: async () => {
        services.embedModel.begin();
        void services.embedModel.ensure();
        return embeddingStatus(services);
      },
    },
    editor: {
      workspaceDir: async () => services.editor.workspaceDir,
      listProjects: () => services.editor.listProjects(),
      create: (_e, input) => services.editor.create(input),
      open: (_e, dir) => services.editor.open(typeof dir === 'string' ? dir : undefined),
      importInstalled: (_e, packId) => services.editor.importInstalled(requireString(packId, 'packId')),
      forget: (_e, key) => services.editor.forget(requireString(key, 'key')),
      read: (_e, key) => services.editor.read(requireString(key, 'key')),
      saveManifest: (_e, key, manifest) => services.editor.saveManifest(requireString(key, 'key'), manifest),
      saveCharacter: (_e, key, input) => services.editor.saveCharacter(requireString(key, 'key'), input),
      saveLibraryFile: (_e, key, input) => services.editor.saveLibraryFile(requireString(key, 'key'), input),
      removeLibraryFile: (_e, key, dir, libPath) => services.editor.removeLibraryFile(requireString(key, 'key'), requireString(dir, 'dir'), requireString(libPath, 'path')),
      libraryFileTemplate: async () => services.editor.libraryFileTemplate(),
      pickAvatar: (_e, key, dir) => services.editor.pickAvatar(requireString(key, 'key'), requireString(dir, 'dir')),
      pickExpression: (_e, key, dir, expression) => services.editor.pickExpression(requireString(key, 'key'), requireString(dir, 'dir'), expression),
      addMedia: (_e, key, options) => services.editor.addMedia(requireString(key, 'key'), options ?? {}),
      addMediaFiles: (_e, key, files, options) => services.editor.addMediaFiles(requireString(key, 'key'), files, options ?? {}),
      removeMedia: (_e, key, assetPath) => services.editor.removeMedia(requireString(key, 'key'), requireString(assetPath, 'assetPath')),
      saveMediaManifest: (_e, key, manifest) => services.editor.saveMediaManifest(requireString(key, 'key'), manifest),
      suggestMediaTags: (_e, key, paths, options) => services.editor.suggestMediaTags(requireString(key, 'key'), paths, options ?? {}),
      saveReadme: (_e, key, text) => services.editor.saveReadme(requireString(key, 'key'), text),
      validate: (_e, key) => services.editor.validate(requireString(key, 'key')),
      checkScript: (_e, source, kind) => services.editor.checkScript(requireString(source, 'source'), kind === 'module' ? 'module' : 'behaviour'),
      exportPack: (_e, key) => services.editor.exportPack(requireString(key, 'key')),
      installToApp: (_e, key) => services.editor.installToApp(requireString(key, 'key')),
      revealInFolder: (_e, key) => services.editor.revealInFolder(requireString(key, 'key')),
      behaviourTemplates: async () => services.editor.behaviourTemplates(),
      voiceStudio: () => services.editor.voiceStudio(),
      installVoiceModel: () => services.editor.installVoiceModel(),
      pickVoice: (_e, key, dir) => services.editor.pickVoice(requireString(key, 'key'), requireString(dir, 'dir')),
      previewVoice: (_e, key, dir, opts) => services.editor.previewVoice(requireString(key, 'key'), requireString(dir, 'dir'), opts ?? {}),
    },
    system: {
      status: () => services.system.status(),
      install: (_e, options) => services.system.install(options && typeof options === 'object' ? options : {}),
      setAutostart: (_e, enabled) => services.system.setAutostart(Boolean(enabled)),
      installerPath: () => services.system.installerPath(),
      createPolicy: (_e, text) => services.system.createPolicy(requireString(text, 'text')),
      sealPolicy: (_e, text) => services.system.sealPolicy(typeof text === 'string' ? text : undefined),
      setRemoteLink: (_e, blob, code) => services.system.setRemoteLink(requireString(blob, 'blob'), typeof code === 'string' ? code : undefined),
      replacePolicy: (_e, text, code) => services.system.replacePolicy(requireString(text, 'text'), requireString(code, 'code')),
      unsealPolicy: (_e, code, removePolicy) => services.system.unsealPolicy(requireString(code, 'code'), Boolean(removePolicy)),
      remoteRefresh: () => services.system.remoteRefresh(),
      authorStatus: () => services.system.author.status(),
      authorCreateKey: (_e, replace) => services.system.author.createKey(Boolean(replace)),
      authorImportKey: (_e, pem) => services.system.author.importKey(requireString(pem, 'pem')),
      authorExportKey: () => services.system.author.exportKey(),
      authorForget: () => services.system.author.forget(),
      authorConfigure: (_e, settings) => services.system.author.configure((settings ?? {}) as Parameters<ChainAuthor['configure']>[0]),
      authorRemoteLink: () => services.system.author.remoteLink(),
      authorAppendLink: (_e, input) => services.system.author.appendLink((input ?? {}) as Parameters<ChainAuthor['appendLink']>[0]),
      authorDropLastLink: () => services.system.author.dropLastLink(),
      authorChain: () => services.system.author.publishedChain(),
      authorSignPack: (_e, input) => services.system.author.signPack((input ?? {}) as Parameters<ChainAuthor['signPack']>[0]),
      policyTemplate: async () => services.system.policyTemplate(await engine.settings.get()),
      guardApply: () => services.system.guardApply(),
      guardAttempts: () => services.system.guardAttempts(),
    },
    crypto: {
      status: () => services.crypto.status(),
      rotateKey: () => services.crypto.rotateKey(),
    },
    browser: {
      status: () => services.browser.status(),
      setPort: async (_e, port) => {
        await services.setBridgePort(Number(port));
        return services.browser.status();
      },
      trust: async (_e, id) => {
        await services.browser.trust(requireString(id, 'id'));
        return services.browser.status();
      },
      updateExtension: () => services.browser.updateExtension(),
      untrust: async (_e, id) => {
        const wanted = requireString(id, 'id');
        if ((await services.policy.current()).managed.includes('browser.trustedExtensionIds')) throw new RpError('PERMISSION_DENIED', PINNED_MESSAGE);
        const current = (await engine.settings.get()).browser;
        await engine.settings.update({ browser: { ...current, trustedExtensionIds: current.trustedExtensionIds.filter((x) => x !== wanted) } });
        services.browser.untrust(wanted);
        return services.browser.status();
      },
      installPolicy: async () => {
        const [id, status, settings] = await Promise.all([services.extension.id(), services.browser.status(), engine.settings.get()]);
        return services.system.installBrowserPolicy({
          extensionId: id,
          updateUrl: status.updateUrl,
          port: status.requestedPort,
          extraPolicyDirs: settings.browser.extraPolicyDirs,
        });
      },
      removePolicy: async () => services.system.removeBrowserPolicy((await engine.settings.get()).browser.extraPolicyDirs),
      extensionDir: async () => services.extension.dir() ?? null,
      blocks: async () => (services.browser.connected ? ((await services.browser.request('rules.list')) as unknown as BrowserBlock[]) : []),
      clearBlocks: async () => (services.browser.connected ? ((await services.browser.request('rules.clear')) as unknown as { removed: number }) : { removed: 0 }),
    },
    updates: {
      status: () => services.updates.status(),
      check: () => services.updates.check(),
      download: () => services.updates.download(),
      install: () => services.updates.install(),
      serverStatus: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Server-managed updates require a connected rpchat server');
      },
      serverCheck: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Server-managed updates require a connected rpchat server');
      },
      serverApply: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Server-managed updates require a connected rpchat server');
      },
    },
    plugins: {
      pluginsDir: async () => services.plugins.pluginsDir,
      list: async () => services.plugins.list(),
      install: (_e, dir) => services.plugins.install(typeof dir === 'string' ? dir : undefined),
      remove: (_e, id) => services.plugins.remove(requireString(id, 'id')),
      setEnabled: (_e, id, enabled) => services.plugins.setEnabled(requireString(id, 'id'), Boolean(enabled)),
      reload: (_e, id) => services.plugins.reload(requireString(id, 'id')),
      openFolder: () => services.plugins.openFolder(),
    },
    prompts: {
      pending: async (event) => windows.promptPayloadFor(event.sender),
    },
    ui: {
      respondPrompt: async (_e, promptId, answer: UiPromptAnswer) => {
        const clean: UiPromptAnswer = typeof answer === 'boolean' || typeof answer === 'string' ? answer : null;
        services.senses.activity.mark('question answered');
        if (!services.uiPrompts.respond(requireString(promptId, 'promptId'), clean)) logger.debug(`[ipc] ui.respondPrompt for unknown prompt ${promptId}`);
      },
    },
    media: {
      report: async (event, report: MediaWindowEvent) => {
        if (!report || typeof report !== 'object' || typeof report.type !== 'string') return;
        if (!windows.dispatchReport(event.sender, report)) logger.debug(`[ipc] media.report from an unknown window: ${report.type}`);
      },
      closeAll: () => services.media.closeAll(),
    },
    display: {
      backend: async () => services.backend().info(),
      monitors: () => services.backend().monitors(),
    },
  };

  const channels: string[] = [];
  for (const [ns, methods] of Object.entries(handlers)) {
    for (const [method, fn] of Object.entries(methods as Record<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>)) {
      const channel = `${ns}:${method}`;
      // Resolved once per channel: an unguarded one never reads the policy at call time.
      const guarded = isRestrictable(channel);
      // Channels that cut a reply short on their way to what they do; checked only when one runs.
      const mayStopTurn = stopsRunningTurn(channel);
      ipcMain.handle(channel, async (event, ...args) => {
        if (!windows.isOurs(event.sender)) {
          logger.warn(`[ipc] rejected ${channel} from an unknown sender (webContents ${event.sender.id})`);
          throw new RpError('PERMISSION_DENIED', 'Unknown sender');
        }
        // The policy's `app` restrictions, re-read per call so a policy change takes effect at once.
        if (guarded) {
          const state = await services.policy.current();
          const refusal = refusalFor(channel, state.restrictions, state.managedBy);
          if (refusal) {
            logger.info(`[ipc] refused ${channel}: ${refusal}`);
            throw new RpError('PERMISSION_DENIED', refusal);
          }
        }
        // `allowStopGeneration` off: retrying, resetting or editing the history is refused while a
        // reply is in flight, since each of those aborts it first. Every such channel takes the
        // session id first, so the policy is only read when that session is actually running.
        if (mayStopTurn && typeof args[0] === 'string' && engine.chat.isRunning(args[0])) {
          const state = await services.policy.current();
          const refusal = refusalForStoppingTurn(state.restrictions, state.managedBy);
          if (refusal) {
            logger.info(`[ipc] refused ${channel}: ${refusal}`);
            throw new RpError('PERMISSION_DENIED', refusal);
          }
        }
        try {
          return await fn(event, ...args);
        } catch (err) {
          const rp = RpError.from(err);
          if (rp.code === 'INTERNAL' || rp.code === 'STORAGE') logger.error(`[ipc] ${channel} failed`, err);
          else logger.debug(`[ipc] ${channel} → ${rp.code}: ${rp.message}`);
          // Electron serialises thrown errors as `Error: <message>`; keep the code in the message for the UI.
          throw new Error(rp.message);
        }
      });
      channels.push(channel);
    }
  }

  const offChat = engine.events.on('chat', (event) => {
    if (!windows.sendToMain(IPC_EVENT_CHANNELS.chatEvent, event)) logger.debug(`[ipc] dropped chat event ${event.type} (no main window)`);
  });
  // A pack installed, updated or removed: the UI re-reads its lists, so a character the update
  // renamed or renewed is in the sidebar and in its open chat without a restart — and so a pack
  // the policy pulled in by itself shows up at all.
  const offPacks = engine.packs.onPacksChanged(async (packId) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.packsChanged, packId);
    // Uninstalled (not updated): its characters' secrets and OAuth tokens go too.
    if (!engine.packs.tryGetLoaded(packId)) {
      // Whatever it was playing on the user's toys stops with it.
      await services.toys.stopAll();
      const removed = await services.secrets.clearPack(packId).catch(() => 0);
      if (removed > 0) logger.info(`[secrets] removed ${removed} secret(s) of uninstalled pack ${packId}`);
      await services.trayMenu.clearPack(packId).catch(() => 0);
      await services.todo.clearPack(packId).catch(() => 0);
      await services.ownCalendars.clearPack(packId).catch(() => 0);
      const callbacks = await services.webCallbacks.clearPack(packId).catch(() => 0);
      if (callbacks > 0) logger.info(`[web-callbacks] revoked ${callbacks} callback URL(s) of uninstalled pack ${packId}`);
    }
  });
  const offUpdates = services.updates.subscribe((status) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.updateStatus, status);
  });
  const offBrowser = services.browser.onStatus((status) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.browserStatus, status);
  });
  // A policy that changed under a running app: the UI hides (or brings back) the controls it names
  // straight away, instead of showing a withdrawn pack editor until the next restart.
  const offPolicy = services.policy.onChange((state) => {
    const snapshot: PolicySnapshot = { restrictions: state.restrictions, managed: state.managed, ...(state.managedBy ? { managedBy: state.managedBy } : {}) };
    logger.info(`[policy] pushing the new policy to the UI: ${state.managed.length} managed setting(s)`);
    windows.sendToMain(IPC_EVENT_CHANNELS.policyChanged, snapshot);
  });

  logger.info(`[ipc] ${channels.length} channels registered (app ${opts.version})`);
  return () => {
    offChat();
    offPacks();
    offUpdates();
    offBrowser();
    offPolicy();
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}
