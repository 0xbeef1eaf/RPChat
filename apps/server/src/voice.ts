/**
 * `sdk.voice` on the server. `speak` makes the speech here, with Chatterbox Turbo in the
 * character's own voice (`voice.reference` in character.json), saves it in the character's home
 * under `voice/`, and plays it like `sdk.media.playAudio` would: on the device the user is on, or
 * the one named. `transcribe` turns an audio file (a phone voice message, say) into text.
 *
 * Moods: `voice.emotions` maps a mood to a clip of the same speaker in that mood (Chatterbox copies
 * the delivery of its clip as well as the voice). `speak(text, { emotion })` sets the starting mood
 * and `[emotion: name]` markers switch it; each stretch is said with its clip, into one file.
 *
 * Direction: the character writes plain speech, and tags never reach its chat. Just before a line is
 * spoken, a side call to the session's model (`direct`) marks it up with delivery tags
 * (`[laugh]`, `[whispering]`…) and mood switches from the character's own moods. A line that
 * already carries tags is spoken as written; if the call fails or changes the words, the line is
 * spoken plain.
 *
 * `render` makes the same speech (directed, by mood) and saves it the same way, but plays nothing: the
 * pack gets the file to send on (`sdk.messaging.notify(text, { attach })`) or play later.
 *
 * `ask` / `pending` / `cancel` ask the user for a recording on their phone or desktop
 * (`VoiceAskService`, voice-ask.ts); the answer comes later as `voice-recorded` with its transcript.
 *
 * `call` / `endCall` place a live voice call the user answers on a device (`VoiceCallService`,
 * voice-call.ts), which reports back with `voice-call-answered`, `-declined` and `-ended`.
 *
 * Voice is the server's alone: the desktop has none. Without the server's speech engine, or for a
 * character whose voice the server cannot make (no wav reference clip, or `speak(text, { voice })`
 * naming another model), `speak` fails with CAPABILITY_FAILED saying what is missing; so does
 * `transcribe` without the engine.
 */
import { createHash, randomInt } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveAssetPath } from '@rp/pack';
import type { ActionContext, CapabilityHandler, CharacterVoice, Json } from '@rp/shared';
import { RpError, homeAsset } from '@rp/shared';
import { assetFile, deviceOption, type AssetFiles } from './routing.js';
import type { SpeechService } from './speech.js';
import { invokeVoiceAsk, type VoiceAskService } from './voice-ask.js';
import { parseCallOptions, type VoiceCallService } from './voice-call.js';

/** The folder in a character's home that spoken lines are saved in. */
export const VOICE_DIR = 'voice';
/** Spoken lines kept per character; the oldest go first. */
const KEEP_LINES = 200;
/** Longest line `speak` takes, in characters. */
export const MAX_SPEAK_CHARS = 2000;
/** Reference clips the server can read (a legacy `.qvoice` is a Qwen3-TTS speaker profile, not audio). */
const REFERENCE_AUDIO = /\.(wav|flac|mp3|m4a|ogg)$/i;
/** What to tell the author about giving a character a voice. */
const REFERENCE_HINT = 'give the character a 5-10 second wav recording of its voice as voice.reference in character.json';

export interface ServerVoiceDeps {
  /** The speech engine; absent (RP_SPEECH=0, tests) fails `speak` and `transcribe`. */
  speech?: SpeechService;
  /** The character's voice and its folder on disk (absolute), or undefined when unknown. */
  character(ref: string): { voice?: CharacterVoice; dir: string } | undefined;
  files: AssetFiles;
  /** `sdk.media` (routes `playAudio` to a phone or a desktop, closes handles). */
  media: CapabilityHandler;
  sleep?: (ms: number) => Promise<void>;
  /** Recordings asked of the user (`ask`, `pending`, `cancel`). Absent: those fail. */
  asks?: VoiceAskService;
  /** Live voice calls (`call`, `endCall`). Absent: `call` fails. */
  calls?: Pick<VoiceCallService, 'start' | 'end'>;
  /** A side completion with the session's model, for the voice director. Absent: lines are spoken as written. */
  complete?: (sessionId: string, request: DirectorRequest) => Promise<string>;
  /** Warnings (a director call that failed). */
  logger?: { warn(message: string, ...rest: unknown[]): void };
}

/** What the voice director asks of the model. */
export interface DirectorRequest {
  system: string;
  text: string;
  maxTokens: number;
  temperature: number;
  reasoningEffort: 'none';
  timeoutMs: number;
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
      case 'speak':
        return this.speak(args, context, this.reference(args, context, 'speak'));
      case 'render': {
        const made = await this.synthesize(args, context, this.reference(args, context, 'render'), 'render');
        return { file: made.file, durationMs: made.durationMs, text: made.text, emotions: made.emotions, ...(made.unknownEmotions ? { unknownEmotions: made.unknownEmotions } : {}) };
      }
      case 'emotions':
        return Object.keys(this.deps.character(refOf(context))?.voice?.emotions ?? {}).sort();
      case 'stop': {
        const handle = this.playing.get(refOf(context));
        this.playing.delete(refOf(context));
        if (handle) await this.deps.media.invoke('close', [handle], context).catch(() => undefined);
        return;
      }
      case 'transcribe':
        return this.transcribe(args, context);
      case 'ask':
      case 'record':
      case 'pending':
      case 'cancel':
        if (!this.deps.asks) throw new RpError('CAPABILITY_FAILED', `sdk.voice.${method}: this server cannot ask for recordings`);
        return invokeVoiceAsk(this.deps.asks, method, args, context);
      case 'call':
        if (!this.deps.calls) throw new RpError('CAPABILITY_FAILED', 'sdk.voice.call: this server cannot place calls');
        return this.deps.calls.start(parseCallOptions(args[0]), refOf(context), context.sessionId);
      case 'endCall': {
        const id = args[0];
        if (typeof id !== 'string' || !id.trim()) throw new RpError('INVALID_ARGUMENT', 'endCall expects the callId that call returned');
        return this.deps.calls?.end(refOf(context), id.trim()) ?? false;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.voice.${method}`);
    }
  }

  /** The character's reference clip; fails, naming what is missing, when the server cannot speak for it. */
  private reference(args: Json[], context: ActionContext, method: 'speak' | 'render'): string {
    const cannot = (why: string): RpError => new RpError('CAPABILITY_FAILED', `sdk.voice.${method}: ${why}`);
    if (!this.deps.speech?.available) throw cannot('the server has no speech engine: build it with `pnpm build:speech` or set RP_SPEECH_BIN');
    const named = optionsAt(args, 1).voice;
    if (typeof named === 'string') throw cannot(`there is no voice "${named}": the server speaks only in the character's own voice (voice.reference), so leave \`voice\` unset`);
    const character = this.deps.character(refOf(context));
    const rel = character?.voice?.reference;
    if (!character || !rel) throw cannot(`the character has no voice: ${REFERENCE_HINT}`);
    if (!REFERENCE_AUDIO.test(rel)) throw cannot(`voice.reference "${rel}" is not an audio recording: ${REFERENCE_HINT}`);
    let file: string;
    try {
      file = resolveAssetPath(character.dir, rel);
    } catch (err) {
      throw cannot(`voice.reference "${rel}" cannot be used (${(err as Error).message}): ${REFERENCE_HINT}`);
    }
    let isFile = false;
    try {
      isFile = fs.statSync(file).isFile();
    } catch {
      /* missing */
    }
    if (!isFile) throw cannot(`voice.reference "${rel}" is not in the pack: ${REFERENCE_HINT}`);
    return file;
  }

  private async speak(args: Json[], context: ActionContext, reference: string): Promise<Json> {
    const made = await this.synthesize(args, context, reference, 'speak');
    const opts = optionsAt(args, 1);
    const ref = refOf(context);
    const play: Record<string, Json> = {};
    const device = deviceOption(args);
    if (device) play.device = device;
    // As the dispatcher hands sdk.media.playAudio a home AssetRef: `home:<path>` (the desktop takes only strings).
    const handle = (await this.deps.media.invoke('playAudio', [homeAsset(made.file.path), play], context)) as Json;
    this.playing.set(ref, handle);
    const durationMs = made.durationMs;
    if (opts.wait === true && durationMs > 0) await (this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(durationMs + 250);
    const on = handle && typeof handle === 'object' && !Array.isArray(handle) ? (handle as Record<string, unknown>).device : undefined;
    return {
      ...(typeof on === 'string' ? { device: on } : {}),
      file: made.file,
      durationMs,
      text: made.text,
      emotions: made.emotions,
      ...(made.unknownEmotions ? { unknownEmotions: made.unknownEmotions } : {}),
    };
  }

  /**
   * A line made into speech and saved in the character's home (`voice/<hash>.wav`, the newest
   * `KEEP_LINES` kept), directed and split by mood as the file comment says. Not played: `speak`
   * plays it, `render` hands the file back.
   */
  private async synthesize(
    args: Json[],
    context: ActionContext,
    reference: string,
    method: 'speak' | 'render',
  ): Promise<{ file: { path: string; source: 'home' }; durationMs: number; text: string; emotions: string[]; unknownEmotions?: string[] }> {
    const text = typeof args[0] === 'string' ? args[0].trim() : '';
    if (!text.replace(EMOTION_MARKER, '').trim()) throw new RpError('INVALID_ARGUMENT', `sdk.voice.${method} expects the text to say`);
    if (text.length > MAX_SPEAK_CHARS) throw new RpError('INVALID_ARGUMENT', `sdk.voice.${method} takes at most ${MAX_SPEAK_CHARS} characters`);
    const opts = optionsAt(args, 1);
    const ref = refOf(context);
    const character = this.deps.character(ref);
    const voice = character?.voice ?? {};
    // A pinned seed (and the default) gives a line the same delivery every time; -1 lets it vary.
    const seed = typeof voice.seed === 'number' && voice.seed >= 0 ? Math.floor(voice.seed) : voice.seed === -1 ? randomInt(2 ** 31) : 0;
    const temperature = typeof voice.temperature === 'number' && voice.temperature >= 0 ? voice.temperature : undefined;

    // Each stretch with the clip of its mood; a mood the character lacks is said in its own voice.
    const start = typeof opts.emotion === 'string' ? opts.emotion : undefined;
    const line = await this.direct(text, Object.keys(voice.emotions ?? {}).sort(), start, opts, context);
    const unknown = new Set<string>();
    const parts: Array<{ text: string; reference: string; emotion?: string }> = [];
    for (const stretch of splitEmotions(line, start)) {
      const clip = stretch.emotion ? emotionClip(character, stretch.emotion) : undefined;
      if (stretch.emotion && !clip) unknown.add(stretch.emotion);
      const reference_ = clip ?? reference;
      const last = parts.at(-1);
      if (last && last.reference === reference_) last.text += ` ${stretch.text}`;
      else parts.push({ text: stretch.text, reference: reference_, ...(clip ? { emotion: stretch.emotion! } : {}) });
    }

    const home = this.deps.files.homeDir(ref);
    const clips = parts.map((p) => {
      const st = fs.statSync(p.reference);
      return [p.text, p.reference, st.size, st.mtimeMs];
    });
    const key = createHash('sha256')
      .update(JSON.stringify([clips, seed, temperature ?? null]))
      .digest('hex')
      .slice(0, 20);
    const rel = `${VOICE_DIR}/${key}.wav`;
    const file = path.join(home, VOICE_DIR, `${key}.wav`);
    if (!fs.existsSync(file)) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await this.deps.speech!.speak(
        parts.map((p) => ({ text: p.text, reference: p.reference })),
        file,
        { seed, ...(temperature !== undefined ? { temperature } : {}) },
      );
      void prune(path.dirname(file), KEEP_LINES);
    } else {
      // Recently used, so pruning keeps it.
      const now = new Date();
      await fs.promises.utimes(file, now, now).catch(() => undefined);
    }

    return {
      file: { path: rel, source: 'home' },
      durationMs: await wavDurationMs(file),
      text: line,
      emotions: [...new Set(parts.map((p) => p.emotion ?? 'default'))],
      ...(unknown.size > 0 ? { unknownEmotions: [...unknown] } : {}),
    };
  }

  /** The line marked up by the voice director, or as written (see the file comment). */
  private async direct(text: string, moods: string[], start: string | undefined, opts: Record<string, unknown>, context: ActionContext): Promise<string> {
    const complete = this.deps.complete;
    if (!complete || opts.direct === false || ANY_TAG.test(text)) return text;
    try {
      const answer = await complete(context.sessionId, {
        system: directorPrompt(moods, start),
        text,
        maxTokens: DIRECTOR_MAX_TOKENS,
        temperature: 0.4,
        reasoningEffort: 'none',
        timeoutMs: DIRECTOR_TIMEOUT_MS,
      });
      const marked = cleanDirection(answer, moods);
      if (marked === undefined || !sameWords(marked, text)) {
        this.deps.logger?.warn('[voice] the director changed the words; speaking the line as written');
        return text;
      }
      return marked;
    } catch (err) {
      this.deps.logger?.warn('[voice] the director failed; speaking the line as written', err);
      return text;
    }
  }

  private async transcribe(args: Json[], context: ActionContext): Promise<Json> {
    const speech = this.deps.speech;
    if (!speech?.available) throw new RpError('CAPABILITY_FAILED', 'the server has no speech engine: build it with `pnpm build:speech` or set RP_SPEECH_BIN');
    const asset = typeof args[0] === 'string' && args[0].startsWith('home:') ? { source: 'home', path: args[0].slice('home:'.length) } : args[0];
    const { file } = assetFile(asset, context, this.deps.files);
    if (!fs.existsSync(file)) throw new RpError('NOT_FOUND', `${path.basename(file)} is not a file`);
    const language = optionsAt(args, 1).language;
    const r = await speech.transcribe(file, typeof language === 'string' && language ? { language } : {});
    return { text: r.text, language: r.language, durationMs: r.durationMs };
  }
}

/** Any bracketed tag: a line that has one was marked up by its writer and is not directed again. */
const ANY_TAG = /\[[^\]\n]{1,40}\]/;
const DIRECTOR_MAX_TOKENS = 1024;
const DIRECTOR_TIMEOUT_MS = 20_000;
/** The tags the speech engine performs (Chatterbox Turbo): sounds, and tones for what follows. */
export const DELIVERY_TAGS = ['laugh', 'chuckle', 'sigh', 'gasp', 'cough', 'clear throat', 'sniff', 'groan', 'shush'] as const;
export const TONE_TAGS = ['whispering', 'happy', 'sarcastic', 'angry', 'fear', 'surprised', 'crying', 'dramatic'] as const;

/** The voice director's instructions for one line. */
export function directorPrompt(moods: string[], start?: string): string {
  return [
    'You are the voice director for a character whose lines are spoken by a text-to-speech engine. You get one line, exactly as the character will say it. Return the same line, marked up for delivery, and nothing else.',
    `Sound tags, placed where the sound happens: ${DELIVERY_TAGS.map((t) => `[${t}]`).join(' ')}.`,
    `Tone tags, for what follows them: ${TONE_TAGS.map((t) => `[${t}]`).join(' ')}.`,
    moods.length > 0
      ? `The character's voice has these moods: ${moods.join(', ')}. ${start ? `The line starts in "${start}". ` : ''}Switch mood with [emotion: name] only where the feeling of the line clearly turns, and only to one of those names; [emotion: default] is the plain voice.`
      : 'Do not use [emotion: …] tags: this voice has a single mood.',
    'Add the sounds a person would really make saying this line: a [laugh] or [chuckle] after something funny or teasing, a [sigh] when resigned, fond or tired, a [gasp] at a surprise, a [sniff] when upset, a [groan] when annoyed, a [shush] when hushing. Most lines that carry any feeling get at least one sound tag, put exactly where the sound happens. Add a tone tag where a stretch is clearly whispered, sarcastic, angry and so on.',
    'Do not overdo it: one to three tags in a line, never one on every sentence, none for a flat factual line. A tag is performed, not read out.',
    'Sounds the line spells out as words or actions (haha, hehe, lol, ugh, *sighs*, *giggles*, (laughs)) become the matching tag in their place.',
    'Apart from that, never add, remove, reorder or change a word, and never add quotes, notes or explanations. Write no other brackets.',
  ].join('\n');
}

/** The director's answer, trimmed of quotes and fences and of tags the engine (or this voice) does not have; undefined when empty. */
export function cleanDirection(answer: string, moods: string[]): string | undefined {
  let s = answer.trim().replace(/^```[a-z]*\s*|\s*```$/g, '').trim();
  if (s.length >= 2 && /^["“]/.test(s) && /["”]$/.test(s)) s = s.slice(1, -1).trim();
  const known = new Set<string>([...DELIVERY_TAGS, ...TONE_TAGS]);
  const mood = new Set(['default', ...moods]);
  s = s.replace(/\[([^\]\n]*)\]/g, (tag, inner: string) => {
    const t = inner.trim().toLowerCase();
    const em = /^emotion\s*:\s*(.*)$/.exec(t);
    if (em) return mood.has(em[1]!.trim()) ? tag : ' ';
    return known.has(t) ? tag : ' ';
  });
  s = s.replace(/[ \t]{2,}/g, ' ').trim();
  return s ? s : undefined;
}

/** Sounds written out as words, which the director may turn into tags. */
const WRITTEN_SOUND = /^(?:(?:ha|he|hi){2,}h?|hah|heh|lol|lmao|ugh+|argh+|pff+t?|tsk|shh+)$/;

/**
 * Whether two lines say the same words, ignoring tags, case, punctuation and spacing, and the
 * sounds the director may turn into tags: written ones (`haha`, `ugh`) and actions (`*sighs*`, `(laughs)`).
 */
export function sameWords(a: string, b: string): boolean {
  const words = (s: string) =>
    s
      .replace(/\[[^\]\n]*\]/g, ' ')
      .replace(/\*[^*\n]{1,40}\*|\([^)\n]{1,40}\)/g, ' ')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(' ')
      .filter((w) => w && !WRITTEN_SOUND.test(w))
      .join(' ');
  return words(a) === words(b);
}

/** `[emotion: sad]`: switches the mood for what follows. */
const EMOTION_MARKER = /\[\s*emotion\s*:\s*([^\]]*?)\s*\]/gi;

/**
 * A line cut where its mood changes: each stretch with the mood it is said in (undefined: the
 * character's own voice, as `[emotion: default]` asks). Empty stretches are dropped.
 */
export function splitEmotions(text: string, start?: string): Array<{ text: string; emotion?: string }> {
  const norm = (e: string | undefined) => {
    const v = e?.trim().toLowerCase();
    return v && v !== 'default' ? v : undefined;
  };
  const out: Array<{ text: string; emotion?: string }> = [];
  let emotion = norm(start);
  let at = 0;
  const push = (chunk: string) => {
    const t = chunk.replace(/\s+/g, ' ').trim();
    if (!t) return;
    const last = out.at(-1);
    if (last && last.emotion === emotion) last.text += ` ${t}`;
    else out.push({ text: t, ...(emotion ? { emotion } : {}) });
  };
  for (const m of text.matchAll(EMOTION_MARKER)) {
    push(text.slice(at, m.index));
    emotion = norm(m[1]);
    at = m.index! + m[0].length;
  }
  push(text.slice(at));
  return out;
}

/** The clip of a mood the character has, on disk; undefined when it has no such mood. */
function emotionClip(character: { voice?: CharacterVoice; dir: string } | undefined, emotion: string): string | undefined {
  const rel = character?.voice?.emotions?.[emotion];
  if (!character || !rel) return undefined;
  try {
    const file = resolveAssetPath(character.dir, rel);
    return fs.statSync(file).isFile() ? file : undefined;
  } catch {
    return undefined;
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
