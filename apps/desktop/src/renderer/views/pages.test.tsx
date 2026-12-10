// @vitest-environment happy-dom
/**
 * Mounts every top-level view and every Settings tab in a real DOM (`happy-dom`) with `useEffect`
 * hooks running and async IPC calls resolving, to verify that no page crashes into a blank screen
 * across disconnected, empty-connected, populated-connected, and legacy-server payloads.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppSettings,
  AuditEntry,
  BrowserBridgeStatus,
  CapabilityInfo,
  CharacterSummary,
  ChatMessage,
  ConnectedClientInfo,
  DisplayBackendInfo,
  InstalledPackView,
  IpcApi,
  MonitorInfo,
  PresenceSnapshot,
  ServerConnectionStatus,
  ServerPolicyStatus,
  ServerUpdateStatus,
  Session,
  TailnetAdminStatus,
  TailnetDeviceInfo,
  ToysStatus,
  UpdateStatus,
  WebCallbackStatus,
} from '@rp/shared';
import { DEFAULT_APP_RESTRICTIONS, DEFAULT_RUN_LIMITS, DEFAULT_SETTINGS } from '@rp/shared';
import { ErrorBoundary } from '../components/common/ErrorBoundary';
import type { RouteName, SettingsTab } from '../store/state';

/**
 * `bootstrap()` runs once per module instance (it keeps a module-level `booted` flag), and the store
 * is a module singleton, so each fixture mode gets a fresh copy of the renderer modules.
 */
async function loadRenderer() {
  vi.resetModules();
  const [{ App }, actions, { appStore }, { initialState }] = await Promise.all([
    import('../components/App'),
    import('../store/actions'),
    import('../store/store'),
    import('../store/state'),
  ]);
  appStore.setState(initialState());
  return { App, navigate: actions.navigate, openSettings: actions.openSettings };
}

// Monaco needs real web workers and layout; keep its pure helpers and stub the loader.
vi.mock('../lib/monaco', () => ({
  // Never settles: code editors stay in their loading state instead of reporting a load failure.
  loadMonaco: () => new Promise(() => undefined),
  refreshSdkTypings: () => Promise.resolve(),
  editorOptions: () => ({}),
}));

const ALL_ROUTES: ReadonlyArray<{ route: RouteName; expectedText: RegExp }> = [
  { route: 'chat', expectedText: /Chat|Conversations|No conversation|Select a character/i },
  { route: 'packs', expectedText: /Packs/i },
  { route: 'editor', expectedText: /Pack editor/i },
  { route: 'settings', expectedText: /Settings/i },
  { route: 'log', expectedText: /Action log/i },
  { route: 'sdk', expectedText: /SDK reference/i },
  { route: 'sandbox', expectedText: /Sandbox/i },
];

const ALL_SETTINGS_TABS: ReadonlyArray<{ tab: SettingsTab; expectedText: RegExp }> = [
  { tab: 'server', expectedText: /Server & devices/i },
  { tab: 'policy', expectedText: /Server policy/i },
  { tab: 'providers', expectedText: /LLM providers/i },
  { tab: 'engine', expectedText: /Conversation/i },
  { tab: 'permissions', expectedText: /Every SDK function/i },
  { tab: 'integrations', expectedText: /Web access/i },
  { tab: 'updates', expectedText: /Version/i },
  { tab: 'appearance', expectedText: /Appearance & media/i },
  { tab: 'browser', expectedText: /Extension/i },
  { tab: 'desktop-host', expectedText: /Live snapshot/i },
];

type FixtureMode = 'disconnected' | 'connected-empty' | 'connected-populated' | 'legacy-server';

const SAMPLE_CAPABILITIES: CapabilityInfo[] = [
  {
    id: 'chat',
    title: 'Chat',
    summary: 'Send messages',
    permission: 'trusted',
    methods: [{ name: 'say', description: 'Speak in chat', dangerous: false }],
  },
  {
    id: 'toys',
    title: 'Toys',
    summary: 'Drive paired Bluetooth toys',
    permission: 'pack',
    methods: [{ name: 'vibrate', description: 'Vibrate a toy', dangerous: true }],
  },
];

const SAMPLE_PACKS: InstalledPackView[] = [
  {
    packId: 'com.test.luna',
    manifest: {
      formatVersion: 1,
      id: 'com.test.luna',
      name: 'Luna Pack',
      version: '1.0.0',
      description: 'Sample pack',
      characters: [{ id: 'luna', name: 'Luna', dir: 'characters/luna', tagline: 'Friendly test character' }],
    },
    installedAt: '2026-12-10T10:00:00.000Z',
    source: 'local',
    characters: [
      {
        ref: 'com.test.luna/luna',
        packId: 'com.test.luna',
        packName: 'Luna Pack',
        characterId: 'luna',
        name: 'Luna',
        tagline: 'Friendly test character',
      },
    ],
  } as unknown as InstalledPackView,
];

const SAMPLE_CHARACTERS: CharacterSummary[] = [
  {
    ref: 'com.test.luna/luna',
    packId: 'com.test.luna',
    packName: 'Luna Pack',
    characterId: 'luna',
    name: 'Luna',
    tagline: 'Friendly test character',
  },
];

const SAMPLE_SESSIONS: Session[] = [
  {
    id: 'sess-1',
    characterRef: 'com.test.luna/luna',
    title: 'Luna',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:05:00.000Z',
    messageCount: 1,
  },
];

const SAMPLE_MESSAGES: ChatMessage[] = [
  {
    id: 'msg-1',
    sessionId: 'sess-1',
    role: 'assistant',
    content: 'Hello from Luna!',
    createdAt: '2026-12-10T10:01:00.000Z',
  },
];

const SAMPLE_AUDIT: AuditEntry[] = [
  {
    id: 'aud-1',
    at: '2026-12-10T10:02:00.000Z',
    sessionId: 'sess-1',
    characterRef: 'com.test.luna/luna',
    module: 'chat',
    method: 'say',
    args: ['Hello'],
    outcome: 'allowed',
    durationMs: 12,
  },
];

const SAMPLE_CLIENTS: ConnectedClientInfo[] = [
  {
    deviceId: 'desk-1',
    name: 'archbox',
    clientKind: 'desktop',
    platform: 'linux',
    abilities: ['display', 'media'],
    appVersion: '0.1.376',
    online: true,
    lastSeen: '2026-12-10T19:00:00.000Z',
    pairedAt: '2026-12-01T10:00:00.000Z',
    isAdmin: true,
  },
  {
    deviceId: 'phone-1',
    name: 'Pixel 9',
    clientKind: 'phone',
    platform: 'android',
    abilities: ['notifications', 'toys'],
    appVersion: '0.1.376',
    online: true,
    lastSeen: '2026-12-10T19:00:00.000Z',
    pairedAt: '2026-12-02T10:00:00.000Z',
    isAdmin: false,
  },
];

const SAMPLE_TAILNET_DEVICES: TailnetDeviceInfo[] = [
  {
    id: 'node-1',
    hostname: 'rpchat-server',
    name: 'rpchat-server.tail1234.ts.net',
    addresses: ['100.64.0.1'],
    authorized: true,
    tags: ['tag:rpchat-server'],
    online: true,
  },
];

const SAMPLE_PRESENCE: PresenceSnapshot = {
  at: '2026-12-10T19:00:00.000Z',
  idleMs: 1500,
  atKeyboard: true,
  appIdleMs: 500,
  inApp: true,
  activeWindow: { title: 'RPChat', app: 'rpchat' },
  screenLocked: false,
  onBattery: false,
  batteryPercent: 100,
  nowPlaying: null,
  chatVisible: true,
  chatFocused: true,
  inCall: false,
  screenSharing: false,
  cameraInUseBy: null,
  sinceLastMessageMs: 30_000,
  devices: [],
  localTime: '19:00',
  dayPart: 'evening',
};

function makeFakeApi(mode: FixtureMode): IpcApi {
  const populated = mode === 'connected-populated';
  const connected = mode !== 'disconnected';
  const settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    runLimits: { ...DEFAULT_RUN_LIMITS },
    ...(populated
      ? {
          providers: [{ id: 'p1', kind: 'mock' as const, label: 'Mock LLM', model: 'mock-1' }],
          defaultProviderId: 'p1',
          messaging: { channels: [{ name: 'alerts', kind: 'discord' as const, url: 'https://discord.example/hook' }] },
        }
      : {}),
  };

  const serverStatus: ServerConnectionStatus = connected
    ? {
        state: 'connected',
        paired: true,
        serverName: 'Home Server',
        endpoints: ['wss://rpchat-server.tail1234.ts.net:47841/ws'],
        activeEndpoint: 'wss://rpchat-server.tail1234.ts.net:47841/ws',
        deviceId: 'desk-1',
        isAdmin: true,
        tlsFingerprint: 'a'.repeat(64),
        policyRevision: 1,
      }
    : {
        state: 'unpaired',
        paired: false,
        endpoints: [],
      };

  const policyStatus: ServerPolicyStatus = {
    present: false,
    revision: 0,
    policy: null,
    managed: [],
    restrictions: { ...DEFAULT_APP_RESTRICTIONS },
    app: { allowQuit: true, users: [] },
  };

  const tailnetAdmin: TailnetAdminStatus = populated
    ? { configured: true, provider: 'tailscale-oauth', clientTags: ['tag:rpchat-client'], serverTags: ['tag:rpchat-server'] }
    : { configured: false, provider: 'none', clientTags: [], serverTags: [] };

  const browserStatus: BrowserBridgeStatus = {
    connected: populated,
    port: 47831,
    requestedPort: 47831,
    trusted: populated ? ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] : [],
    denied: [],
    updateUrl: 'http://127.0.0.1:47831/extension/updates.xml',
    homePage: '',
    ...(populated ? { browser: 'Chromium', extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', connectedVersion: '0.4.0', extensionVersion: '0.4.0' } : {}),
  };

  const updateStatus: UpdateStatus = {
    state: 'up-to-date',
    currentVersion: '0.1.376',
    latestVersion: '0.1.376',
    packaging: 'appimage',
    canInstallInPlace: true,
    managed: false,
    checkedAt: '2026-12-10T19:00:00.000Z',
  };

  const serverUpdateStatus: ServerUpdateStatus = {
    state: 'up-to-date',
    currentVersion: '0.1.376',
    latestVersion: '0.1.376',
    applyMode: 'immediate',
    windowStart: '03:00',
    windowEnd: '05:00',
    updateServer: true,
    updateClients: true,
    canSelfUpdate: true,
    clients: populated ? [{ deviceId: 'desk-1', name: 'archbox', clientKind: 'desktop', platform: 'linux', appVersion: '0.1.376', online: true }] : [],
  };

  const toysStatus: ToysStatus =
    mode === 'legacy-server'
      ? // Exact legacy payload returned by older server `toys:status` RPC
        ({ available: false, toys: [] } as unknown as ToysStatus)
      : populated
        ? {
            enabled: true,
            connected: true,
            maxStrength: 0.5,
            maxDurationMs: 60_000,
            playing: 0,
            devices: [{ id: 'phone:t1', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel 9', battery: 80 }],
            phones: [
              {
                device: 'Pixel 9',
                enabled: true,
                connected: true,
                devices: [{ id: 'phone:t1', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel 9', battery: 80 }],
                playing: 0,
                maxStrength: 0.5,
                maxDurationMs: 60_000,
              },
            ],
          }
        : {
            enabled: false,
            connected: false,
            maxStrength: 0.5,
            maxDurationMs: 60_000,
            devices: [],
            playing: 0,
            phones: [],
          };

  const webCallbacks: WebCallbackStatus =
    mode === 'legacy-server'
      ? ({ callbacks: [], running: false, url: null } as unknown as WebCallbackStatus)
      : {
          callbacks: [],
          port: 47832,
          configuredPort: 47832,
          source: 'none',
          baseUrl: null,
          cloudflaredAvailable: false,
        };

  const backendInfo: DisplayBackendInfo = {
    name: 'hyprland',
    platform: 'linux',
    windowSystem: 'wayland',
    supports: { layers: ['top', 'bottom', 'overlay'], opacity: true, clickThrough: true, monitorSelection: true, exactPosition: true },
  };

  const monitors: MonitorInfo[] = [{ id: 'DP-1', index: 0, name: 'DP-1', x: 0, y: 0, width: 2560, height: 1440, scale: 1, primary: true, hasCursor: true }];

  const noopUnsub = () => () => undefined;

  return {
    server: {
      status: async () => serverStatus,
      pair: async () => serverStatus,
      connect: async () => serverStatus,
      disconnect: async () => serverStatus,
      unpair: async () => serverStatus,
      clients: async () => (populated ? SAMPLE_CLIENTS : []),
      setClientAdmin: async () => true,
      getPolicy: async () => policyStatus,
      setPolicy: async () => policyStatus,
      clearPolicy: async () => policyStatus,
      tailnetAdminStatus: async () => tailnetAdmin,
      tailnetDevices: async () => (populated ? SAMPLE_TAILNET_DEVICES : []),
      tailnetApprove: async () => SAMPLE_TAILNET_DEVICES[0]!,
      tailnetDelete: async () => ({ deleted: true }),
      onStatus: noopUnsub,
      onSettingsChanged: noopUnsub,
    },
    app: {
      version: async () => '0.1.376',
      windowKind: async () => 'main',
      openPath: async () => undefined,
      setVisibleSession: async () => undefined,
      activity: async () => undefined,
      restrictions: async () => ({ ...DEFAULT_APP_RESTRICTIONS }),
      readAsset: async () => null,
      uiState: async () => null,
      saveUiState: async () => undefined,
      onShowSession: noopUnsub,
      onPolicyChange: noopUnsub,
    },
    packs: {
      list: async () => (populated ? SAMPLE_PACKS : []),
      pickInstallSource: async () => null,
      inspect: async () => {
        throw new Error('unused');
      },
      install: async () => SAMPLE_PACKS[0]!,
      uninstall: async () => undefined,
      exportPack: async () => undefined,
      takeCliNotices: async () => [],
      onChanged: noopUnsub,
      onCliInstall: noopUnsub,
    },
    capabilities: {
      list: async () => (connected ? SAMPLE_CAPABILITIES : []),
      typings: async () => 'declare const sdk: { chat: { say(text: string): Promise<void> } };',
    },
    characters: {
      list: async () => (populated ? SAMPLE_CHARACTERS : []),
      status: async () => ({ mood: null, routine: null, routineEntries: [] }) as never,
      resetState: async () => undefined,
    },
    events: {
      list: async () => [],
      remove: async () => undefined,
    },
    senses: {
      snapshot: async () => SAMPLE_PRESENCE,
      ownCalendars: async () => [],
    },
    companion: {
      status: async () => ({ enabled: false, running: false, port: null, hosts: [], tailscale: { detected: false, ip: null }, endpoints: [], devices: [], pairing: null }),
      pair: async () => ({ qr: '{}', code: '1234', expiresAt: new Date(Date.now() + 60_000).toISOString() }) as never,
      cancelPairing: async () => undefined,
      revoke: async () => ({ enabled: false, running: false, port: null, hosts: [], tailscale: { detected: false, ip: null }, endpoints: [], devices: [], pairing: null }),
      setPush: async () => {
        throw new Error('unused');
      },
      setCloudflareToken: async () => {
        throw new Error('unused');
      },
      setupCloudflare: async () => {
        throw new Error('unused');
      },
      newCloudflareAddress: async () => {
        throw new Error('unused');
      },
      installCloudflared: async () => {
        throw new Error('unused');
      },
    },
    toys: {
      status: async () => toysStatus,
      stopAll: async () => ({ stopped: 0, phones: 0 }),
    },
    todo: {
      list: async (characterRef) => ({ characterRef, items: [] }),
      act: async (characterRef) => ({ characterRef, items: [] }),
      remove: async (characterRef) => ({ characterRef, items: [] }),
      onChanged: noopUnsub,
    },
    calendar: {
      list: async () => [],
      create: async () => [],
      update: async () => [],
      remove: async () => [],
      answer: async () => undefined,
      onChanged: noopUnsub,
    },
    sessions: {
      list: async () => (populated ? SAMPLE_SESSIONS : []),
      create: async () => SAMPLE_SESSIONS[0]!,
      get: async () => SAMPLE_SESSIONS[0]!,
      update: async () => SAMPLE_SESSIONS[0]!,
      remove: async () => undefined,
      messages: async () => (populated ? SAMPLE_MESSAGES : []),
      removeMessage: async () => undefined,
      clearMessages: async () => undefined,
      resetState: async () => undefined,
      setThreadMuted: async () => SAMPLE_SESSIONS[0]!,
      closeThread: async () => SAMPLE_SESSIONS[0]!,
    },
    chat: {
      send: async () => ({ turnId: 't1' }) as never,
      retry: async () => ({ turnId: 't1' }) as never,
      abort: async () => undefined,
      queued: async () => [],
      unqueue: async () => false,
      tapButton: async () => undefined,
      onEvent: noopUnsub,
    },
    permissions: {
      respond: async () => undefined,
      onRequest: noopUnsub,
    },
    settings: {
      get: async () => settings,
      managed: async () => [],
      update: async () => settings,
      testProvider: async () => ({ ok: true }) as never,
      listModels: async () => [],
      testCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      defaultCommands: async () => ({}) as never,
      telegramChats: async () => [],
      webCallbacks: async () => webCallbacks,
      revokeWebCallback: async () => webCallbacks,
    },
    audit: {
      list: async () => (populated ? SAMPLE_AUDIT : []),
    },
    sandbox: {
      run: async () => ({ ok: true, durationMs: 1, logs: [], calls: [] }) as never,
      cancel: async () => false,
    },
    memories: {
      list: async () => [],
      add: async () => ({ id: 'm1' }) as never,
      update: async () => ({ id: 'm1' }) as never,
      remove: async () => undefined,
      search: async () => [],
      consolidate: async () => ({ added: 0, updated: 0, removed: 0 }) as never,
      embeddingStatus: async () => ({ source: 'local', label: 'none', problem: 'not installed', install: { state: 'absent' } }) as never,
      embeddingInstall: async () => ({ source: 'local', label: 'none', problem: 'not installed', install: { state: 'absent' } }) as never,
    },
    prompts: {
      pending: async () => null,
    },
    ui: {
      respondPrompt: async () => undefined,
      onPrompt: noopUnsub,
    },
    system: {
      status: async () => ({}) as never,
      install: async () => ({ ok: false, output: '' }),
      setAutostart: async () => ({}) as never,
      installerPath: async () => null,
      createPolicy: async () => ({}) as never,
      sealPolicy: async () => ({}) as never,
      replacePolicy: async () => ({}) as never,
      unsealPolicy: async () => ({}) as never,
      setRemoteLink: async () => ({}) as never,
      remoteRefresh: async () => ({}) as never,
      policyTemplate: async () => '{}',
      guardApply: async () => ({}) as never,
      guardAttempts: async () => [],
      authorStatus: async () => ({}) as never,
      authorCreateKey: async () => ({}) as never,
      authorImportKey: async () => ({}) as never,
      authorExportKey: async () => '',
      authorForget: async () => ({}) as never,
      authorConfigure: async () => ({}) as never,
      authorRemoteLink: async () => ({}) as never,
      authorAppendLink: async () => ({}) as never,
      authorDropLastLink: async () => ({}) as never,
      authorChain: async () => ({}) as never,
      authorSignPack: async () => ({}) as never,
    },
    crypto: {
      status: async () => ({ backend: 'local', hasKey: false }) as never,
      rotateKey: async () => ({ backend: 'local', hasKey: true }) as never,
    },
    browser: {
      status: async () => browserStatus,
      setPort: async () => browserStatus,
      trust: async () => browserStatus,
      untrust: async () => browserStatus,
      updateExtension: async () => ({ status: 'current' }) as never,
      installPolicy: async () => ({ ok: true, output: '' }),
      removePolicy: async () => ({ ok: true, output: '' }),
      extensionDir: async () => null,
      blocks: async () => [],
      clearBlocks: async () => ({ removed: 0 }),
      onStatus: noopUnsub,
    },
    updates: {
      status: async () => updateStatus,
      check: async () => updateStatus,
      download: async () => updateStatus,
      install: async () => undefined,
      serverStatus: async () => {
        if (!connected) throw new Error('Not connected');
        return serverUpdateStatus;
      },
      serverCheck: async () => serverUpdateStatus,
      serverApply: async () => serverUpdateStatus,
      onStatus: noopUnsub,
      onServerStatus: noopUnsub,
    },
    plugins: {
      pluginsDir: async () => '',
      list: async () => [],
      install: async () => ({}) as never,
      remove: async () => undefined,
      setEnabled: async () => ({}) as never,
      reload: async () => ({}) as never,
      openFolder: async () => undefined,
    },
    editor: {
      workspaceDir: async () => '/tmp/editor',
      listProjects: async () => [],
      create: async () => ({}) as never,
      open: async () => null,
      importInstalled: async () => ({}) as never,
      forget: async () => undefined,
      read: async () => ({}) as never,
      saveManifest: async () => ({}) as never,
      saveCharacter: async () => ({}) as never,
      saveLibraryFile: async () => ({}) as never,
      removeLibraryFile: async () => ({}) as never,
      libraryFileTemplate: async () => '',
      pickAvatar: async () => ({}) as never,
      pickExpression: async () => ({}) as never,
      addMedia: async () => ({}) as never,
      addMediaFiles: async () => ({}) as never,
      removeMedia: async () => ({}) as never,
      saveMediaManifest: async () => ({}) as never,
      suggestMediaTags: async () => ({}) as never,
      saveReadme: async () => ({}) as never,
      validate: async () => ({ errors: [], warnings: [] }) as never,
      checkScript: async () => [],
      exportPack: async () => null,
      installToApp: async () => ({}) as never,
      revealInFolder: async () => undefined,
      behaviourTemplates: async () => [],
      voiceStudio: async () => ({ available: false, models: [], voices: [] }) as never,
      installVoiceModel: async () => ({}) as never,
      pickVoice: async () => ({}) as never,
      previewVoice: async () => ({}) as never,
    },
    media: {
      report: async () => undefined,
      closeAll: async () => undefined,
      onCommand: noopUnsub,
    },
    display: {
      backend: async () => backendInfo,
      monitors: async () => monitors,
    },
  };
}

/** Flush queued microtasks and short timers so `useEffect` async IPC loads settle. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });
}

describe('Renderer page smoke tests', () => {
  let container: HTMLDivElement;
  let root: Root;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    errorSpy.mockRestore();
    delete (window as { rp?: IpcApi }).rp;
  });

  for (const mode of ['disconnected', 'connected-empty', 'connected-populated', 'legacy-server'] as const) {
    it(`renders every top-level route and every Settings tab without crashing (${mode})`, async () => {
      (window as { rp?: IpcApi }).rp = makeFakeApi(mode);
      const { App, navigate, openSettings } = await loadRenderer();

      await act(async () => {
        root.render(<App />);
      });
      await flush();

      expect(container.textContent).not.toMatch(/failed to render/i);
      expect(errorSpy).not.toHaveBeenCalled();

      // Visit every top-level route
      for (const { route, expectedText } of ALL_ROUTES) {
        await act(async () => {
          navigate(route);
        });
        await flush();

        const text = container.textContent ?? '';
        expect(text, `route "${route}" (${mode}) hit ErrorBoundary`).not.toMatch(/failed to render/i);
        expect(text, `route "${route}" (${mode}) rendered unexpected content`).toMatch(expectedText);
        expect(errorSpy, `route "${route}" (${mode}) logged console.error`).not.toHaveBeenCalled();
      }

      // Visit every Settings tab
      for (const { tab, expectedText } of ALL_SETTINGS_TABS) {
        await act(async () => {
          openSettings(tab);
        });
        await flush();

        const text = container.textContent ?? '';
        expect(text, `settings tab "${tab}" (${mode}) hit ErrorBoundary`).not.toMatch(/failed to render/i);
        expect(text, `settings tab "${tab}" (${mode}) rendered unexpected content`).toMatch(expectedText);
        expect(errorSpy, `settings tab "${tab}" (${mode}) logged console.error`).not.toHaveBeenCalled();
      }
    });
  }

  it('catches render errors in ErrorBoundary instead of blanking the screen and resets on key change', async () => {
    let shouldThrow = true;
    function Broken() {
      if (shouldThrow) throw new Error('boom from broken section');
      return <div>Recovered content</div>;
    }

    await act(async () => {
      root.render(
        <ErrorBoundary label="Test section" resetKey="tab-a">
          <Broken />
        </ErrorBoundary>,
      );
    });

    expect(container.textContent).toContain('Test section failed to render.');
    expect(container.textContent).toContain('boom from broken section');

    // Switching resetKey (e.g. changing Settings tab) clears the caught error automatically
    shouldThrow = false;
    await act(async () => {
      root.render(
        <ErrorBoundary label="Test section" resetKey="tab-b">
          <Broken />
        </ErrorBoundary>,
      );
    });

    expect(container.textContent).toContain('Recovered content');
    expect(container.textContent).not.toContain('failed to render');
  });
});
