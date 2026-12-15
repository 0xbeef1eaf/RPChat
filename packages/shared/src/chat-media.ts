/**
 * The Media tab of a conversation (desktop and phone): every picture, video and sound shared
 * between the user and one character, newest first.
 *
 * - From the character: the files kept with its messages (`ChatMessage.attachments`).
 * - From the user: what the companion phone saved in the character's home under `companion/`:
 *   photos and voice messages sent from the phone (`MessageVia.photos` / `voice`), and the
 *   selfies, videos and voice notes the character asked for (`sdk.phone.capture`, `sdk.voice.ask`).
 *
 * Pure: the server reads the messages and the folder and hands them in (`chat:media`).
 */
import type { ChatMessage } from './chat.js';

export type ChatMediaKind = 'image' | 'video' | 'audio';

export interface ChatMediaItem {
  /** The blob id the clients fetch it by (`pack:…` or `home:<characterRef, URI-encoded>/<path>`), as `ChatAttachment.blob`. */
  blob: string;
  kind: ChatMediaKind;
  mime: string;
  /** Bytes, when known. */
  size?: number;
  /** The file name, for display. */
  name: string;
  /** When it was shared (the message's time, else the file's). ISO 8601. */
  at: string;
  /** Who shared it. */
  from: 'character' | 'user';
  /** The message it came with, when there is one. */
  sessionId?: string;
  messageId?: string;
}

/** The most items one `chat:media` answer holds (the newest). */
export const CHAT_MEDIA_MAX = 500;

/** The folder in a character's home that the companion phone's media is saved in. */
export const CHAT_MEDIA_HOME_DIR = 'companion';

/** A file in the character's `companion/` folder. */
export interface ChatMediaHomeFile {
  /** Relative to the character's home, e.g. `companion/2026-12-06T12-30-00-123Z-1a2b3c4d.jpg`. */
  path: string;
  bytes: number;
  /** ISO 8601. */
  modifiedAt: string;
  mime: string;
}

/** Pure: the blob id of a file in a character's home. */
export function homeBlobId(characterRef: string, relPath: string): string {
  return `home:${encodeURIComponent(characterRef)}/${relPath}`;
}

/** Pure: what a mime type is shown as, or undefined when it is not media. */
export function chatMediaKind(mime: string): ChatMediaKind | undefined {
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  return undefined;
}

/** `2026-12-06T12-30-00-123Z-…` (the phone media name) back to an ISO time. */
function timeFromName(relPath: string): string | undefined {
  const m = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(relPath.slice(relPath.lastIndexOf('/') + 1));
  if (!m) return undefined;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`;
  return Number.isFinite(Date.parse(iso)) ? iso : undefined;
}

const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/**
 * Pure: the Media tab's items for one character, newest first, at most `max`.
 * `messages`: every message of the character's conversations. `homeFiles`: its `companion/`
 * folder; a file a message names but the folder no longer has is left out.
 */
export function collectChatMedia(input: { characterRef: string; messages: ChatMessage[]; homeFiles: ChatMediaHomeFile[]; max?: number }): ChatMediaItem[] {
  const files = new Map(input.homeFiles.map((f) => [f.path, f]));
  const out = new Map<string, ChatMediaItem>();
  const fromFile = (f: ChatMediaHomeFile, extra: Partial<ChatMediaItem>): void => {
    const kind = chatMediaKind(f.mime);
    if (!kind) return;
    const blob = homeBlobId(input.characterRef, f.path);
    if (out.has(blob)) return;
    out.set(blob, { blob, kind, mime: f.mime, size: f.bytes, name: baseName(f.path), at: timeFromName(f.path) ?? f.modifiedAt, from: 'user', ...extra });
  };
  // The user's, with the message they came with.
  for (const m of input.messages) {
    if (m.role !== 'user' || !m.via) continue;
    for (const p of [...(m.via.photos ?? []), ...(m.via.voice ? [m.via.voice] : [])]) {
      const f = files.get(p);
      if (f) fromFile(f, { at: m.createdAt, sessionId: m.sessionId, messageId: m.id });
    }
  }
  // The user's that no message names: captures and voice notes the character asked for.
  for (const f of input.homeFiles) fromFile(f, {});
  // The character's.
  for (const m of input.messages) {
    if (m.role !== 'assistant' || !m.attachments) continue;
    for (const a of m.attachments) {
      if (out.has(a.blob)) continue;
      out.set(a.blob, { blob: a.blob, kind: a.kind, mime: a.mime, size: a.size, name: a.name, at: m.createdAt, from: 'character', sessionId: m.sessionId, messageId: m.id });
    }
  }
  return [...out.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, input.max ?? CHAT_MEDIA_MAX);
}
