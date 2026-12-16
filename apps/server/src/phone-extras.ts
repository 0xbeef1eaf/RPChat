/**
 * `sdk.phone` app usage, full-screen alerts, system settings, the torch, screenshots and app
 * blocking: each one ability on the phone (`usage`, `alert`, `system-settings`, `torch`,
 * `screenshot`, `app-block`), each with its own switch and permission there. The phone checks it
 * all again (switch, permission, driving); this side checks arguments, hushes what acts on the
 * phone in the quiet window after Stop, shares pack or home files as one-use blobs, and keeps
 * screenshots in the character's home.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { phoneDevice } from '@rp/core';
import { assetKindFor } from '@rp/pack';
import type { ActionContext, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { moveFile } from './asks.js';
import type { ClientGateway } from './gateway.js';
import { assetFile, type AssetFiles } from './routing.js';
import { mediaName } from './phone-media.js';

/** The methods this module answers (the rest of `sdk.phone` is the core handler's). */
export const PHONE_EXTRA_METHODS = [
  'usage',
  'foregroundApp',
  'watchApps',
  'alert',
  'closeAlert',
  'brightness',
  'keepScreenOn',
  'setSound',
  'restoreSettings',
  'torch',
  'stopTorch',
  'screenshot',
  'blockApps',
  'unblockApps',
] as const;

/** What each method needs on the phone. */
const ABILITY: Record<(typeof PHONE_EXTRA_METHODS)[number], string> = {
  usage: 'usage',
  foregroundApp: 'usage',
  watchApps: 'usage',
  alert: 'alert',
  closeAlert: 'alert',
  brightness: 'system-settings',
  keepScreenOn: 'system-settings',
  setSound: 'system-settings',
  restoreSettings: 'system-settings',
  torch: 'torch',
  stopTorch: 'torch',
  screenshot: 'screenshot',
  blockApps: 'app-block',
  unblockApps: 'app-block',
};

/** Undo methods: never hushed, and the phone takes them even when the switch has gone off. */
const UNDO = new Set(['closeAlert', 'restoreSettings', 'stopTorch', 'unblockApps']);

/** A blob or a screenshot: the phone may wait for a download or for the user. */
const BLOB_TIMEOUT_MS = 60_000;
const SCREENSHOT_TIMEOUT_MS = 90_000;

export function isPhoneExtraMethod(method: string): method is (typeof PHONE_EXTRA_METHODS)[number] {
  return (PHONE_EXTRA_METHODS as readonly string[]).includes(method);
}

function opts(v: Json | undefined, what = 'opts'): Record<string, Json> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return v;
}

function num(o: Record<string, Json>, key: string, min: number, max: number): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw new RpError('INVALID_ARGUMENT', `${key} must be a number from ${min} to ${max}`);
  return v;
}

function str(o: Record<string, Json>, key: string, max: number): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${key} must be a string`);
  if (v.trim().length > max) throw new RpError('INVALID_ARGUMENT', `${key} must be at most ${max} characters`);
  return v.trim();
}

function packages(v: Json | undefined, allowEmpty: boolean): string[] {
  if (!Array.isArray(v) || (!allowEmpty && v.length === 0) || v.length > 50 || v.some((p) => typeof p !== 'string' || !/^[A-Za-z0-9_.]{1,200}$/.test(p))) {
    throw new RpError('INVALID_ARGUMENT', `packages must be a list of ${allowEmpty ? '0' : '1'}..50 Android package names (like "com.example.app")`);
  }
  return [...new Set(v as string[])];
}

/** The phone offers [ability] now: its switch is on (for some character) and the permission held. */
function needAbility(gw: ClientGateway, deviceId: string, ability: string): void {
  if (gw.livePhones(ability).some((p) => p.id === deviceId)) return;
  throw new RpError('CAPABILITY_FAILED', `"${ability}" is switched off on the phone, its permission is not granted there, or the app needs an update`, {
    reason: 'ability-off',
    ability,
  } as never);
}

function withDevice(v: unknown, device: string): Json {
  return (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, Json>), device } : { value: (v ?? null) as Json, device }) as Json;
}

export interface PhoneExtrasDeps {
  gw: () => ClientGateway;
  phoneId: (device: string) => string;
  files: AssetFiles;
  allowNotify: (characterRef: string) => boolean;
  now?: () => number;
}

/** One `sdk.phone` call of [PHONE_EXTRA_METHODS]. */
export async function phoneExtra(method: (typeof PHONE_EXTRA_METHODS)[number], args: Json[], context: ActionContext, deps: PhoneExtrasDeps): Promise<Json> {
  const characterRef = `${context.packId}/${context.characterId}`;
  const now = deps.now ?? Date.now;
  // Where the options are: the first argument, or the second after a list / asset / id.
  const o = opts(method === 'watchApps' || method === 'setSound' || method === 'closeAlert' ? args[1] : args[0]);
  const device = phoneDevice(o.device);
  const hushed = !UNDO.has(method) && method !== 'usage' && method !== 'foregroundApp' && method !== 'watchApps' && !deps.allowNotify(characterRef);
  if (hushed) return { hushed: true, device };
  const gw = deps.gw();
  const id = deps.phoneId(device);
  const ability = ABILITY[method];
  if (!UNDO.has(method)) needAbility(gw, id, ability);
  const call = (m: string, a: Record<string, unknown>, timeoutMs?: number) => gw.call(id, ability, m, { characterRef, ...a }, timeoutMs);
  const share = (asset: Json | undefined, kind: 'image' | 'audio'): { blob: string; mime: string } => {
    const { file, mime } = assetFile(asset, context, deps.files);
    if (!mime.startsWith(`${kind}/`)) throw new RpError('INVALID_ARGUMENT', `asset must be ${kind === 'image' ? 'a picture' : 'a sound'} (got ${mime})`);
    const blob = gw.shareBlob(id, async () => {
      const buf = await fs.promises.readFile(file).catch(() => undefined);
      return buf ? { data: new Uint8Array(buf), mime } : undefined;
    }).blob;
    return { blob, mime };
  };

  switch (method) {
    case 'usage': {
      const since = o.since;
      const ms = since === undefined || since === null ? now() - 86_400_000 : typeof since === 'number' ? since : typeof since === 'string' ? Date.parse(since) : NaN;
      if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'since must be an ISO time or epoch milliseconds');
      return withDevice(await call('stats', { since: Math.round(ms) }), device);
    }
    case 'foregroundApp':
      return withDevice(await call('foreground', {}), device);
    case 'watchApps':
      return withDevice(await call('watch', { packages: packages(args[0], true) }), device);
    case 'alert': {
      const title = str(o, 'title', 80);
      if (!title) throw new RpError('INVALID_ARGUMENT', 'title is required');
      const text = str(o, 'text', 500);
      const rawButtons = o.buttons ?? [];
      if (!Array.isArray(rawButtons) || rawButtons.length > 3) throw new RpError('INVALID_ARGUMENT', 'buttons must be a list of at most 3 { id, label }');
      const buttons = rawButtons.map((b, i) => {
        const bo = opts(b, `buttons[${i}]`);
        const bid = str(bo, 'id', 64);
        if (!bid) throw new RpError('INVALID_ARGUMENT', `buttons[${i}].id is required`);
        return { id: bid, label: str(bo, 'label', 30) || bid };
      });
      const timeoutMs = num(o, 'timeoutMs', 5000, 600_000);
      if (o.ring !== undefined && o.ring !== null && typeof o.ring !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'ring must be true or false');
      const alertId = `alert-${randomUUID()}`;
      const a: Record<string, unknown> = { id: alertId, title, buttons };
      if (text) a.text = text;
      if (timeoutMs !== undefined) a.timeoutMs = Math.round(timeoutMs);
      if (o.ring === false) a.ring = false;
      if (o.asset !== undefined && o.asset !== null) a.blob = share(o.asset, 'image').blob;
      gw.rememberAlert(id, alertId, characterRef, buttons);
      const value = await call('show', a, a.blob ? BLOB_TIMEOUT_MS : undefined);
      return withDevice(value, device);
    }
    case 'closeAlert': {
      const alertId = args[0];
      if (alertId !== undefined && alertId !== null && typeof alertId !== 'string') throw new RpError('INVALID_ARGUMENT', 'id must be the id alert() returned');
      return withDevice(await call('hide', typeof alertId === 'string' ? { id: alertId } : {}), device);
    }
    case 'brightness': {
      const level = num(o, 'level', 0, 1);
      if (level === undefined && o.auto !== true) throw new RpError('INVALID_ARGUMENT', 'give level (0..1) or auto: true');
      const durationMs = num(o, 'durationMs', 1000, 3_600_000);
      return withDevice(await call('brightness', { ...(level !== undefined ? { level } : {}), ...(o.auto === true ? { auto: true } : {}), ...(durationMs ? { durationMs: Math.round(durationMs) } : {}) }), device);
    }
    case 'keepScreenOn': {
      if (o.on !== undefined && typeof o.on !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'on must be true or false');
      const durationMs = num(o, 'durationMs', 60_000, 4 * 3_600_000);
      return withDevice(await call('keepScreenOn', { on: o.on !== false, ...(durationMs ? { durationMs: Math.round(durationMs) } : {}) }), device);
    }
    case 'setSound': {
      const kind = o.kind ?? 'ringtone';
      if (kind !== 'ringtone' && kind !== 'notification') throw new RpError('INVALID_ARGUMENT', 'kind must be "ringtone" or "notification"');
      const { blob, mime } = share(args[0], 'audio');
      const title = str(o, 'title', 60) || context.characterId;
      return withDevice(await call('sound', { kind, blob, mime, title }, BLOB_TIMEOUT_MS), device);
    }
    case 'restoreSettings': {
      const what = o.what ?? 'all';
      if (typeof what !== 'string' || !['all', 'brightness', 'screen', 'ringtone', 'notification'].includes(what)) {
        throw new RpError('INVALID_ARGUMENT', 'what must be all, brightness, screen, ringtone or notification');
      }
      return withDevice(await call('restore', { what }), device);
    }
    case 'torch': {
      const pattern = o.pattern;
      if (!Array.isArray(pattern) || pattern.length === 0 || pattern.length > 100) throw new RpError('INVALID_ARGUMENT', 'pattern must be a list of 1..100 { on, ms }');
      const steps = pattern.map((s, i) => {
        const so = opts(s, `pattern[${i}]`);
        if (typeof so.on !== 'boolean' || typeof so.ms !== 'number' || !Number.isFinite(so.ms) || so.ms <= 0) throw new RpError('INVALID_ARGUMENT', `pattern[${i}] must be { on: boolean, ms: number }`);
        return { on: so.on, ms: Math.round(so.ms) };
      });
      const repeat = o.repeat;
      if (repeat !== undefined && repeat !== null && repeat !== true && (typeof repeat !== 'number' || !Number.isInteger(repeat) || repeat < 1 || repeat > 10_000)) {
        throw new RpError('INVALID_ARGUMENT', 'repeat must be true (until stopTorch, at most ten minutes) or a number of plays from 1');
      }
      return withDevice(await call('play', { pattern: steps, repeat: repeat === true ? 0 : typeof repeat === 'number' ? repeat : 1 }), device);
    }
    case 'stopTorch':
      return withDevice(await call('stop', {}), device);
    case 'screenshot': {
      const startedAt = now();
      const value = (await call('take', {}, SCREENSHOT_TIMEOUT_MS)) as { upload?: unknown } | null;
      const client = gw.registry.get(id);
      const upload = typeof value?.upload === 'string' && client ? gw.uploads.take(value.upload, client.id) : undefined;
      if (!upload || upload.purpose !== 'file' || upload.mime !== 'image/png') {
        if (upload) await fs.promises.rm(upload.filePath, { force: true }).catch(() => undefined);
        throw new RpError('CAPABILITY_FAILED', 'the screenshot did not arrive from the phone', { reason: 'upload-failed' } as never);
      }
      const relative = mediaName('png', startedAt, upload.id).replace(/^([^/]+)\//, '$1/screenshots/');
      await moveFile(upload.filePath, path.join(deps.files.homeDir(characterRef), ...relative.split('/')));
      return {
        asset: { source: 'home', path: relative, kind: assetKindFor(relative), mime: 'image/png', bytes: upload.size, tags: ['companion', 'screenshot'] },
        takenAt: new Date(startedAt).toISOString(),
        device: client?.name ?? device,
      } as Json;
    }
    case 'blockApps': {
      const durationMs = num(o, 'durationMs', 60_000, 8 * 3_600_000);
      const message = str(o, 'message', 200);
      return withDevice(await call('set', { packages: packages(o.packages, false), ...(durationMs ? { durationMs: Math.round(durationMs) } : {}), ...(message ? { message } : {}) }), device);
    }
    case 'unblockApps':
      return withDevice(await call('stop', {}), device);
  }
}
