/**
 * The host services the server owns for characters: `sdk.todo`, `sdk.calendar` (own calendar, week,
 * feed) and `sdk.location` geofences, end to end through the sandbox, the RPCs and a phone client.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { PROTOCOL_VERSION, blobWireId, validateFrame } from '@rp/companion-protocol';
import { createStandardRegistry } from '@rp/sdk';
import type { ActionContext, ChatMessage, HostEvent, Json, LlmProvider, ProviderConfig } from '@rp/shared';
import { parseServerPairPayload } from '@rp/shared';
import { dedupeTodoItems, legacyTodoItem, migrateLegacyHostData } from './host-data.js';
import { buildServerHostHandlers, ServerFilesStore, ServerPresenceProvider, serverCalendarHandler, serverCharacterHomeDir } from './remote-handlers.js';
import { ServerSecretStore } from './secrets.js';
import { createServer, type RpServer } from './server.js';
import { wireMessage } from './sync.js';
import { OwnCalendarStore, TodoStore } from '@rp/core';

type WireMsg = Record<string, unknown> & { t: string };

const REF = 'com.test.sample/aria';
const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/** A GET (or HEAD) over HTTPS to the test server, its self-signed certificate taken as it is. */
function httpsGet(url: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, rejectUnauthorized: false }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** A paired client over wss:// that answers `call` frames with `onCall`. */
class Client {
  token: string | undefined;
  readonly calls: WireMsg[] = [];
  /** Call frames a real phone could not read. */
  readonly dropped: WireMsg[] = [];
  private ws: WebSocket | undefined;
  private seq = 0;
  private readonly rpcs = new Map<string, (r: WireMsg) => void>();
  private readonly waiters: Array<{ pred: (f: WireMsg) => boolean; resolve: (f: WireMsg) => void }> = [];

  constructor(
    readonly o: { deviceId: string; name: string; clientKind: 'desktop' | 'phone'; abilities: string[]; validate?: boolean },
    private readonly onCall: (call: WireMsg) => unknown = () => ({ ok: true }),
  ) {}

  async connect(url: string, pairCode: string): Promise<void> {
    const ws = new WebSocket(url, { rejectUnauthorized: false, checkServerIdentity: () => undefined });
    this.ws = ws;
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => this.dispatch(JSON.parse(String(data)) as WireMsg));
    const welcome = this.waitFor((f) => f.t === 'welcome');
    this.send({
      t: 'hello',
      deviceId: this.o.deviceId,
      name: this.o.name,
      platform: this.o.clientKind === 'phone' ? 'android' : 'linux',
      clientKind: this.o.clientKind,
      appVersion: '0.1.0',
      protocol: PROTOCOL_VERSION,
      abilities: this.o.abilities,
      pairCode,
    });
    this.token = (await welcome).token as string;
  }

  send(body: Record<string, unknown>): void {
    this.ws!.send(JSON.stringify(body));
  }

  event(name: string, data: Record<string, unknown>, at = Date.now()): void {
    this.send({ t: 'event', id: `ev-${++this.seq}`, name, data, at });
  }

  async rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const id = `rpc-${++this.seq}`;
    const res = await new Promise<WireMsg>((resolve) => {
      this.rpcs.set(id, resolve);
      this.send({ t: 'rpc.request', id, method, args });
    });
    if (res.ok !== true) throw Object.assign(new Error(String((res.error as { message?: string })?.message)), { code: (res.error as { code?: string })?.code });
    return res.value as T;
  }

  waitFor(pred: (f: WireMsg) => boolean, timeoutMs = 5000): Promise<WireMsg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for frame')), timeoutMs);
      this.waiters.push({ pred, resolve: (f) => (clearTimeout(timer), resolve(f)) });
    });
  }

  close(): void {
    this.ws?.close();
  }

  private dispatch(frame: WireMsg): void {
    if (frame.t === 'rpc.response') {
      this.rpcs.get(String(frame.id))?.(frame);
      this.rpcs.delete(String(frame.id));
    }
    if (frame.t === 'call') {
      // Like the real phone: a call frame outside the protocol schema is dropped unanswered.
      if (this.o.clientKind === 'phone' || this.o.validate) {
        const v = validateFrame(frame);
        if (!v.ok) {
          this.dropped.push(frame);
          return;
        }
      }
      this.calls.push(frame);
      void Promise.resolve()
        .then(() => this.onCall(frame))
        .then((value) => this.send({ t: 'result', id: frame.id, ok: true, value }))
        .catch((err: unknown) => {
          const e = err as { message: string; code?: string; details?: unknown };
          this.send({ t: 'result', id: frame.id, ok: false, error: { code: e.code ?? 'CAPABILITY_FAILED', message: e.message, ...(e.details ? { details: e.details } : {}) } });
        });
    }
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (this.waiters[i]!.pred(frame)) this.waiters.splice(i, 1)[0]!.resolve(frame);
    }
  }
}

function createTempPack(dir: string): string {
  const packDir = path.join(dir, 'sample-pack');
  fs.mkdirSync(path.join(packDir, 'characters', 'aria'), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'pack.json'),
    JSON.stringify({ formatVersion: 1, id: 'com.test.sample', name: 'Sample Pack', version: '1.0.0', description: 'Test pack', author: { name: 'test' }, characters: ['characters/aria'] }),
  );
  fs.writeFileSync(
    path.join(packDir, 'characters', 'aria', 'character.json'),
    JSON.stringify({ id: 'aria', name: 'Aria', tagline: 'Test', persona: 'persona.md', greeting: 'Hi', avatar: 'avatar.png', videos: { workflow: 'comfy/video.json', prompt: 'An adult woman with red hair.' } }),
  );
  fs.mkdirSync(path.join(packDir, 'characters', 'aria', 'comfy'), { recursive: true });
  fs.writeFileSync(
    path.join(packDir, 'characters', 'aria', 'comfy', 'video.json'),
    JSON.stringify({
      '10': { class_type: 'PrimitiveStringMultiline', inputs: { value: '{{prompt}}' } },
      '12': { class_type: 'PrimitiveFloat', inputs: { value: '{{seconds}}' } },
      '16': { class_type: 'PrimitiveBoolean', inputs: { value: '{{fromImage}}' } },
      '17': { class_type: 'LoadImage', inputs: { image: '{{image}}' } },
      '47': { class_type: 'SaveVideo', inputs: { format: 'mp4' }, _meta: { title: 'Save MP4' } },
    }),
  );
  fs.writeFileSync(path.join(packDir, 'characters', 'aria', 'persona.md'), 'You are Aria.');
  // Bigger than one blob chunk (32 KiB), so the phone gets it in several.
  fs.writeFileSync(path.join(packDir, 'characters', 'aria', 'avatar.png'), Buffer.alloc(70_000, 7));
  return packDir;
}

function mockProviderFactory(): (config: ProviderConfig) => LlmProvider {
  return () => ({
    name: 'mock',
    async *chat() {
      yield { type: 'done' as const, stopReason: 'stop' as const };
    },
  });
}

describe('server host services (todo, calendar, location)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function start(
    seed?: (dataDir: string) => void,
    desk: { abilities: string[]; onCall?: (call: WireMsg) => unknown; validate?: boolean } = { abilities: ['ui'] },
  ): Promise<{ server: RpServer; events: HostEvent[]; desktop: Client; sessionId: string; run: (code: string) => Promise<{ ok: boolean; returnValue?: unknown; error?: unknown }> }> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-host-services-'));
    const dataDir = path.join(tmpDir, 'server');
    seed?.(dataDir);
    const server = await createServer({ dataDir, host: '127.0.0.1', port: 0, serverName: 'Test', updates: false, speech: false, providerFactory: mockProviderFactory(), logger: silent });
    cleanups.push(async () => {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
    await server.engine.packs.install(createTempPack(tmpDir));
    const events: HostEvent[] = [];
    const emit = server.engine.hostEvents.emit.bind(server.engine.hostEvents);
    server.engine.hostEvents.emit = (e) => {
      events.push(e);
      emit(e);
    };
    const pair = parseServerPairPayload(server.pair({ grantAdmin: true }).qr);
    const desktop = new Client({ deviceId: 'desk', name: 'Desk', clientKind: 'desktop', abilities: desk.abilities, ...(desk.validate ? { validate: true } : {}) }, desk.onCall);
    cleanups.push(() => desktop.close());
    await desktop.connect(pair.endpoints[0]!, pair.code);
    const session = await desktop.rpc<{ id: string }>('sessions:create', { characterRef: REF });
    const run = async (code: string) =>
      (await desktop.rpc<{ result: { ok: boolean; returnValue?: unknown; error?: unknown } }>('sandbox:run', { packId: 'com.test.sample', characterId: 'aria', sessionId: session.id, code })).result;
    return { server, events, desktop, sessionId: session.id, run };
  }

  async function pairPhone(server: RpServer, abilities: string[], onCall?: (call: WireMsg) => unknown, id = 'phone-1', name = 'Pixel'): Promise<Client> {
    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new Client({ deviceId: id, name, clientKind: 'phone', abilities }, onCall);
    cleanups.push(() => phone.close());
    await phone.connect(pair.endpoints[0]!, pair.code);
    return phone;
  }

  it('implements every sdk.todo, sdk.calendar and sdk.location method the SDK declares', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-host-contract-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const settings = async () => ({ senses: { calendarSources: [] } }) as never;
    const ownCalendars = new OwnCalendarStore({ dir: path.join(dir, 'cal') });
    const handlers = buildServerHostHandlers({
      gateway: () => undefined,
      presence: new ServerPresenceProvider(() => undefined),
      secrets: new ServerSecretStore(path.join(dir, 'secrets.json')),
      files: new ServerFilesStore(path.join(dir, 'chars')),
      todo: new TodoStore({ dir: path.join(dir, 'todo'), emit: () => undefined, logger: silent }),
      calendar: serverCalendarHandler({ gateway: () => undefined, settings, ownCalendars, characterName: () => 'Aria', feedUrl: (t) => `https://x/calendar/${t}.ics`, logger: silent }),
      settings,
      packRoot: () => undefined,
      characterName: () => 'Aria',
      allowNotify: () => true,
      describeImage: async () => '',
      look: async () => ({}),
    });
    const ctx: ActionContext = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } };
    const registry = createStandardRegistry();
    for (const moduleId of ['todo', 'calendar', 'location']) {
      const handler = handlers.find((h) => h.moduleId === moduleId)!;
      for (const method of Object.keys(registry.get(moduleId)!.methods)) {
        const outcome = await Promise.resolve(handler.invoke(method, [] as Json[], ctx)).then(
          () => 'ok',
          (err: { code?: string }) => err.code,
        );
        expect(outcome, `${moduleId}.${method}`).not.toBe('CAPABILITY_UNKNOWN');
      }
    }
  });

  it('runs sdk.todo through the sandbox: upsert by id, update, complete, list order', async () => {
    const { run, events } = await start();
    const res = await run(`
      const a = await sdk.todo.add({ id: 'hearts', title: '20 more', locked: true });
      const again = await sdk.todo.add({ id: 'hearts', title: '19 more', locked: true });
      await sdk.todo.add({ id: 'later', title: 'Later', due: Date.parse('2030-01-01T00:00:00Z') });
      await sdk.todo.add({ id: 'soon', title: 'Soon', due: '2029-01-01T00:00:00Z' });
      const updated = await sdk.todo.update('hearts', { notes: 'keep going' });
      const cleared = await sdk.todo.update('hearts', { notes: null });
      const done = await sdk.todo.complete('soon');
      const open = (await sdk.todo.list({ open: true })).map((i) => i.id);
      const all = (await sdk.todo.list()).map((i) => i.id + ':' + i.status);
      const removed = await sdk.todo.remove('hearts');
      return { a, again, notes: updated.notes, cleared: 'notes' in cleared, done, open, all, removed };
    `);
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    expect(res.returnValue).toEqual({
      a: { id: 'hearts', created: true },
      again: { id: 'hearts', created: false },
      notes: 'keep going',
      cleared: false,
      done: { completed: true },
      open: ['later', 'hearts'],
      all: ['later:open', 'hearts:open', 'soon:done'],
      removed: { removed: true },
    });
    // The character's own changes raise nothing.
    expect(events.filter((e) => e.name.startsWith('todo-'))).toEqual([]);
  });

  it('syncs the to-do list to a phone and applies its tick with the device name', async () => {
    const { server, run, events } = await start();
    await run(`await sdk.todo.add({ id: 'water', title: 'Water', snooze: { maxTimes: 1, minutes: 10 } });`);
    const phone = await pairPhone(server, ['todo']);
    await phone.waitFor((f) => f.t === 'call' && f.ability === 'todo' && f.method === 'sync');
    expect(phone.calls.map((c) => `${c.ability}.${c.method}`).slice(0, 2)).toEqual(['todo.retain', 'todo.sync']);
    expect((phone.calls[1]!.args as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual(['water']);

    const snoozed = new Promise<HostEvent>((resolve) => {
      const emit = server.engine.hostEvents.emit;
      server.engine.hostEvents.emit = (e) => {
        if (e.name === 'todo-snoozed') resolve(e);
        emit(e);
      };
    });
    phone.event('todo-action', { characterRef: REF, id: 'water', action: 'snooze' });
    const e = await snoozed;
    expect(e.data).toMatchObject({ characterRef: REF, id: 'water', by: 'phone', device: 'Pixel', times: 1 });
    expect(typeof (e.data as { until?: unknown }).until).toBe('string');
    // A second snooze is past the rule: refused, and the phone's copy is sent again.
    const resent = phone.waitFor((f) => f.t === 'call' && f.ability === 'todo' && f.method === 'sync' && phone.calls.filter((c) => c.method === 'sync').length >= 3);
    phone.event('todo-action', { characterRef: REF, id: 'water', action: 'snooze' });
    await resent;
    expect(events.filter((x) => x.name === 'todo-snoozed')).toHaveLength(1);
  });

  it('keeps hidden events out of the client RPCs and the feed, and serves the feed over https', async () => {
    const { server, run, desktop } = await start();
    const res = await run(`
      const shown = await sdk.calendar.create({ title: 'Dinner', start: Date.parse('2030-05-01T18:00:00Z'), end: '2030-05-01T20:00:00Z' });
      const secret = await sdk.calendar.create({ title: 'Surprise', start: '2030-05-02T18:00:00Z', hidden: true });
      const upd = await sdk.calendar.update(shown.id, { description: 'Bring wine' });
      const list = await sdk.calendar.list();
      const feed = await sdk.calendar.feed();
      const week = await sdk.calendar.setWeek({ blocks: [{ day: 1, start: '09:00', end: '17:00', situation: 'work' }] });
      return { shown, secret, upd, list, feed, week, stored: await sdk.calendar.week() };
    `);
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    const v = res.returnValue as {
      shown: { id: string };
      upd: unknown;
      list: Array<{ title: string; start: string; calendar: string; hidden?: boolean }>;
      feed: { name: string; url: string; webcal: string; events: number };
      week: unknown;
      stored: { blocks: Array<{ id: string; label: string }>; situations: Array<{ id: string }> };
    };
    expect(v.upd).toEqual({ id: v.shown.id, updated: true });
    expect(v.list.map((e) => [e.title, e.start, e.calendar, e.hidden === true])).toEqual([
      ['Dinner', '2030-05-01T18:00:00.000Z', 'Aria (rpchat)', false],
      ['Surprise', '2030-05-02T18:00:00.000Z', 'Aria (rpchat)', true],
    ]);
    expect(v.week).toEqual({ blocks: 1, overrides: 0 });
    expect(v.stored.blocks[0]).toMatchObject({ id: '1-09:00', label: 'work' });
    expect(v.stored.situations).toEqual([{ id: 'work', label: 'work' }]);
    expect(v.feed.name).toBe('Aria (rpchat)');
    expect(v.feed.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/calendar\/[a-f0-9]{32}\.ics$/);
    expect(v.feed.webcal.startsWith('webcal://')).toBe(true);

    const listed = await desktop.rpc<Array<{ title: string }>>('calendar:list', REF);
    expect(listed.map((e) => e.title)).toEqual(['Dinner']);
    expect(await desktop.rpc('calendar:week', REF)).toMatchObject({ blocks: [{ situation: 'work' }] });
    const own = await desktop.rpc<Array<{ name: string; events: number; url: string }>>('senses:ownCalendars');
    expect(own).toMatchObject([{ name: 'Aria (rpchat)', events: 1, url: v.feed.url }]);
    // A hidden event cannot be edited or deleted from a client either.
    const hiddenId = (res.returnValue as { secret: { id: string } }).secret.id;
    await expect(desktop.rpc('calendar:update', REF, hiddenId, { title: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const ics = await (await fetch(v.feed.url)).text();
      expect(ics).toContain('SUMMARY:Dinner');
      expect(ics).toContain('DESCRIPTION:Bring wine');
      expect(ics).not.toContain('Surprise');
      expect((await fetch(v.feed.url.replace(/[a-f0-9]{32}/, '0'.repeat(32)))).status).toBe(404);
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
    expect(server.calendars.icsPath('com.test.sample', 'aria')).toMatch(/com\.test\.sample--aria\.ics$/);
  });

  it('pushes the own calendar to the phone and applies its edits and answers', async () => {
    const { server, run, events } = await start();
    await run(`await sdk.calendar.create({ title: 'Gym', start: Date.now() + 86_400_000, answers: [{ id: 'yes', label: 'On my way' }] });`);
    const phone = await pairPhone(server, ['calendar']);
    const sync = await phone.waitFor((f) => f.t === 'call' && f.ability === 'calendar' && f.method === 'sync');
    const ev = (sync.args as { events: Array<{ id: string; title: string }> }).events[0]!;
    expect(ev.title).toBe('Gym');

    phone.event('calendar-answer', { characterRef: REF, eventId: ev.id, answerId: 'yes' });
    phone.event('calendar-edit', { characterRef: REF, kind: 'event', id: ev.id, change: { remove: true } });
    await phone.waitFor((f) => f.t === 'call' && f.ability === 'calendar' && f.method === 'remove');
    expect(events.find((e) => e.name === 'calendar-answer')?.data).toMatchObject({ characterRef: REF, eventId: ev.id, id: 'yes', label: 'On my way', title: 'Gym', by: 'phone', device: 'Pixel' });
    expect(events.find((e) => e.name === 'calendar-deleted')?.data).toMatchObject({ characterRef: REF, eventId: ev.id, title: 'Gym', by: 'phone', device: 'Pixel' });
    expect(await server.calendars.list({ packId: 'com.test.sample', characterId: 'aria', characterName: 'Aria' })).toEqual([]);
  });

  it('app.allowDeleteCalendarEvents / allowRemoveTodos: refused for desktops and phones, sent back to the phone', async () => {
    const policy = { version: 1, app: { allowDeleteCalendarEvents: false, allowRemoveTodos: false } };
    const { server, run, events, desktop } = await start((dir) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy));
    });
    await run(`await sdk.todo.add({ id: 'water', title: 'Water' }); await sdk.calendar.create({ title: 'Gym', start: Date.now() + 86_400_000 });`);
    const [ev] = await desktop.rpc<Array<{ id: string }>>('calendar:list', REF);

    // The desktop: delete and decline are refused; ticking and editing still work.
    await expect(desktop.rpc('calendar:remove', REF, ev!.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(desktop.rpc('todo:remove', REF, 'water')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(desktop.rpc('todo:act', REF, 'water', 'decline')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await desktop.rpc('calendar:update', REF, ev!.id, { title: 'Gym (late)' });

    // The phone is told, so it hides the buttons.
    const phone = await pairPhone(server, ['todo', 'calendar', 'policy'], (call) => (call.ability === 'policy' ? {} : undefined));
    const applied = await phone.waitFor((f) => f.t === 'call' && f.ability === 'policy' && f.method === 'apply');
    expect((applied.args as { policy: Record<string, unknown> }).policy).toMatchObject({ allowDeleteCalendarEvents: false, allowRemoveTodos: false });
    await phone.waitFor((f) => f.t === 'call' && f.ability === 'calendar' && f.method === 'sync');

    // A phone that deletes anyway gets the event back; the character hears nothing.
    phone.event('calendar-edit', { characterRef: REF, kind: 'event', id: ev!.id, change: { remove: true } });
    const back = await phone.waitFor((f) => f.t === 'call' && f.ability === 'calendar' && f.method === 'upsert');
    expect((back.args as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual([ev!.id]);
    expect(events.some((e) => e.name === 'calendar-deleted' || (e.name === 'calendar-edit' && (e.data as { by?: string }).by === 'phone'))).toBe(false);

    // A phone's decline is refused and its copy of the list is sent again.
    const syncs = phone.calls.filter((c) => c.ability === 'todo' && c.method === 'sync').length;
    phone.event('todo-action', { characterRef: REF, id: 'water', action: 'decline' });
    await phone.waitFor(() => phone.calls.filter((c) => c.ability === 'todo' && c.method === 'sync').length > syncs);
    expect(events.some((e) => e.name === 'todo-declined')).toBe(false);
    expect((await server.todo.list(REF)).items.find((i) => i.id === 'water')?.status).toBe('open');
    expect(await server.calendars.list({ packId: 'com.test.sample', characterId: 'aria', characterName: 'Aria' })).toHaveLength(1);
  });

  it('keeps a notification with buttons in the conversation, and saves the first answer from the phone', async () => {
    const { server, run, events, desktop, sessionId } = await start();
    const phone = await pairPhone(server, ['notifications'], () => ({}));
    // Shown on the phone, and kept in the chat as a card.
    const shown = (await run(`return await sdk.ui.notify('Gym?', 'Coming tonight?', { device: 'phone', actions: [{ id: 'yes', label: "I'm in" }, { id: 'no', label: "Can't" }] });`)).returnValue as { notificationId: string };
    const show = phone.calls.find((c) => c.ability === 'notifications' && c.method === 'show')!;
    expect((show.args as { id: string; title: string }).id).toBe(shown.notificationId);
    const card = async () => (await desktop.rpc<Array<{ id: string; content: string; buttons?: unknown[]; notification?: { chosen?: { id: string; by: string } } }>>('sessions:messages', sessionId)).find((m) => m.notification);
    const before = await card();
    expect(before?.buttons).toHaveLength(2);

    // A tap on the card's button in the phone's chat answers it, once.
    phone.event('button', { messageId: before!.id, buttonId: 'yes' });
    await vi.waitFor(async () => expect((await card())?.notification?.chosen).toMatchObject({ id: 'yes', by: 'phone' }));
    const after = await card();
    expect(after?.buttons).toBeUndefined();
    expect(after?.content).toContain("> I'm in");
    expect(events.filter((e) => e.name === 'notify-action')).toHaveLength(1);
    expect(events.find((e) => e.name === 'notify-action')?.data).toMatchObject({ id: 'yes', notificationId: shown.notificationId, by: 'phone', device: 'Pixel' });
    phone.event('button', { messageId: before!.id, buttonId: 'no' });
    await expect(desktop.rpc('chat:tapButton', sessionId, before!.id, 'no')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(events.filter((e) => e.name === 'notify-action')).toHaveLength(1);
  });

  it("turns a phone tap on a chat message's button into message-button for the character", async () => {
    const { server, run, events, desktop, sessionId } = await start();
    const phone = await pairPhone(server, ['chat']);
    await run(`await sdk.chat.say('Pick one', { buttons: [{ id: 'a', label: 'Apples' }] });`);
    const msg = (await desktop.rpc<Array<{ id: string; buttons?: unknown[] }>>('sessions:messages', sessionId)).find((m) => m.buttons?.length);
    phone.event('button', { messageId: msg!.id, buttonId: 'a' });
    await vi.waitFor(() => expect(events.some((e) => e.name === 'message-button')).toBe(true));
    expect(events.find((e) => e.name === 'message-button')?.data).toMatchObject({ characterRef: REF, kind: 'companion', channel: 'Pixel', id: 'a', label: 'Apples', messageId: msg!.id });
  });

  it("sets the phone's widget, and turns its tap into message-button for that character only", async () => {
    const { server, run, events } = await start();
    const phone = await pairPhone(server, ['widget'], (call) => (call.method === 'set' ? { placed: true, shown: true } : { cleared: true }));
    const set = (await run(`return await sdk.phone.widget.set({ title: 'Aria', line: 'Water. Now.', tapAction: { buttonId: 'drank', label: 'Done' }, until: Date.now() + 3600000, discreet: { title: 'Reminder' } });`)).returnValue as { widgetId: string; placed: boolean };
    expect(set).toMatchObject({ placed: true, shown: true, device: 'phone' });
    const call = phone.calls.find((c) => c.ability === 'widget' && c.method === 'set')!;
    expect(call.args).toMatchObject({ characterRef: REF, widgetId: set.widgetId, title: 'Aria', line: 'Water. Now.', tap: { buttonId: 'drank' }, discreet: { title: 'Reminder' } });
    expect(typeof (call.args as { until: unknown }).until).toBe('number');
    phone.event('notify-action', { notificationId: set.widgetId, actionId: 'drank' });
    await vi.waitFor(() => expect(events.some((e) => e.name === 'message-button')).toBe(true));
    expect(events.find((e) => e.name === 'message-button')?.data).toMatchObject({ characterRef: REF, kind: 'companion', channel: 'Pixel', id: 'drank', label: 'Done', messageId: set.widgetId });
    // The same tap delivered again as new events (a launcher firing the click three times) counts once.
    phone.event('notify-action', { notificationId: set.widgetId, actionId: 'drank' });
    phone.event('notify-action', { notificationId: set.widgetId, actionId: 'drank' });
    await new Promise((r) => setTimeout(r, 300));
    expect(events.filter((e) => e.name === 'message-button')).toHaveLength(1);
    expect((await run(`return await sdk.phone.widget.clear();`)).returnValue).toMatchObject({ cleared: true });
    const bad = await run(`try { await sdk.phone.widget.set({ tapAction: { buttonId: 'x' } }); } catch (e) { return e.code; }`);
    expect(bad.returnValue).toBe('INVALID_ARGUMENT');
  });

  it('floods the phone with windows, plays a PiP, closes them, and turns a tap into media-closed', async () => {
    const { server, run, events } = await start();
    const answers = (call: WireMsg): unknown => {
      const args = (call as unknown as { args: Record<string, unknown> }).args;
      if (call.ability === 'overlay' && call.method === 'show') return { id: args['id'], durationMs: args['durationMs'], clamped: false, opacity: args['opacity'] };
      if (call.ability === 'pip' && call.method === 'show') return { id: args['id'], muted: args['muted'] };
      return { hidden: true };
    };
    const phone = await pairPhone(server, ['overlay', 'pip', 'audio'], answers);
    const root = server.engine.packs.getLoaded('com.test.sample').root;
    fs.writeFileSync(path.join(root, 'water.png'), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.alloc(64, 2));
    type Call = { ability: string; method: string; args: Record<string, unknown> };
    const calls = () => phone.calls as unknown as Call[];

    const flood = await run(`return await sdk.phone.flood({ items: ['water.png', { asset: 'clip.mp4', position: 'top-right', width: 0.4 }], durationMs: 8000 });`);
    expect(flood.ok, JSON.stringify(flood.error)).toBe(true);
    const items = (flood.returnValue as { items: Array<{ id: string; kind: string; device: string }> }).items;
    expect(items.map((i) => i.kind)).toEqual(['image', 'video']);
    const shows = calls().filter((c) => c.ability === 'overlay' && c.method === 'show');
    expect(shows[0]!.args).toMatchObject({ placement: { position: 'random' }, durationMs: 8000, characterRef: REF });
    expect(shows[1]!.args).toMatchObject({ video: true, placement: { position: 'top-right', width: 0.4 } });

    const pip = await run(`return await sdk.phone.pip('clip.mp4', { muted: false });`);
    expect(pip.ok, JSON.stringify(pip.error)).toBe(true);
    expect(pip.returnValue).toMatchObject({ kind: 'video', muted: false, asset: 'clip.mp4' });
    expect(calls().find((c) => c.ability === 'pip')!.args).toMatchObject({ muted: false, loop: true });

    // The user taps the first window away: the pack hears media-closed for that handle.
    phone.event('host-event', { eventName: 'media-closed', data: { phoneMedia: shows[0]!.args['id'], reason: 'click' } });
    await vi.waitFor(() => expect(events.filter((e) => e.name === 'media-closed')).toHaveLength(1));
    expect(events.find((e) => e.name === 'media-closed')!.data).toMatchObject({ mediaId: items[0]!.id, asset: 'water.png', packId: 'com.test.sample', kind: 'image', reason: 'click', device: 'Pixel' });

    // close() takes one window down, closeAll() all of the character's.
    await run(`await sdk.media.close(${JSON.stringify(items[1]!.id)});`);
    expect(calls().filter((c) => c.method === 'hide').at(-1)).toMatchObject({ ability: 'overlay', args: { id: shows[1]!.args['id'] } });
    await run(`await sdk.media.close(${JSON.stringify((pip.returnValue as { id: string }).id)});`);
    expect(calls().filter((c) => c.method === 'hide').at(-1)).toMatchObject({ ability: 'pip' });
    const all = await run(`await sdk.media.closeAll();`);
    expect(all.ok, JSON.stringify(all.error)).toBe(true);
    expect(calls().filter((c) => c.method === 'hide').at(-1)).toMatchObject({ ability: 'overlay', args: { characterRef: REF } });
    expect(phone.dropped).toEqual([]);
  });

  describe('pack widgets on the phone (sdk.widgets phone)', () => {
    type Call = { ability: string; method: string; args: Record<string, unknown> };
    const packCalls = (c: Client): Call[] => (c.calls as unknown as Call[]).filter((x) => x.ability === 'widget' && x.method.startsWith('pack'));
    /** A phone that keeps nothing between connections and shows what it gets on a placed widget. */
    const phoneAnswers = (call: WireMsg): unknown => {
      if (call.method === 'packRetain') return { have: [] };
      if (call.method === 'packSet') return { shown: true, placed: true };
      return { removed: true };
    };

    it('shows a phone-only widget on the phone alone, updates it in part, lists and closes it', async () => {
      const { server, run, desktop } = await start(undefined, { abilities: ['ui', 'widgets'] });
      const phone = await pairPhone(server, ['widget'], phoneAnswers);
      fs.writeFileSync(path.join(server.engine.packs.getLoaded('com.test.sample').root, 'water.png'), Buffer.alloc(64, 1));
      const shown = await run(`return await sdk.widgets.show({ id: 'water', phone: {
        title: 'Water', picture: 'water.png', lines: ['Two more today', ''], accent: '#0af',
        progress: [{ value: 12, max: 8, label: '6 of 8' }],
        buttons: [{ id: 'drank', label: 'Drank one' }, { id: 'skip', label: 'Not now', message: { skip: true } }],
        discreet: { title: 'Reminder' } } });`);
      expect(shown.ok, JSON.stringify(shown.error)).toBe(true);
      expect(shown.returnValue).toEqual({ id: 'water', title: 'Water', phone: { shown: true, placed: true, device: 'Pixel' } });
      // No desktop window for a widget without html.
      expect(desktop.calls.filter((c) => c.ability === 'widgets')).toEqual([]);
      const set = packCalls(phone).find((c) => c.method === 'packSet')!;
      expect(set.args).toMatchObject({
        characterRef: REF,
        key: 'water',
        title: 'Water',
        lines: ['Two more today'],
        accent: '#00AAFF',
        progress: [{ permille: 1000, label: '6 of 8' }],
        buttons: [{ id: 'drank', label: 'Drank one' }, { id: 'skip', label: 'Not now' }],
        discreet: { title: 'Reminder' },
      });
      expect(String(set.args['id'])).toMatch(/^pw:/);
      // The picture goes by blob, with its hash so a phone that has it does not fetch it again.
      expect(set.args['picture']).toMatchObject({ sha: expect.stringMatching(/^[0-9a-f]{64}$/), blob: expect.stringMatching(/^asset:/) });
      // The share is served over HTTPS too, to that phone only, and never cached.
      const base = parseServerPairPayload(server.pair().qr).endpoints[0]!.replace(/^wss:/, 'https:').replace(/\/ws$/, '');
      const shareUrl = `${base}/blob/${encodeURIComponent(String((set.args['picture'] as { blob: string }).blob))}`;
      const share = await httpsGet(shareUrl, { Authorization: `Bearer ${phone.token}`, Range: 'bytes=0-9' });
      expect(share.status).toBe(206);
      expect(share.headers['content-range']).toBe('bytes 0-9/64');
      expect(share.headers['cache-control']).toBe('private, no-store');
      expect(share.body).toEqual(Buffer.alloc(10, 1));
      expect((await httpsGet(shareUrl, { Authorization: `Bearer ${desktop.token}` })).status).toBe(404);
      // A button's message stays on the server.
      expect(JSON.stringify(set.args)).not.toContain('skip":true');

      const updated = await run(`return await sdk.widgets.update('water', { phone: { lines: ['One more'], progress: null } });`);
      expect(updated.returnValue).toEqual({ phone: { shown: true, placed: true, device: 'Pixel' } });
      const sets = packCalls(phone).filter((c) => c.method === 'packSet');
      expect(sets).toHaveLength(2);
      expect(sets[1]!.args).toMatchObject({ id: set.args['id'], title: 'Water', lines: ['One more'] });
      expect(sets[1]!.args['progress']).toBeUndefined();
      expect(Number(sets[1]!.args['rev'])).toBeGreaterThan(Number(set.args['rev']));
      // A phone-only widget has no window to change.
      expect((await run(`try { await sdk.widgets.update('water', { title: 'x', phone: { title: 'y' } }); } catch (e) { return e.code; }`)).returnValue).toBe('INVALID_ARGUMENT');

      expect((await run(`return await sdk.widgets.list();`)).returnValue).toEqual([{ id: 'water', title: 'Water', phone: true }]);
      await run(`await sdk.widgets.close('water');`);
      expect(packCalls(phone).at(-1)).toMatchObject({ method: 'packRemove', args: { id: set.args['id'] } });
      expect(desktop.calls.filter((c) => c.ability === 'widgets').map((c) => c.method)).toEqual(['list']);
      expect((await run(`return await sdk.widgets.list();`)).returnValue).toEqual([]);
    });

    it('keeps the window on the desktop and the phone version on the phone', async () => {
      const desk = (call: WireMsg): unknown => {
        const [spec] = (call.args as { args: Array<Record<string, unknown>> }).args;
        return call.method === 'show' ? { id: spec!['id'], title: spec!['title'] } : null;
      };
      const { server, run, desktop } = await start(undefined, { abilities: ['ui', 'widgets'], onCall: desk });
      const phone = await pairPhone(server, ['widget'], phoneAnswers);
      const shown = await run(`return await sdk.widgets.show({ title: 'Timer', html: '<p>5:00</p>', phone: { title: 'Timer', lines: ['5 minutes'] } });`);
      const id = (shown.returnValue as { id: string }).id;
      expect(shown.returnValue).toMatchObject({ id: expect.any(String), title: 'Timer', phone: { shown: true, placed: true } });
      const show = desktop.calls.find((c) => c.ability === 'widgets' && c.method === 'show')!;
      // The desktop gets the window only, under the id the phone has too.
      expect((show.args as { args: Array<Record<string, unknown>> }).args[0]).toEqual({ id, title: 'Timer', html: '<p>5:00</p>' });
      expect(packCalls(phone).find((c) => c.method === 'packSet')!.args).toMatchObject({ key: id, lines: ['5 minutes'] });

      await run(`await sdk.widgets.update(${JSON.stringify(id)}, { postMessage: { left: 240 }, phone: { lines: ['4 minutes'] } });`);
      const update = desktop.calls.filter((c) => c.ability === 'widgets' && c.method === 'update').at(-1)!;
      expect((update.args as { args: unknown[] }).args).toEqual([id, { postMessage: { left: 240 } }]);
      expect(packCalls(phone).at(-1)!.args).toMatchObject({ lines: ['4 minutes'] });
      // phone: null takes it off the phone only.
      await run(`await sdk.widgets.update(${JSON.stringify(id)}, { phone: null });`);
      expect(packCalls(phone).at(-1)!.method).toBe('packRemove');
      expect(desktop.calls.filter((c) => c.ability === 'widgets' && c.method === 'update')).toHaveLength(1);
      // A desktop widget gains a phone version by update, and close takes both down.
      await run(`await sdk.widgets.update(${JSON.stringify(id)}, { phone: { title: 'Again' } });`);
      expect(packCalls(phone).at(-1)!.args).toMatchObject({ key: id, title: 'Again' });
      await run(`await sdk.widgets.closeAll();`);
      expect(packCalls(phone).at(-1)!.method).toBe('packRemove');
      expect(desktop.calls.filter((c) => c.ability === 'widgets').at(-1)!.method).toBe('closeAll');
      // Showing the id again without phone takes the old phone version away.
      await run(`await sdk.widgets.show({ id: 'n', html: '<p>', phone: { title: 'N' } });`);
      const removes = packCalls(phone).filter((c) => c.method === 'packRemove').length;
      await run(`await sdk.widgets.show({ id: 'n', html: '<p>2' });`);
      expect(packCalls(phone).filter((c) => c.method === 'packRemove')).toHaveLength(removes + 1);
    });

    it('checks the phone version against its limits', async () => {
      const { run } = await start();
      const code = async (phone: string): Promise<unknown> => (await run(`try { await sdk.widgets.show({ id: 'x', phone: ${phone} }); return 'ok'; } catch (e) { return e.code; }`)).returnValue;
      expect(await code(`{ lines: ['a', 'b', 'c', 'd', 'e'] }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'x'.repeat(61) }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ lines: ['x'.repeat(121)] }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'a', buttons: [{ id: 'has space', label: 'x' }] }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'a', buttons: [1, 2, 3, 4, 5].map((i) => ({ id: 'b' + i, label: 'B' })) }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ progress: [1, 2, 3, 4].map((v) => ({ value: v })) }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'a', accent: 'pink' }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'a', colour: '#fff' }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ discreet: { title: 'only' } }`)).toBe('INVALID_ARGUMENT');
      expect(await code(`{ title: 'a', picture: 'missing.png' }`)).toBe('NOT_FOUND');
      // No phone connected: kept, and pending until one is.
      expect((await run(`return (await sdk.widgets.show({ id: 'ok', phone: { title: 'a' } })).phone;`)).returnValue).toEqual({ shown: false, placed: false, pending: true });
      expect((await run(`try { await sdk.widgets.update('ok', { postMessage: 1 }); } catch (e) { return e.code; }`)).returnValue).toBe('INVALID_ARGUMENT');
      // At most 8 per character; showing one again is no new one.
      const cap = await run(`for (let i = 1; i < 8; i++) await sdk.widgets.show({ id: 'w' + i, phone: { title: 'a' } });
        await sdk.widgets.show({ id: 'ok', phone: { title: 'b' } });
        try { await sdk.widgets.show({ id: 'w8', phone: { title: 'a' } }); return 'ok'; } catch (e) { return e.code; }`);
      expect(cap.returnValue).toBe('INVALID_ARGUMENT');
    });

    it('brings a phone that was offline up to date, skips what it has, and forgets everything at Stop', async () => {
      const { server, run } = await start();
      await run(`await sdk.widgets.show({ id: 'a', phone: { title: 'A' } }); await sdk.widgets.show({ id: 'b', phone: { title: 'B' } });`);
      const phone = await pairPhone(server, ['widget'], phoneAnswers);
      await vi.waitFor(() => expect(packCalls(phone).filter((c) => c.method === 'packSet')).toHaveLength(2));
      const [retain, ...sets] = packCalls(phone);
      expect(retain!.method).toBe('packRetain');
      const keep = retain!.args['keep'] as Array<{ id: string; rev: number }>;
      expect(keep).toHaveLength(2);
      expect(sets.map((c) => c.args['key'])).toEqual(['a', 'b']);

      // A phone that already has both at these versions gets nothing more.
      const second = await pairPhone(server, ['widget'], (call) => (call.method === 'packRetain' ? { have: (call.args as { keep: Array<{ id: string }> }).keep.map((k) => k.id) } : phoneAnswers(call)), 'phone-2', 'Tablet');
      await vi.waitFor(() => expect(packCalls(second).map((c) => c.method)).toEqual(['packRetain']));
      await new Promise((r) => setTimeout(r, 200));
      expect(packCalls(second).map((c) => c.method)).toEqual(['packRetain']);

      phone.event('safe-stop', { source: 'app' });
      await vi.waitFor(async () => expect((await run(`return await sdk.widgets.list().catch(() => 'none');`)).returnValue).toBe('none'));
      const third = await pairPhone(server, ['widget'], phoneAnswers, 'phone-3', 'Old');
      await vi.waitFor(() => expect(packCalls(third).map((c) => c.method)).toEqual(['packRetain']));
      expect(packCalls(third)[0]!.args).toEqual({ keep: [] });
    });

    it('syncs on the new connection when the phone reconnects in the middle of a sync', async () => {
      const { server, run } = await start();
      await run(`await sdk.widgets.show({ id: 'today', phone: { title: 'Today' } });`);
      // The first connection gets packRetain and is replaced before it answers (the phone connected twice).
      const first = await pairPhone(server, ['widget'], (call) => (call.method === 'packRetain' ? new Promise(() => undefined) : phoneAnswers(call)));
      await vi.waitFor(() => expect(packCalls(first).map((c) => c.method)).toEqual(['packRetain']));
      const again = await pairPhone(server, ['widget'], phoneAnswers);
      // Well inside the 30 s call timeout: the old connection's call fails at once and the new one syncs.
      await vi.waitFor(() => expect(packCalls(again).map((c) => c.method)).toEqual(['packRetain', 'packSet']), { timeout: 3000 });
      expect(packCalls(again)[1]!.args['key']).toBe('today');
    });

    it("turns a tap on a phone widget's button into widget-message for that character, once per tap", async () => {
      const { server, run, events } = await start();
      const phone = await pairPhone(server, ['widget'], phoneAnswers);
      await run(`await sdk.widgets.show({ id: 'water', phone: { title: 'Water', buttons: [{ id: 'drank', label: 'Drank' }, { id: 'skip', label: 'Skip', message: { skip: true } }] } });`);
      const id = String(packCalls(phone).find((c) => c.method === 'packSet')!.args['id']);
      phone.event('notify-action', { notificationId: id, actionId: 'drank' });
      phone.event('notify-action', { notificationId: id, actionId: 'drank' });
      phone.event('notify-action', { notificationId: id, actionId: 'skip' });
      phone.event('notify-action', { notificationId: id, actionId: 'gone' });
      phone.event('notify-action', { notificationId: 'pw:nope', actionId: 'drank' });
      await vi.waitFor(() => expect(events.filter((e) => e.name === 'widget-message')).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 300));
      const got = events.filter((e) => e.name === 'widget-message').map((e) => e.data);
      expect(got).toEqual([
        { widgetId: 'water', message: { button: 'drank' }, characterRef: REF, by: 'phone', device: 'Pixel' },
        { widgetId: 'water', message: { skip: true }, characterRef: REF, by: 'phone', device: 'Pixel' },
      ]);
      // Taps on a phone widget are never notify-action.
      expect(events.some((e) => e.name === 'notify-action')).toBe(false);
    });

    it('reports a phone that refuses the widget for this character (its "Home screen widget" switch)', async () => {
      const { server, run } = await start();
      await pairPhone(server, ['widget'], (call) => {
        if (call.method === 'packSet') throw Object.assign(new Error('widget is switched off for this character'), { code: 'PERMISSION_DENIED', details: { reason: 'ability-off' } });
        return phoneAnswers(call);
      });
      const r = await run(`return await sdk.widgets.show({ id: 'w', phone: { title: 'W' } });`);
      expect(r.returnValue).toEqual({ id: 'w', title: 'W', phone: { shown: false, placed: false, reason: 'ability-off', device: 'Pixel' } });
    });
  });

  describe('widget pictures from the character home (sdk.widgets assetUrl, {{asset:home:…}})', () => {
    const homeOf = (server: RpServer, ref = REF) => serverCharacterHomeDir(path.join(server.dataDir, 'characters'), ref);
    /** Stand-in picture bytes: only the name and the bytes matter here. */
    const png = (): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 180)]);
    const seedHome = (server: RpServer) => {
      fs.mkdirSync(path.join(homeOf(server), 'images'), { recursive: true });
      fs.writeFileSync(path.join(homeOf(server), 'images', 'a.png'), png());
      fs.writeFileSync(path.join(homeOf(server), 'images', 'b.gif'), 'GIF89a');
      // Another character's picture, which aria may not name.
      fs.mkdirSync(path.join(homeOf(server, 'com.test.sample/other'), 'images'), { recursive: true });
      fs.writeFileSync(path.join(homeOf(server, 'com.test.sample/other'), 'images', 'secret.png'), png());
    };
    const desk = (calls: WireMsg[]) => ({
      abilities: ['ui', 'widgets'],
      validate: true,
      onCall: (call: WireMsg) => {
        calls.push(call);
        const args = (call as { args?: { args?: unknown[] } }).args?.args ?? [];
        if (call.method === 'assetUrl') return `rp-asset://home-0123456789ab/${String(args[0]).replace(/^home:/, '')}`;
        if (call.method === 'show') return { id: 'feed' };
        return null;
      },
    });

    it('asks the desktop for the URL of a file in the calling character home, and only that', async () => {
      const calls: WireMsg[] = [];
      const { server, run, desktop } = await start(undefined, desk(calls));
      seedHome(server);
      const ok = await run(`return [
        await sdk.widgets.assetUrl({ source: 'home', path: 'images/a.png', kind: 'image', mime: 'image/png', bytes: 1 }),
        await sdk.widgets.assetUrl('home:images/b.gif'),
        await sdk.widgets.assetUrl('home:images/missing.png'),
      ];`);
      expect(ok.ok).toBe(true);
      // The desktop's URL, tagged with the client-neutral one the phone resolves.
      expect(ok.returnValue).toEqual([
        'rp-asset://home-0123456789ab/images/a.png#rpchat-asset://home/images/a.png',
        'rp-asset://home-0123456789ab/images/b.gif#rpchat-asset://home/images/b.gif',
        null,
      ]);
      // The desktop got the normalised ref and the caller; nothing for a missing file.
      expect(desktop.dropped).toEqual([]);
      const asked = calls.filter((c) => c.method === 'assetUrl') as unknown as Array<{ ability: string; args: { args: unknown[]; context: { characterId: string } } }>;
      expect(asked.map((c) => [c.ability, c.args.args, c.args.context.characterId])).toEqual([
        ['widgets', ['home:images/a.png'], 'aria'],
        ['widgets', ['home:images/b.gif'], 'aria'],
      ]);
      for (const bad of ["'home:../../com.test.sample%2Fother/home/images/secret.png'", "'home:images/../../x.png'"]) {
        const r = await run(`return await sdk.widgets.assetUrl(${bad});`);
        expect(r.ok, bad).toBe(false);
        expect(JSON.stringify(r.error), bad).toMatch(/PATH_ESCAPE|INVALID_ARGUMENT|Unsafe|unsafe/);
      }
      // The old blur / maxSize options are refused, pointing at CSS blur.
      for (const old of ['{ blur: 24 }', '{ maxSize: 256 }']) {
        const r = await run(`return await sdk.widgets.assetUrl('home:images/a.png', ${old});`);
        expect(r.ok, old).toBe(false);
        expect(JSON.stringify(r.error), old).toMatch(/INVALID_ARGUMENT/);
        expect(JSON.stringify(r.error), old).toMatch(/filter: blur/);
      }
      expect(calls.filter((c) => c.method === 'assetUrl')).toHaveLength(2);
    });

    it('is the client-neutral URL with no desktop that draws widgets', async () => {
      const { server, run } = await start();
      seedHome(server);
      fs.writeFileSync(path.join(server.engine.packs.getLoaded('com.test.sample').root, 'my pic.png'), png());
      expect((await run(`return [await sdk.widgets.assetUrl('home:images/a.png'), await sdk.widgets.assetUrl('my pic.png'), await sdk.widgets.assetUrl('home:images/nope.png')];`)).returnValue).toEqual([
        'rpchat-asset://home/images/a.png',
        'rpchat-asset://pack/my%20pic.png',
        null,
      ]);
    });

    describe('pages on the phone (phone.page)', () => {
      type Call = { ability: string; method: string; args: Record<string, unknown> };
      const widgetCalls = (c: Client, prefix = ''): Call[] => (c.calls as unknown as Call[]).filter((x) => x.ability === 'widget' && x.method.startsWith(prefix));
      const phoneAnswers = (call: WireMsg): unknown => {
        if (call.method === 'packRetain' || call.method === 'pageRetain') return { have: [] };
        if (call.method === 'packSet') return { shown: true, placed: true };
        if (call.method === 'pagePost') return { open: true };
        return { ok: true };
      };
      const deskArgs = (c: WireMsg): unknown[] => (c as unknown as { args: { args: unknown[] } }).args.args;

      it('keeps the page with the widget, rewrites its assets for the phone, and carries messages both ways', async () => {
        const calls: WireMsg[] = [];
        const { server, run, events, desktop } = await start(undefined, desk(calls));
        seedHome(server);
        fs.writeFileSync(path.join(server.engine.packs.getLoaded('com.test.sample').root, 'water.png'), png());
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        const html = '<img src="{{asset:home:images/a.png}}"><img src="{{ asset: water.png }}"><script>parent.postMessage({ kind: "feed", action: "ready" }, "*")</script>';
        const shown = await run(`return await sdk.widgets.show({ id: 'feed', title: 'Feed', html: ${JSON.stringify(html)}, phone: { page: true } });`);
        expect(shown.ok, JSON.stringify(shown.error)).toBe(true);
        expect(shown.returnValue).toMatchObject({ phone: { shown: true, placed: true, device: 'Pixel' } });
        // The desktop gets its window as before; the phone the card (titled from the widget) and the page.
        expect(deskArgs(calls.find((c) => c.method === 'show')!)[0]).toEqual({ id: 'feed', title: 'Feed', html });
        const card = widgetCalls(phone, 'packSet')[0]!;
        expect(card.args).toMatchObject({ key: 'feed', title: 'Feed', page: true });
        const page = widgetCalls(phone, 'pageSet')[0]!;
        expect(page.args).toMatchObject({ characterRef: REF, id: card.args['id'], key: 'feed', title: 'Feed', who: 'Aria' });
        expect(page.args['html']).toBe('<img src="rpchat-asset://home/images/a.png"><img src="rpchat-asset://pack/water.png"><script>parent.postMessage({ kind: "feed", action: "ready" }, "*")</script>');
        expect(page.args['width']).toBeUndefined();

        // The page asks for its data; the pack answers with a URL from assetUrl (the desktop's, tagged).
        phone.event('widget-page-message', { id: card.args['id'], message: { kind: 'feed', action: 'ready' } });
        await vi.waitFor(() => expect(events.filter((e) => e.name === 'widget-message')).toHaveLength(1));
        expect(events.find((e) => e.name === 'widget-message')!.data).toEqual({ widgetId: 'feed', message: { kind: 'feed', action: 'ready' }, characterRef: REF, by: 'phone', device: 'Pixel' });
        const posted = await run(`const url = await sdk.widgets.assetUrl('home:images/a.png');
          await sdk.widgets.update('feed', { postMessage: { posts: [{ id: 'p1', url, html: '<img src="' + url + '">' }], neutral: 'rpchat-asset://pack/water.png' } });`);
        expect(posted.ok, JSON.stringify(posted.error)).toBe(true);
        const post = widgetCalls(phone, 'pagePost').at(-1)!;
        expect(post.args).toEqual({ id: card.args['id'], message: { posts: [{ id: 'p1', url: 'rpchat-asset://home/images/a.png', html: '<img src="rpchat-asset://home/images/a.png">' }], neutral: 'rpchat-asset://pack/water.png' } });
        // The desktop gets its own URLs: the tagged one as it was, the neutral one made the desktop's.
        const deskPost = deskArgs(calls.filter((c) => c.method === 'update').at(-1)!);
        expect(deskPost[1]).toEqual({
          postMessage: {
            posts: [{ id: 'p1', url: 'rp-asset://home-0123456789ab/images/a.png#rpchat-asset://home/images/a.png', html: '<img src="rp-asset://home-0123456789ab/images/a.png#rpchat-asset://home/images/a.png">' }],
            neutral: 'rp-asset://home-0123456789ab/water.png#rpchat-asset://pack/water.png',
          },
        });

        // New HTML reaches both; the page gets a newer version.
        await run(`await sdk.widgets.update('feed', { html: '<p>{{asset:home:images/b.gif}}</p>' });`);
        const again = widgetCalls(phone, 'pageSet').at(-1)!;
        expect(again.args['html']).toBe('<p>rpchat-asset://home/images/b.gif</p>');
        expect(Number(again.args['rev'])).toBeGreaterThan(Number(page.args['rev']));
        expect(deskArgs(calls.filter((c) => c.method === 'update').at(-1)!)[1]).toEqual({ html: '<p>{{asset:home:images/b.gif}}</p>' });
        await run(`await sdk.widgets.navigate('feed', { html: '<p>two</p>', transition: 'slide' });`);
        expect(widgetCalls(phone, 'pageSet').at(-1)!.args['html']).toBe('<p>two</p>');
        expect(calls.filter((c) => c.method === 'navigate')).toHaveLength(1);

        // A message for a page that is gone, or too big, raises nothing.
        phone.event('widget-page-message', { id: 'pw:nope', message: { a: 1 } });
        phone.event('widget-page-message', { id: card.args['id'], message: { big: 'x'.repeat(20_000) } });
        await new Promise((r) => setTimeout(r, 200));
        expect(events.filter((e) => e.name === 'widget-message')).toHaveLength(1);
        expect((await run(`try { await sdk.widgets.update('feed', { postMessage: 'x'.repeat(20000) }); } catch (e) { return e.code; }`)).returnValue).toBe('INVALID_ARGUMENT');

        // The page goes; the card and the window stay.
        await run(`await sdk.widgets.update('feed', { phone: { page: null } });`);
        expect(widgetCalls(phone).at(-1)!).toMatchObject({ method: 'pageRemove', args: { id: card.args['id'] } });
        expect(widgetCalls(phone, 'packSet').at(-1)!.args['page']).toBeUndefined();
        // Every call the phone got was a valid frame.
        expect(phone.dropped).toEqual([]);
        expect(desktop.dropped).toEqual([]);
      });

      it('shows a phone-only page with no desktop window', async () => {
        const calls: WireMsg[] = [];
        const { server, run } = await start(undefined, desk(calls));
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        const r = await run(`return await sdk.widgets.show({ id: 'game', html: '<p>play</p>', desktop: false, phone: { page: { width: 400 }, lines: ['Your move'] } });`);
        expect(r.ok, JSON.stringify(r.error)).toBe(true);
        expect(calls.filter((c) => c.method === 'show')).toEqual([]);
        // A card with something of its own keeps it: no title is made up.
        expect(widgetCalls(phone, 'packSet')[0]!.args).toMatchObject({ key: 'game', lines: ['Your move'], page: true });
        expect(widgetCalls(phone, 'packSet')[0]!.args['title']).toBeUndefined();
        expect(widgetCalls(phone, 'pageSet')[0]!.args).toMatchObject({ key: 'game', html: '<p>play</p>', width: 400 });
        await run(`await sdk.widgets.update('game', { postMessage: { turn: 2 } });`);
        expect(widgetCalls(phone, 'pagePost').at(-1)!.args['message']).toEqual({ turn: 2 });
        await run(`await sdk.widgets.update('game', { html: '<p>again</p>' });`);
        await run(`await sdk.widgets.navigate('game', { html: '<p>next</p>' });`);
        expect(widgetCalls(phone, 'pageSet').map((c) => c.args['html'])).toEqual(['<p>play</p>', '<p>again</p>', '<p>next</p>']);
        expect(calls.filter((c) => c.method === 'update' || c.method === 'navigate')).toEqual([]);
        expect((await run(`try { await sdk.widgets.update('game', { width: 300 }); } catch (e) { return e.code; }`)).returnValue).toBe('INVALID_ARGUMENT');
        await run(`await sdk.widgets.close('game');`);
        expect(widgetCalls(phone).at(-1)!.method).toBe('packRemove');
        expect(calls.filter((c) => c.method === 'close')).toEqual([]);
        // Checks: a page needs html; desktop: false needs a page; the width has bounds; missing files fail.
        const code = async (spec: string): Promise<unknown> => (await run(`try { await sdk.widgets.show(${spec}); return 'ok'; } catch (e) { return e.code; }`)).returnValue;
        expect(await code(`{ id: 'x', phone: { page: true } }`)).toBe('INVALID_ARGUMENT');
        expect(await code(`{ id: 'x', html: '<p>', desktop: false }`)).toBe('INVALID_ARGUMENT');
        expect(await code(`{ id: 'x', html: '<p>', desktop: false, phone: { title: 'x' } }`)).toBe('INVALID_ARGUMENT');
        expect(await code(`{ id: 'x', html: '<p>', desktop: false, phone: { page: { width: 100 } } }`)).toBe('INVALID_ARGUMENT');
        expect(await code(`{ id: 'x', html: '<p>', desktop: false, phone: { page: { zoom: 2 } } }`)).toBe('INVALID_ARGUMENT');
        expect(await code(`{ id: 'x', html: '<img src="{{asset:nope.png}}">', desktop: false, phone: { page: true } }`)).toBe('INVALID_ARGUMENT');
        expect(phone.dropped).toEqual([]);
      });

      it('works with the desktop off: show, update and navigate reach the page, a window the desktop lacks is no error', async () => {
        const { server, run } = await start();
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        const r = await run(`return await sdk.widgets.show({ id: 'feed', title: 'Feed', html: '<p>feed</p>', phone: { page: true } });`);
        expect(r.ok, JSON.stringify(r.error)).toBe(true);
        expect(r.returnValue).toMatchObject({ id: 'feed', title: 'Feed', phone: { shown: true } });
        const card = widgetCalls(phone, 'packSet')[0]!;
        phone.event('widget-page-message', { id: card.args['id'], message: { kind: 'feed', action: 'ready' } });
        const up = await run(`await sdk.widgets.update('feed', { postMessage: { posts: [] } }); await sdk.widgets.update('feed', { html: '<p>2</p>' }); await sdk.widgets.navigate('feed', { html: '<p>3</p>' });`);
        expect(up.ok, JSON.stringify(up.error)).toBe(true);
        expect(widgetCalls(phone, 'pagePost').at(-1)!.args['message']).toEqual({ posts: [] });
        expect(widgetCalls(phone, 'pageSet').map((c) => c.args['html'])).toEqual(['<p>feed</p>', '<p>2</p>', '<p>3</p>']);
        // A widget without a page still needs the desktop for its window.
        expect((await run(`try { await sdk.widgets.show({ id: 'w', html: '<p>', phone: { title: 'W' } }); return 'ok'; } catch (e) { return 'failed'; }`)).returnValue).toBe('failed');
      });

      it('reaches the page when the desktop has no such window', async () => {
        const calls: WireMsg[] = [];
        const d = desk(calls);
        const { server, run } = await start(undefined, {
          ...d,
          onCall: (call: WireMsg) => {
            if (call.method === 'update' || call.method === 'navigate') throw Object.assign(new Error('no such widget'), { code: 'NOT_FOUND' });
            return d.onCall(call);
          },
        });
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        await run(`await sdk.widgets.show({ id: 'feed', html: '<p>feed</p>', phone: { page: true } });`);
        const up = await run(`await sdk.widgets.update('feed', { postMessage: { n: 1 } });`);
        expect(up.ok, JSON.stringify(up.error)).toBe(true);
        expect(widgetCalls(phone, 'pagePost').at(-1)!.args['message']).toEqual({ n: 1 });
        // Without a page the desktop's error stands.
        await run(`await sdk.widgets.show({ id: 'plain', html: '<p>' });`);
        expect((await run(`try { await sdk.widgets.update('plain', { postMessage: 1 }); return 'ok'; } catch (e) { return e.code; }`)).returnValue).toBe('NOT_FOUND');
      });

      it('sends no page for a widget that does not ask for one', async () => {
        const calls: WireMsg[] = [];
        const { server, run } = await start(undefined, desk(calls));
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        await run(`await sdk.widgets.show({ id: 'desk', html: '<p>desktop only</p>' });
          await sdk.widgets.show({ id: 'card', html: '<p>window</p>', phone: { title: 'Card' } });
          await sdk.widgets.update('desk', { postMessage: { a: 1 } });
          await sdk.widgets.update('card', { postMessage: { a: 1 }, html: '<p>2</p>' });`);
        // Only the sync's (empty) pageRetain.
        expect(widgetCalls(phone, 'page').map((c) => [c.method, c.args])).toEqual([['pageRetain', { keep: [] }]]);
        expect(widgetCalls(phone, 'packSet').map((c) => c.args['key'])).toEqual(['card']);
        expect(widgetCalls(phone, 'packSet')[0]!.args['page']).toBeUndefined();
      });

      it('syncs pages on connect, skips what the phone has, copes with an older app, and forgets them at Stop', async () => {
        const { server, run } = await start();
        await run(`await sdk.widgets.show({ id: 'feed', html: '<p>feed</p>', desktop: false, phone: { page: true } });
          await sdk.widgets.show({ id: 'card', phone: { title: 'Card' } });`);
        const phone = await pairPhone(server, ['widget'], phoneAnswers);
        await vi.waitFor(() => expect(widgetCalls(phone, 'pageSet')).toHaveLength(1));
        expect(widgetCalls(phone).map((c) => c.method)).toEqual(['packRetain', 'packSet', 'packSet', 'pageRetain', 'pageSet']);
        const retain = widgetCalls(phone, 'pageRetain')[0]!;
        expect(retain.args['keep']).toEqual([{ id: widgetCalls(phone, 'packSet')[0]!.args['id'], rev: widgetCalls(phone, 'pageSet')[0]!.args['rev'] }]);
        expect(widgetCalls(phone, 'pageSet')[0]!.args).toMatchObject({ key: 'feed', html: '<p>feed</p>', title: 'feed' });

        const has = await pairPhone(server, ['widget'], (call) => (call.method === 'packRetain' || call.method === 'pageRetain' ? { have: (call.args as { keep: Array<{ id: string }> }).keep.map((k) => k.id) } : phoneAnswers(call)), 'phone-2', 'Tablet');
        await vi.waitFor(() => expect(widgetCalls(has).map((c) => c.method)).toEqual(['packRetain', 'pageRetain']));

        const old = await pairPhone(server, ['widget'], (call) => {
          if (call.method.startsWith('page')) throw Object.assign(new Error('no method'), { code: 'CAPABILITY_UNKNOWN' });
          return phoneAnswers(call);
        }, 'phone-3', 'Old');
        await vi.waitFor(() => expect(widgetCalls(old).map((c) => c.method)).toEqual(['packRetain', 'packSet', 'packSet', 'pageRetain']));
        // An older app shows the card but says it cannot open the page.
        const r = await run(`return (await sdk.widgets.update('feed', { phone: { lines: ['new'] } })).phone;`);
        expect(r.returnValue).toMatchObject({ shown: true });

        phone.event('safe-stop', { source: 'app' });
        await vi.waitFor(async () => expect((await run(`return await sdk.widgets.list().catch(() => 'none');`)).returnValue).toBe('none'));
        const fresh = await pairPhone(server, ['widget'], phoneAnswers, 'phone-4', 'New');
        await vi.waitFor(() => expect(widgetCalls(fresh).map((c) => c.method)).toEqual(['packRetain', 'pageRetain']));
        expect(widgetCalls(fresh, 'pageRetain')[0]!.args).toEqual({ keep: [] });
        expect([phone, has, old, fresh].flatMap((c) => c.dropped)).toEqual([]);
      });

      it("reports a phone that refuses the page (the character's \"Home screen widget\" switch)", async () => {
        const { server, run } = await start();
        await pairPhone(server, ['widget'], (call) => {
          if (call.method === 'pageSet') throw Object.assign(new Error('switched off for this character'), { code: 'PERMISSION_DENIED', details: { reason: 'ability-off' } });
          return phoneAnswers(call);
        });
        const r = await run(`return (await sdk.widgets.show({ id: 'p', html: '<p>', desktop: false, phone: { page: true } })).phone;`);
        expect(r.returnValue).toEqual({ shown: true, placed: true, reason: 'ability-off', device: 'Pixel' });
      });
    });

    it('checks {{asset:home:…}} placeholders before the desktop gets the widget', async () => {
      const calls: WireMsg[] = [];
      const { server, run, desktop } = await start(undefined, desk(calls));
      seedHome(server);
      const missing = await run(`return await sdk.widgets.show({ id: 'feed', html: '<img src="{{asset:home:images/nope.png}}">' });`);
      expect(missing.ok).toBe(false);
      expect((missing.error as { message: string }).message).toMatch(/nope\.png.*no such file/);
      for (const old of ['home:images/a.png?blur=8', 'media/x.png?maxSize=64']) {
        const r = await run(`return await sdk.widgets.show({ id: 'feed', html: '<img src="{{asset:${old}}}">' });`);
        expect(r.ok, old).toBe(false);
        expect(JSON.stringify(r.error), old).toMatch(/INVALID_ARGUMENT/);
        expect((r.error as { message: string }).message, old).toMatch(/filter: blur/);
      }
      const up = await run(`await sdk.widgets.update('feed', { html: '<img src="{{asset:home:../x.png}}">' });`);
      expect(JSON.stringify(up.error)).toMatch(/PATH_ESCAPE|unsafe path/);
      expect(calls.filter((c) => c.method === 'show' || c.method === 'update')).toEqual([]);
      const html = '<img src="{{asset:home:images/a.png}}" style="filter: blur(24px)"><video src="{{asset:home:images/a.png}}">';
      expect((await run(`return await sdk.widgets.show({ id: 'feed', html: ${JSON.stringify(html)} });`)).ok).toBe(true);
      // The desktop resolves the placeholders itself (its own hosts): it gets them as written.
      expect((calls.find((c) => c.method === 'show') as unknown as { args: { args: Array<{ html: string }> } }).args.args[0]!.html).toBe(html);
      expect(desktop.dropped).toEqual([]);
    });

    it('streams a home file to the desktop as a blob', async () => {
      const { server, desktop } = await start(undefined, desk([]));
      seedHome(server);
      const fetchBlob = async (id: string): Promise<Buffer | undefined> => {
        const parts: Buffer[] = [];
        const done = new Promise<void>((resolve, reject) => {
          const step = (): void => {
            void desktop.waitFor((f) => f.t === 'blob.chunk' && f.id === id).then((f) => {
              if (f.error) return resolve();
              parts.push(Buffer.from(String(f.data), 'base64'));
              if (f.last) resolve();
              else step();
            }, reject);
          };
          step();
        });
        desktop.send({ t: 'blob.request', id, offset: 0 });
        await done;
        return parts.length ? Buffer.concat(parts) : undefined;
      };
      const enc = encodeURIComponent(REF);
      expect(await fetchBlob(`home:${enc}/images/a.png`)).toEqual(fs.readFileSync(path.join(homeOf(server), 'images', 'a.png')));
      expect(await fetchBlob(`home:${enc}/images/missing.png`)).toBeUndefined();
    });
  });

  it("controls the phone's media player with device: 'phone' and opens only media links there", async () => {
    const { server, run } = await start();
    const phone = await pairPhone(server, ['media-control'], (call) => (call.method === 'control' ? { nowPlaying: { title: 'Song B', artist: 'X', app: 'Spotify', status: 'playing', extra: 1 } } : { opened: true }));
    const np = (await run(`return await sdk.media.control({ action: 'next', device: 'phone' });`)).returnValue;
    expect(np).toEqual({ title: 'Song B', artist: 'X', app: 'Spotify', status: 'playing' });
    expect(phone.calls.find((c) => c.ability === 'media-control' && c.method === 'control')?.args).toMatchObject({ characterRef: REF, action: 'next' });
    await run(`await sdk.media.openUri('spotify:playlist:abc', { device: 'phone' });`);
    expect(phone.calls.find((c) => c.ability === 'media-control' && c.method === 'open')?.args).toMatchObject({ uri: 'spotify:playlist:abc' });
    const refused = await run(`try { await sdk.media.openUri('https://evil.example/x', { device: 'phone' }); } catch (e) { return e.code; }`);
    expect(refused.returnValue).toBe('INVALID_ARGUMENT');
    const vol = await run(`try { await sdk.media.control({ action: 'volume', device: 'phone' }); } catch (e) { return e.code; }`);
    expect(vol.returnValue).toBe('INVALID_ARGUMENT');
  });

  it('sends geofence calls with dot-free methods and per-character ids, and scopes crossings back to the character', async () => {
    const { server, run, events } = await start();
    const phone = await pairPhone(server, ['location'], (call) => {
      const args = call.args as Record<string, unknown>;
      if (call.method === 'geofenceAdd') return { fence: { ...args, addedAt: 1 }, evicted: [`${REF}:old`, 'other/char:x'] };
      if (call.method === 'geofenceRemove') return { removed: true };
      if (call.method === 'geofenceList') return { fences: [{ id: `${REF}:home`, center: 'home', radiusM: 200, on: ['exit'] }, { id: 'other/char:x', center: 'home', radiusM: 200, on: ['exit'] }] };
      if (call.method === 'distanceFrom') return { km: 12.345 };
      return {};
    });
    const res = await run(`
      const added = await sdk.location.geofence.add({ id: 'home', center: 'home', radiusM: 200, on: ['exit', 'dwell'] }, { device: 'phone' });
      const list = await sdk.location.geofence.list();
      const km = await sdk.location.distanceFrom('home');
      const removed = await sdk.location.geofence.remove('home');
      let small;
      try { await sdk.location.geofence.add({ id: 'tiny', center: 'here', radiusM: 50, on: ['enter'] }); } catch (e) { small = e.code; }
      return { added, ids: list.map((f) => f.id), km, removed, small };
    `);
    expect(res.ok, JSON.stringify(res.error)).toBe(true);
    expect(res.returnValue).toMatchObject({ added: { fence: { id: 'home' }, evicted: ['old'] }, ids: ['home'], km: 12.3, removed: { removed: true }, small: 'INVALID_ARGUMENT' });
    const add = phone.calls.find((c) => c.method === 'geofenceAdd')!;
    expect(add.ability).toBe('location');
    expect(add.args).toMatchObject({ id: `${REF}:home`, characterRef: REF, dwellMs: 300_000 });
    expect(phone.calls.find((c) => c.method === 'geofenceRemove')!.args).toEqual({ id: `${REF}:home` });

    const at = Date.parse('2030-01-01T08:00:00Z');
    phone.event('geofence', { id: `${REF}:home`, transition: 'exit', at });
    phone.event('geofence', { id: 'gone.pack/nobody:home', transition: 'exit', at });
    await new Promise((r) => setTimeout(r, 200));
    const crossings = events.filter((e) => e.name === 'geofence');
    expect(crossings).toHaveLength(1);
    expect(crossings[0]!.data).toEqual({ characterRef: REF, id: 'home', transition: 'exit', at: '2030-01-01T08:00:00.000Z', device: 'Pixel' });
  });

  it("serves a character's card avatar to a phone (the path in character.json is relative to the character)", async () => {
    const { server } = await start();
    const chunks: WireMsg[] = [];
    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new Client({ deviceId: 'phone-av', name: 'Pixel', clientKind: 'phone', abilities: [] });
    cleanups.push(() => phone.close());
    const welcome = phone.waitFor((f) => f.t === 'welcome');
    await phone.connect(pair.endpoints[0]!, pair.code);
    const characters = (await welcome).characters as Array<{ ref: string; avatar?: string }>;
    expect(characters).toEqual([{ ref: REF, name: 'Aria', avatar: `avatar:${REF}` }]);
    const last = phone.waitFor((f) => {
      if (f.t === 'blob.chunk') chunks.push(f);
      return f.t === 'blob.chunk' && f.last === true;
    });
    phone.send({ t: 'blob.request', id: `avatar:${REF}`, offset: 0 });
    expect((await last).error).toBeUndefined();
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.reduce((n, c) => n + Buffer.from(String(c.data), 'base64').length, 0)).toBe(70_000);
    expect(chunks[0]).toMatchObject({ total: 70_000, mime: 'image/png' });
  });

  it('serves an attachment by its b64: wire id, and never answers an id an older phone app cannot read back', async () => {
    const { server } = await start((dataDir) => {
      const home = serverCharacterHomeDir(path.join(dataDir, 'characters'), REF);
      fs.mkdirSync(path.join(home, 'images'), { recursive: true });
      fs.writeFileSync(path.join(home, 'images', 'pic one.png'), Buffer.alloc(40_000, 3));
    });
    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new Client({ deviceId: 'phone-att', name: 'Pixel', clientKind: 'phone', abilities: [] });
    cleanups.push(() => phone.close());
    const welcome = phone.waitFor((f) => f.t === 'welcome');
    await phone.connect(pair.endpoints[0]!, pair.code);
    await welcome;
    const raw = `home:${encodeURIComponent(REF)}/images/pic one.png`;
    const wire = blobWireId(raw);
    expect(wire).toMatch(/^b64:[A-Za-z0-9_-]+$/);
    const chunks: WireMsg[] = [];
    phone.send({ t: 'blob.request', id: raw, offset: 0 });
    const last = phone.waitFor((f) => {
      if (f.t === 'blob.chunk') chunks.push(f);
      return f.t === 'blob.chunk' && f.last === true;
    });
    phone.send({ t: 'blob.request', id: wire, offset: 0 });
    expect((await last).error).toBeUndefined();
    // Only the wire id was answered, and every chunk carries it.
    expect(new Set(chunks.map((c) => c.id))).toEqual(new Set([wire]));
    expect(chunks.reduce((n, c) => n + Buffer.from(String(c.data), 'base64').length, 0)).toBe(40_000);
  });

  it('streams a range of a video of any size to a phone from disk, and refuses it whole past 64 MiB', async () => {
    const SIZE = 70 * 1024 * 1024;
    const { server } = await start((dataDir) => {
      const home = serverCharacterHomeDir(path.join(dataDir, 'characters'), REF);
      fs.mkdirSync(path.join(home, 'videos'), { recursive: true });
      const file = path.join(home, 'videos', 'long.mp4');
      fs.writeFileSync(file, '');
      fs.truncateSync(file, SIZE);
      // A marker where the range starts, to see the right bytes come.
      const fd = fs.openSync(file, 'r+');
      fs.writeSync(fd, Buffer.from('MARK'), 0, 4, 68_000_000);
      fs.closeSync(fd);
    });
    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new Client({ deviceId: 'phone-vid', name: 'Pixel', clientKind: 'phone', abilities: [] });
    cleanups.push(() => phone.close());
    const welcome = phone.waitFor((f) => f.t === 'welcome');
    await phone.connect(pair.endpoints[0]!, pair.code);
    await welcome;
    const id = blobWireId(`home:${encodeURIComponent(REF)}/videos/long.mp4`);

    const chunks: WireMsg[] = [];
    const last = phone.waitFor((f) => {
      if (f.t === 'blob.chunk' && f.stream === 's1') chunks.push(f);
      return f.t === 'blob.chunk' && f.stream === 's1' && f.last === true;
    });
    phone.send({ t: 'blob.request', id, offset: 68_000_000, end: 68_100_000, stream: 's1' });
    expect((await last).error).toBeUndefined();
    const bytes = Buffer.concat(chunks.map((c) => Buffer.from(String(c.data), 'base64')));
    expect(bytes.length).toBe(100_000);
    expect(bytes.subarray(0, 4).toString()).toBe('MARK');
    expect(chunks.every((c) => c.total === SIZE && c.id === id)).toBe(true);
    // In order, phone-sized.
    let at = 68_000_000;
    for (const c of chunks) {
      expect(c.offset).toBe(at);
      at += Buffer.from(String(c.data), 'base64').length;
    }
    expect(Math.max(...chunks.map((c) => Buffer.from(String(c.data), 'base64').length))).toBeLessThanOrEqual(32 * 1024);

    // An end past the file is clamped to it.
    const tail: WireMsg[] = [];
    const tailLast = phone.waitFor((f) => {
      if (f.t === 'blob.chunk' && f.stream === 's2') tail.push(f);
      return f.t === 'blob.chunk' && f.stream === 's2' && f.last === true;
    });
    phone.send({ t: 'blob.request', id, offset: SIZE - 10, end: SIZE + 1000, stream: 's2' });
    await tailLast;
    expect(tail.reduce((n, c) => n + Buffer.from(String(c.data), 'base64').length, 0)).toBe(10);

    // Without a stream the phone gets whole blobs only, and this one is too big for that.
    const whole = phone.waitFor((f) => f.t === 'blob.chunk' && f.id === id && f.stream === undefined);
    phone.send({ t: 'blob.request', id, offset: 0 });
    expect((await whole).error).toMatchObject({ code: 'TOO_LARGE' });
  });

  it('makes a clip with sdk.videos from a picture in the home, sends it with sdk.chat.say, and serves the 5 MB MP4 to a phone', async () => {
    // A fake ComfyUI over real HTTP.
    const clip = Buffer.alloc(5 * 1024 * 1024, 0x42);
    clip.write('ftypisom', 4, 'latin1');
    const seen: { uploads: string[]; graph?: Record<string, { inputs: Record<string, unknown> }> } = { uploads: [] };
    const comfy = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? '/', 'http://x');
        const json = (v: unknown) => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(v));
        };
        if (url.pathname === '/upload/image') {
          const name = /filename="([^"]+)"/.exec(body.toString('latin1'))?.[1] ?? 'x.png';
          seen.uploads.push(name);
          return json({ name, subfolder: '', type: 'input' });
        }
        if (url.pathname === '/prompt') {
          seen.graph = JSON.parse(body.toString()).prompt;
          return json({ prompt_id: 'p1' });
        }
        if (url.pathname === '/history/p1') {
          return json({ p1: { status: { status_str: 'success' }, outputs: { '47': { images: [{ filename: 'aria_00001_.mp4', subfolder: 'rpchat', type: 'output', metadata: { width: 544, height: 768, duration: 1.0417 } }], animated: [true] } } } });
        }
        if (url.pathname === '/view') {
          res.setHeader('content-type', 'video/mp4');
          return res.end(clip);
        }
        json({});
      });
    });
    await new Promise<void>((r) => comfy.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => comfy.close(() => r())));
    const { server, desktop, sessionId, run } = await start((dataDir) => {
      const home = serverCharacterHomeDir(path.join(dataDir, 'characters'), REF);
      fs.mkdirSync(path.join(home, 'images'), { recursive: true });
      fs.writeFileSync(path.join(home, 'images', 'selfie.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
    });
    await desktop.rpc('settings:update', { images: { comfyUrl: `http://127.0.0.1:${(comfy.address() as { port: number }).port}` } });
    const made = await run(`const v = await sdk.videos.generate({ prompt: "She waves. Audio: a giggle.", seconds: 1, image: { source: "home", path: "images/selfie.png" }, seed: 3 });
      const sent = await sdk.chat.say("and moving", { attach: [v.file] });
      return { v, sent };`);
    expect(made.ok, JSON.stringify(made.error)).toBe(true);
    const { v, sent } = made.returnValue as { v: { file: { path: string; bytes: number }; seconds: number; fromImage: boolean; usedToday: number }; sent: { messageId: string; attached: number } };
    expect(seen.uploads).toEqual(['rpchat-video-start.png']);
    expect(seen.graph!['10']!.inputs.value).toBe('An adult woman with red hair. She waves. Audio: a giggle.');
    expect(seen.graph!['16']!.inputs.value).toBe(true);
    expect(v).toMatchObject({ seconds: 1.04, fromImage: true, usedToday: 1, file: { bytes: clip.length } });
    expect(sent.attached).toBe(1);

    // The message keeps the clip; the phone gets it by its b64: wire id, in many chunks.
    const msg = (await desktop.rpc<ChatMessage[]>('sessions:messages', sessionId)).find((m) => m.id === sent.messageId)!;
    expect(msg.content).toBe('and moving');
    expect(msg.attachments).toEqual([{ kind: 'video', blob: `home:${encodeURIComponent(REF)}/${v.file.path}`, mime: 'video/mp4', size: clip.length, name: path.basename(v.file.path) }]);
    const wire = wireMessage(msg).attachments![0]!;
    expect(wire).toMatchObject({ kind: 'video', mime: 'video/mp4', size: clip.length });
    expect(wire.blob).toMatch(/^b64:/);
    const pair = parseServerPairPayload(server.pair().qr);
    const phone = new Client({ deviceId: 'phone-vid', name: 'Pixel', clientKind: 'phone', abilities: [] });
    cleanups.push(() => phone.close());
    await phone.connect(pair.endpoints[0]!, pair.code);
    let bytes = 0;
    let count = 0;
    const last = phone.waitFor((f) => {
      if (f.t === 'blob.chunk' && f.id === wire.blob) {
        bytes += Buffer.from(String(f.data), 'base64').length;
        count++;
      }
      return f.t === 'blob.chunk' && f.last === true;
    }, 20_000);
    phone.send({ t: 'blob.request', id: wire.blob, offset: 0 });
    const end = await last;
    expect(end.error).toBeUndefined();
    expect(bytes).toBe(clip.length);
    expect(count).toBeGreaterThan(1);

    // Over HTTPS with byte ranges, for the phone's token only.
    const base = pair.endpoints[0]!.replace(/^wss:/, 'https:').replace(/\/ws$/, '');
    const url = `${base}/blob/${encodeURIComponent(wire.blob)}`;
    const get = (headers: Record<string, string>, method = 'GET') =>
      new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        const req = https.request(url, { method, headers, rejectUnauthorized: false }, (res) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(parts) }));
        });
        req.on('error', reject);
        req.end();
      });
    const auth = { Authorization: `Bearer ${phone.token}` };
    expect((await get({ Range: 'bytes=0-1023' })).status).toBe(401);
    expect((await get({ Range: 'bytes=0-1023', Authorization: 'Bearer nope' })).status).toBe(401);
    const first = await get({ ...auth, Range: 'bytes=0-1023' });
    expect(first.status).toBe(206);
    expect(first.headers).toMatchObject({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': '1024', 'content-range': `bytes 0-1023/${clip.length}` });
    expect(first.headers['cache-control']).toContain('immutable');
    expect(first.body).toEqual(clip.subarray(0, 1024));
    const open = await get({ ...auth, Range: 'bytes=0-' });
    expect(open.status).toBe(206);
    expect(open.headers['content-range']).toBe(`bytes 0-${clip.length - 1}/${clip.length}`);
    expect(open.body.length).toBe(clip.length);
    const tail = await get({ ...auth, Range: 'bytes=-100' });
    expect(tail.body).toEqual(clip.subarray(clip.length - 100));
    const whole = await get(auth, 'HEAD');
    expect(whole.status).toBe(200);
    expect(whole.headers['content-length']).toBe(String(clip.length));
    // A stale If-Range: the whole file; the current ETag: the range.
    expect((await get({ ...auth, Range: 'bytes=0-9', 'If-Range': '"old"' })).status).toBe(200);
    expect((await get({ ...auth, Range: 'bytes=0-9', 'If-Range': String(first.headers.etag) })).status).toBe(206);
    expect((await get({ ...auth, 'If-None-Match': String(first.headers.etag) })).status).toBe(304);
    expect((await get({ ...auth, Range: `bytes=${clip.length}-` })).status).toBe(416);
  }, 30_000);

  it('says when an offline phone was last seen', async () => {
    const { server, run } = await start();
    const phone = await pairPhone(server, ['location']);
    phone.close();
    await new Promise((r) => setTimeout(r, 200));
    const res = await run(`try { await sdk.location.current(); return 'no error'; } catch (e) { return { code: e.code, details: e.details }; }`);
    expect(res.returnValue).toMatchObject({ code: 'CAPABILITY_FAILED' });
  });

  it('moves an older server’s to-do lists and calendars into the shared layout on start', async () => {
    const legacyRef = encodeURIComponent(REF);
    const { server } = await start((dataDir) => {
      fs.mkdirSync(path.join(dataDir, 'todo'), { recursive: true });
      fs.mkdirSync(path.join(dataDir, 'calendars'), { recursive: true });
      fs.writeFileSync(
        path.join(dataDir, 'todo', `${legacyRef}.json`),
        JSON.stringify([
          { id: 'hearts', title: '20 more', status: 'open', proof: 'none', locked: true, snoozedTimes: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z' },
          { id: 'hearts', title: '19 more', status: 'open', proof: 'none', locked: true, snoozedTimes: 0, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z' },
          { id: 'old', title: 'Old', status: 'done', closedBy: 'phone', proofPending: true, createdAt: '2026-11-01T00:00:00.000Z', closedAt: '2026-11-02T00:00:00.000Z' },
        ]),
      );
      fs.writeFileSync(path.join(dataDir, 'calendars', `${legacyRef}.json`), JSON.stringify([{ id: 'e1', title: 'Gym', start: Date.parse('2030-05-01T07:00:00Z') }]));
    });
    const items = (await server.todo.list(REF)).items;
    expect(items.map((i) => [i.id, i.title, i.status])).toEqual([
      ['hearts', '19 more', 'open'],
      ['old', 'Old', 'done'],
    ]);
    const cal = await server.calendars.list({ packId: 'com.test.sample', characterId: 'aria', characterName: 'Aria' });
    expect(cal.map((e) => [e.id, e.start, e.allDay])).toEqual([['e1', '2030-05-01T07:00:00.000Z', false]]);
    const todoDir = path.join(server.dataDir, 'todo');
    expect(fs.readdirSync(todoDir).sort()).toEqual(['com.test.sample%2Faria.json.migrated', 'com.test.sample-aria.json']);
    // Running again changes nothing.
    migrateLegacyHostData({ todo: todoDir, calendars: path.join(server.dataDir, 'calendars') }, silent);
    expect((await server.todo.list(REF)).items).toHaveLength(2);
  });

  it('fills in and dedupes old items', () => {
    const now = '2026-12-11T00:00:00.000Z';
    expect(legacyTodoItem({ id: 'a', title: 'A', due: 0 }, now)).toMatchObject({ id: 'a', proof: 'none', locked: false, status: 'open', snoozedTimes: 0, createdAt: now, due: '1970-01-01T00:00:00.000Z' });
    expect(legacyTodoItem({ title: 'no id' }, now)).toBeUndefined();
    const a1 = legacyTodoItem({ id: 'a', title: 'one', updatedAt: '2026-01-01T00:00:00Z' }, now)!;
    const a2 = legacyTodoItem({ id: 'a', title: 'two', updatedAt: '2026-01-02T00:00:00Z' }, now)!;
    const b = legacyTodoItem({ id: 'b', title: 'b' }, now)!;
    expect(dedupeTodoItems([a2, b, a1]).map((i) => i.title)).toEqual(['two', 'b']);
  });
});
