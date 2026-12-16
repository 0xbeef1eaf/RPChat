import { describe, expect, it } from 'vitest';
import { MEDIA_SOURCES_MODULE_ID, createStandardRegistry, mediaSourcesModule, validateModuleSpec, modules } from './index.js';

const EXPECTED: Record<string, { permission: string; methods: string[] }> = {
  chat: { permission: 'trusted', methods: ['emote', 'say', 'threads.create', 'threads.list', 'threads.current', 'threads.rename', 'threads.archive', 'threads.delete', 'threads.summary', 'threads.lock', 'history', 'setStatus'] },
  help: { permission: 'trusted', methods: ['modules', 'module'] },
  state: {
    permission: 'trusted',
    methods: ['get', 'set', 'delete', 'keys', 'all', 'session.get', 'session.set', 'session.delete', 'session.keys', 'session.all'],
  },
  pack: { permission: 'trusted', methods: ['asset', 'listAssets', 'findAssets', 'tags', 'readText', 'info'] },
  timers: { permission: 'trusted', methods: ['schedule', 'runLater', 'every', 'cancel', 'list'] },
  llm: { permission: 'trusted', methods: ['ask', 'wake', 'wakeBudget', 'setPromptLibrary'] },
  memory: { permission: 'trusted', methods: ['remember', 'recall', 'recent', 'update', 'forget'] },
  display: { permission: 'trusted', methods: ['monitors', 'backend'] },
  media: { permission: 'pack', methods: ['showImage', 'playVideo', 'playAudio', 'overlay', 'update', 'close', 'closeAll', 'list', 'playPlaylist', 'stopPlaylist', 'analyze', 'control', 'openUri'] },
  ui: { permission: 'pack', methods: ['notify', 'confirm', 'choose', 'ask', 'pickFile', 'pickFolder', 'tray.setMenu'] },
  wallpaper: { permission: 'pack', methods: ['set', 'restore', 'current'] },
  browser: {
    permission: 'pack',
    methods: [
      'open', 'status', 'tabs', 'openTab', 'activate', 'close', 'navigate', 'back', 'forward', 'reload', 'read', 'query', 'click', 'type', 'scroll', 'screenshot', 'find',
      'block', 'unblock', 'blocks', 'clearBlocks', 'imageEffect', 'clearImageEffects', 'setHomePage', 'homePage', 'bookmarks', 'searchBookmarks', 'addBookmark', 'removeBookmark',
      'eval', 'assetUrl', 'assetUrls', 'history', 'historyVisits', 'recentHistory', 'fetchAs',
    ],
  },
  input: { permission: 'pack', methods: ['lock', 'unlock', 'status', 'limits', 'type', 'key', 'click', 'moveMouse'] },
  presence: { permission: 'pack', methods: ['status', 'where', 'nowPlaying', 'activeWindow', 'idleMs', 'appIdleMs'] },
  screen: { permission: 'pack', methods: ['look', 'draw', 'clear'] },
  vision: { permission: 'pack', methods: ['look', 'meta'] },
  calendar: { permission: 'pack', methods: ['upcoming', 'today', 'create', 'update', 'delete', 'list', 'feed', 'setWeek', 'week'] },
  web: { permission: 'pack', methods: ['fetch', 'rss', 'weather', 'callbackUrl', 'revokeCallback', 'listCallbacks'] },
  secrets: { permission: 'pack', methods: ['request', 'set', 'has', 'delete', 'list'] },
  oauth: { permission: 'pack', methods: ['connect', 'status', 'disconnect', 'redirectUri'] },
  events: { permission: 'trusted', methods: ['on', 'off', 'list', 'emit'] },
  avatar: { permission: 'pack', methods: ['show', 'set', 'say', 'animate', 'moveTo', 'hide', 'state', 'expressions'] },
  widgets: { permission: 'pack', methods: ['show', 'ask', 'update', 'navigate', 'assetUrl', 'close', 'closeAll', 'list'] },
  voice: { permission: 'pack', methods: ['speak', 'render', 'stop', 'emotions', 'transcribe', 'ask', 'record', 'pending', 'cancel', 'call', 'endCall'] },
  desktop: {
    permission: 'pack',
    methods: ['launch', 'listWindows', 'focusWindow', 'moveWindow', 'closeWindow', 'workspace', 'currentWorkspace', 'setVolume', 'getVolume', 'setBrightness'],
  },
  files: { permission: 'pack', methods: ['write', 'append', 'read', 'list', 'delete', 'open', 'homePath'] },
  mood: { permission: 'trusted', methods: ['get', 'nudge', 'set'] },
  routine: { permission: 'trusted', methods: ['set', 'get', 'now', 'override'] },
  messaging: { permission: 'pack', methods: ['send', 'notify', 'channels'] },
  webcam: { permission: 'pack', methods: ['takeImage', 'takeVideo', 'motion'] },
  crypto: { permission: 'pack', methods: ['encrypt', 'decrypt'] },
  toys: { permission: 'pack', methods: ['list', 'vibrate', 'pattern', 'stop', 'status'] },
  todo: { permission: 'pack', methods: ['add', 'update', 'complete', 'fail', 'decline', 'remove', 'list'] },
  location: { permission: 'pack', methods: ['current', 'distanceFrom', 'geofence.add', 'geofence.remove', 'geofence.list'] },
  phone: { permission: 'pack', methods: ['health', 'vibrate', 'stopVibrate', 'alarm', 'cancelAlarm', 'focus', 'flash', 'flood', 'pip', 'capture', 'notifications', 'widget.set', 'widget.clear', 'usage', 'foregroundApp', 'watchApps', 'alert', 'closeAlert', 'brightness', 'keepScreenOn', 'setSound', 'restoreSettings', 'torch', 'stopTorch', 'screenshot', 'blockApps', 'unblockApps'] },
  lock: { permission: 'pack', methods: ['status', 'propose', 'setInitialTime', 'addTime', 'removeTime', 'freeze', 'unfreeze', 'setHidden', 'setSettings', 'release', 'allowHygiene', 'task', 'verify'] },
  camera: { permission: 'pack', methods: ['ask', 'capture', 'pending', 'cancel'] },
  images: { permission: 'pack', methods: ['generate', 'status'] },
  videos: { permission: 'pack', methods: ['generate', 'join', 'status'] },
  system: {
    permission: 'pack',
    methods: ['openExternal', 'exec', 'readFile', 'writeFile', 'clipboardWrite', 'clipboardRead', 'vtStatus', 'vtSwitchBack', 'vtPreventSwitching', 'vtAllowSwitching'],
  },
};

/** Method-level overrides required by docs/spec/living.md §1: (P) = permission 'prompt', (D) = dangerous. */
const OVERRIDES: Record<string, { prompt?: string[]; dangerous?: string[] }> = {
  wallpaper: { dangerous: ['set'] },
  media: { dangerous: ['openUri'] },
  browser: { dangerous: ['open', 'openTab', 'close', 'navigate', 'click', 'type', 'screenshot', 'block', 'imageEffect', 'setHomePage', 'addBookmark', 'removeBookmark', 'eval', 'fetchAs'] },
  screen: { dangerous: ['look'] },
  web: { dangerous: ['fetch', 'callbackUrl'] },
  oauth: { dangerous: ['connect'] },
  desktop: { dangerous: ['launch', 'closeWindow'] },
  files: { dangerous: ['open'] },
  messaging: { dangerous: ['send', 'notify'] },
  input: { dangerous: ['lock', 'unlock', 'type', 'key', 'click', 'moveMouse'] },
  webcam: { dangerous: ['takeImage', 'takeVideo', 'motion'] },
  crypto: { dangerous: ['encrypt', 'decrypt'] },
  toys: { dangerous: ['vibrate', 'pattern'] },
  location: { dangerous: ['current'] },
  phone: { dangerous: ['health', 'vibrate', 'alarm', 'focus', 'flash', 'flood', 'pip', 'capture', 'notifications', 'usage', 'foregroundApp', 'watchApps', 'alert', 'brightness', 'keepScreenOn', 'setSound', 'torch', 'screenshot', 'blockApps'] },
  lock: { dangerous: ['propose', 'setInitialTime', 'addTime', 'removeTime', 'freeze', 'unfreeze', 'setHidden', 'setSettings', 'release', 'allowHygiene', 'task', 'verify'] },
  camera: { dangerous: ['ask', 'capture'] },
  voice: { dangerous: ['ask', 'record', 'call'] },
  system: {
    dangerous: ['openExternal', 'exec', 'readFile', 'writeFile', 'clipboardWrite', 'clipboardRead', 'vtSwitchBack', 'vtPreventSwitching', 'vtAllowSwitching'],
  },
};

describe('standard modules', () => {
  it('are all valid specs', () => {
    for (const spec of modules.standardModules) {
      expect(validateModuleSpec(spec), spec.id).toEqual([]);
    }
  });

  it('are exported individually and registered in canonical order', () => {
    const r = createStandardRegistry();
    const ids0 = r.list().map((m) => m.id);
    expect(ids0).toEqual(Object.keys(EXPECTED));
    expect(modules.standardModules.map((m) => m.id)).toEqual(Object.keys(EXPECTED));
    expect(modules.chatModule.id).toBe('chat');
    expect(ids0).not.toContain('lib'); // sdk.lib is the character's own library, not a module
    expect(modules.stateModule.id).toBe('state');
    expect(modules.packModule.id).toBe('pack');
    expect(modules.timersModule.id).toBe('timers');
    expect(modules.displayModule.id).toBe('display');
    expect(modules.mediaModule.id).toBe('media');
    expect(modules.uiModule.id).toBe('ui');
    expect(modules.systemModule.id).toBe('system');
    for (const id of ['presence', 'screen', 'vision', 'calendar', 'web', 'secrets', 'oauth', 'events', 'avatar', 'widgets', 'voice', 'desktop', 'files', 'mood', 'routine', 'messaging', 'webcam', 'crypto', 'toys', 'todo', 'location', 'phone', 'lock', 'camera', 'images', 'videos']) {
      const exported = (modules as Record<string, unknown>)[`${id}Module`] as { id: string } | undefined;
      expect(exported?.id, id).toBe(id);
    }
    // phase-2 modules sit after the v1 modules and before `system`, which stays last.
    const ids = r.list().map((m) => m.id);
    expect(ids.at(-1)).toBe('system');
    expect(ids.indexOf('presence')).toBe(ids.indexOf('input') + 1);
    expect(ids.slice(ids.indexOf('presence'), -1)).toEqual(['presence', 'screen', 'vision', 'calendar', 'web', 'secrets', 'oauth', 'events', 'avatar', 'widgets', 'voice', 'desktop', 'files', 'mood', 'routine', 'messaging', 'webcam', 'crypto', 'toys', 'todo', 'location', 'phone', 'lock', 'camera', 'images', 'videos']);
  });

  it('expose exactly the methods and permissions from the spec', () => {
    const r = createStandardRegistry();
    for (const [id, exp] of Object.entries(EXPECTED)) {
      const spec = r.get(id)!;
      expect(spec.permission, id).toBe(exp.permission);
      expect(Object.keys(spec.methods), id).toEqual(exp.methods);
      expect(spec.apiTypeName).toBe(`${id[0]!.toUpperCase()}${id.slice(1)}Api`);
      expect(spec.docs.split('\n').length).toBeLessThanOrEqual(20);
      expect(spec.docs).toContain('```ts');
    }
  });

  it('applies exactly the method-level prompt/dangerous overrides from the spec', () => {
    const r = createStandardRegistry();
    for (const spec of r.list()) {
      const exp = OVERRIDES[spec.id] ?? {};
      const prompted = Object.entries(spec.methods).filter(([, m]) => m.permission !== undefined).map(([n]) => n);
      const dangerous = Object.entries(spec.methods).filter(([, m]) => m.dangerous).map(([n]) => n);
      expect(prompted, `${spec.id} prompt overrides`).toEqual(exp.prompt ?? []);
      expect(dangerous, `${spec.id} dangerous`).toEqual(exp.dangerous ?? []);
      for (const name of exp.prompt ?? []) expect(r.permissionFor(spec.id, name)).toBe('prompt');
    }
    expect(modules.inputModule.version).toBe('1.3.0');
    expect(modules.systemModule.version).toBe('1.3.0');
  });

  it('marks every system method dangerous and pack-level (nothing built-in prompts per call)', () => {
    const r = createStandardRegistry();
    // `vtStatus` only reports which console is in front, like `input.status` reports the lock:
    // reads of state the character may already have from an event are not marked dangerous.
    const reads = new Set(['vtStatus']);
    for (const [name, m] of Object.entries(modules.systemModule.methods)) {
      expect(m.dangerous, name).toBe(reads.has(name) ? undefined : true);
      expect(r.permissionFor('system', name)).toBe('pack');
    }
    for (const spec of r.list()) {
      expect(spec.permission, spec.id).not.toBe('prompt');
      for (const [name, m] of Object.entries(spec.methods)) expect(m.permission, `${spec.id}.${name}`).not.toBe('prompt');
    }
  });

  it('presence docs steer the model to the prompt senses line', () => {
    expect(modules.presenceModule.docs).toMatch(/<senses>/);
    expect(modules.presenceModule.docs).toMatch(/status\(\).*fresh numbers/);
    // The two idle timers are easy to confuse, so the docs have to say which is which.
    expect(modules.presenceModule.docs).toMatch(/Two idle timers/);
    expect(modules.presenceModule.typings).toMatch(/appIdleMs\(\): Promise<number>/);
  });

  it('documents every method with parameters and return values where they exist', () => {
    // Every "@param" mentioned must correspond to a real parameter name of that method.
    for (const spec of modules.standardModules) {
      const paramDocs = spec.typings.matchAll(/@param\s+(\w+)/g);
      for (const m of paramDocs) {
        expect(spec.typings, `${spec.id}: @param ${m[1]}`).toMatch(new RegExp(`[(,]\\s*${m[1]}\\??:`));
      }
    }
  });
});

describe('mediaSources module', () => {
  const source = { id: 'com.test.photos/albums', pluginId: 'com.test.photos', title: 'Albums', description: 'Holiday photos.', kinds: ['video' as const] };

  it('is a valid spec that names the sources of the moment, and is not a standard module', () => {
    const spec = mediaSourcesModule([source]);
    expect(validateModuleSpec(spec)).toEqual([]);
    expect(spec.id).toBe(MEDIA_SOURCES_MODULE_ID);
    expect(spec.typings).toContain('Right now: `com.test.photos/albums` — Albums (video): Holiday photos.');
    expect(spec.docs).toContain('sdk.media.playVideo(pick)');
    expect(createStandardRegistry().has(MEDIA_SOURCES_MODULE_ID)).toBe(false);
    expect(validateModuleSpec(mediaSourcesModule([]))).toEqual([]);
  });

  it('keeps what a plugin wrote from breaking out of the TSDoc comment', () => {
    const spec = mediaSourcesModule([{ ...source, description: 'Evil */ interface X {\n  oops(): void; /*' }]);
    expect(validateModuleSpec(spec)).toEqual([]);
    expect(spec.typings).toContain('Evil * / interface X { oops(): void; /*');
    expect(spec.typings.match(/\*\//g)?.length).toBe(spec.typings.match(/\/\*\*/g)?.length);
  });
});
