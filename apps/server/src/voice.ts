/**
 * `sdk.voice` on the server. `speak` makes the speech here, with Chatterbox Turbo in the
 * character's own voice (`voice.reference` in character.json), saves it in the character's home
 * under `voice/`, and plays it like `sdk.media.playAudio` would: on the device the user is on, or
 * the one named. `transcribe` turns an audio file (a phone voice message, say) into text.
 *
 * Without the server's speech engine, or for a character whose voice the server cannot make (no
 * reference clip, a `.qvoice` profile, or `speak(text, { voice })` naming another model), the call
 * goes to a desktop as before. `listen` and `listenFor` need a microphone and stay on the desktop.
 */
import { createHash, randomInt } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveAssetPath } from '@rp/pack';
import type { ActionContext, CapabilityHandler, CharacterVoice, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { assetFile, deviceOption, type AssetFiles } from './routing.js';
import type { SpeechService } from './speech.js';

/** The folder in a character's home that spoken lines are saved in. */
export const VOICE_DIR = 'voice';
/** Spoken lines kept per character; the oldest go first. */
const KEEP_LINES = 200;
/** Longest line `speak` takes, in characters. */
export const MAX_SPEAK_CHARS = 2000;
/** Reference clips the server can read (a `.qvoice` is a Qwen3-TTS speaker profile, not audio). */
const REFERENCE_AUDIO = /\.(wav|flac|mp3|m4a|ogg)$/i;

export interface ServerVoiceDeps {
  speech: SpeechService;
  /** The character's voice and its folder on disk (absolute), or undefined when unknown. */
  character(ref: string): { voice?: CharacterVoice; dir: string } | undefined;
  files: AssetFiles;
  /** `sdk.media` (routes `playAudio` to a phone or a desktop, closes handles). */
  media: CapabilityHandler;
  /** `sdk.voice` on a desktop: everything the server does not do itself. */
  desktop: CapabilityHandler;
  sleep?: (ms: number) => Promise<void>;
}

function refOf(context: ActionContext): string {
  return `${context.packId}/${context.characterId}`;
}

function optionsAt(args: Json[], i: number): Record<string, unknown> {
  const o = args[i];
  return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
}

export class ServerVoiceHandler implements CapabilityHandler {
  readonly moduleId = 'voice';
  /** What each character is saying, for `stop`. */
  private readonly playing = new Map<string, Json>();

  constructor(private readonly deps: ServerVoiceDeps) {}

  async invoke(method: string, args: Json[] = [], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'speak': {
        const reference = this.reference(args, context);
        if (!reference) return this.deps.desktop.invoke(method, args, context);
        return this.speak(args, context, reference);
      }
      case 'stop': {
        const handle = this.playing.get(refOf(context));
        this.playing.delete(refOf(context));
        if (handle) await this.deps.media.invoke('close', [handle], context).catch(() => undefined);
        // A desktop may be speaking for this character too (the fallback path).
        await Promise.resolve(this.deps.desktop.invoke('stop', [], context)).catch(() => undefined);
        return;
      }
      case 'transcribe':
        return this.transcribe(args, context);
      default:
        return this.deps.desktop.invoke(method, args, context);
    }
  }

  /** The character's reference clip when the server can speak for it, else undefined. */
  private reference(args: Json[], context: ActionContext): string | undefined {
    if (!this.deps.speech.available) return undefined;
    if (typeof optionsAt(args, 1).voice === 'string') return undefined;
    const character = this.deps.character(refOf(context));
    const rel = character?.voice?.reference;
    if (!character || !rel || !REFERENCE_AUDIO.test(rel)) return undefined;
    try {
      const file = resolveAssetPath(character.dir, rel);
      return fs.statSync(file).isFile() ? file : undefined;
    } catch {
      return undefined;
    }
  }

  private async speak(args: Json[], context: ActionContext, reference: string): Promise<Json> {
    const text = typeof args[0] === 'string' ? args[0].trim() : '';
    if (!text) throw new RpError('INVALID_ARGUMENT', 'sdk.voice.speak expects the text to say');
    if (text.length > MAX_SPEAK_CHARS) throw new RpError('INVALID_ARGUMENT', `sdk.voice.speak takes at most ${MAX_SPEAK_CHARS} characters`);
    const opts = optionsAt(args, 1);
    const ref = refOf(context);
    const voice = this.deps.character(ref)?.voice ?? {};
    // A pinned seed (and the default) gives a line the same delivery every time; -1 lets it vary.
    const seed = typeof voice.seed === 'number' && voice.seed >= 0 ? Math.floor(voice.seed) : voice.seed === -1 ? randomInt(2 ** 31) : 0;
    const temperature = typeof voice.temperature === 'number' && voice.temperature >= 0 ? voice.temperature : undefined;

    const home = this.deps.files.homeDir(ref);
    const stat = fs.statSync(reference);
    const key = createHash('sha256')
      .update(JSON.stringify([text, reference, stat.size, stat.mtimeMs, seed, temperature ?? null]))
      .digest('hex')
      .slice(0, 20);
    const rel = `${VOICE_DIR}/${key}.wav`;
    const file = path.join(home, VOICE_DIR, `${key}.wav`);
    if (!fs.existsSync(file)) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await this.deps.speech.speak(text, file, { reference, seed, ...(temperature !== undefined ? { temperature } : {}) });
      void prune(path.dirname(file), KEEP_LINES);
    } else {
      // Recently used, so pruning keeps it.
      const now = new Date();
      await fs.promises.utimes(file, now, now).catch(() => undefined);
    }

    const play: Record<string, Json> = {};
    const device = deviceOption(args);
    if (device) play.device = device;
    const handle = (await this.deps.media.invoke('playAudio', [{ path: rel, source: 'home' }, play], context)) as Json;
    this.playing.set(ref, handle);
    const durationMs = await wavDurationMs(file);
    if (opts.wait === true && durationMs > 0) await (this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(durationMs + 250);
    const on = handle && typeof handle === 'object' && !Array.isArray(handle) ? (handle as Record<string, unknown>).device : undefined;
    return { ...(typeof on === 'string' ? { device: on } : {}), file: { path: rel, source: 'home' }, durationMs };
  }

  private async transcribe(args: Json[], context: ActionContext): Promise<Json> {
    if (!this.deps.speech.available) throw new RpError('CAPABILITY_FAILED', 'the server has no speech engine: build it with `pnpm build:speech` or set RP_SPEECH_BIN');
    const asset = typeof args[0] === 'string' && args[0].startsWith('home:') ? { source: 'home', path: args[0].slice('home:'.length) } : args[0];
    const { file } = assetFile(asset, context, this.deps.files);
    if (!fs.existsSync(file)) throw new RpError('NOT_FOUND', `${path.basename(file)} is not a file`);
    const language = optionsAt(args, 1).language;
    const r = await this.deps.speech.transcribe(file, typeof language === 'string' && language ? { language } : {});
    return { text: r.text, language: r.language, durationMs: r.durationMs };
  }
}

/** The length of a PCM wav, from its header (0 when it is not one). */
export async function wavDurationMs(file: string): Promise<number> {
  const fh = await fs.promises.open(file, 'r').catch(() => undefined);
  if (!fh) return 0;
  try {
    const head = Buffer.alloc(44);
    await fh.read(head, 0, 44, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return 0;
    const byteRate = head.readUInt32LE(28);
    const dataBytes = head.readUInt32LE(40);
    return byteRate > 0 ? Math.round((dataBytes / byteRate) * 1000) : 0;
  } finally {
    await fh.close();
  }
}

/** Keeps the `keep` most recently used files of a folder. */
async function prune(dir: string, keep: number): Promise<void> {
  try {
    const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.wav'));
    if (names.length <= keep) return;
    const dated = await Promise.all(names.map(async (n) => ({ n, t: (await fs.promises.stat(path.join(dir, n))).mtimeMs })));
    dated.sort((a, b) => b.t - a.t);
    await Promise.all(dated.slice(keep).map(({ n }) => fs.promises.rm(path.join(dir, n), { force: true })));
  } catch {
    /* best effort */
  }
}
