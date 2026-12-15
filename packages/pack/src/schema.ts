import { z } from 'zod';
import type { BehaviourHook, CharacterDefinition, PackManifest } from '@rp/shared';
import { PACK_FORMAT_VERSION, VIDEO_BUDGETS_MAX, VIDEO_BUDGET_NAME_PATTERN, VIDEO_BUDGET_PER_DAY_MAX, VIDEO_BUDGET_QUEUED_MAX } from '@rp/shared';
import { VOICE_PROFILE_EXTENSION, assetKindFor, extensionOf } from './assets.js';
import { invalidError, relativePathSchema } from './zod-common.js';

export { relativePathSchema, issuesOf } from './zod-common.js';
export type { ValidationIssue } from './zod-common.js';

export const PACK_ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
export const CHARACTER_ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;
export const SEMVER_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * Older packs listed the capability modules they wanted under `capabilities` (pack.json and
 * character.json). Permissions are app-wide now (Settings → Permissions), so the key is
 * accepted for compatibility, ignored, and stripped from the parsed value; the loader warns.
 */
export const IGNORED_CAPABILITIES_KEY = 'capabilities';

/** Every behaviour hook a character may bind a script to (runtime mirror of `BehaviourHook`). */
export const BEHAVIOUR_HOOKS = [
  'onInstall',
  'onSessionStart',
  'onUserMessage',
  'onTimer',
  'onEvent',
  'onSessionEnd',
] as const satisfies readonly BehaviourHook[];

// Compile-time exhaustiveness: fails to build if `BehaviourHook` gains a member missing above.
type MissingHook = Exclude<BehaviourHook, (typeof BEHAVIOUR_HOOKS)[number]>;
const _hooksExhaustive: [MissingHook] extends [never] ? true : false = true;
void _hooksExhaustive;

/** Extensions allowed for `avatarSet.expressions` (still images or short looping video). */
export const EXPRESSION_EXTENSIONS = ['png', 'gif', 'webp', 'apng', 'webm'] as const;

/**
 * Video extensions an avatar may be: drawn as a muted, looping animation wherever the avatar is
 * shown. WebM because it carries an alpha channel (VP8/VP9), so a cut-out character stays cut out.
 */
export const AVATAR_VIDEO_EXTENSIONS = ['webm'] as const;

/** Whether `filePath` can be a character's `avatar`: any image, or an animated WebM. */
export function isAvatarFile(filePath: string): boolean {
  return assetKindFor(filePath) === 'image' || (AVATAR_VIDEO_EXTENSIONS as readonly string[]).includes(extensionOf(filePath));
}

export const BEHAVIOUR_SCRIPT_EXTENSIONS = ['ts', 'js'] as const;

const behaviourPathSchema = relativePathSchema.check((ctx) => {
  const ext = extensionOf(ctx.value);
  if (!(BEHAVIOUR_SCRIPT_EXTENSIONS as readonly string[]).includes(ext)) {
    ctx.issues.push({
      code: 'custom',
      message: `behaviour script "${ctx.value}" must end with .ts or .js`,
      input: ctx.value,
    });
  }
});

const avatarPathSchema = relativePathSchema.check((ctx) => {
  if (!isAvatarFile(ctx.value)) {
    ctx.issues.push({ code: 'custom', message: `avatar "${ctx.value}" is not an image or webm file`, input: ctx.value });
  }
});

const expressionPathSchema = relativePathSchema.check((ctx) => {
  if (!(EXPRESSION_EXTENSIONS as readonly string[]).includes(extensionOf(ctx.value))) {
    ctx.issues.push({
      code: 'custom',
      message: `expression "${ctx.value}" must be a png/gif/webp/apng image or a webm video`,
      input: ctx.value,
    });
  }
});

const avatarSetSchema = z
  .object({
    expressions: z.record(z.string().regex(/^[a-z0-9][a-z0-9_-]*$/, 'expression names are lower-case slugs'), expressionPathSchema),
    defaultExpression: z.string().min(1).optional(),
    size: z.number().int().min(32).max(2048).optional(),
  })
  .check((ctx) => {
    const { expressions, defaultExpression } = ctx.value;
    if (Object.keys(expressions).length === 0) {
      ctx.issues.push({ code: 'custom', message: 'avatarSet.expressions must not be empty', input: expressions, path: ['expressions'] });
    }
    if (defaultExpression !== undefined && !(defaultExpression in expressions)) {
      ctx.issues.push({
        code: 'custom',
        message: `defaultExpression "${defaultExpression}" is not one of the expressions`,
        input: defaultExpression,
        path: ['defaultExpression'],
      });
    }
  });

const moodSchema = z.object({
  baseline: z.number().min(-1).max(1).optional(),
  energyBaseline: z.number().min(-1).max(1).optional(),
});

const semverSchema = z.string().regex(SEMVER_PATTERN, 'must be a semver version like 1.2.3');
/** The legacy `capabilities` key: accepted with any value, never validated, dropped after parsing. */
const ignoredCapabilitiesSchema = z.unknown().optional();

function uniqueCheck(label: string) {
  return (ctx: z.core.ParsePayload<string[]>): void => {
    const seen = new Set<string>();
    for (const v of ctx.value) {
      if (seen.has(v)) {
        ctx.issues.push({ code: 'custom', message: `duplicate ${label} "${v}"`, input: ctx.value });
        return;
      }
      seen.add(v);
    }
  };
}

const packAuthorSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
});

const packManifestObject = z.object({
  formatVersion: z.literal(PACK_FORMAT_VERSION, { error: `formatVersion must be ${PACK_FORMAT_VERSION}` }),
  id: z.string().regex(PACK_ID_PATTERN, 'pack id must be reverse-DNS like com.example.pack (lower-case a-z, 0-9, ., -)'),
  name: z.string().min(1),
  version: semverSchema,
  description: z.string().optional(),
  author: packAuthorSchema.optional(),
  license: z.string().optional(),
  homepage: z.string().optional(),
  tags: z.array(z.string().min(1)).optional(),
  characters: z.array(relativePathSchema).min(1, 'a pack has exactly one character; list its directory').max(1, 'a pack has exactly one character; put a second character in a pack of its own').check(uniqueCheck('character directory')),
  [IGNORED_CAPABILITIES_KEY]: ignoredCapabilitiesSchema,
  mediaRoot: relativePathSchema.optional(),
  minAppVersion: semverSchema.optional(),
});

function dropIgnoredKeys<T extends object>(value: T): T {
  const out = { ...value } as Record<string, unknown>;
  delete out[IGNORED_CAPABILITIES_KEY];
  return out as T;
}

export const packManifestSchema: z.ZodType<PackManifest> = packManifestObject.transform(dropIgnoredKeys);

/** Legacy `voice.model` (ignored since the desktop voice engine was removed): one path segment, no separators or `..`. */
export const VOICE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * What `voice.reference` may point at.
 *
 * `wav` is the recording the server's Chatterbox voice clones. `qvoice` is a legacy Qwen3-TTS
 * speaker profile, ignored since the desktop voice engine was removed; it is still accepted so packs
 * that ship one keep loading, but a character with one cannot speak.
 */
export const VOICE_REFERENCE_EXTENSIONS = ['wav', VOICE_PROFILE_EXTENSION] as const;

const referencePathSchema = relativePathSchema.check((ctx) => {
  if (!(VOICE_REFERENCE_EXTENSIONS as readonly string[]).includes(extensionOf(ctx.value))) {
    ctx.issues.push({
      code: 'custom',
      message: `voice.reference "${ctx.value}" must be a .wav recording or a .qvoice profile`,
      input: ctx.value,
    });
  }
});

/** A voice mood name (`voice.emotions`): a lower-case slug, like avatar expression names. */
export const VOICE_EMOTION_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Most moods one voice may have. */
export const MAX_VOICE_EMOTIONS = 24;

const emotionClipSchema = relativePathSchema.check((ctx) => {
  if (extensionOf(ctx.value) !== 'wav') {
    ctx.issues.push({ code: 'custom', message: `voice.emotions clip "${ctx.value}" must be a .wav recording`, input: ctx.value });
  }
});

const voiceSchema = z
  .object({
    // Legacy (ignored since the desktop voice engine was removed); still validated so older packs load as before.
    model: z.string().regex(VOICE_MODEL_PATTERN, 'voice.model must be the directory name of an installed voice model').optional(),
    reference: referencePathSchema.optional(),
    emotions: z.record(z.string().regex(VOICE_EMOTION_PATTERN, 'voice emotion names are lower-case slugs'), emotionClipSchema).optional(),
    // Legacy, ignored (the transcript of `reference` for the removed desktop voice engine).
    referenceText: z.string().min(1).optional(),
    referenceSource: z.string().min(1).max(300).optional(),
    attribution: z.string().min(1).max(300).optional(),
    // Legacy, ignored since the desktop voice engine was removed: speaker id, speed, flow-matching steps.
    speaker: z.number().int().min(0).optional(),
    rate: z.number().min(0.5).max(2).optional(),
    steps: z.number().int().min(1).max(64).optional(),
    // -1 is "random each time"; anything below that is meaningless.
    seed: z.number().int().min(-1).optional(),
    // Up to 10, as packs written for the old desktop engines (Qwen3-TTS used 2.5) still load.
    temperature: z.number().min(0).max(10).optional(),
  })
  .check((ctx) => {
    if (ctx.value.referenceText !== undefined && ctx.value.reference === undefined) {
      ctx.issues.push({ code: 'custom', message: 'voice.referenceText needs a voice.reference to describe', input: ctx.value, path: ['referenceText'] });
    }
    const emotions = ctx.value.emotions;
    if (emotions !== undefined) {
      const names = Object.keys(emotions);
      if (ctx.value.reference === undefined || extensionOf(ctx.value.reference) !== 'wav') {
        ctx.issues.push({ code: 'custom', message: 'voice.emotions needs a .wav voice.reference: the voice when no mood is asked for', input: emotions, path: ['emotions'] });
      }
      if (names.length === 0 || names.length > MAX_VOICE_EMOTIONS) {
        ctx.issues.push({ code: 'custom', message: `voice.emotions must name 1 to ${MAX_VOICE_EMOTIONS} moods`, input: emotions, path: ['emotions'] });
      }
      if (names.includes('default')) {
        ctx.issues.push({ code: 'custom', message: '"default" is reserved: it is voice.reference itself', input: emotions, path: ['emotions', 'default'] });
      }
    }
  });

/** Image files a character may use as `images.reference`. */
export const IMAGE_REFERENCE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const;
/** Width and height a character may ask for (`images.width` / `images.height`). */
export const IMAGE_SIZE_MIN = 256;
export const IMAGE_SIZE_MAX = 2048;

const imageSizeSchema = z
  .number()
  .int()
  .min(IMAGE_SIZE_MIN)
  .max(IMAGE_SIZE_MAX)
  .refine((n) => n % 8 === 0, 'image sizes must be multiples of 8');

const imagesSchema = z.object({
  prompt: z.string().trim().min(1).max(2000),
  negative: z.string().max(2000).optional(),
  checkpoint: z.string().min(1).max(300).optional(),
  workflow: relativePathSchema
    .check((ctx) => {
      if (extensionOf(ctx.value) !== 'json') ctx.issues.push({ code: 'custom', message: `images.workflow "${ctx.value}" must be a ComfyUI API workflow (.json)`, input: ctx.value });
    })
    .optional(),
  reference: relativePathSchema
    .check((ctx) => {
      if (!(IMAGE_REFERENCE_EXTENSIONS as readonly string[]).includes(extensionOf(ctx.value))) {
        ctx.issues.push({ code: 'custom', message: `images.reference "${ctx.value}" must be a png, jpg or webp image`, input: ctx.value });
      }
    })
    .optional(),
  width: imageSizeSchema.optional(),
  height: imageSizeSchema.optional(),
});

/** Width and height a character may give its text-to-video clips (`videos.width` / `videos.height`). */
export const VIDEO_SIZE_MIN = 256;
export const VIDEO_SIZE_MAX = 1280;

const videoSizeSchema = z
  .number()
  .int()
  .min(VIDEO_SIZE_MIN)
  .max(VIDEO_SIZE_MAX)
  .refine((n) => n % 32 === 0, 'video sizes must be multiples of 32');

const videosSchema = z.object({
  workflow: relativePathSchema.check((ctx) => {
    if (extensionOf(ctx.value) !== 'json') ctx.issues.push({ code: 'custom', message: `videos.workflow "${ctx.value}" must be a ComfyUI API workflow (.json)`, input: ctx.value });
  }),
  prompt: z.string().trim().min(1).max(2000).optional(),
  width: videoSizeSchema.optional(),
  height: videoSizeSchema.optional(),
  fps: z.number().int().min(1).max(60).optional(),
  budgets: z
    .record(
      z.string().regex(VIDEO_BUDGET_NAME_PATTERN, 'videos.budgets names are 1 to 32 lowercase letters, digits and dashes, starting with a letter'),
      z.object({
        perDay: z.number().int().min(0).max(VIDEO_BUDGET_PER_DAY_MAX).optional(),
        queued: z.number().int().min(1).max(VIDEO_BUDGET_QUEUED_MAX).optional(),
      }),
    )
    .refine((b) => Object.keys(b).length <= VIDEO_BUDGETS_MAX, `videos.budgets may declare at most ${VIDEO_BUDGETS_MAX} budgets`)
    .optional(),
});

const exampleDialogueTurnSchema = z.object({
  user: z.string(),
  character: z.string(),
});

const modelHintsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  model: z.string().min(1).optional(),
});

/**
 * One entry of `character.json`'s `promptFunctions`: a module id (`avatar`) or one function of it
 * (`avatar.show`). Unknown names are not an error — a pack may name a function of a plugin module
 * that is not installed here, and the selection is intersected with what exists anyway.
 */
export const PROMPT_FUNCTION_PATTERN = /^[a-z][a-zA-Z0-9]*(\.[A-Za-z_$][\w$]*)*$/;

const promptFunctionsSchema = z
  .array(z.string().regex(PROMPT_FUNCTION_PATTERN, 'promptFunctions entries are "module" or "module.function"'))
  .check(uniqueCheck('promptFunctions entry'));

const promptLibrarySchema = z
  .array(z.string().regex(/^[A-Za-z_$][\w$]*$/, 'promptLibrary entries are lib function names'))
  .check(uniqueCheck('promptLibrary entry'));

const characterDefinitionObject = z.object({
  id: z.string().regex(CHARACTER_ID_PATTERN, 'character id must match /^[a-z0-9][a-z0-9-_]*$/'),
  name: z.string().min(1),
  tagline: z.string().optional(),
  avatar: avatarPathSchema.optional(),
  persona: relativePathSchema,
  greeting: z.string().optional(),
  exampleDialogue: z.array(exampleDialogueTurnSchema).optional(),
  behaviours: z.partialRecord(z.enum(BEHAVIOUR_HOOKS), behaviourPathSchema).optional(),
  avatarSet: avatarSetSchema.optional(),
  promptFunctions: promptFunctionsSchema.optional(),
  promptLibrary: promptLibrarySchema.optional(),
  mood: moodSchema.optional(),
  voice: voiceSchema.optional(),
  images: imagesSchema.optional(),
  videos: videosSchema.optional(),
  [IGNORED_CAPABILITIES_KEY]: ignoredCapabilitiesSchema,
  modelHints: modelHintsSchema.optional(),
});

export const characterDefinitionSchema: z.ZodType<CharacterDefinition> = characterDefinitionObject.transform(dropIgnoredKeys);

/** Validates the parsed contents of `pack.json`. Throws `RpError('PACK_INVALID', msg, { issues })`. */
export function validateManifest(json: unknown): PackManifest {
  const result = packManifestSchema.safeParse(json);
  if (!result.success) throw invalidError('pack.json', result.error);
  return result.data;
}

/** Validates the parsed contents of `character.json`. Throws `RpError('PACK_INVALID', msg, { issues })`. */
export function validateCharacter(json: unknown): CharacterDefinition {
  const result = characterDefinitionSchema.safeParse(json);
  if (!result.success) throw invalidError('character.json', result.error);
  return result.data;
}
