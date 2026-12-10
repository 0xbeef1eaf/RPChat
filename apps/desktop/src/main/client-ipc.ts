/**
 * Thin-client IPC handler registration (`registerClientIpc`).
 *
 * - Proxies server-owned namespaces (`packs`, `capabilities`, `characters`, `events`, `todo`,
 *   `calendar`, `companion`, `toys`, `sessions`, `chat`, `permissions`, `settings`, `audit`,
 *   `sandbox`, `memories`) over the encrypted Noise IK connection (`services.server.rpc(...)`).
 * - Handles `server:*` connection / pairing / policy management channels.
 * - Handles local desktop namespaces (`app`, `display`, `media`, `browser`, `crypto`, `updates`,
 *   `prompts`, `ui`, `editor`, `system`, `plugins`) while enforcing server-pushed restrictions.
 * - Forwards server-pushed `server.event` frames to the main Electron window.
 */
import { dialog, ipcMain, shell } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import * as fs from 'node:fs';
import { mimeFor } from '@rp/pack';
import type {
  AppSettings,
  BrowserBlock,
  CliInstallNotice,
  CommandTemplate,
  CommandTemplates,
  IpcApi,
  MediaWindowEvent,
  PermissionDecision,
  PermissionRequest,
  ToysStatus,
  UiPromptAnswer,
  UiSnapshot,
} from '@rp/shared';
import { IPC_EVENT_CHANNELS, RpError, globalToyCaps } from '@rp/shared';
import type { Logger } from '@rp/core';
import { parseAssetUrl, resolveAssetUrl } from './asset-protocol.js';
import type { DesktopClientServices } from './client-app.js';
import { LAUNCHING_TEMPLATES, notConfigured } from './commands.js';
import { UI_SNAPSHOT_MAX_BYTES, parseUiSnapshot } from './session-state.js';
import { isRestrictable, refusalFor } from './system/restrictions.js';
import type { WindowManager } from './windows.js';

type Handlers = {
  [NS in keyof IpcApi]: {
    [M in keyof IpcApi[NS]]?: IpcApi[NS][M] extends (...args: infer A) => infer R ? (event: IpcMainInvokeEvent, ...args: A) => R : never;
  };
};

export interface RegisterClientIpcOptions {
  services: DesktopClientServices;
  windows: WindowManager;
  logger: Logger;
  version: string;
  setVisibleSession?: (sessionId: string | null) => void;
  uiState?: { get(): UiSnapshot | null; set(snapshot: UiSnapshot): void };
  takeCliNotices?: () => CliInstallNotice[];
}

const COMMAND_NAMES: ReadonlySet<string> = new Set<keyof CommandTemplates>([
  'wallpaper', 'browser', 'activeWindow', 'nowPlaying', 'callState', 'mediaControl', 'screenshot', 'tts', 'stt', 'sttFile', 'launch', 'volumeSet', 'volumeGet', 'brightness', 'webcamImage', 'webcamVideo',
]);

function requireString(v: unknown, what: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty string`);
  return v;
}

export function registerClientIpc(opts: RegisterClientIpcOptions): () => void {
  const { services, windows, logger } = opts;
  const { server } = services;

  const rpc = <T = unknown>(method: string, ...args: unknown[]): Promise<T> => server.rpc<T>(method, ...args);

  const handlers: Handlers = {
    server: {
      status: async () => server.status(),
      pair: async (_e, qrOrJson) => {
        const payload = requireString(qrOrJson, 'pairing payload');
        // Pairing a paired desktop with another server is an unpair too; a revoked one may pair again.
        const status = server.status();
        const cfg = server.config();
        if (status.paired && !status.revoked && !cfg.restrictions.allowServerUnpair) {
          throw new RpError('PERMISSION_DENIED', `Pairing this desktop with a different server is disabled by the system policy${cfg.managedBy ? ` (managed by ${cfg.managedBy})` : ''}`);
        }
        return server.pair(payload);
      },
      connect: async () => server.connect(),
      disconnect: async () => {
        await server.disconnect();
        return server.status();
      },
      unpair: async () => {
        await server.unpair();
        return server.status();
      },
      clients: async () => rpc('server:clients'),
      setClientAdmin: async (_e, deviceId, isAdmin) => rpc('server:setClientAdmin', requireString(deviceId, 'deviceId'), Boolean(isAdmin)),
      getPolicy: async () => rpc('server:getPolicy'),
      setPolicy: async (_e, text) => rpc('server:setPolicy', requireString(text, 'policy text')),
      clearPolicy: async () => rpc('server:clearPolicy'),
      tailnetAdminStatus: async () => rpc('server:tailnetAdminStatus'),
      tailnetDevices: async () => rpc('server:tailnetDevices'),
      tailnetApprove: async (_e, idOrName) => rpc('server:tailnetApprove', requireString(idOrName, 'device id or hostname')),
      tailnetDelete: async (_e, idOrName) => rpc('server:tailnetDelete', requireString(idOrName, 'device id or hostname')),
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
      activity: async (_e, kind) => {
        services.senses.activity.mark(kind === 'focus' ? 'window focused' : 'input in the app');
      },
      uiState: async () => opts.uiState?.get() ?? null,
      saveUiState: async (event, snapshot) => {
        if (windows.kindOf(event.sender) !== 'main') return;
        const parsed = parseUiSnapshot(snapshot);
        if (!parsed) throw new RpError('INVALID_ARGUMENT', 'Not a UI snapshot');
        if (JSON.stringify(parsed).length > UI_SNAPSHOT_MAX_BYTES) throw new RpError('INVALID_ARGUMENT', `The UI snapshot is larger than ${UI_SNAPSHOT_MAX_BYTES} bytes`);
        opts.uiState?.set(parsed);
      },
      restrictions: async () => server.config().restrictions,
      readAsset: async (_e, url) => {
        const rawUrl = requireString(url, 'url');
        const parsed = parseAssetUrl(rawUrl);
        if (parsed) {
          await services.ensurePackAsset(parsed.packId, parsed.relativePath).catch(() => undefined);
        }
        let target: { file: string; relativePath: string } | undefined;
        try {
          target = resolveAssetUrl(rawUrl, { packRootFor: services.packRootFor });
        } catch {
          return null;
        }
        if (!target) return null;
        try {
          const data = await fs.promises.readFile(target.file);
          return { mime: mimeFor(target.relativePath), data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer };
        } catch {
          return null;
        }
      },
    },
    packs: {
      list: async () => (server.isConnected() ? rpc('packs:list') : []),
      pickInstallSource: async (_e, kind) => {
        const parent = windows.getMainWindow();
        const options: Electron.OpenDialogOptions =
          kind === 'directory'
            ? { title: 'Choose a pack directory', properties: ['openDirectory'] }
            : { title: 'Choose a pack file', properties: ['openFile'], filters: [{ name: 'rpchat packs', extensions: ['rppack', 'zip'] }] };
        const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      inspect: async (_e, sourcePath) => rpc('packs:inspect', requireString(sourcePath, 'sourcePath')),
      install: async (_e, sourcePath) => services.installLocalPackToServer(requireString(sourcePath, 'sourcePath')) as never,
      uninstall: async (_e, packId) => rpc('packs:uninstall', requireString(packId, 'packId')),
      exportPack: async (_e, packId, destinationFile) => rpc('packs:exportPack', requireString(packId, 'packId'), requireString(destinationFile, 'destinationFile')),
      takeCliNotices: async (event) => (windows.kindOf(event.sender) === 'main' ? (opts.takeCliNotices?.() ?? []) : []),
    },
    capabilities: {
      list: async () => (server.isConnected() ? rpc('capabilities:list') : []),
      typings: async () => (server.isConnected() ? rpc('capabilities:typings') : ''),
    },
    characters: {
      list: async () => (server.isConnected() ? rpc('characters:list') : []),
      status: async (_e, characterRef) => rpc('characters:status', requireString(characterRef, 'characterRef')),
      resetState: async (_e, characterRef) => rpc('characters:resetState', requireString(characterRef, 'characterRef')),
    },
    events: {
      list: async (_e, sessionId) => (server.isConnected() ? rpc('events:list', sessionId) : []),
      remove: async (_e, id) => rpc('events:remove', requireString(id, 'id')),
    },
    senses: {
      snapshot: async () => (server.isConnected() ? rpc('senses:snapshot') : services.senses.provider.snapshot()),
      ownCalendars: async () => (server.isConnected() ? rpc('senses:ownCalendars') : []),
    },
    todo: {
      list: async (_e, characterRef) => rpc('todo:list', requireString(characterRef, 'characterRef')),
      act: async (_e, characterRef, id, action) => rpc('todo:act', requireString(characterRef, 'characterRef'), requireString(id, 'id'), action),
      remove: async (_e, characterRef, id) => rpc('todo:remove', requireString(characterRef, 'characterRef'), requireString(id, 'id')),
    },
    calendar: {
      list: async (_e, characterRef) => rpc('calendar:list', requireString(characterRef, 'characterRef')),
      create: async (_e, characterRef, input) => rpc('calendar:create', requireString(characterRef, 'characterRef'), input),
      update: async (_e, characterRef, id, patch) => rpc('calendar:update', requireString(characterRef, 'characterRef'), requireString(id, 'id'), patch),
      remove: async (_e, characterRef, id) => rpc('calendar:remove', requireString(characterRef, 'characterRef'), requireString(id, 'id')),
      answer: async (_e, characterRef, eventId, answerId) => rpc('calendar:answer', requireString(characterRef, 'characterRef'), requireString(eventId, 'eventId'), requireString(answerId, 'answerId')),
    },
    companion: {
      status: async () =>
        server.isConnected()
          ? rpc('companion:status')
          : { enabled: false, running: false, port: null, hosts: [], tailscale: { detected: false, ip: null }, endpoints: [], devices: [], pairing: null },
      pair: async () => rpc('companion:pair'),
      cancelPairing: async () => rpc('companion:cancelPairing'),
      revoke: async (_e, deviceId) => rpc('companion:revoke', requireString(deviceId, 'deviceId')),
      setPush: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Push credentials are configured on the rpchat server');
      },
      setCloudflareToken: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Tunnels are configured on the rpchat server');
      },
      setupCloudflare: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Tunnels are configured on the rpchat server');
      },
      newCloudflareAddress: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Tunnels are configured on the rpchat server');
      },
      installCloudflared: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Tunnels are configured on the rpchat server');
      },
    },
    toys: {
      status: async (): Promise<ToysStatus> => {
        const caps = globalToyCaps(server.settings().toys);
        const empty: ToysStatus = {
          enabled: false,
          connected: false,
          maxStrength: caps.maxStrength,
          maxDurationMs: caps.maxDurationMs,
          devices: [],
          playing: 0,
          phones: [],
        };
        if (!server.isConnected()) return empty;
        const raw = await rpc<Partial<ToysStatus> | null>('toys:status');
        if (!raw || typeof raw !== 'object') return empty;
        return {
          ...empty,
          ...raw,
          devices: Array.isArray(raw.devices) ? raw.devices : [],
          phones: Array.isArray(raw.phones) ? raw.phones : [],
          playing: typeof raw.playing === 'number' && Number.isFinite(raw.playing) ? raw.playing : 0,
        };
      },
      stopAll: async () => {
        if (!server.isConnected()) return { stopped: 0, phones: 0 };
        const raw = await rpc<{ stopped?: number; phones?: number } | undefined>('toys:stopAll');
        return {
          stopped: typeof raw?.stopped === 'number' ? raw.stopped : 0,
          phones: typeof raw?.phones === 'number' ? raw.phones : 1,
        };
      },
    },
    sessions: {
      list: async () => (server.isConnected() ? rpc('sessions:list') : []),
      create: async (_e, input) => rpc('sessions:create', input),
      get: async (_e, sessionId) => rpc('sessions:get', requireString(sessionId, 'sessionId')),
      update: async (_e, session) => rpc('sessions:update', session),
      remove: async (_e, sessionId) => rpc('sessions:remove', requireString(sessionId, 'sessionId')),
      messages: async (_e, sessionId) => rpc('sessions:messages', requireString(sessionId, 'sessionId')),
      removeMessage: async (_e, sessionId, messageId) => rpc('sessions:removeMessage', requireString(sessionId, 'sessionId'), requireString(messageId, 'messageId')),
      clearMessages: async (_e, sessionId) => rpc('sessions:clearMessages', requireString(sessionId, 'sessionId')),
      resetState: async (_e, sessionId) => rpc('sessions:resetState', requireString(sessionId, 'sessionId')),
      setThreadMuted: async (_e, sessionId, muted) => rpc('sessions:setThreadMuted', requireString(sessionId, 'sessionId'), muted === true),
      closeThread: async (_e, sessionId) => rpc('sessions:closeThread', requireString(sessionId, 'sessionId')),
    },
    chat: {
      send: async (_e, sessionId, text) => {
        services.senses.activity.mark('message sent');
        return rpc('chat:send', requireString(sessionId, 'sessionId'), text);
      },
      retry: async (_e, sessionId) => rpc('chat:retry', requireString(sessionId, 'sessionId')),
      abort: async (_e, sessionId) => rpc('chat:abort', requireString(sessionId, 'sessionId')),
      queued: async (_e, sessionId) => rpc('chat:queued', requireString(sessionId, 'sessionId')),
      unqueue: async (_e, sessionId, messageId) => rpc('chat:unqueue', requireString(sessionId, 'sessionId'), requireString(messageId, 'messageId')),
      tapButton: async (_e, sessionId, messageId, buttonId) => {
        services.senses.activity.mark('button tapped');
        return rpc('chat:tapButton', requireString(sessionId, 'sessionId'), requireString(messageId, 'messageId'), requireString(buttonId, 'buttonId'));
      },
    },
    permissions: {
      respond: async (_e, requestId, decision: PermissionDecision) => {
        services.senses.activity.mark('permission answered');
        windows.closePromptWindow(requestId);
        if (server.isConnected()) {
          await rpc('permissions:respond', requireString(requestId, 'requestId'), decision);
        }
      },
    },
    settings: {
      get: async () => (server.isConnected() ? rpc<AppSettings>('settings:get') : server.settings()),
      managed: async () => (server.isConnected() ? rpc<string[]>('settings:managed') : server.config().managed),
      update: async (_e, patch) => rpc<AppSettings>('settings:update', patch ?? {}),
      testProvider: async (_e, config) => rpc('settings:testProvider', config),
      listModels: async (_e, config) => rpc('settings:listModels', config),
      testCommand: async (_e, name: keyof CommandTemplates, template: CommandTemplate) => {
        if (!COMMAND_NAMES.has(name)) throw new RpError('INVALID_ARGUMENT', `Unknown command template "${String(name)}"`);
        const tpl: CommandTemplate = template && typeof template === 'object' ? template : { command: '' };
        const effective = tpl.command && tpl.command.trim().length > 0 ? tpl : { ...services.commands.defaults()[name], ...(tpl.timeoutMs ? { timeoutMs: tpl.timeoutMs } : {}) };
        if (!effective.command || effective.command.trim().length === 0) throw notConfigured(name);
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
        if (LAUNCHING_TEMPLATES.has(name)) {
          const launched = await services.commands.launchTemplate(effective, vars, `test:${name}`);
          return { code: launched.code, stdout: launched.stdout, stderr: launched.stderr };
        }
        return services.commands.runTemplate(effective, vars, `test:${name}`);
      },
      defaultCommands: async () => services.commands.defaults(),
      telegramChats: async () => [],
      webCallbacks: async () => (server.isConnected() ? rpc('settings:webCallbacks') : ({ callbacks: [], port: 0, configuredPort: 0, source: 'off', baseUrl: null, cloudflaredAvailable: false } as never)),
      revokeWebCallback: async (_e, characterRef, id) => rpc('settings:revokeWebCallback', characterRef, id),
    },
    audit: {
      list: async (_e, options) => (server.isConnected() ? rpc('audit:list', options ?? {}) : []),
    },
    sandbox: {
      run: async (_e, request) => rpc('sandbox:run', request),
      cancel: async (_e, runId) => rpc('sandbox:cancel', requireString(runId, 'runId')),
    },
    memories: {
      list: async (_e, characterRef) => rpc('memories:list', requireString(characterRef, 'characterRef')),
      add: async (_e, characterRef, text, options) => rpc('memories:add', requireString(characterRef, 'characterRef'), requireString(text, 'text'), options),
      update: async (_e, entry) => rpc('memories:update', entry),
      remove: async (_e, id) => rpc('memories:remove', requireString(id, 'id')),
      search: async (_e, characterRef, query, limit) => rpc('memories:search', requireString(characterRef, 'characterRef'), requireString(query, 'query'), limit),
      consolidate: async (_e, sessionId) => rpc('memories:consolidate', requireString(sessionId, 'sessionId')),
      embeddingStatus: async () => rpc('memories:embeddingStatus'),
      embeddingInstall: async () => rpc('memories:embeddingInstall'),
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
      status: async () => {
        const cfg = server.config();
        return {
          platform: process.platform,
          supported: false,
          daemon: { connected: false, available: false },
          policy: {
            present: cfg.policy !== null,
            source: cfg.policy ? 'server' : 'none',
            ...(cfg.managedBy ? { managedBy: cfg.managedBy } : {}),
            managed: cfg.managed,
            restrictions: cfg.restrictions,
            app: cfg.app,
            sealed: false,
          },
          autostart: false,
        } as never;
      },
      install: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Policy is managed centrally by the rpchat server (Settings → Server)');
      },
      setAutostart: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Autostart is not configured in thin-client mode');
      },
      installerPath: async () => null,
      createPolicy: async (_e, text) => rpc('server:setPolicy', requireString(text, 'text')) as never,
      sealPolicy: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Policy is enforced centrally on the rpchat server');
      },
      setRemoteLink: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Policy is enforced centrally on the rpchat server');
      },
      replacePolicy: async (_e, text) => rpc('server:setPolicy', requireString(text, 'text')) as never,
      unsealPolicy: async () => rpc('server:clearPolicy') as never,
      remoteRefresh: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Policy is pushed live from the rpchat server');
      },
      authorStatus: async () => ({ hasKey: false, chainLength: 0 }) as never,
      authorCreateKey: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Local policy authoring is superseded by server policy');
      },
      authorImportKey: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Local policy authoring is superseded by server policy');
      },
      authorExportKey: async () => '',
      authorForget: async () => ({ hasKey: false, chainLength: 0 }) as never,
      authorConfigure: async () => ({ hasKey: false, chainLength: 0 }) as never,
      authorRemoteLink: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Local policy authoring is superseded by server policy');
      },
      authorAppendLink: async () => ({ hasKey: false, chainLength: 0 }) as never,
      authorDropLastLink: async () => ({ hasKey: false, chainLength: 0 }) as never,
      authorChain: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Local policy authoring is superseded by server policy');
      },
      authorSignPack: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Local policy signing is superseded by server policy');
      },
      policyTemplate: async () =>
        JSON.stringify(
          {
            version: 1,
            managedBy: 'Server Admin',
            settings: { closeToTray: true },
            app: { allowQuit: true, allowPackRemove: true, allowSandbox: true },
          },
          null,
          2,
        ),
      guardApply: async () => ({ ok: false }) as never,
      guardAttempts: async () => [],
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
        const current = server.settings().browser;
        if (server.isConnected()) {
          await rpc('settings:update', { browser: { ...current, trustedExtensionIds: current.trustedExtensionIds.filter((x) => x !== wanted) } });
        }
        services.browser.untrust(wanted);
        return services.browser.status();
      },
      installPolicy: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Browser enterprise policy install is not available in thin-client mode');
      },
      removePolicy: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Browser enterprise policy removal is not available in thin-client mode');
      },
      extensionDir: async () => services.extension.dir() ?? null,
      blocks: async () => (services.browser.connected ? ((await services.browser.request('rules.list')) as unknown as BrowserBlock[]) : []),
      clearBlocks: async () => (services.browser.connected ? ((await services.browser.request('rules.clear')) as unknown as { removed: number }) : { removed: 0 }),
    },
    updates: {
      status: () => services.updates.status(),
      check: () => services.updates.check(),
      download: () => services.updates.download(),
      install: () => services.updates.install(),
      serverStatus: () => rpc('updates:serverStatus'),
      serverCheck: () => rpc('updates:serverCheck'),
      serverApply: (_e, opts) => rpc('updates:serverApply', opts ?? {}),
    },
    plugins: {
      pluginsDir: async () => '',
      list: async () => [],
      install: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Plugins are installed on the rpchat server');
      },
      remove: async () => undefined,
      setEnabled: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Plugins are managed on the rpchat server');
      },
      reload: async () => {
        throw new RpError('CAPABILITY_FAILED', 'Plugins are managed on the rpchat server');
      },
      openFolder: async () => undefined,
    },
    prompts: {
      pending: async (event) => windows.promptPayloadFor(event.sender),
    },
    ui: {
      respondPrompt: async (_e, promptId, answer: UiPromptAnswer) => {
        const clean: UiPromptAnswer = typeof answer === 'boolean' || typeof answer === 'string' ? answer : null;
        services.senses.activity.mark('question answered');
        if (!services.uiPrompts.respond(requireString(promptId, 'promptId'), clean)) {
          logger.debug(`[client-ipc] ui.respondPrompt for unknown prompt ${promptId}`);
        }
      },
    },
    media: {
      report: async (event, report: MediaWindowEvent) => {
        if (!report || typeof report !== 'object' || typeof report.type !== 'string') return;
        if (!windows.dispatchReport(event.sender, report)) logger.debug(`[client-ipc] media.report from unknown window: ${report.type}`);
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
      const guarded = isRestrictable(channel);
      ipcMain.handle(channel, async (event, ...args) => {
        if (!windows.isOurs(event.sender)) {
          logger.warn(`[client-ipc] rejected ${channel} from unknown sender`);
          throw new RpError('PERMISSION_DENIED', 'Unknown sender');
        }
        // Client-side enforcement of server-pushed restrictions (server also enforces on all RPCs)
        if (guarded) {
          const cfg = server.config();
          const refusal = refusalFor(channel, cfg.restrictions, cfg.managedBy);
          if (refusal) {
            logger.info(`[client-ipc] refused ${channel}: ${refusal}`);
            throw new RpError('PERMISSION_DENIED', refusal);
          }
        }
        try {
          return await fn(event, ...args);
        } catch (err) {
          const rp = RpError.from(err);
          if (rp.code === 'INTERNAL' || rp.code === 'STORAGE') logger.error(`[client-ipc] ${channel} failed`, err);
          else logger.debug(`[client-ipc] ${channel} → ${rp.code}: ${rp.message}`);
          throw new Error(rp.message);
        }
      });
      channels.push(channel);
    }
  }

  // Forward server connection status changes to the renderer
  const offServerStatus = server.onStatus((status) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.serverStatus, status);
  });

  // Forward server-pushed events (`chat:event`, `packs:changed`, `policy:changed`, `settings:changed`, `todo:changed`, `calendar:changed`, `permissions:request`)
  const offServerEvents = server.onServerEvent((channel, payload) => {
    if (channel === IPC_EVENT_CHANNELS.permissionRequest && payload && typeof payload === 'object') {
      const req = payload as PermissionRequest;
      const opened = windows.openPromptWindow({
        kind: 'permission',
        request: req,
        characterName: req.context.characterId,
        packName: req.context.packId,
      });
      if (!opened) windows.sendToMain(IPC_EVENT_CHANNELS.permissionRequest, req);
      return;
    }
    windows.sendToMain(channel, payload);
  });

  const offUpdates = services.updates.subscribe((status) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.updateStatus, status);
  });
  const offBrowser = services.browser.onStatus((status) => {
    windows.sendToMain(IPC_EVENT_CHANNELS.browserStatus, status);
  });

  logger.info(`[client-ipc] ${channels.length} thin-client channels registered (app ${opts.version})`);
  return () => {
    offServerStatus();
    offServerEvents();
    offUpdates();
    offBrowser();
    for (const channel of channels) ipcMain.removeHandler(channel);
  };
}
