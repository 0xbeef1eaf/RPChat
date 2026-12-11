/**
 * Photos the user takes for a character.
 *
 * - **Ask** (`sdk.camera.ask`): asynchronous, on any device. The request is kept here (it survives
 *   a restart) and returns at once. On a phone the companion shows a notification; opening it brings
 *   up the capture screen with the overlay (`capture.take`). An offline phone gets it when it
 *   reconnects, until the request expires. On a desktop the user is in front of, a notification with
 *   "Take photo" / "Not now" buttons; "Take photo" uses that desktop's webcam. The answer comes back
 *   to the asking character only: `camera-taken`, `camera-declined` or `camera-expired`.
 * - **Phone capture** (`sdk.phone.capture`): the same phone path, waited on.
 *
 * Every phone photo is checked against the capture proof the phone signed, then moved into the
 * character's home under `companion/`.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateCaptureProof } from '@rp/companion-protocol';
import type { CaptureLocation } from '@rp/companion-protocol';
import type { PhoneCapture } from '@rp/core';
import { assetKindFor } from '@rp/pack';
import type { ActionContext, CapabilityHandler, HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import { mediaName, proofProblem } from './phone-media.js';
import type { ServerPresenceProvider } from './presence.js';
import { readJsonFile, writeJsonFile } from './store.js';

/** How far a capture's `takenAt` may be from the call (clocks drift a little). */
export const CAPTURE_CLOCK_SLACK_MS = 2 * 60_000;
export const CAMERA_ASK_DEFAULT_EXPIRY_MS = 30 * 60_000;
export const CAMERA_ASK_MAX_EXPIRY_MS = 6 * 60 * 60_000;
export const CAMERA_ASK_MIN_EXPIRY_MS = 60_000;
export const CAMERA_REASON_MAX = 200;
export const CAMERA_OVERLAY_MAX = 120;
export const CAMERA_ASKS_PER_CHARACTER = 10;
/** Action ids of the desktop notification an ask shows. */
const TAKE = 'camera-take:';
const DECLINE = 'camera-decline:';

const CAPTURE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};

export interface CameraAsk {
  requestId: string;
  /** The pack's own id for the request (unique per character among open ones). */
  id: string;
  characterRef: string;
  sessionId: string;
  kind: 'photo' | 'video';
  seconds?: number;
  facing?: 'front' | 'back';
  reason: string;
  overlay?: string;
  /** What the pack asked for: "auto", "phone", "desktop", or a device id or name. */
  device: string;
  /** The device it went (or goes) to. */
  target: string;
  createdAt: string;
  expiresAt: string;
  /** The server's own use: a to-do item's proof. */
  purpose?: { todo: string };
  /** A desktop ask was shown (it is not shown again on every reconnect). */
  shown?: boolean;
}

export interface CameraDeps {
  dir: string;
  gateway(): ClientGateway | undefined;
  presence: ServerPresenceProvider;
  homeDir(characterRef: string): string;
  emit(event: HostEvent): void;
  /** A to-do item's proof arrived (`purpose.todo`). */
  onTodoProof?(characterRef: string, itemId: string, asset: Json, device: string): Promise<void>;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now?: () => number;
}

function locationOut(l: CaptureLocation | undefined): { lat: number; lon: number; accuracyM?: number } | undefined {
  return l ? { lat: l.lat, lon: l.lon, ...(l.accuracy !== undefined ? { accuracyM: l.accuracy } : {}) } : undefined;
}

function optsOf(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'options must be an object');
  return v as Record<string, unknown>;
}

function str(v: unknown, name: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw new RpError('INVALID_ARGUMENT', `${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${name} must be a string`);
  const t = v.trim();
  if (required && !t) throw new RpError('INVALID_ARGUMENT', `${name} is required`);
  if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${name} must be at most ${max} characters`);
  return t || undefined;
}

export class CameraService {
  private readonly file: string;
  private asks: CameraAsk[];
  private readonly expiry = new Map<string, NodeJS.Timeout>();
  /** Requests with a `capture.take` in flight on a phone. */
  private readonly delivering = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: CameraDeps) {
    fs.mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    this.file = path.join(deps.dir, 'camera-asks.json');
    this.now = deps.now ?? Date.now;
    const raw = readJsonFile<{ asks?: CameraAsk[] }>(this.file);
    this.asks = Array.isArray(raw?.asks) ? raw!.asks.filter((a) => a && typeof a.requestId === 'string') : [];
    for (const a of this.asks) this.armExpiry(a);
  }

  private save(): void {
    writeJsonFile(this.file, { asks: this.asks });
  }

  private armExpiry(a: CameraAsk): void {
    const delay = Math.max(0, Date.parse(a.expiresAt) - this.now());
    const t = setTimeout(() => this.expire(a.requestId), Math.min(delay, 2 ** 31 - 1));
    t.unref?.();
    this.expiry.set(a.requestId, t);
  }

  private take(requestId: string): CameraAsk | undefined {
    const i = this.asks.findIndex((a) => a.requestId === requestId);
    if (i < 0) return undefined;
    const [a] = this.asks.splice(i, 1);
    const t = this.expiry.get(requestId);
    if (t) clearTimeout(t);
    this.expiry.delete(requestId);
    this.save();
    return a;
  }

  private expire(requestId: string): void {
    const a = this.take(requestId);
    if (!a) return;
    this.deps.emit({ name: 'camera-expired', data: { characterRef: a.characterRef, id: a.id, requestId }, at: new Date(this.now()).toISOString() });
  }

  /** Open requests of a character, oldest first. */
  pending(characterRef: string): CameraAsk[] {
    return this.asks.filter((a) => a.characterRef === characterRef).map((a) => ({ ...a }));
  }

  /**
   * `sdk.camera.ask`: keeps the request and returns at once; delivery runs on its own.
   */
  ask(characterRef: string, sessionId: string, raw: unknown, purpose?: CameraAsk['purpose']): { requestId: string; device: string; online: boolean } {
    const o = optsOf(raw);
    const id = str(o.id, 'id', 100, true)!;
    const reason = str(o.reason, 'reason', CAMERA_REASON_MAX, true)!;
    const overlay = str(o.overlay, 'overlay', CAMERA_OVERLAY_MAX);
    const kind = o.kind ?? 'photo';
    if (kind !== 'photo' && kind !== 'video') throw new RpError('INVALID_ARGUMENT', 'kind must be "photo" or "video"');
    let seconds: number | undefined;
    if (o.seconds !== undefined) {
      if (kind !== 'video') throw new RpError('INVALID_ARGUMENT', 'seconds is for kind "video"');
      if (typeof o.seconds !== 'number' || !Number.isFinite(o.seconds) || Math.round(o.seconds) < 1 || Math.round(o.seconds) > 60) throw new RpError('INVALID_ARGUMENT', 'seconds must be 1..60');
      seconds = Math.round(o.seconds);
    }
    const facing = o.facing;
    if (facing !== undefined && facing !== 'front' && facing !== 'back') throw new RpError('INVALID_ARGUMENT', 'facing must be "front" or "back"');
    let expiresInMs = CAMERA_ASK_DEFAULT_EXPIRY_MS;
    if (o.expiresInMs !== undefined) {
      if (typeof o.expiresInMs !== 'number' || !Number.isFinite(o.expiresInMs)) throw new RpError('INVALID_ARGUMENT', 'expiresInMs must be a number');
      expiresInMs = Math.min(CAMERA_ASK_MAX_EXPIRY_MS, Math.max(CAMERA_ASK_MIN_EXPIRY_MS, Math.round(o.expiresInMs)));
    }
    const device = o.device === undefined || o.device === null ? 'auto' : str(o.device, 'device', 128, true)!;
    if (this.asks.some((a) => a.characterRef === characterRef && a.id === id)) {
      throw new RpError('INVALID_ARGUMENT', `a camera request "${id}" is already open; cancel it first`);
    }
    if (this.asks.filter((a) => a.characterRef === characterRef).length >= CAMERA_ASKS_PER_CHARACTER) {
      throw new RpError('INVALID_ARGUMENT', `at most ${CAMERA_ASKS_PER_CHARACTER} camera requests may be open`);
    }
    const target = this.deps.presence.pick('camera-ask', device, { characterRef, sessionId });
    const now = this.now();
    const a: CameraAsk = {
      requestId: randomUUID(),
      id,
      characterRef,
      sessionId,
      kind,
      ...(seconds !== undefined ? { seconds } : {}),
      ...(facing ? { facing } : {}),
      reason,
      ...(overlay ? { overlay } : {}),
      device,
      target: target.id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + expiresInMs).toISOString(),
      ...(purpose ? { purpose } : {}),
    };
    this.asks.push(a);
    this.save();
    this.armExpiry(a);
    void this.deliver(a.requestId);
    return { requestId: a.requestId, device: target.id, online: target.online };
  }

  /** `sdk.camera.cancel(id)`: withdraws an open request. False when there is none. */
  cancel(characterRef: string, id: string): boolean {
    const a = this.asks.find((x) => x.characterRef === characterRef && x.id === id);
    if (!a) return false;
    this.take(a.requestId);
    return true;
  }

  /** A device came online or the user came back to it: deliver what waits for it. */
  deviceReady(deviceId: string): void {
    for (const a of this.asks) if (a.target === deviceId) void this.deliver(a.requestId);
  }

  private async deliver(requestId: string): Promise<void> {
    const a = this.asks.find((x) => x.requestId === requestId);
    const gw = this.deps.gateway();
    if (!a || !gw || this.delivering.has(requestId)) return;
    const device = gw.deviceList().find((d) => d.id === a.target);
    if (!device?.online || (device.kind === 'desktop' && a.shown)) return;
    this.delivering.add(requestId);
    try {
      if (device.kind === 'phone') await this.deliverToPhone(gw, a);
      else await this.deliverToDesktop(gw, a);
    } finally {
      this.delivering.delete(requestId);
    }
  }

  private async deliverToPhone(gw: ClientGateway, a: CameraAsk): Promise<void> {
    const remaining = Date.parse(a.expiresAt) - this.now();
    if (remaining <= 0) return;
    try {
      const shot = await this.phoneCapture(gw, a.target, a.characterRef, {
        kind: a.kind,
        ...(a.seconds !== undefined ? { seconds: a.seconds } : {}),
        ...(a.facing ? { facing: a.facing } : {}),
        ...(a.overlay ? { overlay: a.overlay } : {}),
        reason: a.reason,
        waitMs: remaining,
        timeoutMs: remaining + 60_000,
      });
      if (!this.take(a.requestId)) return; // cancelled or expired meanwhile: the photo is not wanted
      await this.taken(a, shot.asset as unknown as Json, a.target, { takenAt: shot.takenAt, ...(shot.location ? { location: shot.location } : {}), device: shot.device, verified: true }, shot.takenAt);
    } catch (err) {
      const reason = (err as { details?: { reason?: unknown } }).details?.reason;
      if (reason === 'cancelled') {
        if (!this.take(a.requestId)) return;
        this.deps.emit({ name: 'camera-declined', data: { characterRef: a.characterRef, id: a.id, requestId: a.requestId, device: a.target }, at: new Date(this.now()).toISOString() });
        return;
      }
      // Offline, unanswered, a timeout: it stays open and goes out again when the phone is back.
      this.deps.logger.info(`[camera] ask ${a.requestId} to ${a.target} not answered yet (${String(reason ?? (err as Error).message)})`);
    }
  }

  private async deliverToDesktop(gw: ClientGateway, a: CameraAsk): Promise<void> {
    a.shown = true;
    this.save();
    const [packId, characterId] = a.characterRef.split('/');
    const what = a.kind === 'video' ? 'a video' : 'a photo';
    await gw
      .call(a.target, 'ui', 'notify', {
        args: [characterId ?? 'rpchat', `Asks for ${what}: ${a.reason}`, { actions: [{ id: `${TAKE}${a.requestId}`, label: a.kind === 'video' ? 'Record' : 'Take photo' }, { id: `${DECLINE}${a.requestId}`, label: 'Not now' }] }],
        context: { packId, characterId, sessionId: a.sessionId, trigger: { kind: 'sandbox', runId: `camera-ask:${a.requestId}` } },
      })
      .catch((err: unknown) => this.deps.logger.info(`[camera] could not show the ask on ${a.target}: ${(err as Error).message}`));
  }

  /**
   * A `notify-action` for one of the desktop asks: "Take photo" takes it with that desktop's webcam,
   * "Not now" declines. True when it was one of ours.
   */
  async onNotifyAction(actionId: string): Promise<boolean> {
    const take = actionId.startsWith(TAKE);
    if (!take && !actionId.startsWith(DECLINE)) return false;
    const requestId = actionId.slice(take ? TAKE.length : DECLINE.length);
    const a = this.asks.find((x) => x.requestId === requestId);
    if (!a) return true;
    if (!take) {
      this.take(requestId);
      this.deps.emit({ name: 'camera-declined', data: { characterRef: a.characterRef, id: a.id, requestId, device: a.target }, at: new Date(this.now()).toISOString() });
      return true;
    }
    const gw = this.deps.gateway();
    if (!gw) return true;
    const [packId, characterId] = a.characterRef.split('/');
    try {
      const asset = (await gw.call(a.target, 'webcam', a.kind === 'video' ? 'takeVideo' : 'takeImage', {
        args: a.kind === 'video' ? [a.seconds ?? 5] : [],
        context: { packId, characterId, sessionId: a.sessionId, trigger: { kind: 'sandbox', runId: `camera-ask:${requestId}` } },
      })) as Json;
      if (!this.take(requestId)) return true;
      await this.taken(a, asset, a.target, undefined, new Date(this.now()).toISOString());
    } catch (err) {
      this.deps.logger.warn(`[camera] the webcam for ask ${requestId} failed: ${(err as Error).message}`);
    }
    return true;
  }

  private async taken(a: CameraAsk, asset: Json, device: string, capture: Record<string, unknown> | undefined, takenAt: string): Promise<void> {
    this.deps.emit({
      name: 'camera-taken',
      data: { characterRef: a.characterRef, id: a.id, requestId: a.requestId, asset, kind: a.kind, device, ...(capture ? { capture } : {}), takenAt } as unknown as Json,
      at: new Date(this.now()).toISOString(),
    });
    if (a.purpose?.todo && this.deps.onTodoProof) {
      await this.deps.onTodoProof(a.characterRef, a.purpose.todo, asset, device).catch((err: unknown) => this.deps.logger.warn(`[camera] could not attach the proof of ${a.purpose!.todo}`, err));
    }
  }

  /**
   * `capture.take` on a phone, then the result checked against its signed proof and saved under
   * `companion/` in the character's home. Throws `CAPABILITY_FAILED` (`reason: 'unverified'`) when
   * anything is off, and passes the phone's own refusals (`cancelled`, …) on.
   */
  async phoneCapture(
    gw: ClientGateway,
    deviceId: string,
    characterRef: string,
    opts: { kind: 'photo' | 'video'; seconds?: number; facing?: 'front' | 'back'; overlay?: string; reason?: string; waitMs?: number; timeoutMs: number },
  ): Promise<PhoneCapture> {
    const startedAt = this.now();
    const { timeoutMs, ...rest } = opts;
    const value = (await gw.call(deviceId, 'capture', 'take', { ...rest, characterRef }, timeoutMs)) as { upload?: unknown; proof?: unknown; durationMs?: unknown } | null;
    const client = gw.registry.get(deviceId);
    const fail = (why: string): never => {
      this.deps.logger.warn(`[camera] refused a capture: ${why}`);
      throw new RpError('CAPABILITY_FAILED', `The capture could not be verified: ${why}`, { reason: 'unverified' });
    };
    if (!client) return fail('the phone is gone');
    if (!value || typeof value.upload !== 'string') return fail('no upload in the result');
    const upload = gw.uploads.take(value.upload, client.id);
    if (!upload || upload.purpose !== 'capture') return fail('the upload is missing or unfinished');
    const discard = () => fs.promises.rm(upload.filePath, { force: true }).catch(() => undefined);
    const problem = proofProblem(value.proof, upload, client);
    if (problem) {
      await discard();
      return fail(problem);
    }
    const proof = validateCaptureProof(value.proof);
    if (!proof.ok) return fail('malformed proof');
    const now = this.now();
    if (proof.value.takenAt < startedAt - CAPTURE_CLOCK_SLACK_MS || proof.value.takenAt > now + CAPTURE_CLOCK_SLACK_MS) {
      await discard();
      return fail('it was not taken during this request');
    }
    const isVideo = upload.mime.startsWith('video/');
    if (isVideo !== (opts.kind === 'video')) {
      await discard();
      return fail(`asked for a ${opts.kind}, got ${upload.mime}`);
    }
    const ext = CAPTURE_EXTENSIONS[upload.mime];
    if (!ext) {
      await discard();
      return fail(`unsupported type ${upload.mime}`);
    }
    const relative = mediaName(ext, now, upload.id);
    const dest = path.join(this.deps.homeDir(characterRef), ...relative.split('/'));
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    try {
      await fs.promises.rename(upload.filePath, dest);
    } catch {
      await fs.promises.copyFile(upload.filePath, dest);
      await discard();
    }
    const location = locationOut(proof.value.location);
    const durationMs = typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0 ? Math.round(value.durationMs) : undefined;
    return {
      asset: { source: 'home', path: relative, kind: assetKindFor(relative), mime: upload.mime, bytes: upload.size, tags: ['companion'] } as PhoneCapture['asset'],
      kind: opts.kind,
      takenAt: new Date(proof.value.takenAt).toISOString(),
      ...(location ? { location } : {}),
      device: client.name,
      verified: true,
      ...(durationMs !== undefined && isVideo ? { durationMs } : {}),
    };
  }
}

/** `sdk.camera`: ask the user for a photo or clip, list and cancel open requests. */
export class CameraHandler implements CapabilityHandler {
  readonly moduleId = 'camera';
  constructor(private readonly camera: CameraService) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'ask':
        return this.camera.ask(ref, context.sessionId, args[0]) as unknown as Json;
      case 'pending':
        return this.camera.pending(ref).map(({ requestId, id, kind, reason, device, target, createdAt, expiresAt }) => ({ requestId, id, kind, reason, device: target, asked: device, createdAt, expiresAt })) as unknown as Json;
      case 'cancel': {
        const id = args[0];
        if (typeof id !== 'string' || !id.trim()) throw new RpError('INVALID_ARGUMENT', 'cancel expects the id given to ask');
        return this.camera.cancel(ref, id.trim());
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.camera.${method}`);
    }
  }
}
