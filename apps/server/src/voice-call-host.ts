/**
 * What the server gives `VoiceCallService` (voice-call.ts): the character's voice made exactly as
 * `sdk.voice.speak` makes it (its own `ServerVoiceHandler`, voice director included, whose
 * "playback" only hands the file back), its turns in the conversation, and its name and picture.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterVoice, Json } from '@rp/shared';
import { RpError, parseCharacterRef } from '@rp/shared';
import type { SpeechService } from './speech.js';
import type { VoiceCallDeps } from './voice-call.js';
import { ServerVoiceHandler, type ServerVoiceDeps } from './voice.js';

/** Biggest picture sent with an incoming call (as a data: URL). */
const MAX_PICTURE_BYTES = 512 * 1024;
const PICTURE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/** The note every turn on a call gets, before the call's own `note`. */
export const CALL_TURN_NOTE =
  'You are on a live voice call with the user: what they said was transcribed from speech, and your reply is spoken aloud in your voice. Answer the way you would talk: short, natural spoken sentences, no actions, emotes, stage directions, lists or formatting. Recognition can mishear; ask if something makes no sense.';

/** How a call's user message is marked (`ChatMessage.via`). */
export const CALL_VIA = { kind: 'call', channel: 'voice call' } as const;

export interface CallHostDeps {
  speech?: SpeechService;
  character(ref: string): { voice?: CharacterVoice; dir: string } | undefined;
  characterName(ref: string): string;
  /** The character's avatar file (absolute), if it has one. */
  avatarFile(ref: string): string | undefined;
  files: ServerVoiceDeps['files'];
  complete?: ServerVoiceDeps['complete'];
  logger?: ServerVoiceDeps['logger'];
  chat: {
    callTurn(sessionId: string, text: string, opts: { via: { kind: string; channel: string }; turnNotes?: string[]; signal?: AbortSignal }): Promise<string>;
    callLine(sessionId: string, text: string): Promise<void>;
  };
}

type HostPart = Pick<VoiceCallDeps, 'checkVoice' | 'synthesize' | 'turn' | 'said' | 'character'>;

export function callHostDeps(deps: CallHostDeps): HostPart {
  // A media module that plays nothing: `speak` makes the file and hands it back here.
  const keep: CapabilityHandler = { moduleId: 'media', invoke: async (method) => (method === 'playAudio' ? { device: 'call' } : undefined) };
  const voice = new ServerVoiceHandler({
    ...(deps.speech ? { speech: deps.speech } : {}),
    character: deps.character,
    files: deps.files,
    media: keep,
    ...(deps.complete ? { complete: deps.complete } : {}),
    ...(deps.logger ? { logger: deps.logger } : {}),
  });
  return {
    checkVoice: (ref) => {
      if (!deps.character(ref)?.voice?.reference) {
        throw new RpError('CAPABILITY_FAILED', 'sdk.voice.call: the character has no voice: give the character a 5-10 second wav recording of its voice as voice.reference in character.json', {
          reason: 'no-voice',
        });
      }
    },
    synthesize: async (text, call) => {
      const { packId, characterId } = parseCharacterRef(call.characterRef);
      const context = { packId, characterId, sessionId: call.sessionId, trigger: { kind: 'sandbox', runId: 'voice-call' } } as unknown as ActionContext;
      const said = (await voice.invoke('speak', [text, {}] as Json[], context)) as { file?: { path?: string }; durationMs?: number };
      const rel = said.file?.path;
      if (!rel) throw new RpError('CAPABILITY_FAILED', 'the speech engine made no audio');
      const file = path.join(deps.files.homeDir(call.characterRef), ...rel.split('/'));
      try {
        return { wav: await fs.promises.readFile(file), durationMs: typeof said.durationMs === 'number' ? said.durationMs : 0 };
      } finally {
        // Nothing said on a call is kept.
        await fs.promises.rm(file, { force: true }).catch(() => undefined);
      }
    },
    turn: (sessionId, text, opts) => deps.chat.callTurn(sessionId, text, { via: CALL_VIA, turnNotes: [CALL_TURN_NOTE, ...(opts.note ? [opts.note] : [])], signal: opts.signal }),
    said: (sessionId, text) => deps.chat.callLine(sessionId, text),
    character: (ref) => {
      const name = deps.characterName(ref);
      const file = deps.avatarFile(ref);
      const mime = file ? PICTURE_MIME[path.extname(file).toLowerCase()] : undefined;
      try {
        if (file && mime && fs.statSync(file).size <= MAX_PICTURE_BYTES) return { name, picture: `data:${mime};base64,${fs.readFileSync(file).toString('base64')}` };
      } catch {
        /* no picture */
      }
      return { name };
    },
  };
}
