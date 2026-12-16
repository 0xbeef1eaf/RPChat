/**
 * `sdk.phone` (shared by the desktop-hosted engine and the server): abilities of the paired phone (docs/spec/companion.md §6.1), each one a
 * `CompanionGateway.call(device, ability, method, args)`. One case per method, so methods added
 * in parallel merge cleanly. The phone checks everything again (its switches, its caps, driving);
 * this side checks arguments, the hush after Stop, and shares pack images as one-use blobs.
 */
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { AssetRef } from '../assets.js';

/** What `sdk.phone.capture` returns: a photo or clip the phone signed, saved in the character home. */
export interface PhoneCapture {
  asset: AssetRef;
  kind: 'photo' | 'video';
  takenAt: string;
  location?: { lat: number; lon: number; accuracyM?: number };
  device: string;
  verified: true;
  durationMs?: number;
}

export interface PhoneHandlerDeps {
  /** `CompanionGateway.call`; rejects with `device-offline` when the phone is not connected. */
  call?: (device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  now?: () => number;
  /** A pack image the phone may fetch for one call (`CompanionGateway.shareBlob`): `{ blob, device }` to call with. */
  shareAsset?: (device: string, packId: string, asset: string) => { blob: string; device: string };
  /** The quiet window after Stop: false makes vibrate, alarm and flash a no-op (`hushed: true`). */
  allowNotify?: (characterRef: string) => boolean;
  /** `CompanionGateway.capture`: `capture.take`, then the proof checked and the file saved in the character's home. */
  capture?: (device: string, characterRef: string, opts: CaptureOptions) => Promise<PhoneCapture>;
  /**
   * Remember a widget's tap action, so the phone's `notify-action { notificationId: widgetId,
   * actionId }` raises `message-button` for that character (`GatewayDeps` keeps it with the
   * notifications it showed). Absent: taps raise nothing.
   */
  widgetTap?: (device: string, widgetId: string, characterRef: string, action: { id: string; label: string }) => void;
}

/** The gateway calls the handler needs, wired by the engine. */
export type PhoneCalls = Required<Pick<PhoneHandlerDeps, 'call' | 'shareAsset'>>;

export const HEALTH_MAX_DAYS = 30;
export const HEALTH_KINDS = ['steps', 'workouts', 'sleep'] as const;
/** Without `kinds`: sleep only when asked, so phones that granted steps and workouts alone still answer. */
export const HEALTH_DEFAULT_KINDS = ['steps', 'workouts'] as const;
export const PHONE_NOTIFICATIONS_MAX = 50;
const HEALTH_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;

function optsOf(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  return v as Record<string, unknown>;
}

/** `opts.device`: "phone" (the default) or a device id or name. */
export function phoneDevice(v: unknown): string {
  if (v === undefined || v === null) return 'phone';
  if (typeof v !== 'string' || !v.trim() || v.length > 128 || v === 'desktop') throw new RpError('INVALID_ARGUMENT', 'device must be "phone" or a paired device id or name');
  return v.trim();
}

/** `since`: an ISO time or epoch ms, not in the future, moved up to at most 30 days back. */
export function healthSince(v: unknown, now: number): number {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'since must be an ISO time or epoch milliseconds');
  if (ms > now) throw new RpError('INVALID_ARGUMENT', 'since must not be in the future');
  return Math.max(ms, now - HEALTH_MAX_DAYS * DAY_MS);
}

export function healthKinds(v: unknown): string[] {
  if (v === undefined || v === null) return [...HEALTH_DEFAULT_KINDS];
  if (!Array.isArray(v) || v.length === 0 || v.some((k) => !(HEALTH_KINDS as readonly unknown[]).includes(k))) {
    throw new RpError('INVALID_ARGUMENT', `kinds must be a non-empty list of ${HEALTH_KINDS.map((k) => `"${k}"`).join(', ')}`);
  }
  return [...new Set(v as string[])];
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown, max = 64): string | undefined => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined);
const FIVE_MIN_MS = 5 * 60_000;
/** An ISO time rounded to the nearest 5 minutes, or undefined when it does not parse. */
const round5 = (v: unknown): string | undefined => {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(Math.round(ms / FIVE_MIN_MS) * FIVE_MIN_MS).toISOString() : undefined;
};

/** Keeps only the documented fields of the phone's answer, bounded and rounded. */
export function cleanHealth(raw: unknown, since: number, kinds: string[]): Json {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: Record<string, Json> = { since: new Date(since).toISOString() };
  if (kinds.includes('steps')) {
    const s = (r['steps'] && typeof r['steps'] === 'object' ? r['steps'] : {}) as Record<string, unknown>;
    const days = (Array.isArray(s['days']) ? s['days'] : [])
      .slice(0, HEALTH_MAX_DAYS + 1)
      .map((d) => d as Record<string, unknown>)
      .filter((d) => d && typeof d === 'object' && str(d['date'], 10) && num(d['steps']) !== undefined)
      .map((d) => ({ date: str(d['date'], 10)!, steps: Math.max(0, Math.round(num(d['steps'])!)) }));
    const total = num(s['total']);
    out['steps'] = { total: Math.max(0, Math.round(total ?? days.reduce((a, d) => a + d.steps, 0))), days };
  }
  if (kinds.includes('workouts')) {
    out['workouts'] = (Array.isArray(r['workouts']) ? r['workouts'] : [])
      .slice(0, 100)
      .map((w) => w as Record<string, unknown>)
      .filter((w) => w && typeof w === 'object' && str(w['start']) && str(w['end']))
      .map((w) => {
        const energy = num(w['energyKcal']);
        const distance = num(w['distanceKm']);
        return {
          type: str(w['type']) ?? 'other',
          start: str(w['start'])!,
          end: str(w['end'])!,
          durationMin: Math.max(0, Math.round(num(w['durationMin']) ?? 0)),
          ...(energy !== undefined ? { energyKcal: Math.round(energy) } : {}),
          ...(distance !== undefined ? { distanceKm: Math.round(distance * 100) / 100 } : {}),
        };
      });
  }
  if (kinds.includes('sleep')) {
    const sessions: Json[] = [];
    for (const item of (Array.isArray(r['sleep']) ? r['sleep'] : []).slice(0, 100)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const s = item as Record<string, unknown>;
      const start = round5(s['start']);
      const end = round5(s['end']);
      if (!start || !end) continue;
      sessions.push({ start, end, durationMin: Math.max(0, Math.round(num(s['durationMin']) ?? (Date.parse(end) - Date.parse(start)) / 60_000)) });
    }
    out['sleep'] = sessions;
  }
  return out;
}

/** Keeps only the documented fields of the phone's active notifications list, bounded. */
export function cleanPhoneNotifications(raw: unknown): Json {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>)['notifications'])
      ? ((raw as Record<string, unknown>)['notifications'] as unknown[])
      : [];
  const out: Json[] = [];
  for (const item of list.slice(0, PHONE_NOTIFICATIONS_MAX)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const n = item as Record<string, unknown>;
    const packageName = str(n['packageName'], 200);
    if (!packageName) continue;
    const rawTime = n['postedAt'];
    const ms = typeof rawTime === 'number' ? rawTime : typeof rawTime === 'string' ? Date.parse(rawTime) : NaN;
    if (!Number.isFinite(ms) || ms < 0) continue;
    const id = str(n['id'], 200);
    const app = str(n['app'], 200);
    const title = str(n['title'], 500);
    const text = str(n['text'], 2000);
    const subText = str(n['subText'], 500);
    const category = str(n['category'], 64);
    out.push({
      ...(id !== undefined ? { id } : {}),
      packageName,
      ...(app !== undefined ? { app } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(subText !== undefined ? { subText } : {}),
      ...(category !== undefined ? { category } : {}),
      postedAt: new Date(ms).toISOString(),
    });
  }
  return out;
}

export const PHONE_STEP_MIN_MS = 50;
export const PHONE_PATTERN_MAX_STEPS = 100;
export const PHONE_ALARM_LABEL_MAX = 40;
export const PHONE_FLASH_TEXT_MAX = 200;
/** A wallpaper or overlay image travels by blob first: give the phone time to fetch it. */
export const PHONE_BLOB_CALL_TIMEOUT_MS = 60_000;

function obj(v: Json | undefined, what: string): Record<string, Json> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return v;
}

function result(v: unknown, device: string): Json {
  return (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, Json>), device } : { value: (v ?? null) as Json, device }) as Json;
}

/** Steps checked like sdk.toys.pattern; the phone applies its own cap on top. */
export function phoneSteps(raw: Json | undefined): Array<{ strength: number; durationMs: number }> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > PHONE_PATTERN_MAX_STEPS) throw new RpError('INVALID_ARGUMENT', `steps must be an array of 1..${PHONE_PATTERN_MAX_STEPS} { strength, durationMs }`);
  return raw.map((s, i) => {
    const step = obj(s, `steps[${i}]`);
    const strength = step['strength'];
    const durationMs = step['durationMs'];
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1) throw new RpError('INVALID_ARGUMENT', `steps[${i}].strength must be a number from 0 to 1`);
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) throw new RpError('INVALID_ARGUMENT', `steps[${i}].durationMs must be a positive number of milliseconds`);
    return { strength, durationMs: Math.max(PHONE_STEP_MIN_MS, Math.round(durationMs)) };
  });
}

/** `at` as ms since the epoch, from an ISO time or a number. */
export function alarmTime(v: Json | undefined): number {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'at must be an ISO time or ms since the epoch');
  return Math.round(ms);
}

/** An AssetRef (`{ path }`) or a pack-relative path; undefined when absent. */
export function assetPath(v: Json | undefined): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'object' && !Array.isArray(v) && typeof v['path'] === 'string' && v['path'].trim()) {
    if (v['source'] !== undefined && v['source'] !== 'pack') throw new RpError('INVALID_ARGUMENT', 'only pack assets can be sent to the phone');
    return v['path'].trim();
  }
  throw new RpError('INVALID_ARGUMENT', 'asset must be an AssetRef or a pack-relative path');
}

// ---- widget -----------------------------------------------------------------------------

export const WIDGET_TITLE_MAX = 60;
export const WIDGET_LINE_MAX = 200;
export const WIDGET_BUTTON_ID_MAX = 64;
export const WIDGET_LABEL_MAX = 40;
export const WIDGET_UNTIL_MAX_MS = 30 * DAY_MS;

export interface WidgetContent {
  title?: string;
  line?: string;
  asset?: string;
  tapAction?: { buttonId: string; label: string };
  until?: number;
  discreet?: { title?: string; line?: string };
}

function text(v: unknown, what: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${what} must be a string`);
  const t = v.trim();
  if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${what} must be at most ${max} characters`);
  return t || undefined;
}

/** `sdk.phone.widget.set(opts)`'s content, checked: at least a title, a line or a picture. */
export function widgetContent(v: unknown, now: number): WidgetContent {
  const o = optsOf(v);
  const out: WidgetContent = {};
  const title = text(o['title'], 'title', WIDGET_TITLE_MAX);
  const line = text(o['line'], 'line', WIDGET_LINE_MAX);
  const asset = assetPath(o['asset'] as Json | undefined);
  if (title) out.title = title;
  if (line) out.line = line;
  if (asset) out.asset = asset;
  if (!title && !line && !asset) throw new RpError('INVALID_ARGUMENT', 'give a title, a line or an asset');
  const tap = o['tapAction'];
  if (tap !== undefined && tap !== null) {
    if (typeof tap !== 'object' || Array.isArray(tap)) throw new RpError('INVALID_ARGUMENT', 'tapAction must be { buttonId, label? }');
    const t = tap as Record<string, unknown>;
    const buttonId = text(t['buttonId'], 'tapAction.buttonId', WIDGET_BUTTON_ID_MAX);
    if (!buttonId) throw new RpError('INVALID_ARGUMENT', 'tapAction.buttonId is required');
    out.tapAction = { buttonId, label: text(t['label'], 'tapAction.label', WIDGET_LABEL_MAX) ?? buttonId };
  }
  const until = o['until'];
  if (until !== undefined && until !== null) {
    const ms = typeof until === 'number' ? until : typeof until === 'string' ? Date.parse(until) : NaN;
    if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'until must be an ISO time or epoch milliseconds');
    if (ms <= now) throw new RpError('INVALID_ARGUMENT', 'until must be in the future');
    if (ms > now + WIDGET_UNTIL_MAX_MS) throw new RpError('INVALID_ARGUMENT', 'until must be at most 30 days ahead');
    out.until = Math.round(ms);
  }
  const d = o['discreet'];
  if (d !== undefined && d !== null) {
    if (typeof d !== 'object' || Array.isArray(d)) throw new RpError('INVALID_ARGUMENT', 'discreet must be { title?, line? }');
    const dt = text((d as Record<string, unknown>)['title'], 'discreet.title', WIDGET_TITLE_MAX);
    const dl = text((d as Record<string, unknown>)['line'], 'discreet.line', WIDGET_LINE_MAX);
    if (dt || dl) out.discreet = { ...(dt ? { title: dt } : {}), ...(dl ? { line: dl } : {}) };
  }
  return out;
}

// ---- capture ----------------------------------------------------------------------------

export const CAPTURE_MAX_SECONDS = 60;
export const CAPTURE_OVERLAY_MAX = 120;
export const CAPTURE_TIMEOUT_MIN_MS = 10_000;
export const CAPTURE_TIMEOUT_MAX_MS = 5 * 60_000;
export const CAPTURE_COUNTDOWN_MAX_SECONDS = 30;

export interface CaptureOptions {
  kind: 'photo' | 'video';
  seconds?: number;
  facing?: 'front' | 'back';
  overlay?: string;
  /** Seconds of countdown before the shot or recording (0: none); the user can change it on the phone. */
  countdownSeconds?: number;
  timeoutMs: number;
}

/** `sdk.phone.capture(opts)`'s options, checked; `timeoutMs` defaults to 5 minutes (the user's time). */
export function captureOptions(v: unknown): CaptureOptions {
  const o = optsOf(v);
  const kind = o['kind'] ?? 'photo';
  if (kind !== 'photo' && kind !== 'video') throw new RpError('INVALID_ARGUMENT', 'kind must be "photo" or "video"');
  const out: CaptureOptions = { kind, timeoutMs: CAPTURE_TIMEOUT_MAX_MS };
  const s = o['seconds'];
  if (s !== undefined) {
    if (typeof s !== 'number' || !Number.isFinite(s) || Math.round(s) < 1 || Math.round(s) > CAPTURE_MAX_SECONDS) throw new RpError('INVALID_ARGUMENT', `seconds must be between 1 and ${CAPTURE_MAX_SECONDS}`);
    if (kind !== 'video') throw new RpError('INVALID_ARGUMENT', 'seconds is for kind "video"');
    out.seconds = Math.round(s);
  }
  const f = o['facing'];
  if (f !== undefined) {
    if (f !== 'front' && f !== 'back') throw new RpError('INVALID_ARGUMENT', 'facing must be "front" or "back"');
    out.facing = f;
  }
  const text = o['overlay'];
  if (text !== undefined) {
    if (typeof text !== 'string') throw new RpError('INVALID_ARGUMENT', 'overlay must be a string');
    if (text.trim().length > CAPTURE_OVERLAY_MAX) throw new RpError('INVALID_ARGUMENT', `overlay must be at most ${CAPTURE_OVERLAY_MAX} characters`);
    if (text.trim()) out.overlay = text.trim();
  }
  const cd = o['countdownSeconds'];
  if (cd !== undefined && cd !== null) {
    if (typeof cd !== 'number' || !Number.isInteger(cd) || cd < 0 || cd > CAPTURE_COUNTDOWN_MAX_SECONDS) {
      throw new RpError('INVALID_ARGUMENT', `countdownSeconds must be a whole number from 0 to ${CAPTURE_COUNTDOWN_MAX_SECONDS}`);
    }
    out.countdownSeconds = cd;
  }
  const t = o['timeoutMs'];
  if (t !== undefined) {
    if (typeof t !== 'number' || !Number.isFinite(t) || t < CAPTURE_TIMEOUT_MIN_MS || t > CAPTURE_TIMEOUT_MAX_MS) {
      throw new RpError('INVALID_ARGUMENT', `timeoutMs must be between ${CAPTURE_TIMEOUT_MIN_MS} and ${CAPTURE_TIMEOUT_MAX_MS}`);
    }
    out.timeoutMs = Math.round(t);
  }
  return out;
}

export class PhoneHandler implements CapabilityHandler {
  readonly moduleId = 'phone';

  constructor(private readonly deps: PhoneHandlerDeps) {}

  private get call(): NonNullable<PhoneHandlerDeps['call']> {
    if (!this.deps.call) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    return this.deps.call;
  }

  private share(device: string, packId: string, asset: string): { blob: string; device: string } {
    if (!this.deps.shareAsset) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    return this.deps.shareAsset(device, packId, asset);
  }

  private hushed(context: ActionContext | undefined): boolean {
    return context !== undefined && this.deps.allowNotify !== undefined && !this.deps.allowNotify(characterRef(context.packId, context.characterId));
  }

  async invoke(method: string, args: Json[], context?: ActionContext): Promise<Json | void> {
    const ref = context ? { characterRef: characterRef(context.packId, context.characterId) } : {};
    switch (method) {
      case 'health': {
        const opts = optsOf(args[0]);
        const now = (this.deps.now ?? Date.now)();
        const since = healthSince(opts['since'], now);
        const kinds = healthKinds(opts['kinds']);
        const value = await this.call(phoneDevice(opts['device']), 'health', 'read', { ...ref, since: new Date(since).toISOString(), kinds }, HEALTH_TIMEOUT_MS);
        return cleanHealth(value, since, kinds);
      }
      case 'vibrate': {
        const steps = phoneSteps(args[0]);
        const opts = obj(args[1], 'opts');
        const repeat = opts['repeat'];
        if (!(repeat === undefined || repeat === null || typeof repeat === 'boolean' || (typeof repeat === 'number' && Number.isInteger(repeat) && repeat >= 1 && repeat <= 10_000))) {
          throw new RpError('INVALID_ARGUMENT', 'repeat must be true, false or a whole number of plays from 1');
        }
        const device = phoneDevice(opts['device']);
        if (this.hushed(context)) return { durationMs: 0, clamped: false, amplitude: false, hushed: true };
        return result(await this.call(device, 'vibrate', 'play', { ...ref, steps, ...(repeat !== undefined && repeat !== null ? { repeat } : {}) }), device);
      }
      case 'stopVibrate': {
        const device = phoneDevice(obj(args[0], 'opts')['device']);
        return result(await this.call(device, 'vibrate', 'stop', { ...ref }), device);
      }
      case 'alarm': {
        const opts = obj(args[0], 'opts');
        const at = alarmTime(opts['at']);
        const now = this.deps.now?.() ?? Date.now();
        if (at <= now) throw new RpError('INVALID_ARGUMENT', 'at must be in the future');
        const label = opts['label'];
        if (label !== undefined && label !== null && typeof label !== 'string') throw new RpError('INVALID_ARGUMENT', 'label must be a string');
        const text = typeof label === 'string' ? label.trim().slice(0, PHONE_ALARM_LABEL_MAX) : '';
        const device = phoneDevice(opts['device']);
        if (this.hushed(context)) return { id: 0, at, hushed: true };
        return result(await this.call(device, 'alarm', 'set', { ...ref, at, label: text }), device);
      }
      case 'cancelAlarm': {
        const id = args[0];
        if (typeof id !== 'number' || !Number.isInteger(id)) throw new RpError('INVALID_ARGUMENT', 'id must be the number alarm() returned');
        const device = phoneDevice(obj(args[1], 'opts')['device']);
        return result(await this.call(device, 'alarm', 'cancel', { ...ref, id }), device);
      }
      case 'focus': {
        const opts = obj(args[0], 'opts');
        if (typeof opts['on'] !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'on must be true or false');
        const untilMs = opts['untilMs'];
        if (untilMs !== undefined && untilMs !== null && (typeof untilMs !== 'number' || !Number.isFinite(untilMs) || untilMs <= 0)) {
          throw new RpError('INVALID_ARGUMENT', 'untilMs must be a positive number of milliseconds');
        }
        const device = phoneDevice(opts['device']);
        return result(await this.call(device, 'focus', 'set', { ...ref, on: opts['on'], ...(typeof untilMs === 'number' ? { untilMs: Math.round(untilMs) } : {}) }), device);
      }
      case 'flash': {
        if (!context) throw new RpError('INVALID_ARGUMENT', 'flash needs a pack context');
        const content = obj(args[0], 'content');
        const device = phoneDevice(obj(args[1], 'opts')['device']);
        const asset = assetPath(content['asset']);
        const text = content['text'];
        if (text !== undefined && text !== null && typeof text !== 'string') throw new RpError('INVALID_ARGUMENT', 'text must be a string');
        const words = typeof text === 'string' ? text.trim() : '';
        if (Boolean(asset) === Boolean(words)) throw new RpError('INVALID_ARGUMENT', 'give either asset or text');
        if (words.length > PHONE_FLASH_TEXT_MAX) throw new RpError('INVALID_ARGUMENT', `text must be at most ${PHONE_FLASH_TEXT_MAX} characters`);
        const call: Record<string, unknown> = { ...ref };
        for (const k of ['durationMs', 'opacity'] as const) {
          const v = content[k];
          if (v === undefined || v === null) continue;
          if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', `${k} must be a number`);
          call[k] = v;
        }
        if (this.hushed(context)) return { durationMs: 0, clamped: false, opacity: 0, hushed: true };
        let target = device;
        if (asset) {
          const shared = this.share(device, context.packId, asset);
          call['blob'] = shared.blob;
          target = shared.device;
        } else {
          call['text'] = words;
        }
        return result(await this.call(target, 'overlay', 'show', call, asset ? PHONE_BLOB_CALL_TIMEOUT_MS : undefined), device);
      }
      case 'capture': {
        const opts = captureOptions(args[0]);
        const device = phoneDevice(optsOf(args[0])['device']);
        if (!this.deps.capture || !context) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
        return (await this.deps.capture(device, characterRef(context.packId, context.characterId), opts)) as unknown as Json;
      }
      case 'notifications': {
        const opts = optsOf(args[0]);
        const device = phoneDevice(opts['device']);
        const value = await this.call(device, 'phone-notifications', 'list', { ...ref });
        return cleanPhoneNotifications(value);
      }
      case 'widget.set': {
        if (!context) throw new RpError('INVALID_ARGUMENT', 'widget.set needs a pack context');
        const opts = optsOf(args[0]);
        const content = widgetContent(opts, this.deps.now?.() ?? Date.now());
        const device = phoneDevice(opts['device']);
        const characterRefValue = characterRef(context.packId, context.characterId);
        const widgetId = globalThis.crypto.randomUUID();
        const call: Record<string, unknown> = { ...ref, widgetId };
        if (content.title) call['title'] = content.title;
        if (content.line) call['line'] = content.line;
        if (content.tapAction) call['tap'] = { buttonId: content.tapAction.buttonId };
        if (content.until !== undefined) call['until'] = content.until;
        if (content.discreet) call['discreet'] = content.discreet;
        let target = device;
        if (content.asset) {
          const shared = this.share(device, context.packId, content.asset);
          call['blob'] = shared.blob;
          target = shared.device;
        }
        const value = await this.call(target, 'widget', 'set', call, content.asset ? PHONE_BLOB_CALL_TIMEOUT_MS : undefined);
        if (content.tapAction) this.deps.widgetTap?.(target, widgetId, characterRefValue, { id: content.tapAction.buttonId, label: content.tapAction.label });
        return { ...(result(value, device) as Record<string, Json>), widgetId };
      }
      case 'widget.clear': {
        const device = phoneDevice(optsOf(args[0])['device']);
        return result(await this.call(device, 'widget', 'clear', { ...ref }), device);
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `phone.${method} does not exist`);
    }
  }
}
