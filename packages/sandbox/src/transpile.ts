import { createRequire } from 'node:module';
import type { Message } from 'esbuild';
import { RpError } from '@rp/shared';
import type { ActionLanguage } from '@rp/shared';
import { stripSdkImports } from './strip-sdk-imports.js';

type EsbuildModule = typeof import('esbuild');
let cachedEsbuild: EsbuildModule | undefined;

/**
 * Loaded lazily rather than at module import time: esbuild snapshots
 * `process.env.ESBUILD_BINARY_PATH` once when first required, and the packaged
 * desktop app points it at `app.asar.unpacked` during startup.
 */
function loadEsbuild(): EsbuildModule {
  if (!cachedEsbuild) {
    const require = createRequire(import.meta.url);
    cachedEsbuild = require('esbuild') as EsbuildModule;
  }
  return cachedEsbuild;
}

/** Name of the async function the user's code is wrapped into. */
export const ENTRY_FUNCTION_NAME = '__rp_main';

/**
 * First line of the wrapper. The user's code starts on line 2, so esbuild line
 * numbers are shifted by one when reported.
 */
const PRELUDE = `async function ${ENTRY_FUNCTION_NAME}() { "use strict";\n`;
/** Lines the wrapper adds before the model's first line (used to map positions back). */
export const PRELUDE_LINES = 1;
/** Lines `wrapAsAsyncFunctionBody` adds before the transpiled code. */
export const ASYNC_WRAPPER_LINES = 1;

export interface TranspileOptions {
  /**
   * Source placed between the wrapper's first line and the user's code (plus a
   * newline), inside the same async function: the character's function library
   * (`CodeRunRequest.prelude`). It is already JavaScript (the pack loader bundled
   * it), so it is not run through esbuild again: only the user's code is
   * transpiled, and the prelude is spliced into the output untouched. Check it
   * once with {@link checkPrelude}; a syntax error in it surfaces here only when
   * the isolate evaluates the result.
   */
  prelude?: string;
}

export interface Transpiled {
  js: string;
  /**
   * esbuild's source map (JSON) for the user's code. It knows nothing of the
   * prelude: positions inside or after it have to go through `splice` first.
   */
  map?: string;
  /** Lines the prelude occupies in front of the user's code (0 without one). */
  preludeLines: number;
  /**
   * Where the prelude went: the 0-based line of `js` its first line is on, which
   * is also the number of lines of esbuild output in front of it. Absent without
   * a prelude.
   */
  preludeAt?: number;
}

/** Number of lines a prelude occupies once its trailing newline is added. */
export function countPreludeLines(prelude: string | undefined): number {
  if (prelude === undefined || prelude.length === 0) return 0;
  return prelude.split('\n').length;
}

/**
 * How esbuild prints the wrapper's first line. Any helpers it needs (class fields
 * lowered to `__publicField`, …) are declared above it, so this is where the
 * function body starts and where the prelude goes.
 */
const EMITTED_WRAPPER_HEAD = `async function ${ENTRY_FUNCTION_NAME}() {\n  "use strict";\n`;

/**
 * Transpile the body of an async function (TypeScript or JavaScript) to plain
 * ES2020 JavaScript. The result declares `async function __rp_main() { ... }`
 * (preceded by any esbuild helper definitions); it does not invoke it.
 *
 * `map` is esbuild's source map: the runner uses it to report failures against
 * the code the model wrote instead of the reformatted output.
 *
 * @throws RpError('SANDBOX_COMPILE') with `details: { line, column, lineText? }`
 *   (1-based, relative to the user's code) on syntax errors.
 */
export function transpile(code: string, language: ActionLanguage, options: TranspileOptions = {}): Transpiled {
  const preludeLines = countPreludeLines(options.prelude);
  const cleaned = stripSdkImports(code, { hasPrelude: preludeLines > 0 });
  let out: { code: string; map: string };
  try {
    out = loadEsbuild().transformSync(`${PRELUDE}${cleaned}\n}`, {
      loader: language === 'ts' ? 'ts' : 'js',
      target: 'es2020',
      charset: 'utf8',
      legalComments: 'none',
      logLevel: 'silent',
      sourcefile: 'action.ts',
      sourcemap: true,
    });
  } catch (err) {
    throw toCompileError(err);
  }
  const result: Transpiled = out.map ? { js: out.code, map: out.map, preludeLines: 0 } : { js: out.code, preludeLines: 0 };
  if (preludeLines === 0) return result;

  const head = out.code.indexOf(EMITTED_WRAPPER_HEAD);
  if (head < 0 || (head > 0 && out.code[head - 1] !== '\n')) {
    throw new RpError('INTERNAL', 'transpiled action has no recognisable wrapper to put the function library into');
  }
  const at = head + EMITTED_WRAPPER_HEAD.length;
  result.js = `${out.code.slice(0, at)}${options.prelude}\n${out.code.slice(at)}`;
  result.preludeLines = preludeLines;
  result.preludeAt = countLines(out.code, at);
  return result;
}

/**
 * Syntax-check a prelude on its own, the way it will sit in the wrapper. Cheap to
 * call repeatedly only if the caller caches the outcome — the runner does, per
 * prelude, for as long as it lives.
 *
 * @throws RpError('SANDBOX_COMPILE') with `details: { library: true, libraryLine, libraryColumn, lineText? }`.
 */
export function checkPrelude(prelude: string): void {
  const preludeLines = countPreludeLines(prelude);
  if (preludeLines === 0) return;
  try {
    loadEsbuild().transformSync(`${PRELUDE}${prelude}\n}`, {
      loader: 'js',
      target: 'es2020',
      charset: 'utf8',
      legalComments: 'none',
      logLevel: 'silent',
      sourcefile: 'library.js',
    });
  } catch (err) {
    throw toLibraryError(err, preludeLines);
  }
}

/**
 * Why code that transpiled on its own does not parse once the prelude is spliced in
 * front of it — in practice, the action declaring a name the prelude already does
 * (`const lib = …`). The isolate's SyntaxError names neither the identifier nor
 * the line, so on that failure path only, the action is transpiled together with
 * the prelude the old way and esbuild's error is returned (against the action's
 * own lines, or flagged as the library's). Undefined when esbuild finds nothing.
 */
export function diagnoseWithPrelude(code: string, language: ActionLanguage, prelude: string): RpError | undefined {
  const preludeLines = countPreludeLines(prelude);
  if (preludeLines === 0) return undefined;
  const cleaned = stripSdkImports(code, { hasPrelude: true });
  try {
    loadEsbuild().transformSync(`${PRELUDE}${prelude}\n${cleaned}\n}`, {
      loader: language === 'ts' ? 'ts' : 'js',
      target: 'es2020',
      charset: 'utf8',
      legalComments: 'none',
      logLevel: 'silent',
      sourcefile: 'action.ts',
    });
    return undefined;
  } catch (err) {
    const { first } = firstMessage(err);
    const inSource = first?.location ? first.location.line - PRELUDE_LINES : undefined;
    if (inSource !== undefined && inSource <= preludeLines) return toLibraryError(err, preludeLines);
    return toCompileError(err, preludeLines);
  }
}

/** Lines in `text` before offset `end`. */
function countLines(text: string, end: number): number {
  let lines = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < end; i = text.indexOf('\n', i + 1)) lines += 1;
  return lines;
}

/**
 * Wrap already-transpiled JavaScript as an immediately-invoked async arrow so
 * that top-level `return` and `await` are valid.
 */
export function wrapAsAsyncFunctionBody(js: string): string {
  return `(async () => {\n${js}\n})()`;
}

interface EsbuildFailure {
  errors?: Message[];
}

function firstMessage(err: unknown): { failure: EsbuildFailure | undefined; first: Message | undefined } {
  const failure = err as EsbuildFailure | undefined;
  return { failure, first: failure?.errors?.[0] };
}

function toCompileError(err: unknown, preludeLines = 0): RpError {
  if (err instanceof RpError) return err;
  const { failure, first } = firstMessage(err);
  if (!first) {
    return new RpError('SANDBOX_COMPILE', err instanceof Error ? err.message : String(err), undefined, {
      cause: err,
    });
  }
  const loc = first.location;
  if (!loc) {
    return new RpError('SANDBOX_COMPILE', first.text, { errors: failure?.errors?.map((e) => e.text) });
  }
  const column = loc.column + 1;
  const line = Math.max(1, loc.line - PRELUDE_LINES - preludeLines);
  return new RpError('SANDBOX_COMPILE', `${first.text} (line ${line}, column ${column})`, {
    line,
    column,
    lineText: loc.lineText,
  });
}

/** The library, not the code the model just wrote: say so instead of pointing at its lines. */
function toLibraryError(err: unknown, preludeLines: number): RpError {
  if (err instanceof RpError) return err;
  const { first } = firstMessage(err);
  const text = first?.text ?? (err instanceof Error ? err.message : String(err));
  const loc = first?.location;
  // An error esbuild only notices at the wrapper's closing brace (an unclosed bracket) is the last library line's.
  const line = loc ? Math.min(preludeLines, Math.max(1, loc.line - PRELUDE_LINES)) : undefined;
  const column = loc ? loc.column + 1 : undefined;
  const where = line !== undefined ? ` (library line ${line}, column ${column})` : '';
  const details: Record<string, unknown> = { library: true };
  if (line !== undefined) {
    details['libraryLine'] = line;
    details['libraryColumn'] = column;
    if (loc?.lineText !== undefined) details['lineText'] = loc.lineText;
  }
  return new RpError(
    'SANDBOX_COMPILE',
    `syntax error in your function library, not in this action: ${text}${where}; the library is your pack's own code, so this action cannot fix it`,
    details,
  );
}
