/**
 * Builds the `IpcApi` object exposed to renderer windows generically: every
 * namespace/method becomes `ipcRenderer.invoke('<ns>:<method>', ...args)` and
 * every `on*` subscription an `ipcRenderer.on(channel)` with an unsubscribe.
 * Pure over an `IpcRendererLike`, so it can be unit-tested with a fake.
 */
import type { IpcApi } from '@rp/shared';
import { IPC_EVENT_CHANNELS } from '@rp/shared';

export interface IpcRendererLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, ...args: unknown[]) => void): unknown;
}

type Namespaces = keyof IpcApi;

/** Every request/response method, per namespace (event subscriptions are listed in `EVENT_METHODS`). */
export const INVOKE_METHODS: { [K in Namespaces]: ReadonlyArray<keyof IpcApi[K] & string> } = {
  server: [
    'status',
    'pair',
    'connect',
    'disconnect',
    'unpair',
    'clients',
    'setClientAdmin',
    'getPolicy',
    'setPolicy',
    'clearPolicy',
    'tailnetAdminStatus',
    'tailnetDevices',
    'tailnetApprove',
    'tailnetDelete',
  ],
  app: ['version', 'windowKind', 'openPath', 'setVisibleSession', 'activity', 'restrictions', 'readAsset', 'uiState', 'saveUiState'],
  packs: ['list', 'pickInstallSource', 'inspect', 'install', 'uninstall', 'exportPack', 'takeCliNotices'],
  capabilities: ['list', 'typings'],
  characters: ['list', 'status', 'resetState'],
  events: ['list', 'remove'],
  senses: ['snapshot', 'ownCalendars'],
  companion: ['status', 'pair', 'cancelPairing', 'revoke', 'setPush', 'setCloudflareToken', 'setupCloudflare', 'newCloudflareAddress', 'installCloudflared'],
  toys: ['status', 'stopAll'],
  todo: ['list', 'act', 'remove'],
  calendar: ['list', 'create', 'update', 'remove', 'answer'],
  sessions: ['list', 'create', 'get', 'update', 'remove', 'messages', 'removeMessage', 'clearMessages', 'resetState', 'setThreadMuted', 'closeThread'],
  chat: ['send', 'retry', 'abort', 'queued', 'unqueue', 'tapButton'],
  permissions: ['respond'],
  settings: ['get', 'managed', 'update', 'testProvider', 'listModels', 'testCommand', 'defaultCommands', 'telegramChats', 'webCallbacks', 'revokeWebCallback'],
  audit: ['list'],
  sandbox: ['run', 'cancel'],
  memories: ['list', 'add', 'update', 'remove', 'search', 'consolidate', 'embeddingStatus', 'embeddingInstall'],
  prompts: ['pending'],
  ui: ['respondPrompt'],
  system: [
    'status', 'install', 'setAutostart', 'installerPath', 'createPolicy', 'sealPolicy', 'replacePolicy', 'unsealPolicy', 'setRemoteLink', 'remoteRefresh', 'policyTemplate',
    'guardApply', 'guardAttempts',
    'authorStatus', 'authorCreateKey', 'authorImportKey', 'authorExportKey', 'authorForget', 'authorConfigure', 'authorRemoteLink', 'authorAppendLink', 'authorDropLastLink',
    'authorChain', 'authorSignPack',
  ],
  crypto: ['status', 'rotateKey'],
  browser: ['status', 'setPort', 'trust', 'untrust', 'updateExtension', 'installPolicy', 'removePolicy', 'extensionDir', 'blocks', 'clearBlocks'],
  updates: ['status', 'check', 'download', 'install', 'serverStatus', 'serverCheck', 'serverApply'],
  plugins: ['pluginsDir', 'list', 'install', 'remove', 'setEnabled', 'reload', 'openFolder'],
  editor: [
    'workspaceDir', 'listProjects', 'create', 'open', 'importInstalled', 'forget', 'read', 'saveManifest', 'saveCharacter', 'saveLibraryFile', 'removeLibraryFile', 'libraryFileTemplate',
    'pickAvatar', 'pickExpression', 'addMedia', 'addMediaFiles', 'removeMedia', 'saveMediaManifest', 'suggestMediaTags', 'saveReadme', 'validate', 'checkScript', 'exportPack', 'installToApp',
    'revealInFolder', 'behaviourTemplates', 'voiceStudio', 'installVoiceModel', 'pickVoice', 'previewVoice',
  ],
  media: ['report', 'closeAll'],
  display: ['backend', 'monitors'],
};

/** `namespace.method` → push channel. */
export const EVENT_METHODS: { [K in Namespaces]?: Partial<Record<keyof IpcApi[K] & string, string>> } = {
  server: { onStatus: IPC_EVENT_CHANNELS.serverStatus, onSettingsChanged: IPC_EVENT_CHANNELS.settingsChanged },
  app: { onShowSession: IPC_EVENT_CHANNELS.showSession, onPolicyChange: IPC_EVENT_CHANNELS.policyChanged },
  packs: { onChanged: IPC_EVENT_CHANNELS.packsChanged, onCliInstall: IPC_EVENT_CHANNELS.cliInstall },
  chat: { onEvent: IPC_EVENT_CHANNELS.chatEvent },
  permissions: { onRequest: IPC_EVENT_CHANNELS.permissionRequest },
  ui: { onPrompt: IPC_EVENT_CHANNELS.uiPrompt },
  media: { onCommand: IPC_EVENT_CHANNELS.mediaCommand },
  updates: { onStatus: IPC_EVENT_CHANNELS.updateStatus, onServerStatus: IPC_EVENT_CHANNELS.serverUpdateStatus },
  browser: { onStatus: IPC_EVENT_CHANNELS.browserStatus },
  todo: { onChanged: IPC_EVENT_CHANNELS.todoChanged },
  calendar: { onChanged: IPC_EVENT_CHANNELS.calendarChanged },
};

export function channelFor(namespace: string, method: string): string {
  return `${namespace}:${method}`;
}

/** Every invoke channel main must handle, e.g. `['app:version', …]`. */
export function invokeChannels(): string[] {
  const out: string[] = [];
  for (const [ns, methods] of Object.entries(INVOKE_METHODS)) for (const m of methods) out.push(channelFor(ns, m));
  return out;
}

export function buildApi(ipc: IpcRendererLike): IpcApi {
  const api: Record<string, Record<string, unknown>> = {};
  for (const [ns, methods] of Object.entries(INVOKE_METHODS)) {
    const target: Record<string, unknown> = {};
    for (const method of methods) {
      const channel = channelFor(ns, method);
      target[method] = (...args: unknown[]): Promise<unknown> => ipc.invoke(channel, ...args);
    }
    api[ns] = target;
  }
  for (const [ns, events] of Object.entries(EVENT_METHODS)) {
    const target = api[ns] ?? (api[ns] = {});
    for (const [method, channel] of Object.entries(events ?? {})) {
      if (!channel) continue;
      target[method] = (listener: (payload: unknown) => void): (() => void) => {
        const wrapped = (_event: unknown, payload: unknown): void => {
          listener(payload);
        };
        ipc.on(channel, wrapped);
        return () => {
          ipc.removeListener(channel, wrapped);
        };
      };
    }
  }
  return api as unknown as IpcApi;
}
