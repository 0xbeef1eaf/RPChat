/**
 * Server RPC router for connected desktop / web clients (`rpc.request` -> `rpc.response`).
 *
 * Enforces server policy centrally on every RPC method (`isRestrictable`, `stopsRunningTurn`,
 * `requireCharacterSession`, `allowUnpair`) before dispatching to `@rp/core` Engine and server
 * services.
 */
import * as fs from 'node:fs';
import type { Engine, Logger, OwnCalendarStore, TodoStore } from '@rp/core';
import { OWN_CALENDAR_ROUTE, chatButtonEvent, webcalUrl } from '@rp/core';
import type {
  AppSettings,
  CharacterCalendarEvent,
  ClientPackView,
  CompanionPairing,
  CreateSessionInput,
  Json,
  MemoryEntry,
  MemoryImportance,
  OwnCalendarInfo,
  PermissionDecision,
  ProviderConfig,
  SandboxRunRequest,
  Session,
  TodoUserAction,
  ToyCaps,
  ToyDeviceView,
  ToyPhoneStatus,
  ToysStatus,
} from '@rp/shared';
import {
  RpError,
  parseCharacterRef,
  globalToyCaps,
  isRestrictable,
  refusalFor,
  refusalForStoppingTurn,
  stopsRunningTurn,
  stricterToyCaps,
} from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import type { ServerPolicyService } from './policy.js';
import type { ServerFilesStore, ServerPresenceProvider } from './remote-handlers.js';
import type { ServerSecretStore } from './secrets.js';
import type { PairedClient } from './store.js';
import type { TailnetAdminClient } from './tailnet-api.js';
import type { ServerTrayMenus } from './tray-menus.js';
import type { ServerUpdateManager } from './updates.js';
import type { StashSourceManager } from './stash.js';
import { listChatMedia } from './chat-media.js';

export interface PendingPermissionStore {
  respond(requestId: string, decision: PermissionDecision): boolean;
}

export interface ServerRpcDeps {
  engine: Engine;
  policy: ServerPolicyService;
  gateway: () => ClientGateway;
  presence: ServerPresenceProvider;
  secrets: ServerSecretStore;
  files: ServerFilesStore;
  todo: TodoStore;
  /** The characters' own calendars (`sdk.calendar.create`). */
  calendars: OwnCalendarStore;
  /** The calendar owner a character ref names, with the character's display name. */
  calendarOwner(ref: string): { packId: string; characterId: string; characterName: string };
  permissionPrompts: PendingPermissionStore;
  logger: Logger;
  onSettingsChanged(): Promise<void>;
  /** Settings → Stash: the key (write-only) and the connection test. */
  stash?: StashSourceManager;
  /** A remote item's local file linked into a character's home (the desktop shows it from there). */
  remoteToHome?: (assetPath: string, characterRef: string) => Promise<string>;
  /** Create a pairing invite (embeds a pre-authorized single-use tailnet auth key when Tailnet Admin API is configured). */
  createPairingInvite?: () => Promise<CompanionPairing>;
  /** Revoke a client and optionally delete its tailnet node via the Tailnet Admin API. */
  revokeClient?: (deviceId: string) => Promise<boolean>;
  /** Optional Tailnet Admin API client for listing/approving/deleting tailnet nodes. */
  tailnetAdmin?: () => TailnetAdminClient;
  /** Server-managed update orchestrator. */
  updates?: ServerUpdateManager;
  /** Characters' tray menus, dropped with the character or its pack. */
  trayMenus?: ServerTrayMenus;
}

function requireString(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty string`);
  return v;
}

const TOYS_STATUS_TIMEOUT_MS = 4_000;

function parseToyCaps(raw: unknown): ToyCaps | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const strength = typeof r['maxStrength'] === 'number' && Number.isFinite(r['maxStrength']) ? r['maxStrength'] : undefined;
  const duration = typeof r['maxDurationMs'] === 'number' && Number.isFinite(r['maxDurationMs']) ? r['maxDurationMs'] : undefined;
  if (strength === undefined || duration === undefined) return undefined;
  return { maxStrength: Math.max(0, Math.min(1, strength)), maxDurationMs: Math.max(0, Math.round(duration)) };
}

function parsePhoneToyView(raw: unknown, device: string, caps: ToyCaps): ToyDeviceView | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const t = raw as Record<string, unknown>;
  const id = typeof t['id'] === 'string' && t['id'].length > 0 ? t['id'].slice(0, 32) : undefined;
  const name = typeof t['name'] === 'string' && t['name'].length > 0 ? t['name'].slice(0, 64) : undefined;
  if (!id || !/^[a-z0-9-]+$/.test(id) || !name) return undefined;
  const features = Array.isArray(t['features']) ? t['features'].filter((f): f is string => typeof f === 'string').slice(0, 6) : [];
  const battery = typeof t['battery'] === 'number' && Number.isFinite(t['battery']) ? Math.max(0, Math.min(100, Math.round(t['battery']))) : undefined;
  const phoneCaps = parseToyCaps(t['caps']);
  const effectiveCaps = phoneCaps ? stricterToyCaps(caps, phoneCaps) : undefined;
  return {
    id: `phone:${id}`,
    name,
    features,
    transport: 'phone',
    device,
    ...(battery !== undefined ? { battery } : {}),
    ...(effectiveCaps ? { caps: effectiveCaps } : {}),
  };
}

/**
 * RPC methods that require explicit server administrator permission (`client.isAdmin === true`).
 * Covers mutations to packs, server settings, character/session state, memories, policy,
 * paired client administration, tailnet admin, and server-managed updates.
 */
export const ADMIN_ONLY_RPC_METHODS: ReadonlySet<string> = new Set([
  // Packs
  'packs:install',
  'packs:installUpload',
  'packs:uninstall',
  'packs:setEnabled',
  'packs:exportPack',
  // Settings
  'settings:update',
  'settings:testProvider',
  'settings:listModels',
  'settings:revokeWebCallback',
  // Character & session state mutations
  'characters:resetState',
  'sessions:remove',
  'sessions:removeMessage',
  'sessions:editMessage',
  'sessions:clearMessages',
  'sessions:resetState',
  'sandbox:run',
  'sandbox:cancel',
  // Memories
  'memories:add',
  'memories:update',
  'memories:remove',
  'memories:consolidate',
  'memories:embeddingInstall',
  // Server policy, client administration & tailnet
  'server:pair',
  'server:cancelPairing',
  'server:revoke',
  'server:setClientAdmin',
  'server:setPolicy',
  'server:clearPolicy',
  'server:openPackInstall',
  'stash:setApiKey',
  'server:closePackInstall',
  'server:tailnetDevices',
  'server:tailnetApprove',
  'server:tailnetDelete',
  'companion:pair',
  'companion:cancelPairing',
  'companion:revoke',
  // Server-managed updates
  'updates:serverCheck',
  'updates:serverApply',
]);

export function createServerRpcRouter(deps: ServerRpcDeps): (method: string, args: unknown[], client: PairedClient) => Promise<unknown> {
  const { engine, policy, presence, secrets, files, todo, calendars, calendarOwner, permissionPrompts, logger } = deps;

  /** A character's calendar as the clients show it: never its hidden events. */
  const listCharacterCalendar = async (ref: string): Promise<CharacterCalendarEvent[]> =>
    (await calendars.list(calendarOwner(ref)))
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
  const by = (client: PairedClient): 'phone' | 'desktop' => (client.clientKind === 'phone' ? 'phone' : 'desktop');

  const routes: Record<string, (args: unknown[], client: PairedClient) => Promise<unknown>> = {
    // ---- packs -------------------------------------------------------------
    'packs:list': async () => engine.packs.list(),
    // What a thin desktop needs to run its local capability handlers against a server pack.
    'packs:clientView': async (args): Promise<ClientPackView> => {
      const packId = requireString(args[0], 'packId');
      const pack = engine.packs.tryGetLoaded(packId);
      if (!pack) throw new RpError('NOT_FOUND', `Pack "${packId}" is not installed on the server`);
      return {
        packId,
        manifest: pack.manifest,
        characters: pack.characters.map((c) => ({ dir: c.dir, definition: c.definition, ...(c.avatarPath ? { avatarPath: c.avatarPath } : {}) })),
        assets: pack.assets,
        ...(pack.tagDescriptions ? { tagDescriptions: pack.tagDescriptions } : {}),
      };
    },
    'packs:inspect': async (args) => engine.packs.inspect(requireString(args[0], 'sourcePath')),
    'packs:install': async (args) => engine.packs.install(requireString(args[0], 'sourcePath')),
    'packs:installUpload': async (args, client) => {
      const uploadId = requireString(args[0], 'uploadId');
      const upload = deps.gateway().uploads.take(uploadId, client.id);
      if (!upload) throw new RpError('NOT_FOUND', `Upload "${uploadId}" not found or already consumed`);
      try {
        return await engine.packs.install(upload.filePath);
      } finally {
        try {
          fs.rmSync(upload.filePath, { force: true });
        } catch {
          /* ignore */
        }
      }
    },
    'packs:uninstall': async (args) => {
      const packId = requireString(args[0], 'packId');
      await engine.packs.uninstall(packId);
      await secrets.clearPack(packId);
      await files.clearPack(packId);
      await todo.clearPack(packId);
      await calendars.clearPack(packId);
      deps.trayMenus?.clearPack(packId);
    },
    'packs:setEnabled': async (args) => {
      const packId = requireString(args[0], 'packId');
      if (typeof args[1] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'enabled must be a boolean');
      return engine.packs.setEnabled(packId, args[1]);
    },
    'packs:exportPack': async (args) => engine.packs.exportPack(requireString(args[0], 'packId'), requireString(args[1], 'destinationFile')),

    // ---- capabilities ------------------------------------------------------
    'capabilities:list': async () => engine.capabilities.list(),
    'capabilities:typings': async () => engine.capabilities.typings(),

    // ---- characters --------------------------------------------------------
    'characters:list': async () => engine.packs.characters(),
    'characters:status': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      const [mood, routine, routineEntries] = await Promise.all([
        engine.mood.get(ref),
        engine.routine.status(ref),
        engine.routine.entries(ref),
      ]);
      return { mood, routine, routineEntries };
    },
    'characters:resetState': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      const sessions = await engine.sessions.list();
      if (sessions.some((s) => s.characterRef === ref && engine.chat.isRunning(s.id))) {
        const state = policy.current();
        const refusal = refusalForStoppingTurn(state.restrictions, state.managedBy);
        if (refusal) throw new RpError('PERMISSION_DENIED', refusal);
      }
      await engine.resetCharacter(ref);
      await secrets.clearOwner(ref);
      await files.clearOwner(ref);
      await todo.clearOwner(ref);
      const { packId, characterId } = parseCharacterRef(ref);
      await calendars.clearOwner(packId, characterId);
      deps.trayMenus?.clearOwner(ref);
    },

    // ---- character home files (server-owned) -------------------------------
    'files:saveHome': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      const relPath = requireString(args[1], 'path');
      const base64 = requireString(args[2], 'base64');
      const data = new Uint8Array(Buffer.from(base64, 'base64'));
      return files.writeBinary(ref, relPath, data);
    },

    // ---- server-managed updates --------------------------------------------
    'updates:serverStatus': async () => {
      if (!deps.updates) throw new RpError('CAPABILITY_FAILED', 'Server update manager is not initialized');
      return deps.updates.status();
    },
    'updates:serverCheck': async () => {
      if (!deps.updates) throw new RpError('CAPABILITY_FAILED', 'Server update manager is not initialized');
      return deps.updates.check({ autoTrigger: false });
    },
    'updates:serverApply': async (args) => {
      if (!deps.updates) throw new RpError('CAPABILITY_FAILED', 'Server update manager is not initialized');
      const opts = args[0] && typeof args[0] === 'object' ? (args[0] as { server?: boolean; clients?: boolean }) : {};
      return deps.updates.apply(opts);
    },

    // ---- events ------------------------------------------------------------
    'events:list': async (args) => {
      const sessionId = typeof args[0] === 'string' && args[0].length > 0 ? args[0] : undefined;
      return engine.subscriptions.list(sessionId);
    },
    'events:remove': async (args) => {
      await engine.subscriptions.remove(requireString(args[0], 'id'));
    },

    // ---- senses ------------------------------------------------------------
    'senses:snapshot': async () => presence.snapshot(),
    'senses:ownCalendars': async (): Promise<OwnCalendarInfo[]> =>
      (await calendars.all()).map((f) => {
        const url = deps.gateway().httpUrl(`${OWN_CALENDAR_ROUTE}${f.token}.ics`);
        return { packId: f.packId, characterId: f.characterId, name: f.name, events: f.events.filter((e) => !e.hidden).length, url, webcalUrl: webcalUrl(url), file: calendars.icsPath(f.packId, f.characterId) };
      }),

    // ---- todo --------------------------------------------------------------
    'todo:list': async (args) => todo.list(requireString(args[0], 'characterRef')),
    'todo:act': async (args, client) => {
      const ref = requireString(args[0], 'characterRef');
      const id = requireString(args[1], 'id');
      const action = args[2] as TodoUserAction;
      if (action !== 'done' && action !== 'snooze' && action !== 'decline' && action !== 'open') {
        throw new RpError('INVALID_ARGUMENT', 'action must be done, snooze, decline or open');
      }
      if (action === 'decline') policy.requireUserMay('removeTodo');
      await todo.act(ref, id, action, { by: by(client), device: client.name, deviceId: client.id });
      return todo.list(ref);
    },
    'todo:remove': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      await todo.userRemove(ref, requireString(args[1], 'id'));
      return todo.list(ref);
    },

    // ---- calendar ----------------------------------------------------------
    'calendar:list': async (args) => listCharacterCalendar(requireString(args[0], 'characterRef')),
    // The character's regular week (`sdk.calendar.setWeek`), or null before it set one.
    'calendar:week': async (args) => calendars.week(parseCharacterRef(requireString(args[0], 'characterRef'))),
    'calendar:create': async (args, client) => {
      const ref = requireString(args[0], 'characterRef');
      const input = args[1] as Partial<CharacterCalendarEvent> | undefined;
      if (!input || typeof input !== 'object') throw new RpError('INVALID_ARGUMENT', 'input must be an object');
      const created = await calendars.create(calendarOwner(ref), input as unknown as Json);
      const change: Record<string, Json> = {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.start !== undefined ? { from: input.start } : {}),
        ...(input.end ? { until: input.end } : {}),
        ...(input.allDay !== undefined ? { allDay: input.allDay } : {}),
        ...(input.description ? { description: input.description } : {}),
      };
      engine.hostEvents.emit({ name: 'calendar-edit', data: { characterRef: ref, kind: 'event', id: created.id, change, by: by(client), device: client.name }, at: new Date().toISOString() });
      return listCharacterCalendar(ref);
    },
    'calendar:update': async (args, client) => {
      const ref = requireString(args[0], 'characterRef');
      const id = requireString(args[1], 'id');
      const patch = args[2] as Partial<CharacterCalendarEvent> | undefined;
      if (!patch || typeof patch !== 'object') throw new RpError('INVALID_ARGUMENT', 'patch must be an object');
      // Hidden events are the character's alone: a client cannot see them, so it cannot edit them.
      const { packId, characterId } = parseCharacterRef(ref);
      const current = await calendars.event(packId, characterId, id);
      if (!current || current.hidden) throw new RpError('NOT_FOUND', `No event ${id} in this calendar`);
      await calendars.update(calendarOwner(ref), id, patch as unknown as Json);
      const change: Record<string, Json> = {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.start !== undefined ? { from: patch.start } : {}),
        ...(patch.end ? { until: patch.end } : {}),
        ...(patch.allDay !== undefined ? { allDay: patch.allDay } : {}),
        ...(patch.description ? { description: patch.description } : {}),
      };
      engine.hostEvents.emit({ name: 'calendar-edit', data: { characterRef: ref, kind: 'event', id, change, by: by(client), device: client.name }, at: new Date().toISOString() });
      return listCharacterCalendar(ref);
    },
    'calendar:remove': async (args, client) => {
      const ref = requireString(args[0], 'characterRef');
      const id = requireString(args[1], 'id');
      const removed = await calendars.deleteByUser(calendarOwner(ref), id);
      if (removed) {
        const at = new Date().toISOString();
        engine.hostEvents.emit({ name: 'calendar-deleted', data: { characterRef: ref, eventId: removed.id, title: removed.title, by: by(client), device: client.name }, at });
        engine.hostEvents.emit({ name: 'calendar-edit', data: { characterRef: ref, kind: 'event', id: removed.id, change: { remove: true }, by: by(client), device: client.name }, at });
      }
      return listCharacterCalendar(ref);
    },
    'calendar:answer': async (args, client) => {
      const ref = requireString(args[0], 'characterRef');
      const eventId = requireString(args[1], 'eventId');
      const answerId = requireString(args[2], 'answerId');
      const { packId, characterId } = parseCharacterRef(ref);
      const ev = await calendars.event(packId, characterId, eventId);
      const ans = ev && !ev.hidden ? ev.answers?.find((a) => a.id === answerId) : undefined;
      if (!ev || !ans) throw new RpError('NOT_FOUND', 'That calendar event or answer is no longer there');
      engine.hostEvents.emit({
        name: 'calendar-answer',
        data: { characterRef: ref, eventId, id: answerId, label: ans.label, title: ev.title, by: by(client), device: client.name },
        at: new Date().toISOString(),
      });
    },

    // ---- companion / clients -----------------------------------------------
    'companion:status': async () => deps.gateway().companionStatus(),
    'companion:pair': async () => (deps.createPairingInvite ? deps.createPairingInvite() : deps.gateway().pair()),
    'companion:cancelPairing': async () => deps.gateway().cancelPairing(),
    'companion:revoke': async (args) => {
      const id = requireString(args[0], 'deviceId');
      const state = policy.current();
      if (state.policy?.companion?.allowUnpair === false) {
        throw new RpError(
          'PERMISSION_DENIED',
          `Revoking a client is disabled by the server policy${state.managedBy ? ` (managed by ${state.managedBy})` : ''}`,
        );
      }
      if (deps.revokeClient) await deps.revokeClient(id);
      else deps.gateway().revoke(id);
      return deps.gateway().companionStatus();
    },

    // ---- toys --------------------------------------------------------------
    'toys:status': async (): Promise<ToysStatus> => {
      const settings = await engine.settings.get();
      const caps = globalToyCaps(settings.toys);
      const gw = deps.gateway();
      const toyPhones = gw.clients().filter((c) => c.clientKind === 'phone' && c.online && c.abilities.includes('toys'));
      const phones: ToyPhoneStatus[] = await Promise.all(
        toyPhones.map(async (p): Promise<ToyPhoneStatus> => {
          const base: ToyPhoneStatus = {
            device: p.name,
            enabled: true,
            connected: false,
            devices: [],
            playing: 0,
            maxStrength: caps.maxStrength,
            maxDurationMs: caps.maxDurationMs,
          };
          try {
            const raw = await gw.call(p.deviceId, 'toys', 'status', {}, TOYS_STATUS_TIMEOUT_MS);
            const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
            const devices = (Array.isArray(r['toys']) ? r['toys'] : [])
              .map((t) => parsePhoneToyView(t, p.name, caps))
              .filter((t): t is ToyDeviceView => t !== undefined);
            const playing = typeof r['playing'] === 'number' && Number.isFinite(r['playing']) ? r['playing'] : 0;
            const phoneMaxStrength = typeof r['maxStrength'] === 'number' && Number.isFinite(r['maxStrength']) ? r['maxStrength'] : 1;
            const phoneMaxDuration = typeof r['maxDurationMs'] === 'number' && Number.isFinite(r['maxDurationMs']) ? r['maxDurationMs'] : Infinity;
            return {
              ...base,
              connected: true,
              devices,
              playing,
              maxStrength: Math.min(caps.maxStrength, phoneMaxStrength),
              maxDurationMs: Math.min(caps.maxDurationMs, phoneMaxDuration),
            };
          } catch (err) {
            const reason =
              err instanceof RpError && err.details && typeof err.details === 'object' && typeof (err.details as Record<string, unknown>)['reason'] === 'string'
                ? String((err.details as Record<string, unknown>)['reason'])
                : undefined;
            return {
              ...base,
              lastError: err instanceof Error ? err.message : String(err),
              ...(reason ? { reason } : {}),
            };
          }
        }),
      );
      return {
        enabled: phones.some((p) => p.enabled),
        connected: phones.some((p) => p.connected),
        maxStrength: caps.maxStrength,
        maxDurationMs: caps.maxDurationMs,
        devices: phones.flatMap((p) => p.devices),
        playing: phones.reduce((n, p) => n + p.playing, 0),
        phones,
      };
    },
    'toys:stopAll': async (): Promise<{ stopped: number; phones: number }> => {
      const gw = deps.gateway();
      const toyPhones = gw.clients().filter((c) => c.clientKind === 'phone' && c.online && c.abilities.includes('toys'));
      const results = await Promise.allSettled(toyPhones.map((p) => gw.call(p.deviceId, 'toys', 'stop', {}, TOYS_STATUS_TIMEOUT_MS)));
      let stopped = 0;
      let phones = 0;
      for (const res of results) {
        if (res.status !== 'fulfilled') continue;
        phones++;
        const raw = res.value;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const list = (raw as Record<string, unknown>)['stopped'];
          if (Array.isArray(list)) stopped += list.length;
        }
      }
      return { stopped, phones };
    },

    // ---- sessions ----------------------------------------------------------
    'sessions:list': async () => engine.sessions.list(),
    'sessions:create': async (args) => engine.sessions.create(args[0] as CreateSessionInput),
    'sessions:get': async (args) => engine.sessions.get(requireString(args[0], 'sessionId')),
    'sessions:update': async (args) => engine.sessions.update(args[0] as Session),
    'sessions:remove': async (args) => {
      const id = requireString(args[0], 'sessionId');
      const state = policy.current();
      if (state.restrictions.requireCharacterSession) {
        const roots = (await engine.sessions.list()).filter((s) => !s.parentId);
        if (roots.length <= 1 && roots.some((s) => s.id === id)) {
          throw new RpError(
            'PERMISSION_DENIED',
            `The server policy${state.managedBy ? ` (managed by ${state.managedBy})` : ''} keeps a conversation open: the last session cannot be deleted`,
          );
        }
      }
      return engine.sessions.remove(id);
    },
    'sessions:messages': async (args) => engine.sessions.messages(requireString(args[0], 'sessionId')),
    'sessions:removeMessage': async (args) => engine.chat.removeMessage(requireString(args[0], 'sessionId'), requireString(args[1], 'messageId')),
    'sessions:editMessage': async (args) =>
      engine.sessions.editMessage(requireString(args[0], 'sessionId'), requireString(args[1], 'messageId'), requireString(args[2], 'text')),
    'sessions:clearMessages': async (args) => engine.chat.clearMessages(requireString(args[0], 'sessionId')),
    'sessions:resetState': async (args) => engine.chat.resetState(requireString(args[0], 'sessionId')),
    'sessions:setThreadMuted': async (args) => engine.threads.setMuted(requireString(args[0], 'sessionId'), args[1] === true),
    'sessions:closeThread': async (args) => engine.threads.close(requireString(args[0], 'sessionId')),

    // ---- chat --------------------------------------------------------------
    'chat:send': async (args) => engine.chat.send(requireString(args[0], 'sessionId'), String(args[1] ?? '')),
    'chat:retry': async (args) => engine.chat.retry(requireString(args[0], 'sessionId')),
    'chat:abort': async (args) => engine.chat.abort(requireString(args[0], 'sessionId')),
    'chat:queued': async (args) => engine.chat.queued(requireString(args[0], 'sessionId')),
    // The Media tab: everything shared between the user and this character (chat-media.ts).
    'chat:media': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      parseCharacterRef(ref);
      return listChatMedia({ sessions: engine.sessions, homeDir: (r) => files.homeDir(r) }, ref);
    },
    'chat:unqueue': async (args) => engine.chat.unqueue(requireString(args[0], 'sessionId'), requireString(args[1], 'messageId')),
    'chat:tapButton': async (args, client) => {
      const sessionId = requireString(args[0], 'sessionId');
      const messageId = requireString(args[1], 'messageId');
      const buttonId = requireString(args[2], 'buttonId');
      const session = await engine.sessions.require(sessionId);
      const message = (await engine.sessions.messages(sessionId)).find((m) => m.id === messageId);
      // A plain button raises `message-button`; a notification card's raises its `notify-action`
      // (first answer only), which marks the card answered.
      const event = message ? chatButtonEvent(session, message, buttonId, { kind: 'chat', channel: 'app', by: by(client), device: client.name }) : undefined;
      if (!event) throw new RpError('NOT_FOUND', 'That button is no longer there', { sessionId, messageId, buttonId });
      engine.hostEvents.emit(event);
    },

    // ---- permissions -------------------------------------------------------
    'permissions:respond': async (args) => {
      const requestId = requireString(args[0], 'requestId');
      const raw = args[1] as PermissionDecision;
      const valid: PermissionDecision[] = ['allow-once', 'allow-session', 'deny'];
      const decision: PermissionDecision = valid.includes(raw) ? raw : 'deny';
      if (!permissionPrompts.respond(requestId, decision)) {
        logger.debug(`[rpc] permissions:respond for unknown request ${requestId}`);
      }
    },

    // ---- settings ----------------------------------------------------------
    'settings:get': async () => engine.settings.get(),
    'settings:managed': async () => policy.current().managed,
    'settings:update': async (args) => {
      const patch = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Partial<AppSettings>;
      const next = await engine.settings.update(patch);
      await deps.onSettingsChanged();
      return next;
    },
    'settings:testProvider': async (args) => engine.settings.testProvider(args[0] as ProviderConfig),
    'settings:listModels': async (args) => engine.settings.listModels(args[0] as ProviderConfig),
    'settings:webCallbacks': async () => ({ callbacks: [], running: false, url: null }),
    'settings:revokeWebCallback': async () => ({ callbacks: [], running: false, url: null }),

    // ---- audit -------------------------------------------------------------
    'audit:list': async (args) => engine.audit.list((args[0] ?? {}) as { sessionId?: string; limit?: number }),

    // ---- sandbox -----------------------------------------------------------
    'sandbox:run': async (args) => {
      const req = args[0] as SandboxRunRequest;
      if (!req || typeof req !== 'object') throw new RpError('INVALID_ARGUMENT', 'request must be an object');
      return engine.sandbox.run(req);
    },
    'sandbox:cancel': async (args) => engine.sandbox.cancel(requireString(args[0], 'runId')),

    // ---- memories ----------------------------------------------------------
    'memories:list': async (args) => engine.memories.list(requireString(args[0], 'characterRef')),
    'memories:add': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      const text = requireString(args[1], 'text');
      const o = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as { tags?: string[]; importance?: MemoryImportance };
      return engine.memories.add(ref, text, {
        source: 'user',
        ...(Array.isArray(o.tags) ? { tags: o.tags } : {}),
        ...(typeof o.importance === 'number' ? { importance: o.importance } : {}),
      });
    },
    'memories:update': async (args) => {
      const entry = args[0] as MemoryEntry;
      if (!entry || typeof entry !== 'object') throw new RpError('INVALID_ARGUMENT', 'entry must be an object');
      return engine.memories.update(entry);
    },
    'memories:remove': async (args) => {
      await engine.memories.remove(requireString(args[0], 'id'));
    },
    'memories:search': async (args) => {
      const ref = requireString(args[0], 'characterRef');
      const query = requireString(args[1], 'query');
      const limit = typeof args[2] === 'number' ? args[2] : 10;
      return engine.memories.search(ref, query, limit, { touch: false });
    },
    'memories:consolidate': async (args) => engine.memories.consolidate(requireString(args[0], 'sessionId'), { auto: false }),
    'memories:embeddingStatus': async () => engine.embeddings.check(),
    'memories:embeddingInstall': async () => engine.embeddings.check(),

    // ---- server management & policy ----------------------------------------
    'server:clients': async () => deps.gateway().clients(),
    'server:pair': async () => (deps.createPairingInvite ? deps.createPairingInvite() : deps.gateway().pair()),
    'server:cancelPairing': async () => deps.gateway().cancelPairing(),
    'server:revoke': async (args) => {
      const id = requireString(args[0], 'deviceId');
      const state = policy.current();
      if (state.policy?.companion?.allowUnpair === false) {
        throw new RpError(
          'PERMISSION_DENIED',
          `Revoking a client is disabled by the server policy${state.managedBy ? ` (managed by ${state.managedBy})` : ''}`,
        );
      }
      if (deps.revokeClient) return deps.revokeClient(id);
      return deps.gateway().revoke(id);
    },
    'server:setClientAdmin': async (args) => {
      const id = requireString(args[0], 'deviceId');
      const isAdmin = args[1] === true;
      return deps.gateway().setClientAdmin(id, isAdmin);
    },
    'server:getPolicy': async () => policy.status(),
    'stash:status': async () => {
      if (!deps.stash) throw new RpError('CAPABILITY_FAILED', 'This server has no Stash source');
      return deps.stash.status();
    },
    'stash:setApiKey': async (args) => {
      if (!deps.stash) throw new RpError('CAPABILITY_FAILED', 'This server has no Stash source');
      if (args[0] !== null && typeof args[0] !== 'string') throw new RpError('INVALID_ARGUMENT', 'the key must be a string, or null to remove it');
      await deps.stash.setApiKey(args[0] as string | null);
      return deps.stash.status();
    },
    'mediaSources:toHome': async (args) => {
      if (!deps.remoteToHome) throw new RpError('CAPABILITY_FAILED', 'This server cannot serve remote media items');
      const assetPath = requireString(args[0], 'assetPath');
      const ref = requireString(args[1], 'characterRef');
      parseCharacterRef(ref);
      return { path: await deps.remoteToHome(assetPath, ref) };
    },
    'server:setPolicy': async (args) => {
      policy.setPolicy(requireString(args[0], 'text'));
      return policy.status();
    },
    // A frozen pack store opened for one install, in memory only: closed by closePackInstall, when
    // forMs runs out, or by any restart, and the server does not self-update while it is open.
    'server:openPackInstall': async (args, client) => {
      const o = args[0] && typeof args[0] === 'object' ? (args[0] as { forMs?: unknown }) : {};
      const opening = policy.openPackInstall(`${client.name} (${client.id})`, o.forMs === undefined ? undefined : (o.forMs as number));
      if (opening) logger.info(`[policy] pack store opened for an install by ${opening.by} until ${opening.until}`);
      return { open: opening !== null, alreadyAllowed: opening === null, ...(opening ? { until: opening.until } : {}) };
    },
    'server:closePackInstall': async (_args, client) => {
      const closed = policy.closePackInstall();
      if (closed) logger.info(`[policy] pack store closed again by ${client.name} (${client.id})`);
      return { closed };
    },
    'server:clearPolicy': async () => {
      policy.clearPolicy();
      return policy.status();
    },
    'server:tailnetAdminStatus': async () =>
      deps.tailnetAdmin
        ? deps.tailnetAdmin().status()
        : { configured: false, provider: 'none', clientTags: [], serverTags: [] },
    'server:tailnetDevices': async () => {
      const admin = deps.tailnetAdmin?.();
      if (!admin || !admin.configured) {
        throw new RpError('CAPABILITY_FAILED', 'Tailnet Admin API is not configured on the server');
      }
      return admin.listDevices();
    },
    'server:tailnetApprove': async (args) => {
      const admin = deps.tailnetAdmin?.();
      if (!admin || !admin.configured) {
        throw new RpError('CAPABILITY_FAILED', 'Tailnet Admin API is not configured on the server');
      }
      return admin.approveDevice(requireString(args[0], 'idOrName'));
    },
    'server:tailnetDelete': async (args) => {
      const admin = deps.tailnetAdmin?.();
      if (!admin || !admin.configured) {
        throw new RpError('CAPABILITY_FAILED', 'Tailnet Admin API is not configured on the server');
      }
      return admin.deleteDevice(requireString(args[0], 'idOrName'));
    },
  };

  return async (method: string, args: unknown[], client: PairedClient): Promise<unknown> => {
    const handler = routes[method];
    if (!handler) {
      throw new RpError('NOT_FOUND', `Unknown server RPC method "${method}"`);
    }

    // 0. Server administrator authorization check
    if (ADMIN_ONLY_RPC_METHODS.has(method) && client.isAdmin !== true) {
      const msg = `Server admin permission is required for "${method}". Grant it on the server with: rpchat-server admin grant ${client.id}`;
      logger.info(`[rpc] refused ${method} from non-admin client "${client.name}" (${client.id})`);
      throw new RpError('PERMISSION_DENIED', msg);
    }

    // 1. Server-enforced policy restrictions
    if (isRestrictable(method)) {
      const state = policy.current();
      const refusal = refusalFor(method, state.restrictions, state.managedBy);
      if (refusal) {
        logger.info(`[rpc] refused ${method} from ${client.id}: ${refusal}`);
        throw new RpError('PERMISSION_DENIED', refusal);
      }
    }

    // 2. `allowStopGeneration` off: refuse session-stopping calls while a turn is running
    if (stopsRunningTurn(method) && typeof args[0] === 'string' && engine.chat.isRunning(args[0])) {
      const state = policy.current();
      const refusal = refusalForStoppingTurn(state.restrictions, state.managedBy);
      if (refusal) {
        logger.info(`[rpc] refused ${method} from ${client.id}: ${refusal}`);
        throw new RpError('PERMISSION_DENIED', refusal);
      }
    }

    return handler(args, client);
  };
}
