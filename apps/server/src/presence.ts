/**
 * The user's presence as the server sees it, from every desktop and paired phone.
 *
 * - `status()` (`sdk.presence.status()`): the person (`user`) and each device, desktops included,
 *   with `can` (what can run there now) and `blocked` (what it has but cannot use now, and why).
 * - `pick()` / `where()`: the device `device: 'auto'` routes a call to.
 * - `snapshot()`: the older merged `PresenceSnapshot`, still used for the prompt's senses line and
 *   the settings page.
 * - Raises `user-active-on { from, to }` when the device the user is on changes.
 *
 * Never throws for offline devices: with nothing online the user is inactive, every device says
 * so, and `idleMs` counts from the last input anything reported.
 */
import { DRIVING_BLOCKED_ABILITIES } from '@rp/companion-protocol';
import type { SensesProvider } from '@rp/core';
import type {
  DeviceBlockReason,
  DevicePick,
  HostEvent,
  HostEventName,
  NowPlaying,
  PresenceDevice,
  PresenceSnapshot,
  PresenceStatus,
  StatusDevice,
} from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway, GatewayDevice } from './gateway.js';

/** The desktop pushes a sample every 15 s; one older than this is from a desktop that went away. */
export const DESKTOP_PRESENCE_STALE_MS = 45_000;
/** A desktop counts as in use while its keyboard/mouse idle time is under this (when it does not say). */
const DESKTOP_ACTIVE_MS = 120_000;

export type PresenceGateway = Pick<ClientGateway, 'deviceList' | 'presenceDevices' | 'phoneActivity' | 'broadcastEvent'>;

interface DesktopSample {
  snap: Partial<PresenceSnapshot>;
  receivedAt: number;
  /** When the desktop last saw input, and the user in rpchat (ms). */
  activeAt?: number;
  appActiveAt?: number;
}

/** Abilities that run while driving after all (the phone allows these methods only, but the ability stays usable). */
const PHONE_DRIVING_BLOCKED = new Set<string>([...DRIVING_BLOCKED_ABILITIES, 'wallpaper', 'alarm', 'focus', 'voice-call']);

/**
 * What a desktop can do, from the modules it offered. Module names (`ui`, `media`…) are kept so a
 * pack can ask for a module, plus finer abilities: `notify`, `image`, `overlay`, `video`, `audio`,
 * `camera-silent`, `motion`, `camera-ask` (from `webcam`), `voice-ask` (from `recorder`, the desktop's
 * own microphone window), `voice-call` (the desktop's call window, for `sdk.voice.call`).
 */
function desktopAbilities(modules: string[]): string[] {
  const out = new Set(modules);
  if (out.has('ui')) out.add('notify');
  if (out.has('media')) for (const a of ['image', 'overlay', 'video', 'audio', 'media-control']) out.add(a);
  if (out.has('webcam')) for (const a of ['camera-silent', 'motion', 'camera-ask']) out.add(a);
  if (out.has('recorder')) out.add('voice-ask');
  return [...out];
}

/**
 * What a phone can do, from the companion abilities it offered: `camera-ask` from `capture`,
 * `voice-ask` from `record` (the app's recording screen), `voice-call` (the app's call screen).
 */
function phoneAbilities(abilities: string[]): string[] {
  const has = (a: string) => abilities.includes(a);
  const out = new Set<string>();
  if (has('notifications')) for (const a of ['ui', 'notify']) out.add(a);
  if (has('overlay')) for (const a of ['overlay', 'image', 'media']) out.add(a);
  // Windows that play clips (flood videos, picture in picture) came with the same release as `pip`.
  if (has('pip')) for (const a of ['video', 'pip']) out.add(a);
  if (has('audio')) for (const a of ['audio', 'media']) out.add(a);
  if (has('capture')) out.add('camera-ask');
  if (has('record')) out.add('voice-ask');
  if (has('voice-call')) out.add('voice-call');
  for (const a of ['wallpaper', 'toys', 'lock', 'location', 'vibrate', 'alarm', 'focus', 'health', 'calendar', 'todo', 'media-control', 'widget', 'usage', 'alert', 'system-settings', 'torch', 'screenshot', 'app-block']) if (has(a)) out.add(a);
  if (['vibrate', 'alarm', 'focus', 'health', 'capture', 'overlay', 'phone-notifications', 'widget', 'usage', 'alert', 'system-settings', 'torch', 'screenshot', 'app-block'].some(has)) out.add('phone');
  return [...out];
}

/** Which phone-side ability a status ability depends on, for the driving guard. */
function phoneGuardAbility(ability: string): string {
  switch (ability) {
    case 'image':
    case 'overlay':
    case 'video':
    case 'pip':
      return 'overlay';
    case 'media':
      return 'audio';
    default:
      return ability;
  }
}

function dayPartOf(hour: number): PresenceSnapshot['dayPart'] {
  return hour < 5 ? 'night' : hour < 8 ? 'early-morning' : hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : hour < 21 ? 'evening' : 'late-evening';
}

/** The desktop's UTC offset in minutes, read off its `at` and `localTime`; undefined when it cannot be told. */
function offsetOf(snap: Partial<PresenceSnapshot>): number | undefined {
  const at = typeof snap.at === 'string' ? Date.parse(snap.at) : NaN;
  const m = typeof snap.localTime === 'string' ? /^(\d{1,2}):(\d{2})/.exec(snap.localTime) : null;
  if (!Number.isFinite(at) || !m) return undefined;
  const utc = new Date(at);
  let diff = Number(m[1]) * 60 + Number(m[2]) - (utc.getUTCHours() * 60 + utc.getUTCMinutes());
  if (diff > 14 * 60) diff -= 24 * 60;
  if (diff < -12 * 60) diff += 24 * 60;
  return Math.round(diff / 15) * 15;
}

/** Any true wins, then any false; null when nobody can tell. */
function anyOf(...values: Array<boolean | null | undefined>): boolean | null {
  if (values.some((v) => v === true)) return true;
  return values.some((v) => v === false) ? false : null;
}

export interface StatusContext {
  /** The character asking: `chatOpen` is about its chat. */
  characterRef?: string;
  sessionId?: string;
}

export class ServerPresenceProvider implements SensesProvider {
  private readonly listeners = new Set<(event: HostEvent) => void>();
  private readonly desktops = new Map<string, DesktopSample>();
  private utcOffsetMin: number | undefined;
  private interest: HostEventName[] = [];
  private readonly startedAt: number;
  private activeOn: string | null = null;
  /** The character a session belongs to (for a phone's chat on screen). */
  private characterOfSession: (sessionId: string) => string | undefined = () => undefined;

  constructor(
    private readonly gateway: () => PresenceGateway | undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = this.now();
  }

  /** How to tell which character a session id belongs to (sessions are cached by the server). */
  setSessionResolver(fn: (sessionId: string) => string | undefined): void {
    this.characterOfSession = fn;
  }

  /** A desktop's sample. Without a client id (older callers) it counts as one unnamed desktop. */
  updateDesktopSnapshot(snap: Partial<PresenceSnapshot>, clientId = 'desktop'): void {
    const receivedAt = this.now();
    const prev = this.desktops.get(clientId);
    const base = prev && receivedAt - prev.receivedAt <= DESKTOP_PRESENCE_STALE_MS ? prev.snap : {};
    const sample: DesktopSample = { snap: { ...base, ...snap }, receivedAt };
    if (prev?.activeAt !== undefined) sample.activeAt = prev.activeAt;
    if (prev?.appActiveAt !== undefined) sample.appActiveAt = prev.appActiveAt;
    if (typeof snap.idleMs === 'number' && Number.isFinite(snap.idleMs)) sample.activeAt = receivedAt - Math.max(0, snap.idleMs);
    if (typeof snap.appIdleMs === 'number' && Number.isFinite(snap.appIdleMs)) sample.appActiveAt = receivedAt - Math.max(0, snap.appIdleMs);
    this.desktops.set(clientId, sample);
    const offset = offsetOf(snap);
    if (offset !== undefined) this.utcOffsetMin = offset;
    this.recheckActive();
  }

  push(event: HostEvent): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(event);
      } catch {
        /* listener isolation */
      }
    }
  }

  subscribe(listener: (event: HostEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setInterest(events: HostEventName[]): void {
    this.interest = [...events];
    try {
      this.gw()?.broadcastEvent('senses:interest', { events: this.interest });
    } catch {
      /* no clients to tell */
    }
  }

  currentInterest(): HostEventName[] {
    return [...this.interest];
  }

  private gw(): PresenceGateway | undefined {
    try {
      return this.gateway();
    } catch {
      return undefined;
    }
  }

  private deviceList(): GatewayDevice[] {
    try {
      return this.gw()?.deviceList() ?? [];
    } catch {
      return [];
    }
  }

  /** A desktop's sample while it is connected and recent. */
  private liveSample(d: GatewayDevice, nowMs: number): DesktopSample | undefined {
    const s = this.desktops.get(d.id) ?? (this.desktops.size === 1 ? this.desktops.get('desktop') : undefined);
    if (!d.online || !s || nowMs - s.receivedAt > DESKTOP_PRESENCE_STALE_MS) return undefined;
    return s;
  }

  // ---- status ---------------------------------------------------------------

  private localClock(nowMs: number): { localTime: string; dayPart: PresenceSnapshot['dayPart'] } {
    if (this.utcOffsetMin !== undefined) {
      const local = new Date(nowMs + this.utcOffsetMin * 60_000);
      return { localTime: `${String(local.getUTCHours()).padStart(2, '0')}:${String(local.getUTCMinutes()).padStart(2, '0')}`, dayPart: dayPartOf(local.getUTCHours()) };
    }
    const local = new Date(nowMs);
    return { localTime: local.toTimeString().slice(0, 5), dayPart: dayPartOf(local.getHours()) };
  }

  private desktopDevice(d: GatewayDevice, nowMs: number): StatusDevice {
    const s = this.liveSample(d, nowMs);
    const snap = s?.snap;
    const stored = this.desktops.get(d.id);
    const idleMs = snap && typeof snap.idleMs === 'number' ? snap.idleMs : stored?.activeAt !== undefined ? Math.max(0, nowMs - stored.activeAt) : null;
    const active = Boolean(snap) && (snap!.atKeyboard === true || (snap!.atKeyboard === undefined && idleMs !== null && idleMs < DESKTOP_ACTIVE_MS));
    const abilities = desktopAbilities(d.abilities);
    const can: string[] = [];
    const blocked: Record<string, DeviceBlockReason> = {};
    for (const a of abilities) {
      let why: DeviceBlockReason | undefined;
      if (!d.online) why = 'offline';
      else if (snap?.screenSharing === true && ['image', 'overlay', 'video', 'widgets', 'avatar', 'camera-silent', 'motion', 'camera-ask'].includes(a)) why = 'screen-share';
      else if (snap?.inCall === true && ['audio', 'camera-silent', 'motion', 'camera-ask', 'voice-ask', 'voice-call'].includes(a)) why = 'call';
      // Asking for a photo or a recording at the desktop only makes sense while the user is there.
      else if ((a === 'camera-ask' || a === 'voice-ask') && !active) continue;
      if (why) blocked[a] = why;
      else can.push(a);
    }
    const appIdleMs = snap && typeof snap.appIdleMs === 'number' ? snap.appIdleMs : null;
    const chatOpen = Boolean(snap) && (snap!.chatFocused === true || (snap!.chatVisible === true && snap!.inApp === true));
    const battery = snap && typeof snap.batteryPercent === 'number' ? { percent: snap.batteryPercent, charging: snap.onBattery === false } : null;
    return {
      id: d.id,
      name: d.name,
      kind: 'desktop',
      online: d.online,
      lastSeen: d.lastSeen,
      active,
      idleMs,
      screen: snap ? (snap.screenLocked === true ? 'locked' : 'on') : null,
      chatOpen,
      can,
      ...(Object.keys(blocked).length > 0 ? { blocked } : {}),
      desktop: {
        activeWindow: snap?.activeWindow ?? null,
        screenSharing: snap?.screenSharing ?? null,
        cameraInUseBy: snap?.cameraInUseBy ?? null,
        inCall: snap?.inCall ?? null,
        battery,
        nowPlaying: snap?.nowPlaying ?? null,
        appIdleMs,
      },
    };
  }

  private phoneDevice(d: GatewayDevice, nowMs: number, ctx: StatusContext): StatusDevice {
    const p = d.phone;
    const online = d.online;
    const active = online && Boolean(p?.foreground && p.screenOn);
    const idleMs = active ? 0 : p?.activeAt != null ? Math.max(0, nowMs - p.activeAt) : null;
    let chatOpen = false;
    if (active && p?.chatVisible) {
      chatOpen = ctx.sessionId === p.chatVisible || (ctx.characterRef !== undefined && this.characterOfSession(p.chatVisible) === ctx.characterRef);
    }
    const can: string[] = [];
    const blocked: Record<string, DeviceBlockReason> = {};
    for (const a of phoneAbilities(d.abilities)) {
      let why: DeviceBlockReason | undefined;
      // An ask waits for the phone: offline only delays it.
      if (!online && a !== 'camera-ask' && a !== 'voice-ask') why = 'offline';
      else if (online && p?.driving === true && PHONE_DRIVING_BLOCKED.has(phoneGuardAbility(a))) why = 'driving';
      else if (online && p?.onCall === true && (a === 'overlay' || a === 'image' || a === 'video' || a === 'pip' || a === 'voice-ask' || a === 'media-control' || a === 'voice-call')) why = 'call';
      if (why) blocked[a] = why;
      else can.push(a);
    }
    const np: NowPlaying | null = online && p?.nowPlaying ? { ...p.nowPlaying, status: 'playing' } : null;
    return {
      id: d.id,
      name: d.name,
      kind: 'phone',
      online,
      lastSeen: d.lastSeen,
      active,
      idleMs,
      screen: online && p ? (p.screenOn ? 'on' : 'off') : null,
      chatOpen,
      can,
      ...(Object.keys(blocked).length > 0 ? { blocked } : {}),
      phone: {
        foreground: online && p ? p.foreground : null,
        headphones: online ? (p?.headphones ?? null) : null,
        driving: online ? (p?.driving ?? null) : null,
        onCall: online ? (p?.onCall ?? null) : null,
        nowPlaying: np,
        battery: p?.battery ?? null,
      },
    };
  }

  /** `sdk.presence.status()`: the person and each device. */
  status(ctx: StatusContext = {}): PresenceStatus {
    const nowMs = this.now();
    const devices = this.deviceList().map((d) => (d.kind === 'desktop' ? this.desktopDevice(d, nowMs) : this.phoneDevice(d, nowMs, ctx)));
    // Devices that never reported (an old unnamed desktop sample) still count for idle time.
    const lastInput = Math.max(
      ...devices.map((d) => (d.idleMs === null ? -Infinity : nowMs - d.idleMs)),
      ...[...this.desktops.values()].map((s) => s.activeAt ?? -Infinity),
    );
    const activeOn = this.pickActive(devices);
    const chatOpenOn = (devices.find((d) => d.chatOpen && d.active) ?? devices.find((d) => d.chatOpen))?.id ?? null;
    const onCall = devices.some((d) => d.desktop?.inCall === true || d.phone?.onCall === true);
    const driving = devices.some((d) => d.phone?.driving === true);
    return {
      user: {
        active: devices.some((d) => d.active),
        activeOn,
        idleMs: Math.max(0, nowMs - (Number.isFinite(lastInput) ? lastInput : this.startedAt)),
        chatOpenOn,
        onCall,
        driving,
        ...this.localClock(nowMs),
      },
      devices,
    };
  }

  /** The device of the most recent input: an active one first (the chat open breaks ties), else the least idle. */
  private pickActive(devices: StatusDevice[]): string | null {
    const active = devices.filter((d) => d.active);
    if (active.length > 0) {
      const ranked = [...active].sort((a, b) => Number(b.chatOpen) - Number(a.chatOpen) || (a.idleMs ?? 0) - (b.idleMs ?? 0));
      return ranked[0]!.id;
    }
    const known = devices.filter((d) => d.idleMs !== null).sort((a, b) => a.idleMs! - b.idleMs!);
    return known[0]?.id ?? this.activeOn;
  }

  /**
   * The device a call needing `ability` goes to. `device`: undefined or "auto" (the device the user
   * is on, else the best capable online one), "desktop" / "phone" (the best of that kind), or a
   * device id or name. Throws `CAPABILITY_FAILED { reason: 'no-device', ability, devices }` when
   * none can.
   */
  pick(ability: string, device?: string, ctx: StatusContext = {}): StatusDevice {
    const st = this.status(ctx);
    const explicit = device && device !== 'auto' ? device : undefined;
    const pool = explicit
      ? explicit === 'desktop' || explicit === 'phone'
        ? st.devices.filter((d) => d.kind === explicit)
        : st.devices.filter((d) => d.id === explicit || d.name === explicit)
      : st.devices;
    const capable = pool.filter((d) => d.can.includes(ability));
    const best = this.best(capable, st.user.activeOn);
    if (best) return best;
    const devices = pool.map((d) => ({ id: d.id, why: d.blocked?.[ability] ?? (d.can.includes(ability) ? 'unknown' : 'unable') }));
    throw new RpError(
      'CAPABILITY_FAILED',
      explicit && pool.length === 0 ? `No device "${explicit}" is paired` : `No device can do "${ability}" right now`,
      { reason: 'no-device', ability, devices } as never,
    );
  }

  /** `sdk.presence.where(ability)`: what `pick` would choose, or null. */
  where(ability: string, ctx: StatusContext = {}): DevicePick | null {
    try {
      const d = this.pick(ability, undefined, ctx);
      return { id: d.id, name: d.name, kind: d.kind };
    } catch {
      return null;
    }
  }

  private best(capable: StatusDevice[], activeOn: string | null): StatusDevice | undefined {
    if (capable.length === 0) return undefined;
    const on = capable.find((d) => d.id === activeOn);
    if (on) return on;
    return [...capable].sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        Number(b.chatOpen) - Number(a.chatOpen) ||
        Number(b.online) - Number(a.online) ||
        (a.idleMs ?? Infinity) - (b.idleMs ?? Infinity) ||
        (a.kind === b.kind ? 0 : a.kind === 'desktop' ? -1 : 1),
    )[0];
  }

  /** Call after anything that may move the user between devices: raises `user-active-on`. */
  recheckActive(): void {
    let next: string | null;
    try {
      next = this.status().user.activeOn;
    } catch {
      return;
    }
    if (next === null || next === this.activeOn) return;
    const from = this.activeOn;
    this.activeOn = next;
    this.push({ name: 'user-active-on', data: { from, to: next }, at: new Date(this.now()).toISOString() });
  }

  // ---- the older merged snapshot (prompt line, settings) -----------------------

  async snapshot(sessionId?: string): Promise<PresenceSnapshot> {
    const nowMs = this.now();
    const gw = this.gw();
    let devices: PresenceDevice[] = [];
    let phone = { active: false, chatVisible: false, lastActiveAt: null as number | null };
    try {
      devices = gw?.presenceDevices() ?? [];
      phone = gw?.phoneActivity(sessionId) ?? phone;
    } catch {
      /* the phones are unknown; carry on with the desktop alone */
    }
    const live = this.deviceList()
      .filter((d) => d.kind === 'desktop')
      .map((d) => this.liveSample(d, nowMs))
      .filter((s): s is DesktopSample => s !== undefined)
      .sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));
    const desk = live[0]?.snap;
    const lastDesktop = Math.max(...[...this.desktops.values()].map((s) => s.activeAt ?? -Infinity));
    const lastDesktopApp = Math.max(...[...this.desktops.values()].map((s) => s.appActiveAt ?? -Infinity));

    const lastActive = Math.max(desk && typeof desk.idleMs === 'number' ? nowMs - desk.idleMs : lastDesktop, phone.lastActiveAt ?? -Infinity);
    const idleMs = phone.active ? 0 : Math.max(0, nowMs - (Number.isFinite(lastActive) ? lastActive : this.startedAt));
    const lastInApp = Math.max(desk && typeof desk.appIdleMs === 'number' ? nowMs - desk.appIdleMs : lastDesktopApp, phone.chatVisible ? nowMs : -Infinity);
    const appIdleMs = Math.max(0, nowMs - (Number.isFinite(lastInApp) ? lastInApp : this.startedAt));

    const playing = (np: NowPlaying | null | undefined): np is NowPlaying => Boolean(np && np.status !== 'stopped');
    const onlinePhones = devices.filter((d) => d.online);
    const nowPlaying = (playing(desk?.nowPlaying) ? desk!.nowPlaying : onlinePhones.map((d) => d.nowPlaying).find(playing)) ?? desk?.nowPlaying ?? null;

    return {
      at: new Date(nowMs).toISOString(),
      idleMs,
      atKeyboard: phone.active || desk?.atKeyboard === true,
      appIdleMs,
      inApp: phone.chatVisible || desk?.inApp === true,
      activeWindow: desk?.activeWindow ?? null,
      screenLocked: desk?.screenLocked ?? null,
      onBattery: desk?.onBattery ?? null,
      batteryPercent: desk?.batteryPercent ?? null,
      nowPlaying,
      chatVisible: anyOf(desk?.chatVisible, phone.chatVisible ? true : undefined),
      chatFocused: anyOf(desk?.chatFocused, phone.chatVisible ? true : undefined),
      inCall: anyOf(desk?.inCall, ...onlinePhones.map((d) => d.onCall)),
      screenSharing: desk?.screenSharing ?? null,
      cameraInUseBy: desk?.cameraInUseBy ?? null,
      // Filled in by core from the transcript.
      sinceLastMessageMs: null,
      ...this.localClock(nowMs),
      devices,
    };
  }
}
