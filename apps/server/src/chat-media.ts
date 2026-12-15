/**
 * `chat:media`: the Media tab of a conversation, on the desktop and the phone (shared
 * `collectChatMedia`). The server reads every conversation of the character and its
 * `companion/` folder, where the phone's photos, selfies, videos and voice notes are saved.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mimeFor } from '@rp/pack';
import type { ChatMediaHomeFile, ChatMediaItem, ChatMessage, Session } from '@rp/shared';
import { CHAT_MEDIA_HOME_DIR, chatMediaKind, collectChatMedia } from '@rp/shared';

export interface ChatMediaDeps {
  sessions: { list(): Promise<Session[]>; messages(sessionId: string): Promise<ChatMessage[]> };
  homeDir(characterRef: string): string;
}

/** The media files directly in `<home>/companion/` (the phone saves them flat). */
export async function companionMediaFiles(home: string): Promise<ChatMediaHomeFile[]> {
  const dir = path.join(home, CHAT_MEDIA_HOME_DIR);
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
  const out: ChatMediaHomeFile[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    const mime = mimeFor(e.name);
    if (!chatMediaKind(mime)) continue;
    const st = await fs.promises.stat(path.join(dir, e.name)).catch(() => undefined);
    if (st) out.push({ path: `${CHAT_MEDIA_HOME_DIR}/${e.name}`, bytes: st.size, modifiedAt: st.mtime.toISOString(), mime });
  }
  return out;
}

export async function listChatMedia(deps: ChatMediaDeps, characterRef: string): Promise<ChatMediaItem[]> {
  const sessions = (await deps.sessions.list()).filter((s) => s.characterRef === characterRef);
  const messages = (await Promise.all(sessions.map((s) => deps.sessions.messages(s.id).catch(() => [] as ChatMessage[])))).flat();
  const homeFiles = await companionMediaFiles(deps.homeDir(characterRef));
  return collectChatMedia({ characterRef, messages, homeFiles });
}
