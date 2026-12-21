/**
 * `rpchat-server sessions …`: read a running server's sessions and fix the text of a message.
 *
 *   rpchat-server sessions list [--json]
 *   rpchat-server sessions messages <sessionId> [--json]
 *   rpchat-server sessions edit-message <sessionId> <messageId> (<text> | --file <path> | --file -)
 *
 * Everything goes through the local control socket (`control.sock`, mode 0600), never by writing
 * data files, so the live engine makes the change and connected clients see it (`message-updated`).
 * Whoever can reach that socket is on the server host, so it acts with admin authority, like
 * `sessions:editMessage` for an admin client.
 */
import * as fs from 'node:fs';
import type { ChatMessage, Session } from '@rp/shared';
import { sendControlRequest } from './control.js';

export interface SessionsCommandOptions {
  dataDir: string;
  positional: string[];
  file?: string;
  json?: boolean;
  /** Tests: where `--file -` reads from, and where output goes. */
  readStdin?: () => Promise<string>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  send?: typeof sendControlRequest;
}

const USAGE = [
  'Usage:',
  '  rpchat-server sessions list [--json]',
  '  rpchat-server sessions messages <sessionId> [--json]',
  '  rpchat-server sessions edit-message <sessionId> <messageId> (<text> | --file <path> | --file -)',
].join('\n');

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** Pure: one message as the `messages` listing prints it — a header line, then the text indented. */
export function formatMessage(m: ChatMessage): string[] {
  const tags = [m.origin, m.kind === 'emote' ? 'emote' : undefined, m.as ? `as ${m.as}` : undefined].filter(Boolean);
  const head = `${m.id}  ${m.createdAt}  ${m.role}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  const body = m.content.length > 0 ? m.content.split('\n').map((l) => `    ${l}`) : ['    (no text)'];
  return [head, ...body];
}

/** The CLI side. Resolves the exit code: 0 on success, 1 when the server refused, 2 on bad usage. */
export async function runSessionsCommand(o: SessionsCommandOptions): Promise<number> {
  const out = o.out ?? ((l: string) => console.log(l));
  const err = o.err ?? ((l: string) => console.error(l));
  const send = o.send ?? sendControlRequest;
  const [action = 'list', ...rest] = o.positional;

  try {
    if (action === 'list' && rest.length === 0) {
      const sessions = await send<Session[]>(o.dataDir, { cmd: 'sessions:list' });
      if (o.json) {
        out(JSON.stringify(sessions, null, 2));
        return 0;
      }
      if (sessions.length === 0) out('No sessions.');
      for (const s of sessions) {
        out(`${s.id}  ${s.characterRef}  ${s.messageCount} message(s)${s.parentId ? `  thread of ${s.parentId}` : ''}  "${s.title}"`);
      }
      return 0;
    }

    if (action === 'messages' && rest.length === 1) {
      const messages = await send<ChatMessage[]>(o.dataDir, { cmd: 'sessions:messages', args: { sessionId: rest[0] } }, 30_000);
      if (o.json) {
        out(JSON.stringify(messages, null, 2));
        return 0;
      }
      if (messages.length === 0) out('No messages.');
      for (const m of messages) for (const line of formatMessage(m)) out(line);
      return 0;
    }

    if (action === 'edit-message') {
      const [sessionId, messageId, inline, ...extra] = rest;
      const hasFile = o.file !== undefined;
      if (!sessionId || !messageId || extra.length > 0 || (inline === undefined) === !hasFile) {
        err(USAGE);
        return 2;
      }
      let text: string;
      if (inline !== undefined) text = inline;
      else {
        try {
          text = o.file === '-' ? await (o.readStdin ?? (() => readAll(process.stdin)))() : fs.readFileSync(o.file!, 'utf8');
        } catch (e) {
          err(`could not read the text: ${(e as Error).message}`);
          return 2;
        }
        // A file's (or a heredoc's) closing newline is not part of the message.
        text = text.replace(/\r?\n$/, '');
      }
      const edited = await send<ChatMessage>(o.dataDir, { cmd: 'sessions:editMessage', args: { sessionId, messageId, text } }, 30_000);
      if (o.json) out(JSON.stringify(edited, null, 2));
      else {
        out(`Edited message ${edited.id} in session ${edited.sessionId}:`);
        for (const line of formatMessage(edited)) out(line);
      }
      return 0;
    }
  } catch (e) {
    err(`sessions: ${(e as Error).message}`);
    return 1;
  }

  err(USAGE);
  return 2;
}
