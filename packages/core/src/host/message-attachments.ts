/**
 * Files sent with a message (`sdk.messaging.notify(text, { attach })` / `send`): pictures, sounds
 * and short videos, from the pack or the character home. The dispatcher has already turned each
 * item into a pack path or `home:<path>` of the right kind, the way it does `sdk.media`'s assets
 * (dispatcher.ts); `resolveAttachments` finds the files, checks their size and fails with
 * INVALID_ARGUMENT before anything is sent. `sendTelegramMedia` carries them to a Telegram chat.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { mimeFor } from '@rp/pack';
import type { ChatAttachment, Json } from '@rp/shared';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';

/** At most this many files go with one message. */
export const MAX_ATTACHMENTS = 4;
/**
 * The largest file of each kind: what a Telegram bot may upload (10 MB for a photo, 50 MB for
 * anything else). The phone takes anything up to its 64 MiB blob limit, so these hold everywhere.
 */
export const ATTACHMENT_MAX_BYTES: Readonly<Record<AttachmentKind, number>> = {
  image: 10 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 50 * 1024 * 1024,
};
/** Telegram's limit on a caption; a longer text goes as a message of its own. */
export const TELEGRAM_CAPTION_MAX = 1024;
const TELEGRAM_MEDIA_TIMEOUT_MS = 120_000;

export type AttachmentKind = 'image' | 'audio' | 'video';

/** One file to send, found and checked. */
export interface MessageAttachment {
  /** The item as the dispatcher normalised it: a pack path or `home:<path>`. */
  asset: string;
  source: 'pack' | 'home';
  /** Relative to the pack root or the home. */
  path: string;
  /** Absolute. */
  file: string;
  name: string;
  mime: string;
  kind: AttachmentKind;
  bytes: number;
}

/** The `attach` option of a messaging call's options, or undefined when there is none. */
export function attachOption(opts: unknown): unknown {
  return opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>)['attach'] : undefined;
}

/** The kind a mime type is sent as, or undefined when it cannot be attached. */
export function attachmentKind(mime: string): AttachmentKind | undefined {
  if (mime.startsWith('image/') && mime !== 'image/svg+xml') return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  return undefined;
}

/**
 * The files of an `attach` option, checked: at most four, each an existing image, audio or video
 * file within its size cap. `locate` gives the absolute file of a pack path or `home:<path>`
 * (throwing when it leaves its root). Throws INVALID_ARGUMENT naming the first problem.
 */
export async function resolveAttachments(raw: unknown, locate: (asset: string) => string): Promise<MessageAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new RpError('INVALID_ARGUMENT', 'attach must be an array of assets (AssetRef or path)');
  if (raw.length > MAX_ATTACHMENTS) throw new RpError('INVALID_ARGUMENT', `attach takes at most ${MAX_ATTACHMENTS} files (got ${raw.length})`, { reason: 'too-many', max: MAX_ATTACHMENTS });
  const out: MessageAttachment[] = [];
  for (const item of raw) {
    const asset = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string' ? assetString(item as { path: string; source?: unknown }) : undefined;
    if (!asset) throw new RpError('INVALID_ARGUMENT', 'each attach item must be an AssetRef or a path');
    const home = asset.startsWith(HOME_ASSET_PREFIX);
    const rel = home ? asset.slice(HOME_ASSET_PREFIX.length) : asset;
    const mime = mimeFor(rel);
    const kind = attachmentKind(mime);
    if (!kind) throw new RpError('INVALID_ARGUMENT', `attach takes images, audio and video; "${rel}" is ${mime}`, { path: rel, reason: 'wrong-type' });
    let file: string;
    try {
      file = locate(asset);
    } catch (err) {
      throw new RpError('INVALID_ARGUMENT', `"${rel}" cannot be attached: ${(err as Error).message}`, { path: rel, reason: 'missing' });
    }
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat?.isFile()) throw new RpError('INVALID_ARGUMENT', `"${rel}" is not a file ${home ? 'in your home folder' : 'in the pack'}`, { path: rel, reason: 'missing' });
    const max = ATTACHMENT_MAX_BYTES[kind];
    if (stat.size > max) {
      throw new RpError('INVALID_ARGUMENT', `"${rel}" is ${mb(stat.size)}; a ${kind} may be at most ${mb(max)}`, { path: rel, reason: 'too-big', bytes: stat.size, max });
    }
    out.push({ asset, source: home ? 'home' : 'pack', path: rel, file, name: path.basename(rel), mime, kind, bytes: stat.size });
  }
  return out;
}

function assetString(ref: { path: string; source?: unknown }): string {
  return ref.source === 'home' && !ref.path.startsWith(HOME_ASSET_PREFIX) ? `${HOME_ASSET_PREFIX}${ref.path}` : ref.path;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The attachment as a chat message keeps it: fetched by its blob id (`pack:<packId>/<path>`, `home:<ref>/<path>`). */
export function chatAttachment(a: MessageAttachment, packId: string, characterRef: string): ChatAttachment {
  const blob = a.source === 'home' ? `home:${encodeURIComponent(characterRef)}/${a.path}` : `pack:${packId}/${a.path}`;
  return { kind: a.kind, blob, mime: a.mime, size: a.bytes, name: a.name };
}

// ---- Telegram ----------------------------------------------------------------

/** Where a Telegram message goes: the Bot API base (`https://api.telegram.org/bot<token>`), the chat and its forum topic. */
export interface TelegramTarget {
  base: string;
  chatId: string;
  topicId?: number;
}

/** Turns an audio file into OGG/Opus for a voice note, in a folder of its own; undefined when it cannot. The caller removes that folder. */
export type ToVoiceNote = (file: string) => Promise<string | undefined>;

export interface TelegramMediaResult {
  ok: boolean;
  /** The message that carries the text (its caption, or the text sent on its own). */
  messageId?: string;
  /** Files Telegram took. */
  attached: number;
  /** How each sound went: `voice` (a voice note) or `audio` (a music file, when it could not be made a voice note). */
  audio?: Array<'voice' | 'audio'>;
}

/** Audio Telegram plays as a voice note as it is (OGG/Opus, MP3, M4A). */
const VOICE_READY = /\.(ogg|oga|opus|mp3|m4a)$/i;

/**
 * Send `text` with `attachments` to a Telegram chat. Pictures and videos go together (sendPhoto,
 * sendVideo, or sendMediaGroup for several), sounds each as a voice note (sendVoice; a wav or flac
 * is made OGG/Opus with `toVoice` first, and sent with sendAudio when that is not possible). The
 * text is the caption of the first message; it goes as a message of its own first when it is
 * longer than a caption may be, or when it carries buttons (`replyMarkup`), which only a text
 * message can take for a group. `sendText` sends that message (the channel's own sendMessage).
 */
export async function sendTelegramMedia(
  target: TelegramTarget,
  text: string,
  attachments: MessageAttachment[],
  opts: {
    replyMarkup?: Json;
    sendText: (text: string, replyMarkup?: Json) => Promise<{ ok: boolean; messageId?: string }>;
    fetchImpl?: typeof fetch;
    toVoice?: ToVoiceNote;
  },
): Promise<TelegramMediaResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let caption: string | undefined = text;
  let ok = true;
  let messageId: string | undefined;
  if (text.length > TELEGRAM_CAPTION_MAX || opts.replyMarkup !== undefined) {
    const sent = await opts.sendText(text, opts.replyMarkup);
    ok = sent.ok;
    messageId = sent.messageId;
    caption = undefined;
    if (!ok) return { ok, attached: 0 };
  }
  const takeCaption = (): string | undefined => {
    const c = caption;
    caption = undefined;
    return c;
  };
  const common = (form: FormData): void => {
    form.set('chat_id', target.chatId);
    if (target.topicId !== undefined) form.set('message_thread_id', String(target.topicId));
  };
  const call = async (method: string, form: FormData): Promise<{ ok: boolean; messageId?: string }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TELEGRAM_MEDIA_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${target.base}/${method}`, { method: 'POST', body: form, signal: controller.signal });
      const good = res.status >= 200 && res.status < 300;
      const payload = good ? await Promise.resolve().then(() => res.json()).catch(() => undefined) : undefined;
      const result = (payload as { result?: unknown } | undefined)?.result;
      const first = Array.isArray(result) ? result[0] : result;
      const id = (first as { message_id?: unknown } | undefined)?.message_id;
      return { ok: good, ...(typeof id === 'number' || (typeof id === 'string' && id) ? { messageId: String(id) } : {}) };
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Sending ${method} to Telegram failed: ${(err as Error).message}`, { reason: 'send-failed' }, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  };
  const blob = async (file: string, mime: string): Promise<Blob> => new Blob([new Uint8Array(await fs.promises.readFile(file))], { type: mime });

  let attached = 0;
  const visual = attachments.filter((a) => a.kind !== 'audio');
  const sounds = attachments.filter((a) => a.kind === 'audio');
  if (visual.length === 1) {
    const a = visual[0]!;
    const form = new FormData();
    common(form);
    const field = a.kind === 'image' ? 'photo' : 'video';
    form.set(field, await blob(a.file, a.mime), a.name);
    const c = takeCaption();
    if (c) form.set('caption', c);
    const r = await call(a.kind === 'image' ? 'sendPhoto' : 'sendVideo', form);
    ok &&= r.ok;
    if (r.ok) attached += 1;
    if (c !== undefined && r.messageId) messageId = r.messageId;
  } else if (visual.length > 1) {
    const form = new FormData();
    common(form);
    const c = takeCaption();
    const media = await Promise.all(
      visual.map(async (a, i) => {
        form.set(`file${i}`, await blob(a.file, a.mime), a.name);
        return { type: a.kind === 'image' ? 'photo' : 'video', media: `attach://file${i}`, ...(i === 0 && c ? { caption: c } : {}) };
      }),
    );
    form.set('media', JSON.stringify(media));
    const r = await call('sendMediaGroup', form);
    ok &&= r.ok;
    if (r.ok) attached += visual.length;
    if (c !== undefined && r.messageId) messageId = r.messageId;
  }
  const how: Array<'voice' | 'audio'> = [];
  for (const a of sounds) {
    let file = a.file;
    let mime = a.mime;
    let name = a.name;
    let made: string | undefined;
    if (!VOICE_READY.test(a.name) && opts.toVoice) {
      made = await opts.toVoice(a.file).catch(() => undefined);
      if (made) {
        file = made;
        mime = 'audio/ogg';
        name = `${path.parse(a.name).name}.ogg`;
      }
    }
    const asVoice = made !== undefined || VOICE_READY.test(a.name);
    try {
      const form = new FormData();
      common(form);
      form.set(asVoice ? 'voice' : 'audio', await blob(file, mime), name);
      const c = takeCaption();
      if (c) form.set('caption', c);
      const r = await call(asVoice ? 'sendVoice' : 'sendAudio', form);
      ok &&= r.ok;
      if (r.ok) attached += 1;
      if (c !== undefined && r.messageId) messageId = r.messageId;
      how.push(asVoice ? 'voice' : 'audio');
    } finally {
      if (made) await fs.promises.rm(path.dirname(made), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return { ok, ...(messageId !== undefined ? { messageId } : {}), attached, ...(how.length > 0 ? { audio: how } : {}) };
}

/**
 * A `ToVoiceNote` that runs ffmpeg (`command`, default `ffmpeg` on PATH) to make OGG/Opus. Answers
 * undefined when ffmpeg is missing or fails, so the sound goes as a music file instead.
 */
export function ffmpegVoiceNote(command = 'ffmpeg', timeoutMs = 60_000): ToVoiceNote {
  return async (file) => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rp-voice-note-'));
    const out = path.join(dir, 'note.ogg');
    const done = await new Promise<boolean>((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(command, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-vn', '-ac', '1', '-c:a', 'libopus', '-b:a', '48k', out], { stdio: 'ignore' });
      } catch {
        resolve(false);
        return;
      }
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0);
      });
    });
    if (done && (await fs.promises.stat(out).catch(() => undefined))?.size) {
      return out;
    }
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return undefined;
  };
}
