/**
 * `sdk.webcam`: photos and short clips from the user's camera, written into the character's
 * own home directory (the same folder `sdk.files` exposes) and returned as an `AssetRef` with
 * `source: 'home'`. Capture itself is whatever the user's `webcamImage` / `webcamVideo` command
 * template does; this handler only picks the destination, runs it and checks that a file appeared.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { AssetRef } from '@rp/core';
import { assetKindFor, mimeFor } from '@rp/pack';
import { notConfigured, templateLocation } from '../commands.js';
import type { CommandRunner } from './commands-runner.js';
import { characterHomeDir } from './files.js';

/** Folder inside the character home that captures are written to. */
export const WEBCAM_DIR = 'webcam';
export const WEBCAM_VIDEO_MIN_SECONDS = 1;
export const WEBCAM_VIDEO_MAX_SECONDS = 60;
/** Room over `seconds` for the command to start up and flush the file before we give up on it. */
const VIDEO_OVERHEAD_MS = 30_000;

export interface WebcamHandlerDeps {
  commands: CommandRunner;
  userData: string;
}

/** `webcam/2026-09-15T12-30-00-123Z-1a2b3c4d.jpg` — sorts chronologically and never collides. */
export function captureName(extension: string, now: Date = new Date(), id: string = randomUUID()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${WEBCAM_DIR}/${stamp}-${id.slice(0, 8)}.${extension}`;
}

export function validateSeconds(value: unknown): number {
  const seconds = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(seconds)) throw new RpError('INVALID_ARGUMENT', 'seconds must be a number');
  const rounded = Math.round(seconds);
  if (rounded < WEBCAM_VIDEO_MIN_SECONDS || rounded > WEBCAM_VIDEO_MAX_SECONDS) {
    throw new RpError('INVALID_ARGUMENT', `seconds must be between ${WEBCAM_VIDEO_MIN_SECONDS} and ${WEBCAM_VIDEO_MAX_SECONDS}`);
  }
  return rounded;
}

/** Lower-case words with punctuation and accents stripped. */
export function normaliseWords(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/'/g, '')
    .split(/\s+/)
    .filter((w) => w.length > 0);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** How close a word is to another, 0..1 (1 = identical). */
function wordSimilarity(a: string, b: string): number {
  const longest = Math.max(a.length, b.length);
  return longest === 0 ? 1 : 1 - levenshtein(a, b) / longest;
}

export const TRANSCRIPT_MATCH_THRESHOLD = 0.8;

/**
 * Pure: whether `transcript` says `expected`, tolerant of STT noise. Every expected word is looked
 * for, in order, in the transcript (a word counts when it is at least 75% similar, so "agre" or
 * "every" for "evry" pass); the score is the share of expected words found. Extra words around the
 * phrase ("um, I agree to every term, okay") do not count against it. Returns the score too.
 */
export function matchTranscript(transcript: string, expected: string, threshold = TRANSCRIPT_MATCH_THRESHOLD): { matched: boolean; score: number } {
  const want = normaliseWords(expected);
  const got = normaliseWords(transcript);
  if (want.length === 0) return { matched: true, score: 1 };
  if (got.length === 0) return { matched: false, score: 0 };
  let found = 0;
  let from = 0;
  for (const w of want) {
    for (let j = from; j < got.length; j++) {
      if (wordSimilarity(w, got[j]!) >= 0.75) {
        found++;
        from = j + 1;
        break;
      }
    }
  }
  const score = found / want.length;
  return { matched: score >= threshold, score: Math.round(score * 100) / 100 };
}

/** Room for the transcriber over the clip length. */
const TRANSCRIBE_TIMEOUT_MS = 120_000;

export class WebcamHandler implements CapabilityHandler {
  readonly moduleId = 'webcam';

  constructor(private readonly deps: WebcamHandlerDeps) {}

  homeFor(context: ActionContext): string {
    return characterHomeDir(this.deps.userData, characterRef(context.packId, context.characterId));
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'takeImage':
        return (await this.capture(context, 'webcamImage', 'jpg', {})) as unknown as Json;
      case 'takeVideo': {
        const seconds = validateSeconds(args[0]);
        const opts = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? (args[1] as Record<string, Json>) : {};
        if (opts.expect !== undefined && opts.expect !== null && typeof opts.expect !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.expect must be a string');
        const expect = typeof opts.expect === 'string' && opts.expect.trim().length > 0 ? opts.expect.trim() : undefined;
        const clip = await this.capture(context, 'webcamVideo', 'mp4', { seconds: String(seconds) }, seconds * 1000 + VIDEO_OVERHEAD_MS);
        if (opts.transcribe !== true && expect === undefined) return clip as unknown as Json;
        return { ...clip, ...(await this.transcribe(path.join(this.homeFor(context), clip.path), expect)) } as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.webcam.${method}`);
    }
  }

  /**
   * Run the `sttFile` template over a saved clip. Never throws: a missing template or a failing
   * transcriber leaves `transcript`/`matched` out and says why in `transcribeError`, so the clip
   * itself is not lost and the character can fall back (e.g. to typed text).
   */
  private async transcribe(file: string, expect: string | undefined): Promise<{ transcript?: string; matched?: boolean; matchScore?: number; transcribeError?: string }> {
    if (!(await this.deps.commands.isConfigured('sttFile'))) return { transcribeError: notConfigured('sttFile').message };
    let transcript: string;
    try {
      transcript = (await this.deps.commands.runChecked('sttFile', { file }, { timeoutMs: TRANSCRIBE_TIMEOUT_MS })).stdout.trim();
    } catch (err) {
      return { transcribeError: `Transcription failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (expect === undefined) return { transcript };
    const { matched, score } = matchTranscript(transcript, expect);
    return { transcript, matched, matchScore: score };
  }

  private async capture(
    context: ActionContext,
    template: 'webcamImage' | 'webcamVideo',
    extension: string,
    vars: Record<string, string>,
    timeoutMs?: number,
  ): Promise<AssetRef> {
    if (!(await this.deps.commands.isConfigured(template))) throw notConfigured(template);
    const relative = captureName(extension);
    const absolute = path.join(this.homeFor(context), relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });

    try {
      await this.deps.commands.runChecked(template, { ...vars, file: absolute }, timeoutMs === undefined ? {} : { timeoutMs });
    } catch (err) {
      await fs.rm(absolute, { force: true }).catch(() => undefined);
      throw err;
    }

    const stat = await fs.stat(absolute).catch(() => undefined);
    if (!stat?.isFile() || stat.size === 0) {
      await fs.rm(absolute, { force: true }).catch(() => undefined);
      throw new RpError(
        'CAPABILITY_FAILED',
        `The ${template === 'webcamImage' ? 'camera photo' : 'camera video'} command exited 0 but wrote no file; it must save to {file} — check it in ${templateLocation(template)}`,
        { template, file: absolute },
      );
    }
    return { source: 'home', path: relative, kind: assetKindFor(relative), mime: mimeFor(relative), bytes: stat.size, tags: [WEBCAM_DIR] };
  }
}
