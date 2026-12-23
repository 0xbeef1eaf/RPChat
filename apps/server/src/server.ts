/**
 * Main `@rp/server` composition root.
 *
 * Owns the headless `@rp/core` Engine (characters, packs, sessions, threads, state, memories,
 * embeddings, timers, behaviours, sandbox, LLM), canonical `settings.json`, server `policy.json`,
 * encrypted secrets, to-do lists, calendars, and the unified Noise IK `ClientGateway`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Character } from '@rp/companion-protocol';
import { CALENDAR_ABILITY, CalendarSync, chatAttachment, resolveAttachments, resolvePackAsset, Engine, FileStorage, INSTALL_SESSION_PREFIX, NotificationCards, OWN_CALENDAR_ROUTE, OwnCalendarStore, TODO_ABILITY, TodoPhoneSync, TodoStore } from '@rp/core';
import type { Logger, ProviderFactory } from '@rp/core';
import { createProvider } from '@rp/llm';
import { mimeFor, resolveAssetPath } from '@rp/pack';
import { QuickJsRunner } from '@rp/sandbox';
import { createStandardRegistry } from '@rp/sdk';
import type {
  AppSettings,
  CharacterVoice,
  CompanionPairing,
  Json,
  PermissionDecision,
  PermissionRequest,
  PolicySnapshot,
  Storage,
  TailnetAdminStatus,
} from '@rp/shared';
import { HOME_ASSET_PREFIX, IPC_EVENT_CHANNELS, RpError, parseCharacterRef, serializeError } from '@rp/shared';
import { controlSandboxRun } from './sandbox-command.js';
import { ControlServer, controlSocketPath } from './control.js';
import { ClientGateway, DEFAULT_SERVER_PORT } from './gateway.js';
import { migrateLegacyHostData } from './host-data.js';
import type { GatewayTiming } from './gateway.js';
import { ServerPolicyService } from './policy.js';
import { renderTerminalQr } from './qr.js';
import { CameraService } from './camera.js';
import { VoiceAskService } from './voice-ask.js';
import { VoiceCallService } from './voice-call.js';
import { callHostDeps } from './voice-call-host.js';
import { GpuQueue } from './comfy.js';
import { ImageGenService } from './images.js';
import { VideoJoinService } from './video-join.js';
import { ffmpegDownscaler } from './vision-image.js';
import { VideoGenService } from './videos.js';
import { assetFile, setRemoteFileResolver } from './routing.js';
import { StashSourceManager, stashPathMap } from './stash.js';
import { remoteFileToHome } from './media-home.js';
import { handleSendMedia } from './phone-media.js';
import { SpeechService, type SpeechServiceOptions } from './speech.js';
import { ServerFilesStore, ServerPresenceProvider, buildServerHostHandlers, serverCalendarHandler } from './remote-handlers.js';
import { createServerRpcRouter } from './rpc.js';
import { ServerSecretStore } from './secrets.js';
import { ServerTailnet, formatTailscaleSetupGuide, type TailnetStatus } from './tailnet.js';
import { TailnetAdminClient, tailnetAdminConfigFromEnv, type TailnetAdminConfig } from './tailnet-api.js';
import { loadOrCreateTls, type TlsMaterial } from './tls.js';
import { ServerTrayMenus } from './tray-menus.js';
import { PHONE_WIDGET_ABILITY, PhoneWidgets } from './phone-widgets.js';
import {
  readServerPackageVersion,
  ServerUpdateManager,
  type ServerUpdateManagerOptions,
} from './updates.js';

export interface CreateServerOptions {
  /** Directory for server data (`data/`, `packs/`, `gateway/`, `policy.json`, `secrets.json`, ...). */
  dataDir: string;
  /** Bind host (default `127.0.0.1`). */
  host?: string;
  /** Bind port (default `47841`, `0` for an ephemeral port). */
  port?: number;
  /**
   * TLS configuration. By default (`true`), the server automatically loads or generates a
   * persistent self-signed ECDSA P-256 X.509 certificate under `<dataDir>/tls/` so all streaming
   * uses `wss://`. Pass `{ certFile, keyFile }` for your own cert, or `false` ONLY when a reverse
   * proxy (Caddy/Nginx/Cloudflare Tunnel) terminates TLS in front of localhost.
   */
  tls?: boolean | { certFile: string; keyFile: string };
  /** Optional external URLs to include in pairing payloads. */
  advertiseUrls?: string[];
  /**
   * Optional app-local userspace Tailnet (`tsnet`) listener via `rp-tsnet`.
   * Allows peer-to-peer LAN connections and Tailscale/Headscale-coordinated remote connections
   * without touching host `tailscaled`.
   */
  tailnet?:
    | boolean
    | {
        hostname?: string;
        port?: number;
        controlUrl?: string;
        authKey?: string;
        binaryPath?: string;
      };
  /**
   * Optional Tailnet Admin API configuration (Tailscale OAuth / API token or Headscale API).
   * When configured (or auto-detected from `TS_OAUTH_CLIENT_ID`+`TS_OAUTH_CLIENT_SECRET`,
   * `TS_API_KEY`, or `HEADSCALE_API_KEY`+`TS_CONTROL_URL`), the server auto-enrolls itself,
   * mints short-lived single-use pre-authorized auth keys inside pairing QR codes, and exposes
   * device listing / approval / removal via CLI & RPC. Pass `false` to disable env auto-detection.
   */
  tailnetAdmin?: TailnetAdminConfig | TailnetAdminClient | false;
  /** Enable local Unix control socket (`<dataDir>/control.sock`) for `rpchat-server pair/status`. Default `true`. */
  controlSocket?: boolean;
  /** Human-readable server name shown to paired clients. */
  serverName?: string;
  appVersion?: string;
  logger?: Logger;
  providerFactory?: ProviderFactory;
  /** Optional pairing confirmation callback. When omitted, valid one-time pairing codes auto-approve. */
  confirmPairing?: (client: { name: string; platform: string; clientKind: 'phone' | 'desktop' | 'web'; abilities: string[] }) => Promise<boolean>;
  /** Optional policy text to seed if no `policy.json` exists yet. */
  initialPolicyText?: string;
  /** Permission prompt timeout in ms (default 60s). */
  permissionTimeoutMs?: number;
  timing?: Partial<GatewayTiming>;
  /** Server-managed update orchestrator options; pass `false` to disable background polling (e.g. in tests). */
  updates?: false | Partial<Pick<ServerUpdateManagerOptions, 'installDir' | 'initialDelayMs' | 'fetchImpl' | 'canSelfUpdate' | 'onRestart'>>;
  /**
   * The server's own speech (`native/speech`, `rp-speech`): voice messages from the phone are
   * transcribed and `sdk.voice.speak` is made here. Models go in `<dataDir>/speech/models`, fetched on
   * first use. On when the binary is found (`RP_SPEECH_BIN`, `apps/server/bin`, PATH); `false` turns it off.
   */
  speech?: false | Partial<Pick<SpeechServiceOptions, 'binary' | 'threads' | 'env' | 'idleMs'>>;
}

export interface RpServer {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly wsUrl: string;
  readonly tlsFingerprint: string | undefined;
  readonly engine: Engine;
  readonly policy: ServerPolicyService;
  readonly gateway: ClientGateway;
  readonly secrets: ServerSecretStore;
  readonly todo: TodoStore;
  readonly calendars: OwnCalendarStore;
  readonly tailnetAdmin: TailnetAdminClient;
  readonly updates: ServerUpdateManager;
  tailnetStatus(): TailnetStatus;
  tailnetAdminStatus(): TailnetAdminStatus;
  pair(opts?: { grantAdmin?: boolean }): CompanionPairing;
  /** Create a pairing invite, embedding a single-use pre-authorized tailnet key when Tailnet Admin API is configured. */
  createPairingInvite(opts?: { grantAdmin?: boolean }): Promise<CompanionPairing>;
  /** Grant or revoke server administrator permissions for a paired client (takes effect immediately). */
  setClientAdmin(deviceId: string, isAdmin: boolean): Promise<boolean>;
  stop(): Promise<void>;
}

class PendingPermissions {
  private readonly pending = new Map<string, { resolve: (d: PermissionDecision) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly timeoutMs: number) {}

  ask(requestId: string, deliver: () => boolean): Promise<PermissionDecision> {
    if (!deliver()) return Promise.resolve('deny');
    return new Promise<PermissionDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve('deny');
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, timer });
    });
  }

  respond(requestId: string, decision: PermissionDecision): boolean {
    const item = this.pending.get(requestId);
    if (!item) return false;
    this.pending.delete(requestId);
    clearTimeout(item.timer);
    item.resolve(decision);
    return true;
  }

  dispose(): void {
    for (const [id, item] of this.pending) {
      clearTimeout(item.timer);
      item.resolve('deny');
      this.pending.delete(id);
    }
  }
}

export async function createServer(opts: CreateServerOptions): Promise<RpServer> {
  const logger: Logger = opts.logger ?? console;
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? DEFAULT_SERVER_PORT;
  const serverName = opts.serverName ?? os.hostname() ?? 'rpchat-server';
  const appVersion = opts.appVersion ?? readServerPackageVersion(typeof opts.updates === 'object' ? opts.updates.installDir : undefined);

  const coreDataDir = path.join(opts.dataDir, 'data');
  const packsDir = path.join(opts.dataDir, 'packs');
  const charactersDir = path.join(opts.dataDir, 'characters');
  const gatewayDir = path.join(opts.dataDir, 'gateway');
  const todoDir = path.join(opts.dataDir, 'todo');
  const calendarsDir = path.join(opts.dataDir, 'calendars');
  const policyFile = path.join(opts.dataDir, 'policy.json');
  const secretsFile = path.join(opts.dataDir, 'secrets.json');

  fs.mkdirSync(coreDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(packsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(gatewayDir, { recursive: true, mode: 0o700 });

  if (opts.initialPolicyText && !fs.existsSync(policyFile)) {
    fs.writeFileSync(policyFile, opts.initialPolicyText, { mode: 0o600, encoding: 'utf8' });
  }

  const storage = new FileStorage(coreDataDir) as unknown as Storage;
  const policy = new ServerPolicyService(policyFile);
  const secrets = new ServerSecretStore(secretsFile);
  const permissionPrompts = new PendingPermissions(opts.permissionTimeoutMs ?? 60_000);
  const tailnetAdmin =
    opts.tailnetAdmin instanceof TailnetAdminClient
      ? opts.tailnetAdmin
      : opts.tailnetAdmin === false
        ? new TailnetAdminClient()
        : new TailnetAdminClient({
            ...(opts.tailnetAdmin ?? (opts.tailnet ? tailnetAdminConfigFromEnv() : undefined) ?? {}),
            logger,
          });

  let gateway: ClientGateway | undefined;
  let engine: Engine;

  const presence = new ServerPresenceProvider(() => gateway);

  const files = new ServerFilesStore(charactersDir);
  const trayMenus = new ServerTrayMenus(path.join(opts.dataDir, 'data'));

  const characterName = (ref: string): string => {
    try {
      return engine.packs.getCharacter(ref).character.definition.name;
    } catch {
      return ref;
    }
  };

  // `sdk.todo` and the characters' own calendars (`sdk.calendar`), shared with the old desktop host
  // through @rp/core. Files an older server wrote move to the stores' layout first.
  migrateLegacyHostData({ todo: todoDir, calendars: calendarsDir }, logger);
  // `sdk.camera` asks, and the phone path of `sdk.phone.capture`.
  const camera = new CameraService({
    dir: path.join(opts.dataDir, 'data'),
    gateway: () => gateway,
    presence,
    homeDir: (ref) => files.homeDir(ref),
    emit: (event) => engine.hostEvents.emit(event),
    logger,
  });
  const todo = new TodoStore({
    dir: todoDir,
    emit: (event) => engine.hostEvents.emit(event),
    // A disabled pack's lists wait: off the deadline clock and the phones until it is enabled again.
    active: (ref) => engine.packs.tryGetLoaded(parseCharacterRef(ref).packId) !== undefined,
    // An item's hook (`on`) or its proof's `verify`: its code as the character, no model turn, in
    // the character's main conversation (or sessionless before there is one, like an install
    // timer). Audited. The trigger names the device the user acted on: a verify's camera, recorder
    // or Health Connect calls go there by default.
    runHook: async (ref, code, input, info) => {
      const { packId, characterId } = parseCharacterRef(ref);
      if (!engine.packs.tryGetLoaded(packId)) return { ok: false, error: `pack ${packId} is not installed` };
      const sessionId = (await engine.sessions.forCharacter(ref))?.id ?? `${INSTALL_SESSION_PREFIX}${packId}`;
      const started = Date.now();
      let error: ReturnType<typeof serializeError> | undefined;
      let value: Json | undefined;
      try {
        const result = await engine.behaviours.runScript(packId, characterId, sessionId, code, input, { kind: 'event', subscriptionId: `todo:${info.itemId}:${info.hook}`, event: `todo-${info.hook}`, ...(info.deviceId ? { device: info.deviceId } : {}) });
        if (!result.ok) error = result.error;
        else value = result.returnValue;
      } catch (err) {
        error = serializeError(err);
      }
      await engine.audit
        .record({ sessionId, characterRef: ref, module: 'todo', method: 'hook', args: [info.itemId, info.hook], outcome: error ? 'failed' : 'allowed', durationMs: Date.now() - started, ...(error ? { error } : {}) })
        .catch(() => undefined);
      return error ? { ok: false, error: error.message } : { ok: true, ...(value !== undefined ? { value } : {}) };
    },
    logger,
  });
  // Every change goes to the clients (`calendar:changed`) and to the phones' Calendar screen.
  let calendarSync: CalendarSync | undefined;
  const calendars = new OwnCalendarStore({
    dir: calendarsDir,
    onChange: (owner, change) => {
      void calendarSync?.onChange(owner, change);
      gateway?.broadcastEvent(IPC_EVENT_CHANNELS.calendarChanged, `${owner.packId}/${owner.characterId}`);
    },
  });
  const calendar = serverCalendarHandler({
    gateway: () => gateway,
    settings: () => engine.settings.get(),
    ownCalendars: calendars,
    characterName,
    // Served by the gateway itself (`GET /calendar/<token>.ics`), on its advertised address.
    feedUrl: (token) => {
      if (!gateway) throw new RpError('CAPABILITY_FAILED', 'Server gateway is not ready');
      return gateway.httpUrl(`${OWN_CALENDAR_ROUTE}${token}.ics`);
    },
    logger,
  });
  const calendarOwner = (ref: string): { packId: string; characterId: string; characterName: string } => ({ ...parseCharacterRef(ref), characterName: characterName(ref) });

  const packRoot = (packId: string): string | undefined => engine.packs.tryGetLoaded(packId)?.root;
  const speech =
    opts.speech === false ? undefined : new SpeechService({ modelsDir: path.join(opts.dataDir, 'speech', 'models'), logger, ...(opts.speech ?? {}) });
  if (speech && !speech.available) logger.info('[speech] rp-speech not found: voice messages stay untranscribed and sdk.voice.speak fails (pnpm build:speech)');
  // `sdk.voice.ask`: recordings asked of the user on a phone or desktop, transcribed here.
  const voiceAsk = new VoiceAskService({
    dir: path.join(opts.dataDir, 'data'),
    gateway: () => gateway,
    presence,
    homeDir: (ref) => files.homeDir(ref),
    emit: (event) => engine.hostEvents.emit(event),
    ...(speech ? { speech } : {}),
    characterName,
    logger,
  });
  // `sdk.images` and `sdk.videos`: pictures and clips made by the ComfyUI in Settings → Images, saved
  // in the character home. One queue for both: the GPU runs one job of ours at a time.
  const gpu = new GpuQueue();
  const images = new ImageGenService({
    queue: gpu,
    settings: async () => (await engine.settings.get()).images,
    character: (ref) => {
      try {
        const { pack, character } = engine.packs.getCharacter(ref);
        return { ...(character.definition.images ? { images: character.definition.images } : {}), dir: path.join(pack.root, character.dir) };
      } catch {
        return undefined;
      }
    },
    homeDir: (ref) => files.homeDir(ref),
    emit: (event) => engine.hostEvents.emit(event),
    logger,
  });
  const videos = new VideoGenService({
    queue: gpu,
    settings: async () => (await engine.settings.get()).images,
    character: (ref) => {
      try {
        const { pack, character } = engine.packs.getCharacter(ref);
        return { ...(character.definition.videos ? { videos: character.definition.videos } : {}), dir: path.join(pack.root, character.dir) };
      } catch {
        return undefined;
      }
    },
    homeDir: (ref) => files.homeDir(ref),
    emit: (event) => engine.hostEvents.emit(event),
    stateFile: path.join(opts.dataDir, 'data', 'videos-today.json'),
    limits: async () => (await engine.settings.get()).videos,
    logger,
  });
  const videoJoin = new VideoJoinService({ homeDir: (ref) => files.homeDir(ref), logger });
  const characterVoice = (ref: string): { voice?: CharacterVoice; dir: string } | undefined => {
    try {
      const { pack, character } = engine.packs.getCharacter(ref);
      return { ...(character.definition.voice ? { voice: character.definition.voice } : {}), dir: path.join(pack.root, character.dir) };
    } catch {
      return undefined;
    }
  };

  // `sdk.voice.call`: a live call the user answers on a desktop or phone; heard and spoken here.
  const voiceCall = new VoiceCallService({
    gateway: () => gateway,
    presence,
    ...(speech ? { speech } : {}),
    ...callHostDeps({
      ...(speech ? { speech } : {}),
      character: characterVoice,
      characterName,
      avatarFile: (ref) => {
        try {
          const { pack, character } = engine.packs.getCharacter(ref);
          return character.avatarPath ? resolveAssetPath(pack.root, character.avatarPath) : undefined;
        } catch {
          return undefined;
        }
      },
      files: { packRoot, homeDir: (ref) => files.homeDir(ref) },
      complete: (sessionId, request) => engine.llm.complete(sessionId, request),
      logger,
      chat: { callTurn: (sessionId, text, o) => engine.chat.callTurn(sessionId, text, o), callLine: (sessionId, text) => engine.chat.callLine(sessionId, text) },
    }),
    tmpDir: path.join(opts.dataDir, 'tmp', 'call'),
    emit: (event) => engine.hostEvents.emit(event),
    logger,
  });
  // Notifications with buttons are kept in the conversation as cards, so every client's chat shows
  // the question and its answer (the notification itself is gone in seconds).
  const notificationCards = new NotificationCards({
    sessions: {
      get: (id) => engine.sessions.get(id),
      list: () => engine.sessions.list(),
      messages: (id) => engine.sessions.messages(id),
      addMessage: (m) => engine.sessions.addMessage(m),
      persistMessage: (m) => engine.sessions.persistMessage(m),
    },
    resolveThread: (sessionId, threadId) => engine.threads.resolve(sessionId, threadId),
    updated: (message) => engine.events.emit('chat', { type: 'message-updated', sessionId: message.sessionId, message }),
    logger,
  });

  // Pack widgets on the phone's home screen (`sdk.widgets.show({ phone })`): kept here, pushed to the phones.
  const phoneWidgets = new PhoneWidgets({
    file: path.join(opts.dataDir, 'data', 'phone-widgets.json'),
    gateway: () => gateway,
    known: (ref) => engine.packs.characters().some((c) => c.ref === ref),
    characterName,
    logger,
  });

  /** A remote item's local file (a Stash scene) linked into the character's home: its home path. */
  const remoteToHome = async (assetPath: string, ref: string): Promise<string> => {
    const file = engine.mediaSources.localFile(assetPath);
    if (!file) throw new RpError('NOT_FOUND', `"${assetPath}" is not a local media item of a recent search; search its source again`, { path: assetPath, source: 'remote' });
    return remoteFileToHome(assetPath, file, files.homeDir(ref));
  };

  const hostHandlers = buildServerHostHandlers({
    phoneWidgets,
    remoteToHome: (assetPath, context) => remoteToHome(assetPath, `${context.packId}/${context.characterId}`),
    packAssetPath: (packId, asset) => {
      const pack = engine.packs.tryGetLoaded(packId);
      if (!pack) return undefined;
      try {
        return resolvePackAsset(pack, asset).path;
      } catch {
        return undefined;
      }
    },
    cards: notificationCards,
    threadOf: async (sessionId, threadId) => {
      const thread = (await engine.threads.resolve(sessionId, threadId)).thread;
      return thread ? { id: thread.id, title: thread.title, ...(thread.muted ? { muted: true } : {}) } : null;
    },
    gateway: () => gateway,
    presence,
    secrets,
    files,
    todo,
    calendar,
    settings: () => engine.settings.get(),
    packRoot,
    characterName,
    trayMenus,
    allowNotify: (ref) => engine.hush.allowNotify(ref),
    describeImage: (sessionId, pngBase64, question) => engine.llm.describeImage(sessionId, pngBase64, question),
    camera,
    voiceAsk,
    voiceCall,
    images,
    videos,
    videoJoin,
    // sdk.messaging attach on the phone: the message and its files are kept in the chat the phone syncs.
    recordMessage: async (sessionId, threadId, m) => {
      const target = await engine.threads.resolve(sessionId, threadId);
      const { turnId, ...rest } = m;
      const message = await engine.sessions.addMessage({ sessionId: target.id, role: 'assistant', ...rest, ...(turnId !== undefined && target.id === sessionId ? { turnId } : {}) });
      return message.id;
    },
    // The voice director marks a line up for the speech engine with the session's own model.
    ...(speech ? { speech: { service: speech, character: characterVoice, complete: (sessionId, request) => engine.llm.complete(sessionId, request), logger } } : {}),
    downscale: ffmpegDownscaler(logger),
    look: (sessionId, images, request, subject) =>
      engine.llm.look(
        sessionId,
        images.map((img) => ({
          ...img,
          mime: (img.mime === 'image/png' || img.mime === 'image/jpeg' || img.mime === 'image/webp' || img.mime === 'image/gif' ? img.mime : 'image/png') as
            | 'image/png'
            | 'image/jpeg'
            | 'image/webp'
            | 'image/gif',
        })),
        request,
        { kind: 'image', frames: images.length },
      ),
  });

  const permissionPrompter = (request: PermissionRequest): Promise<PermissionDecision> =>
    permissionPrompts.ask(request.requestId, () => {
      const gw = gateway;
      if (!gw) return false;
      return gw.broadcastEvent(IPC_EVENT_CHANNELS.permissionRequest, request) > 0;
    });

  engine = new Engine({
    storage,
    registry: createStandardRegistry(),
    runner: new QuickJsRunner(),
    packsDir,
    providerFactory: opts.providerFactory ?? createProvider,
    hostHandlers,
    permissionPrompter,
    appVersion,
    logger,
    senses: presence,
    // sdk.chat.say attach: files from the pack or the character's home, kept with the message.
    chatAttachments: async (attach, context) => {
      const ref = `${context.packId}/${context.characterId}`;
      const found = await resolveAttachments(attach, (asset) => {
        const home = asset.startsWith(HOME_ASSET_PREFIX);
        return assetFile(home ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : asset, context, { packRoot, homeDir: (r) => files.homeDir(r) }).file;
      });
      return found.map((a) => chatAttachment(a, context.packId, ref));
    },
  });

  // sdk.mediaSources: lookup reads pack and home files; phones and widget pages get local remote items.
  engine.mediaSources.setAssetFileResolver((asset, context) => {
    if (typeof asset !== 'string') return undefined;
    const home = asset.startsWith(HOME_ASSET_PREFIX);
    return assetFile(home ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : asset, context, { packRoot, homeDir: (r) => files.homeDir(r) }).file;
  });
  setRemoteFileResolver((assetPath) => engine.mediaSources.localFile(assetPath));
  const stash = new StashSourceManager({ sources: engine.mediaSources, settings: () => engine.settings.get(), secrets, logger, pathMap: stashPathMap(process.env.RP_STASH_PACKS_DIR, packsDir) });
  void stash.refresh();

  // Which character a phone's chat on screen belongs to (presence chatOpen): sessions are cached and
  // refreshed on a miss, at most every 10 s.
  const sessionCharacters = new Map<string, string>();
  let sessionsRefreshedAt = 0;
  const refreshSessionCharacters = () => {
    if (Date.now() - sessionsRefreshedAt < 10_000) return;
    sessionsRefreshedAt = Date.now();
    void engine.sessions
      .list()
      .then((all) => {
        for (const s of all) sessionCharacters.set(s.id, s.characterRef);
      })
      .catch(() => undefined);
  };
  presence.setSessionResolver((sessionId) => {
    const ref = sessionCharacters.get(sessionId);
    if (ref === undefined) refreshSessionCharacters();
    return ref;
  });

  // Every `notify-action` (a click on the desktop notification, a tap on the phone's, a tap on its
  // card in any chat) also answers the notification's card in the conversation.
  const rawEmitHostEvent = engine.hostEvents.emit.bind(engine.hostEvents);
  engine.hostEvents.emit = (event) => {
    if (event.name === 'message-button') {
      // The tap goes into the chat first ("✓ label"), so the character's answer comes after it.
      void notificationCards
        .buttonTapped(event)
        .catch((err: unknown) => logger.warn('[chat] could not mark a button tap', err))
        .finally(() => rawEmitHostEvent(event));
      return;
    }
    rawEmitHostEvent(event);
    if (event.name === 'notify-action') {
      void notificationCards.answered(event).catch((err: unknown) => logger.warn('[ui] could not mark a notification answered', err));
      const actionId = (event.data as { id?: unknown } | null)?.id;
      if (typeof actionId === 'string') {
        void camera.onNotifyAction(actionId).catch((err: unknown) => logger.warn('[camera] a notification answer failed', err));
        void voiceAsk.onNotifyAction(actionId).catch((err: unknown) => logger.warn('[voice] a notification answer failed', err));
      }
    }
  };

  // Authoritative policy-enforced settings wrapper
  const rawGet = engine.settings.get.bind(engine.settings);
  const rawUpdate = engine.settings.update.bind(engine.settings);
  engine.settings.get = async (): Promise<AppSettings> => policy.applyToSettings(await rawGet()).settings;
  engine.settings.update = async (patch: Partial<AppSettings>): Promise<AppSettings> => {
    const cleaned = policy.stripPatch(patch ?? {});
    await rawUpdate(cleaned);
    policy.bumpRevision();
    return engine.settings.get();
  };

  const updates = new ServerUpdateManager({
    dataDir: opts.dataDir,
    currentVersion: appVersion,
    settings: () => engine.settings.get(),
    policy: () => policy.current().policy,
    clients: () =>
      (gateway?.clients() ?? []).map((c) => ({
        deviceId: c.deviceId,
        name: c.name,
        clientKind: c.clientKind,
        platform: c.platform,
        ...(c.appVersion ? { appVersion: c.appVersion } : {}),
        online: c.online,
      })),
    broadcastEvent: (event, data) => {
      gateway?.broadcastEvent(event, data, () => true);
    },
    sendEventToClient: (clientId, event, data) => {
      gateway?.sendEventToClient(clientId, event, data);
    },
    logger,
    holdRestart: () => {
      const open = policy.packInstallOpening();
      return open ? `a pack install is open (by ${open.by}, until ${open.until})` : undefined;
    },
    ...(typeof opts.updates === 'object' ? opts.updates : {}),
  });

  const pushConfigToClients = async (): Promise<void> => {
    if (!gateway) return;
    const raw = await rawGet();
    const push = policy.configPush(raw);
    await gateway.broadcastConfigSync(push);
    gateway.broadcastEvent(IPC_EVENT_CHANNELS.settingsChanged, push.settings);
    updates.refreshSchedule();
  };

  const createPairingInvite = async (pairOpts: { grantAdmin?: boolean } = {}): Promise<CompanionPairing> => {
    let tailnetAuthKey: string | undefined;
    let tailnetControlUrl: string | undefined;
    const tnCfg = typeof opts.tailnet === 'object' ? opts.tailnet : undefined;
    if (tnCfg?.controlUrl) {
      tailnetControlUrl = tnCfg.controlUrl;
    } else if (tailnetAdmin.controlUrl) {
      tailnetControlUrl = tailnetAdmin.controlUrl;
    }
    if (tailnetAdmin.configured) {
      try {
        const minted = await tailnetAdmin.createAuthKey({
          role: 'client',
          expirySeconds: 600,
          reusable: false,
          preauthorized: true,
          description: `rpchat client pairing (${serverName})`,
        });
        tailnetAuthKey = minted.key;
      } catch (err) {
        logger.warn(`[tailnet-api] could not mint pre-authorized client key (falling back to interactive Tailscale login): ${(err as Error).message}`);
      }
    }
    return gateway!.pair({
      ...(tailnetAuthKey ? { tailnetAuthKey } : {}),
      ...(tailnetControlUrl ? { tailnetControlUrl } : {}),
      ...(pairOpts.grantAdmin ? { grantAdmin: true } : {}),
    });
  };

  const revokeClient = async (deviceId: string): Promise<boolean> => {
    const existing = gateway!.clients().find((c) => c.deviceId === deviceId);
    const revoked = gateway!.revoke(deviceId);
    if (revoked && existing && tailnetAdmin.configured) {
      const candidateHost = existing.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      if (candidateHost) {
        void tailnetAdmin
          .deleteDevice(candidateHost)
          .catch((err) => logger.debug(`[tailnet-api] optional tailnet node cleanup for "${candidateHost}" failed: ${(err as Error).message}`));
      }
    }
    return revoked;
  };

  const rpcHandler = createServerRpcRouter({
    engine,
    policy,
    gateway: () => {
      if (!gateway) throw new RpError('INTERNAL', 'Gateway not ready');
      return gateway;
    },
    presence,
    secrets,
    files,
    todo,
    calendars,
    calendarOwner,
    permissionPrompts,
    logger,
    onSettingsChanged: async () => {
      await pushConfigToClients();
      await stash.refresh();
    },
    stash,
    remoteToHome,
    createPairingInvite,
    revokeClient,
    tailnetAdmin: () => tailnetAdmin,
    updates,
    trayMenus,
  });

  const listWireCharacters = (): Character[] =>
    engine.packs.characters().map((c) => ({
      ref: c.ref,
      name: c.name,
      ...(c.avatarUrl ? { avatar: `avatar:${c.ref}` } : {}),
    }));

  /**
   * A pack file (or a character's card avatar) by blob id, for streaming to a desktop straight from
   * disk: pack videos run to gigabytes, far past what `resolveBlob` can hold in memory.
   */
  const resolveBlobFile = async (blobId: string): Promise<{ file: string; size: number; mime?: string } | undefined> => {
    // A home file streams from disk too: a character's videos can be far past a blob's in-memory cap.
    if (blobId.startsWith('home:')) {
      const rest = blobId.slice('home:'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return undefined;
      let ref: string;
      try {
        ref = decodeURIComponent(rest.slice(0, slash));
      } catch {
        return undefined;
      }
      const relPath = rest.slice(slash + 1);
      const found = await files.homeFile(ref, relPath);
      return found ? { ...found, mime: mimeFor(relPath) } : undefined;
    }
    let root: string | undefined;
    let relPath: string | undefined;
    if (blobId.startsWith('pack:')) {
      const rest = blobId.slice('pack:'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return undefined;
      root = packRoot(rest.slice(0, slash));
      relPath = rest.slice(slash + 1);
    } else if (blobId.startsWith('avatar:')) {
      try {
        const { pack, character } = engine.packs.getCharacter(blobId.slice('avatar:'.length));
        root = pack.root;
        // The pack-relative path the loader checked, not `definition.avatar` (relative to the character's folder).
        relPath = character.avatarPath;
      } catch {
        return undefined;
      }
    }
    if (!root || !relPath) return undefined;
    try {
      const file = resolveAssetPath(root, relPath);
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return undefined;
      return { file, size: stat.size, mime: mimeFor(relPath) };
    } catch {
      return undefined;
    }
  };

  const resolveBlob = async (blobId: string): Promise<{ data: Uint8Array; mime?: string } | undefined> => {
    if (blobId.startsWith('avatar:')) {
      const ref = blobId.slice('avatar:'.length);
      try {
        const { pack, character } = engine.packs.getCharacter(ref);
        // Pack-relative (`characters/<id>/avatar.png`); `definition.avatar` is relative to the character's folder.
        const avatarPath = character.avatarPath;
        if (!avatarPath) return undefined;
        const file = resolveAssetPath(pack.root, avatarPath);
        const buf = await fs.promises.readFile(file);
        return { data: new Uint8Array(buf), mime: mimeFor(avatarPath) };
      } catch {
        return undefined;
      }
    }
    if (blobId.startsWith('pack:')) {
      const rest = blobId.slice('pack:'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return undefined;
      const packId = rest.slice(0, slash);
      const relPath = rest.slice(slash + 1);
      const root = packRoot(packId);
      if (!root) return undefined;
      try {
        const file = resolveAssetPath(root, relPath);
        const buf = await fs.promises.readFile(file);
        return { data: new Uint8Array(buf), mime: mimeFor(relPath) };
      } catch {
        return undefined;
      }
    }
    if (blobId.startsWith('home:')) {
      const rest = blobId.slice('home:'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return undefined;
      try {
        const ref = decodeURIComponent(rest.slice(0, slash));
        const relPath = rest.slice(slash + 1);
        const data = await files.readBinary(ref, relPath);
        if (!data) return undefined;
        return { data, mime: mimeFor(relPath) };
      } catch {
        return undefined;
      }
    }
    return undefined;
  };

  // A desktop that connects gets every character's tray menu, set while it was away or not.
  const replayTrayMenus = (deviceId: string): void => {
    for (const menu of trayMenus.list()) {
      const { packId, characterId } = parseCharacterRef(menu.characterRef);
      gateway
        ?.call(deviceId, 'ui', 'tray.setMenu', {
          args: [menu.items],
          context: { packId, characterId, sessionId: '', trigger: { kind: 'sandbox', runId: 'tray-replay' } },
        })
        .catch((err: unknown) => logger.warn(`[tray] could not hand ${menu.characterRef}'s tray menu to the desktop: ${(err as Error).message}`));
    }
  };

  const tlsDir = path.join(opts.dataDir, 'tls');
  let tls: TlsMaterial | undefined;
  if (opts.tls !== false) {
    const tlsHosts = [host];
    for (const u of opts.advertiseUrls ?? []) {
      try {
        tlsHosts.push(new URL(u).hostname);
      } catch {
        /* ignore invalid URL */
      }
    }
    tls = loadOrCreateTls({
      dir: tlsDir,
      commonName: serverName,
      hosts: tlsHosts,
      ...(typeof opts.tls === 'object' ? { certFile: opts.tls.certFile, keyFile: opts.tls.keyFile } : {}),
    });
  }

  gateway = new ClientGateway({
    dir: gatewayDir,
    host,
    port,
    ...(tls ? { tls } : {}),
    ...(opts.advertiseUrls ? { advertiseUrls: opts.advertiseUrls } : {}),
    serverName,
    characters: listWireCharacters,
    configPush: async () => policy.configPush(await rawGet()),
    blob: resolveBlob,
    blobFile: resolveBlobFile,
    sessions: {
      list: () => engine.sessions.list(),
      get: (id) => engine.sessions.get(id),
      messages: (id) => engine.sessions.messages(id),
    },
    onChat: (listener) => engine.events.on('chat', listener),
    send: (sessionId, text, via) => engine.chat.send(sessionId, text, { via }).then(() => undefined),
    emit: (event) => {
      engine.hostEvents.emit(event);
    },
    onSendMedia: (client, frame) =>
      handleSendMedia(
        {
          sessions: { get: (id) => engine.sessions.get(id) },
          takeUpload: (uploadId, deviceId) => gateway!.uploads.take(uploadId, deviceId),
          homeDir: (ref) => files.homeDir(ref),
          send: (sessionId, text, via) => engine.chat.send(sessionId, text, { via }).then(() => undefined),
          emit: (event) => engine.hostEvents.emit(event),
          ...(speech?.available ? { transcribe: async (file: string) => (await speech.transcribe(file)).text } : {}),
          logger,
          now: () => Date.now(),
        },
        client,
        frame,
      ),
    onDesktopPresence: (snapshot, client) => {
      presence.updateDesktopSnapshot(snapshot as Partial<import('@rp/shared').PresenceSnapshot>, client.id);
      camera.deviceReady(client.id);
      voiceAsk.deviceReady(client.id);
    },
    onPhonePresence: (client) => {
      presence.recheckActive();
      camera.deviceReady(client.id);
      voiceAsk.deviceReady(client.id);
    },
    onRpc: rpcHandler,
    phoneWidgetTap: (notificationId, actionId) => phoneWidgets.tap(notificationId, actionId),
    phonePageId: (ref, widgetId) => phoneWidgets.pageIdFor(ref, widgetId),
    phoneWidgetPageMessage: (id, message) => phoneWidgets.pageMessage(id, message),
    onClientReady: (client) => {
      camera.deviceReady(client.id);
      voiceAsk.deviceReady(client.id);
      void updates.notifyClientIfOutdated(client.id, client.appVersion);
      if (client.clientKind === 'desktop') replayTrayMenus(client.id);
      if (client.clientKind === 'phone') {
        // The phone's To-do and Calendar screens: everything again on each connection, nothing queued.
        if (client.abilities.includes(TODO_ABILITY)) void todoSync.deviceReady(client.id);
        if (client.abilities.includes(CALENDAR_ABILITY)) void calendarSync?.syncDevice({ id: client.id, name: client.name });
        if (client.abilities.includes(PHONE_WIDGET_ABILITY)) void phoneWidgets.deviceReady(client.id);
      }
    },
    ...(opts.confirmPairing ? { confirmPairing: opts.confirmPairing } : {}),
    safeStop: async (info) => {
      engine.hush.start(info.device);
      // The phone cleared its widgets at Stop: none come back when it reconnects.
      phoneWidgets.clear();
      voiceCall.stopAll('stopped');
      if (gateway?.hasPhoneClient('toys')) {
        await gateway.callPhone(undefined, 'toys', 'stopAll', {}).catch(() => undefined);
      }
      if (gateway?.hasDesktopClient('media')) {
        await gateway.callDesktop('media', 'closeAll', {}).catch(() => undefined);
      }
      engine.hostEvents.emit({ name: 'safe-stop', data: info, at: info.at });
    },
    todoAction: async (action) => {
      try {
        if (action.action === 'decline') policy.requireUserMay('removeTodo');
        await todo.act(action.characterRef, action.id, action.action, { by: 'phone', device: action.device, deviceId: action.deviceId });
      } catch (err) {
        // Not applied (gone, closed, no snoozes left): put the phone's copy right again.
        logger.info(`[todo] a ${action.action} from ${action.device} was not applied: ${(err as Error).message}`);
        void todoSync.listChanged(action.characterRef);
      }
    },
    calendarIcs: (token) => calendars.icsForToken(token),
    calendarAnswer: async (characterRef, eventId, answerId) => {
      const { packId, characterId } = parseCharacterRef(characterRef);
      const ev = await calendars.event(packId, characterId, eventId);
      const answer = ev && !ev.hidden ? ev.answers?.find((a) => a.id === answerId) : undefined;
      return ev && answer ? { label: answer.label, title: ev.title } : undefined;
    },
    calendarEventEdit: async (edit) => {
      const owner = calendarOwner(edit.characterRef);
      const c = edit.change;
      if (c.remove) {
        if (!edit.id) return;
        try {
          policy.requireUserMay('deleteCalendarEvent');
        } catch (err) {
          // The phone dropped its copy already: send the event back to it.
          logger.info(`[calendar] a delete from ${edit.device} was refused: ${(err as Error).message}`);
          void calendarSync?.onChange(parseCharacterRef(edit.characterRef), { kind: 'events', upserted: [edit.id], removed: [] });
          return { refused: true };
        }
        const removed = await calendars.deleteByUser(owner, edit.id);
        return removed ? { deleted: { id: removed.id, title: removed.title } } : undefined;
      }
      if (edit.id) {
        const patch: Record<string, Json> = {};
        if (c.title !== undefined) patch['title'] = c.title;
        if (c.from !== undefined) patch['start'] = c.from;
        if (c.until !== undefined) patch['end'] = c.until;
        if (c.allDay !== undefined) patch['allDay'] = c.allDay;
        if (c.description !== undefined) patch['description'] = c.description;
        else if (c.note !== undefined) patch['description'] = c.note;
        await calendars.update(owner, edit.id, patch);
        return;
      }
      if (!c.from) throw new RpError('INVALID_ARGUMENT', 'calendar event edit needs from (start date/time)');
      await calendars.create(owner, {
        title: c.title ?? 'Event',
        start: c.from,
        ...(c.until ? { end: c.until } : {}),
        ...(c.allDay !== undefined ? { allDay: c.allDay } : {}),
        ...(c.description !== undefined ? { description: c.description } : c.note !== undefined ? { description: c.note } : {}),
      });
    },
    onClientsChange: () => {
      presence.recheckActive();
      gateway?.broadcastEvent('clients:changed', gateway.clients());
    },
    logger,
    ...(opts.timing ? { timing: opts.timing } : {}),
  });

  // Push live updates when policy, packs, todo, or calendars change
  const offPolicy = policy.onChange((state) => {
    const snapshot: PolicySnapshot = {
      restrictions: state.restrictions,
      managed: state.managed,
      ...(state.managedBy ? { managedBy: state.managedBy } : {}),
    };
    gateway?.broadcastEvent(IPC_EVENT_CHANNELS.policyChanged, snapshot);
    void pushConfigToClients().catch((err) => logger.warn('[server] config.sync broadcast failed', err));
  });

  const offPacks = engine.packs.onPacksChanged(async (packId) => {
    gateway?.broadcastEvent(IPC_EVENT_CHANNELS.packsChanged, packId);
    // Uninstalled, not merely disabled: a disabled pack keeps everything its characters own.
    if (!engine.packs.isInstalled(packId)) {
      await secrets.clearPack(packId).catch(() => 0);
      await todo.clearPack(packId).catch(() => undefined);
      await calendars.clearPack(packId).catch(() => undefined);
      await phoneWidgets.removePack(packId).catch(() => 0);
    }
  });

  const todoSync = new TodoPhoneSync({
    lists: () => todo.all(),
    list: (ref) => (engine.packs.tryGetLoaded(parseCharacterRef(ref).packId) ? todo.list(ref) : Promise.resolve({ characterRef: ref, items: [] })),
    gateway: {
      liveDevices: (ability) => gateway?.livePhones(ability).map((d) => d.id) ?? [],
      call: (device, ability, method, args) => gateway!.call(device, ability, method, args),
    },
    logger,
  });
  const offTodo = todo.onChange((ref) => {
    gateway?.broadcastEvent(IPC_EVENT_CHANNELS.todoChanged, ref);
    void todoSync.listChanged(ref);
  });
  // A pack disabled or enabled: its to-dos leave or rejoin the phones, and the deadline clock
  // catches up on what fell due while it was off.
  const offPackTodos = engine.packs.onPacksChanged((packId) => {
    if (!engine.packs.isInstalled(packId)) return;
    void todoSync.resyncAll();
    void todo.checkDeadlines().catch((err: unknown) => logger.warn('[todo] the deadline check failed', err));
  });

  calendarSync = new CalendarSync({
    store: calendars,
    devices: () => gateway?.livePhones(CALENDAR_ABILITY) ?? [],
    call: (deviceId, method, args, timeoutMs) => gateway!.call(deviceId, CALENDAR_ABILITY, method, args, timeoutMs),
    characterName: (ref) => engine.packs.characters().find((c) => c.ref === ref)?.name,
    logger,
  });

  await engine.start();
  // The clock of the to-do hooks: `overdue` and `failAfterMs`, while the character is idle too.
  await todo.start().catch((err: unknown) => logger.warn('[todo] the deadline clock did not start', err));
  const started = await gateway.start();

  // Embedded userspace Tailnet (`rp-tsnet listen`)
  let tailnet: ServerTailnet | undefined;
  if (opts.tailnet) {
    const tnCfg = typeof opts.tailnet === 'object' ? opts.tailnet : {};
    const tnHostname = tnCfg.hostname || serverName.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 48) || 'rpchat-server';
    const tnStateDir = path.join(opts.dataDir, 'tsnet');
    const controlUrl = tnCfg.controlUrl ?? tailnetAdmin.controlUrl;
    let autoEnrollAttempted = false;

    const mintServerEnrollmentKey = async (): Promise<string | undefined> => {
      if (!tailnetAdmin.configured) return undefined;
      autoEnrollAttempted = true;
      try {
        const minted = await tailnetAdmin.createAuthKey({
          role: 'server',
          expirySeconds: 600,
          reusable: false,
          preauthorized: true,
          description: `rpchat server enrollment (${tnHostname})`,
        });
        logger.info(`[tailnet-api] minted pre-authorized server enrollment key via ${tailnetAdmin.provider}`);
        return minted.key;
      } catch (err) {
        logger.warn(`[tailnet-api] could not mint server enrollment key (falling back to interactive Tailscale login): ${(err as Error).message}`);
        return undefined;
      }
    };

    const launchTailnet = async (authKey?: string): Promise<void> => {
      const instance = new ServerTailnet({
        stateDir: tnStateDir,
        hostname: tnHostname,
        targetHost: started.host === '0.0.0.0' || started.host === '::' ? '127.0.0.1' : started.host,
        targetPort: started.port,
        ...(tnCfg.port ? { tailnetPort: tnCfg.port } : {}),
        tls: opts.tls !== false,
        ...(controlUrl ? { controlUrl } : {}),
        ...(authKey ? { authKey } : {}),
        ...(tnCfg.binaryPath ? { binaryPath: tnCfg.binaryPath } : {}),
        logger,
        onAuthUrl: (url) => {
          // If the tsnet state file existed from an earlier unauthenticated run (or expired),
          // automatically mint a pre-authorized enrollment key via Tailnet Admin API and re-authenticate.
          if (tailnetAdmin.configured && !autoEnrollAttempted) {
            logger.info(`[tailnet-api] tailnet node "${tnHostname}" needs auth; auto-enrolling via ${tailnetAdmin.provider}...`);
            void (async () => {
              const key = await mintServerEnrollmentKey();
              if (!key) {
                logger.info(
                  `\n[tailnet] Server node needs one-time Tailscale authorization.\n${formatTailscaleSetupGuide({ authUrl: url, dataDir: opts.dataDir })}\n\n${renderTerminalQr(url)}\n`,
                );
                return;
              }
              await instance.stop();
              await launchTailnet(key);
            })();
            return;
          }
          logger.info(
            `\n[tailnet] Server node needs one-time Tailscale authorization.\n${formatTailscaleSetupGuide({ authUrl: url, dataDir: opts.dataDir })}\n\n${renderTerminalQr(url)}\n`,
          );
        },
        onReady: (st) => {
          gateway?.setExtraEndpoints(st.endpoints);
        },
      });
      tailnet = instance;
      await instance.start();
    };

    let initialAuthKey = tnCfg.authKey;
    const hasExistingState = fs.existsSync(path.join(tnStateDir, 'tailscaled.state'));
    if (tailnetAdmin.configured && tailnetAdmin.provider !== 'headscale') {
      const prov = await tailnetAdmin.provisionTailnet({ port: tnCfg.port ?? started.port }).catch(() => undefined);
      if (prov && (prov.magicDns === 'enabled' || prov.acl === 'updated')) {
        logger.info(`[tailnet-api] auto-provisioned tailnet: ${prov.notes.join(' ')}`);
      }
    }
    if (!initialAuthKey && !hasExistingState && tailnetAdmin.configured) {
      initialAuthKey = await mintServerEnrollmentKey();
    }
    await launchTailnet(initialAuthKey);
  }

  const tailnetStatus = (): TailnetStatus =>
    tailnet?.status() ?? {
      enabled: false,
      state: 'off',
      hostname: serverName,
      ips: [],
      endpoints: [],
    };

  // Local Unix control socket (`<dataDir>/control.sock`, 0600) so `rpchat-server pair` / `status`
  // can talk to a running headless systemd service.
  let control: ControlServer | undefined;
  if (opts.controlSocket !== false && process.platform !== 'win32') {
    control = new ControlServer(controlSocketPath(opts.dataDir), async (req) => {
      switch (req.cmd) {
        case 'pair':
          return createPairingInvite({ grantAdmin: req.args?.grantAdmin === true });
        case 'admin:set': {
          const id = typeof req.args?.deviceId === 'string' ? req.args.deviceId : '';
          if (!id) throw new RpError('INVALID_ARGUMENT', 'deviceId is required');
          const isAdmin = req.args?.isAdmin === true;
          return { updated: await gateway!.setClientAdmin(id, isAdmin), deviceId: id, isAdmin };
        }
        case 'status':
          return {
            serverName,
            dataDir: opts.dataDir,
            wsUrl: started.wsUrl,
            endpoints: gateway!.endpoints(),
            tlsFingerprint: started.tlsFingerprint ?? null,
            tailnet: tailnetStatus(),
            tailnetAdmin: tailnetAdmin.status(),
            clients: gateway!.clients(),
            policy: policy.status(),
          };
        case 'clients':
          return gateway!.clients();
        case 'revoke': {
          const id = typeof req.args?.deviceId === 'string' ? req.args.deviceId : '';
          if (!id) throw new RpError('INVALID_ARGUMENT', 'deviceId is required');
          return { revoked: await revokeClient(id) };
        }
        case 'tailnet:devices':
          return tailnetAdmin.listDevices();
        case 'tailnet:approve': {
          const id = typeof req.args?.id === 'string' ? req.args.id : '';
          if (!id) throw new RpError('INVALID_ARGUMENT', 'device id or hostname is required');
          return tailnetAdmin.approveDevice(id);
        }
        case 'tailnet:delete': {
          const id = typeof req.args?.id === 'string' ? req.args.id : '';
          if (!id) throw new RpError('INVALID_ARGUMENT', 'device id or hostname is required');
          return tailnetAdmin.deleteDevice(id);
        }
        case 'tailnet:provision': {
          const p = typeof req.args?.port === 'number' ? req.args.port : started.port;
          return tailnetAdmin.provisionTailnet({ port: p });
        }
        case 'policy:get':
          return policy.status();
        case 'policy:set': {
          const text = typeof req.args?.text === 'string' ? req.args.text : '';
          policy.setPolicy(text);
          return policy.status();
        }
        case 'policy:clear':
          policy.clearPolicy();
          return policy.status();
        case 'sandbox:run':
          return controlSandboxRun(req.args, {
            policy: policy.current(),
            currentPolicy: () => policy.current(),
            setPolicy: (text) => void policy.setPolicy(text),
            run: (r) => engine.sandbox.run(r),
            logger,
          });
        // `rpchat-server sessions …`: the control socket is the server host itself, so it acts with
        // admin authority. It goes through the live engine, so connected clients see the change.
        case 'sessions:list':
          return engine.sessions.list();
        case 'sessions:messages': {
          const sessionId = typeof req.args?.sessionId === 'string' ? req.args.sessionId : '';
          if (!sessionId) throw new RpError('INVALID_ARGUMENT', 'sessionId is required');
          await engine.sessions.require(sessionId);
          return engine.sessions.messages(sessionId);
        }
        case 'sessions:editMessage': {
          const sessionId = typeof req.args?.sessionId === 'string' ? req.args.sessionId : '';
          const messageId = typeof req.args?.messageId === 'string' ? req.args.messageId : '';
          if (!sessionId || !messageId) throw new RpError('INVALID_ARGUMENT', 'sessionId and messageId are required');
          if (typeof req.args?.text !== 'string') throw new RpError('INVALID_ARGUMENT', 'text is required');
          return engine.sessions.editMessage(sessionId, messageId, req.args.text);
        }
        case 'videos:get':
          return (await engine.settings.get()).videos;
        case 'videos:set': {
          // `rpchat-server videos unlimited|limited`: the daily limit switch of Settings → Images.
          if (typeof req.args?.unlimited !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'videos:set expects { unlimited: boolean }');
          const current = (await engine.settings.get()).videos;
          await engine.settings.update({ videos: { ...current, unlimited: req.args.unlimited } });
          await pushConfigToClients();
          return (await engine.settings.get()).videos;
        }
        case 'update:status':
          return updates.status();
        case 'update:check':
          return updates.check({ autoTrigger: false });
        case 'update:apply':
          return updates.apply({
            ...(typeof req.args?.server === 'boolean' ? { server: req.args.server } : {}),
            ...(typeof req.args?.clients === 'boolean' ? { clients: req.args.clients } : {}),
          });
        default:
          throw new RpError('NOT_FOUND', `Unknown control command "${req.cmd}"`);
      }
    });
    await control.start();
  }

  if (opts.updates !== false) {
    updates.start();
  }

  return {
    dataDir: opts.dataDir,
    host: started.host,
    port: started.port,
    wsUrl: started.wsUrl,
    tlsFingerprint: started.tlsFingerprint,
    engine,
    policy,
    gateway,
    secrets,
    todo,
    calendars,
    tailnetAdmin,
    updates,
    tailnetStatus,
    tailnetAdminStatus: () => tailnetAdmin.status(),
    pair: (pairOpts?: { grantAdmin?: boolean }) => gateway!.pair(pairOpts),
    createPairingInvite,
    setClientAdmin: (deviceId: string, isAdmin: boolean) => gateway!.setClientAdmin(deviceId, isAdmin),
    stop: async () => {
      updates.stop();
      voiceCall.stopAll('shutdown');
      offPolicy();
      offPacks();
      offPackTodos();
      offTodo();
      todo.stop();
      permissionPrompts.dispose();
      await control?.stop();
      await tailnet?.stop();
      await gateway!.stop();
      await speech?.stop();
      await engine.stop();
    },
  };
}
