/**
 * Strip or rewrite redundant module-loading boilerplate for the sandbox's own
 * globals (`sdk` and `lib`) before esbuild transpiles the code.
 *
 * Models routinely write `const sdk = require("sdk");`, `import sdk from "sdk";`,
 * `const { media } = require("@rp/sdk");`, `const sdk = await import("sdk");`,
 * and similar habits even though `sdk` and `lib` are already in scope and there
 * is no module loader in the isolate. Left alone, `import` fails at compile time
 * (the code is wrapped in a function body) and `require` fails at runtime.
 *
 * Only specifiers referring to `sdk`, `sdk/<module>`, or `lib` are touched:
 * imports/requires of any other module (`"fs"`, `"./foo"`, …) are left alone so
 * they still fail with the normal compile/runtime error. Every replacement keeps
 * the exact newline count of the span it replaced so source maps, stack frames,
 * and compile-error line numbers still point at the model's original lines.
 */

export interface StripSdkImportsOptions {
  /**
   * True when a function-library prelude (`const lib = __rp_lib(...)`) will be
   * spliced into the wrapper. When true, bindings named `lib` (`const lib = require("lib")`,
   * `import lib from "lib"`, `const { lib } = require("sdk")`) are stripped so they
   * resolve to the prelude's `lib` without redeclaring it; when false, they rewrite
   * to `sdk.lib`.
   */
  hasPrelude?: boolean;
}

type TokenKind = 'ident' | 'string' | 'punct' | 'other';

interface Token {
  kind: TokenKind;
  value: string;
  start: number;
  end: number;
  /** True when at least one newline appeared in whitespace/comments before this token. */
  lineBefore: boolean;
}

interface BuiltinModule {
  kind: 'sdk' | 'lib' | 'subpath';
  /** Expression that evaluates to this module inside the isolate. */
  expr: string;
  /** Identifier already bound in scope (`sdk` globally, `lib` when a prelude is present). */
  existingBinding?: 'sdk' | 'lib';
}

interface Edit {
  start: number;
  end: number;
  replacement: string;
}

/** Words after which `/` starts a regular expression instead of dividing. */
const REGEX_MAY_FOLLOW = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

const MULTI_CHAR_PUNCTS = [
  '>>>',
  '===',
  '!==',
  '...',
  '&&=',
  '||=',
  '??=',
  '?.',
  '++',
  '--',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '**',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
];

const SDK_SPECIFIERS = new Set(['sdk', '@rp/sdk', '@rpchat/sdk', 'rp-sdk', 'rp_sdk', 'rp/sdk', 'rpchat-sdk', 'rpchat/sdk']);
const LIB_SPECIFIERS = new Set(['lib', '@rp/lib']);
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

/**
 * Strip or rewrite `sdk` / `lib` `require(...)`, `import ...`, and `import(...)`
 * forms in `code`. Unrecognised modules and broken/unterminated source come back
 * untouched.
 */
export function stripSdkImports(code: string, options: StripSdkImportsOptions = {}): string {
  // Fast path: nothing to do unless one of the keywords appears at all.
  if (!code.includes('require') && !code.includes('import')) return code;

  const tokens = tokenize(code);
  if (tokens === null || tokens.length === 0) return code;

  const hasPrelude = options.hasPrelude === true;
  const edits: Edit[] = [];

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;

    // 1. ES module `import` statement (including `import type` and TS `import x = require(...)`)
    if (tok.kind === 'ident' && tok.value === 'import' && isStatementStart(tokens, i)) {
      const parsed = tryParseImportStatement(tokens, i, hasPrelude);
      if (parsed) {
        edits.push(makeStatementEdit(code, tokens, i, parsed.nextIndex, parsed.replacement));
        i = parsed.nextIndex;
        continue;
      }
    }

    // 2. Variable declaration (`const` / `let` / `var`) with SDK/lib require or await import
    if (tok.kind === 'ident' && (tok.value === 'const' || tok.value === 'let' || tok.value === 'var') && isStatementStart(tokens, i)) {
      const parsed = tryParseVarDeclaration(tokens, i, code, hasPrelude);
      if (parsed) {
        edits.push(makeStatementEdit(code, tokens, i, parsed.nextIndex, parsed.replacement));
        i = parsed.nextIndex;
        continue;
      }
    }

    // 3. Bare assignment `sdk = require("sdk");` (global `sdk` is non-writable in strict mode)
    if (tok.kind === 'ident' && (tok.value === 'sdk' || (tok.value === 'lib' && hasPrelude)) && isStatementStart(tokens, i)) {
      const parsed = tryParseBareAssignment(tokens, i, hasPrelude);
      if (parsed) {
        edits.push(makeStatementEdit(code, tokens, i, parsed.nextIndex, ''));
        i = parsed.nextIndex;
        continue;
      }
    }

    // 4. Inline `require("sdk")`, `await import("sdk")`, or `import("sdk")`
    const inline = tryParseInlineLoad(tokens, i);
    if (inline) {
      const start = tokens[i]!.start;
      const end = tokens[inline.nextIndex - 1]!.end;
      edits.push({ start, end, replacement: preserveNewlines(code.slice(start, end), inline.replacement) });
      i = inline.nextIndex;
      continue;
    }

    i += 1;
  }

  if (edits.length === 0) return code;
  return applyEdits(code, edits);
}

/* ------------------------------------------------------------- module matching */

function resolveModule(specifier: string): BuiltinModule | undefined {
  // Strip optional leading relative prefixes (`./`, `../`) and file extensions (`.ts`, `.js`, `.d.ts`, …).
  const stripped = specifier
    .replace(/^(?:\.\.?\/)+/, '')
    .replace(/\.(?:d\.ts|tsx?|jsx?|mjs|cjs)$/i, '')
    .replace(/\/index$/i, '');
  if (stripped.length === 0) return undefined;

  const lower = stripped.toLowerCase();
  if (SDK_SPECIFIERS.has(lower)) return { kind: 'sdk', expr: 'sdk', existingBinding: 'sdk' };
  if (LIB_SPECIFIERS.has(lower)) return { kind: 'lib', expr: 'sdk.lib', existingBinding: 'lib' };

  const slash = stripped.lastIndexOf('/');
  if (slash > 0) {
    const prefix = stripped.slice(0, slash).toLowerCase();
    const leaf = stripped.slice(slash + 1);
    if (SDK_SPECIFIERS.has(prefix)) {
      if (leaf.toLowerCase() === 'index') return { kind: 'sdk', expr: 'sdk', existingBinding: 'sdk' };
      if (leaf === 'lib') return { kind: 'lib', expr: 'sdk.lib', existingBinding: 'lib' };
      if (IDENT_RE.test(leaf)) return { kind: 'subpath', expr: `sdk.${leaf}` };
    }
  }
  return undefined;
}

/** Whether declaring `name` for `mod` is redundant because `name` is already in scope. */
function isRedundantBinding(name: string, mod: BuiltinModule, hasPrelude: boolean): boolean {
  if (mod.existingBinding === 'sdk' && name === 'sdk') return true;
  if (mod.existingBinding === 'lib' && name === 'lib' && hasPrelude) return true;
  return false;
}

/* ------------------------------------------------------------- statement parsers */

interface ParseResult {
  nextIndex: number;
  replacement: string;
}

function isStatementStart(tokens: Token[], i: number): boolean {
  if (i === 0) return true;
  const prev = tokens[i - 1]!;
  if (prev.kind === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}' || prev.value === ':' || prev.value === ')')) {
    return true;
  }
  if (prev.kind === 'ident' && (prev.value === 'else' || prev.value === 'do')) {
    return true;
  }
  // Only treat a newline as a statement start when not preceded by a dot/operator or inside an expression continuation.
  if (tokens[i]!.lineBefore) {
    if (prev.kind === 'punct' && (prev.value === '.' || prev.value === '?.' || prev.value === ',' || prev.value === '(' || prev.value === '[')) {
      return false;
    }
    return true;
  }
  return false;
}

/**
 * Parse an ES `import` statement (or TS `import id = require("...")`).
 * Returns undefined if it does not target a built-in module or does not parse as an import.
 */
function tryParseImportStatement(tokens: Token[], start: number, hasPrelude: boolean): ParseResult | undefined {
  const next = tokens[start + 1];
  if (!next) return undefined;
  // Dynamic import `import(...)`, `import.meta`, or object key `import:`
  if (next.kind === 'punct' && (next.value === '(' || next.value === '.' || next.value === ':')) return undefined;

  // Case A: Side-effect import `import "sdk";`
  if (next.kind === 'string') {
    const mod = resolveStringToken(next);
    if (!mod) return undefined;
    const end = skipImportTail(tokens, start + 2);
    return { nextIndex: end, replacement: '' };
  }

  // Case B: TypeScript `import id = require("sdk");`
  if (next.kind === 'ident' && tokens[start + 2]?.kind === 'punct' && tokens[start + 2]?.value === '=') {
    const req = matchRequireCall(tokens, start + 3);
    if (!req) return undefined;
    const end = skipOptionalSemicolon(tokens, req.nextIndex);
    const replacement = isRedundantBinding(next.value, req.mod, hasPrelude) ? '' : `const ${next.value} = ${req.mod.expr};`;
    return { nextIndex: end, replacement };
  }

  // Case C: `import [type] <clause> from "<spec>"`
  let idx = start + 1;
  let isTypeOnly = false;
  if (next.kind === 'ident' && next.value === 'type') {
    const afterType = tokens[idx + 1];
    // `import type from "sdk"` has `type` as the default import name; otherwise it is `import type ...`.
    if (afterType && !(afterType.kind === 'ident' && afterType.value === 'from') && !(afterType.kind === 'punct' && afterType.value === ',')) {
      isTypeOnly = true;
      idx += 1;
    }
  }

  let defaultName: string | undefined;
  let namespaceName: string | undefined;
  const named: Array<{ imported: string; local: string; isType: boolean }> = [];

  const cur = tokens[idx];
  if (!cur) return undefined;

  if (cur.kind === 'ident') {
    defaultName = cur.value;
    idx += 1;
    if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ',') {
      idx += 1;
    }
  }

  if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '*') {
    if (tokens[idx + 1]?.kind !== 'ident' || tokens[idx + 1]?.value !== 'as') return undefined;
    const ns = tokens[idx + 2];
    if (!ns || ns.kind !== 'ident') return undefined;
    namespaceName = ns.value;
    idx += 3;
  } else if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '{') {
    idx += 1;
    while (idx < tokens.length && !(tokens[idx]!.kind === 'punct' && tokens[idx]!.value === '}')) {
      let specType = false;
      if (
        tokens[idx]!.kind === 'ident' &&
        tokens[idx]!.value === 'type' &&
        tokens[idx + 1] &&
        (tokens[idx + 1]!.kind === 'ident' || tokens[idx + 1]!.kind === 'string') &&
        !(tokens[idx + 1]!.kind === 'ident' && tokens[idx + 1]!.value === 'as')
      ) {
        specType = true;
        idx += 1;
      }
      const impTok = tokens[idx];
      if (!impTok || (impTok.kind !== 'ident' && impTok.kind !== 'string')) return undefined;
      const imported = impTok.kind === 'string' ? decodeString(impTok.value) : impTok.value;
      if (imported === undefined) return undefined;
      idx += 1;

      let local = imported;
      if (tokens[idx]?.kind === 'ident' && tokens[idx]?.value === 'as') {
        const aliasTok = tokens[idx + 1];
        if (!aliasTok || aliasTok.kind !== 'ident') return undefined;
        local = aliasTok.value;
        idx += 2;
      } else if (impTok.kind === 'string') {
        return undefined; // string-named import requires `as <ident>`
      }
      named.push({ imported, local, isType: specType });

      if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ',') idx += 1;
      else if (!(tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '}')) return undefined;
    }
    if (tokens[idx]?.kind !== 'punct' || tokens[idx]?.value !== '}') return undefined;
    idx += 1;
  }

  if (defaultName === undefined && namespaceName === undefined && named.length === 0) return undefined;
  if (tokens[idx]?.kind !== 'ident' || tokens[idx]?.value !== 'from') return undefined;
  const specTok = tokens[idx + 1];
  if (!specTok || specTok.kind !== 'string') return undefined;
  const mod = resolveStringToken(specTok);
  if (!mod) return undefined;

  const end = skipImportTail(tokens, idx + 2);
  if (isTypeOnly) return { nextIndex: end, replacement: '' };

  const simpleBindings: string[] = [];
  const destructuredProps: string[] = [];

  if (defaultName !== undefined && !isRedundantBinding(defaultName, mod, hasPrelude)) {
    simpleBindings.push(`${defaultName} = ${mod.expr}`);
  }
  if (namespaceName !== undefined && !isRedundantBinding(namespaceName, mod, hasPrelude)) {
    simpleBindings.push(`${namespaceName} = ${mod.expr}`);
  }

  for (const spec of named) {
    if (spec.isType) continue;
    if (mod.kind === 'sdk') {
      if (spec.imported === 'sdk' || spec.imported === 'default') {
        if (spec.local !== 'sdk') simpleBindings.push(`${spec.local} = sdk`);
      } else if (spec.imported === 'lib' && spec.local === 'lib' && hasPrelude) {
        // Prelude already binds `const lib = __rp_lib(...)` (`sdk.lib === lib`).
      } else {
        destructuredProps.push(formatObjectProp(spec.imported, spec.local));
      }
    } else if (mod.kind === 'lib') {
      if (spec.imported === 'lib' || spec.imported === 'default') {
        if (!(spec.local === 'lib' && hasPrelude)) simpleBindings.push(`${spec.local} = sdk.lib`);
      } else {
        destructuredProps.push(formatObjectProp(spec.imported, spec.local));
      }
    } else {
      // Subpath, e.g. `sdk/media`
      if (spec.imported === 'default') {
        simpleBindings.push(`${spec.local} = ${mod.expr}`);
      } else {
        destructuredProps.push(formatObjectProp(spec.imported, spec.local));
      }
    }
  }

  const declarators = [...simpleBindings];
  if (destructuredProps.length > 0) {
    declarators.push(`{ ${destructuredProps.join(', ')} } = ${mod.expr}`);
  }
  const replacement = declarators.length === 0 ? '' : `const ${declarators.join(', ')};`;
  return { nextIndex: end, replacement };
}

function formatObjectProp(imported: string, local: string): string {
  if (imported === local && IDENT_RE.test(imported)) return local;
  const key = IDENT_RE.test(imported) ? imported : JSON.stringify(imported);
  return `${key}: ${local}`;
}

/** Skip optional import attributes (`with { ... }` / `assert { ... }`) and trailing `;`. */
function skipImportTail(tokens: Token[], idx: number): number {
  const tok = tokens[idx];
  if (tok && tok.kind === 'ident' && (tok.value === 'with' || tok.value === 'assert') && tokens[idx + 1]?.kind === 'punct' && tokens[idx + 1]?.value === '{') {
    const close = findMatchingClose(tokens, idx + 1, '{', '}');
    if (close >= 0) idx = close + 1;
  }
  return skipOptionalSemicolon(tokens, idx);
}

/**
 * Parse `const` / `let` / `var` declarations. If at least one declarator directly
 * loads `sdk`/`lib` via `require(...)` or `await import(...)`, rewrite or strip it
 * while preserving any sibling declarators in the same statement.
 */
function tryParseVarDeclaration(tokens: Token[], start: number, code: string, hasPrelude: boolean): ParseResult | undefined {
  const kw = tokens[start]!.value;
  let idx = start + 1;
  if (idx >= tokens.length) return undefined;
  // Guard against property keys like `{ const: 1 }`
  if (tokens[idx]!.kind === 'punct' && tokens[idx]!.value === ':') return undefined;

  const emitted: string[] = [];
  let anyMatched = false;

  for (;;) {
    const declStart = idx;
    const first = tokens[idx];
    if (!first) return undefined;

    let bindingKind: 'ident' | 'object' | 'other';
    let bindingEnd: number; // inclusive token index of the binding pattern
    if (first.kind === 'ident') {
      bindingKind = 'ident';
      bindingEnd = idx;
      idx += 1;
    } else if (first.kind === 'punct' && first.value === '{') {
      const close = findMatchingClose(tokens, idx, '{', '}');
      if (close < 0) return undefined;
      bindingKind = 'object';
      bindingEnd = close;
      idx = close + 1;
    } else if (first.kind === 'punct' && first.value === '[') {
      const close = findMatchingClose(tokens, idx, '[', ']');
      if (close < 0) return undefined;
      bindingKind = 'other';
      bindingEnd = close;
      idx = close + 1;
    } else {
      return undefined;
    }

    // Optional TS definite assignment `!`
    if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '!') idx += 1;

    // Optional TS type annotation `: <Type>`
    let typeEnd = bindingEnd;
    if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ':') {
      const afterType = skipTypeUntil(tokens, idx + 1, new Set(['=', ',', ';']));
      if (afterType < 0) return undefined;
      typeEnd = afterType - 1;
      idx = afterType;
    }

    // If `in` or `of` follows (`for (const x of ...)`), bail out of this declaration.
    if (tokens[idx]?.kind === 'ident' && (tokens[idx]?.value === 'in' || tokens[idx]?.value === 'of')) {
      return undefined;
    }

    let matchedThisDecl = false;
    if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '=') {
      const initStart = idx + 1;
      const load = bindingKind !== 'other' ? matchModuleLoadInitializer(tokens, initStart) : undefined;
      if (load) {
        matchedThisDecl = true;
        anyMatched = true;
        idx = load.nextIndex;

        if (bindingKind === 'ident') {
          const name = first.value;
          if (!isRedundantBinding(name, load.mod, hasPrelude)) {
            const bindingWithType = code.slice(first.start, tokens[typeEnd]!.end);
            emitted.push(`${bindingWithType} = ${load.mod.expr}`);
          }
        } else {
          const rewritten = rewriteObjectDestructuring(tokens, declStart, bindingEnd, code, load.mod, hasPrelude);
          emitted.push(...rewritten);
        }
      } else {
        // Not a direct SDK/lib module load: skip to the end of this declarator's initializer.
        const declEnd = skipExpressionUntilTerminator(tokens, initStart);
        if (declEnd < 0) return undefined;
        const rawDecl = code.slice(tokens[declStart]!.start, tokens[declEnd - 1]!.end);
        // Any inline `require("sdk").foo()` inside a sibling declarator still gets rewritten.
        emitted.push(stripSdkImports(rawDecl, { hasPrelude }));
        idx = declEnd;
      }
    } else {
      // Uninitialised declarator (`let x, sdk = require("sdk");`)
      const rawDecl = code.slice(tokens[declStart]!.start, tokens[idx - 1]!.end);
      emitted.push(rawDecl);
    }

    if (!matchedThisDecl && !anyMatched && !(tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ',')) {
      // Fast bail-out for ordinary single-declarator `const`/`let`/`var` statements.
      return undefined;
    }

    if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ',') {
      idx += 1;
      continue;
    }
    break;
  }

  if (!anyMatched) return undefined;

  const hadSemicolon = tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ';';
  if (hadSemicolon) idx += 1;

  const replacement = emitted.length === 0 ? '' : `${kw} ${emitted.join(', ')}${hadSemicolon ? ';' : ''}`;
  return { nextIndex: idx, replacement };
}

/**
 * Rewrite an object destructuring pattern `{ ... }` bound to `mod`, dropping
 * redundant `sdk`/`lib` bindings and splitting aliases of `sdk`/`default`/`lib`
 * into direct bindings (since `sdk.sdk` and `sdk.default` are undefined).
 */
function rewriteObjectDestructuring(
  tokens: Token[],
  openIdx: number,
  closeIdx: number,
  code: string,
  mod: BuiltinModule,
  hasPrelude: boolean,
): string[] {
  const simpleBindings: string[] = [];
  const keptProps: string[] = [];

  // Split top-level comma-separated entries inside `{ ... }`
  let p = openIdx + 1;
  while (p < closeIdx) {
    const entryStart = p;
    let depth = 0;
    while (p < closeIdx) {
      const t = tokens[p]!;
      if (t.kind === 'punct') {
        if (t.value === '{' || t.value === '[' || t.value === '(') depth += 1;
        else if (t.value === '}' || t.value === ']' || t.value === ')') depth -= 1;
        else if (t.value === ',' && depth === 0) break;
      }
      p += 1;
    }
    const entryEnd = p; // exclusive
    if (p < closeIdx && tokens[p]!.value === ',') p += 1;
    if (entryStart >= entryEnd) continue;

    const first = tokens[entryStart]!;
    const rawEntry = code.slice(first.start, tokens[entryEnd - 1]!.end).trim();

    // Rest element `...rest` or computed property `[expr]: x` — keep verbatim
    if (first.kind === 'punct') {
      keptProps.push(rawEntry);
      continue;
    }
    if (first.kind !== 'ident' && first.kind !== 'string') {
      keptProps.push(rawEntry);
      continue;
    }

    const key = first.kind === 'string' ? decodeString(first.value) : first.value;
    if (key === undefined) {
      keptProps.push(rawEntry);
      continue;
    }

    const second = entryStart + 1 < entryEnd ? tokens[entryStart + 1] : undefined;
    const isRenamed = second?.kind === 'punct' && second.value === ':';

    if (!isRenamed) {
      // Shorthand property: `{ sdk }`, `{ lib }`, `{ media }`, `{ media = fallback }`
      if (mod.kind === 'sdk' && key === 'sdk') continue;
      if (mod.kind === 'sdk' && key === 'lib' && hasPrelude) continue;
      if (mod.kind === 'lib' && key === 'lib') {
        if (!hasPrelude) simpleBindings.push('lib = sdk.lib');
        continue;
      }
      keptProps.push(rawEntry);
      continue;
    }

    // Renamed property: `{ key: target [= default] }`
    const targetStart = entryStart + 2;
    if (targetStart >= entryEnd) {
      keptProps.push(rawEntry);
      continue;
    }
    const targetBinding = extractBindingBeforeDefault(tokens, targetStart, entryEnd, code);

    if (mod.kind === 'sdk' && (key === 'sdk' || key === 'default')) {
      if (targetBinding !== 'sdk') simpleBindings.push(`${targetBinding} = sdk`);
      continue;
    }
    if (mod.kind === 'sdk' && key === 'lib' && targetBinding === 'lib' && hasPrelude) {
      continue;
    }
    if (mod.kind === 'lib' && (key === 'lib' || key === 'default')) {
      if (!(targetBinding === 'lib' && hasPrelude)) simpleBindings.push(`${targetBinding} = sdk.lib`);
      continue;
    }
    if (mod.kind === 'subpath' && key === 'default') {
      simpleBindings.push(`${targetBinding} = ${mod.expr}`);
      continue;
    }

    keptProps.push(rawEntry);
  }

  const out = [...simpleBindings];
  if (keptProps.length > 0) out.push(`{ ${keptProps.join(', ')} } = ${mod.expr}`);
  return out;
}

/** Return the binding pattern text in `tokens[start..end)` before any top-level `= defaultValue`. */
function extractBindingBeforeDefault(tokens: Token[], start: number, end: number, code: string): string {
  let depth = 0;
  let stop = end;
  for (let i = start; i < end; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct') {
      if (t.value === '{' || t.value === '[' || t.value === '(') depth += 1;
      else if (t.value === '}' || t.value === ']' || t.value === ')') depth -= 1;
      else if (t.value === '=' && depth === 0) {
        stop = i;
        break;
      }
    }
  }
  return code.slice(tokens[start]!.start, tokens[stop - 1]!.end).trim();
}

/** Bare assignment statement `sdk = require("sdk");` (or `lib = require("lib");` when prelude exists). */
function tryParseBareAssignment(tokens: Token[], start: number, hasPrelude: boolean): ParseResult | undefined {
  const name = tokens[start]!.value;
  if (tokens[start + 1]?.kind !== 'punct' || tokens[start + 1]?.value !== '=') return undefined;
  const load = matchModuleLoadInitializer(tokens, start + 2);
  if (!load) return undefined;
  if (!isRedundantBinding(name, load.mod, hasPrelude)) return undefined;
  const end = skipOptionalSemicolon(tokens, load.nextIndex);
  return { nextIndex: end, replacement: '' };
}

/**
 * Match an initializer that is purely a built-in module load (with optional outer
 * parens, optional `.default` / `.sdk` / `.lib` / single `.prop`, and optional TS
 * `!` / `as <Type>` / `satisfies <Type>`), terminating at `,`, `;`, `}`, EOF, or newline.
 */
function matchModuleLoadInitializer(tokens: Token[], start: number): { mod: BuiltinModule; nextIndex: number } | undefined {
  let idx = start;
  let core: { mod: BuiltinModule; nextIndex: number } | undefined;

  if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '(') {
    const close = findMatchingClose(tokens, idx, '(', ')');
    if (close < 0) return undefined;
    const inner = matchCoreLoad(tokens, idx + 1);
    if (!inner) return undefined;
    // Allow optional TS assertions inside the parens: `(require("sdk") as any)`
    const innerAfterTs = skipTrailingTsAssertions(tokens, inner.nextIndex, close);
    if (innerAfterTs !== close) return undefined;
    core = { mod: inner.mod, nextIndex: close + 1 };
  } else {
    core = matchCoreLoad(tokens, idx);
  }
  if (!core) return undefined;

  let mod = core.mod;
  idx = core.nextIndex;

  // Optional single member access: `.default`, `.sdk`, `.lib`, or `.<module>`
  if (tokens[idx]?.kind === 'punct' && tokens[idx]?.value === '.' && tokens[idx + 1]?.kind === 'ident') {
    const prop = tokens[idx + 1]!.value;
    if (prop === 'default') {
      idx += 2;
    } else if (mod.kind === 'sdk' && prop === 'sdk') {
      idx += 2;
    } else if (mod.kind === 'lib' && prop === 'lib') {
      idx += 2;
    } else if (mod.kind === 'sdk' && prop === 'lib') {
      mod = { kind: 'lib', expr: 'sdk.lib', existingBinding: 'lib' };
      idx += 2;
    } else if (mod.kind === 'sdk') {
      mod = { kind: 'subpath', expr: `sdk.${prop}` };
      idx += 2;
    } else {
      return undefined;
    }
  }

  // Optional trailing TS assertions (`!`, `as <Type>`, `satisfies <Type>`)
  idx = skipTrailingTsAssertions(tokens, idx, tokens.length);

  // Must end the initializer here; chained calls/members (`require("sdk").media.showImage(...)`)
  // fall through to inline replacement so the surrounding expression stays intact.
  if (!isInitializerEnd(tokens, idx)) return undefined;
  return { mod, nextIndex: idx };
}

/** Match `require("...")` or `await import("...")`. */
function matchCoreLoad(tokens: Token[], idx: number): { mod: BuiltinModule; nextIndex: number } | undefined {
  const req = matchRequireCall(tokens, idx);
  if (req) return req;
  if (tokens[idx]?.kind === 'ident' && tokens[idx]?.value === 'await') {
    const imp = matchDynamicImportCall(tokens, idx + 1);
    if (imp) return imp;
  }
  return undefined;
}

function matchRequireCall(tokens: Token[], idx: number): { mod: BuiltinModule; nextIndex: number } | undefined {
  if (tokens[idx]?.kind !== 'ident' || tokens[idx]?.value !== 'require') return undefined;
  // Exclude property access (`foo.require("sdk")`), `function require(...)`, `new require(...)`
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  if (prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) return undefined;
  if (prev?.kind === 'ident' && (prev.value === 'function' || prev.value === 'new')) return undefined;
  return matchCallWithSingleString(tokens, idx + 1);
}

function matchDynamicImportCall(tokens: Token[], idx: number): { mod: BuiltinModule; nextIndex: number } | undefined {
  if (tokens[idx]?.kind !== 'ident' || tokens[idx]?.value !== 'import') return undefined;
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  if (prev?.kind === 'punct' && (prev.value === '.' || prev.value === '?.')) return undefined;
  return matchCallWithSingleString(tokens, idx + 1);
}

function matchCallWithSingleString(tokens: Token[], openParenIdx: number): { mod: BuiltinModule; nextIndex: number } | undefined {
  if (tokens[openParenIdx]?.kind !== 'punct' || tokens[openParenIdx]?.value !== '(') return undefined;
  const arg = tokens[openParenIdx + 1];
  if (!arg || arg.kind !== 'string') return undefined;
  let closeIdx = openParenIdx + 2;
  // Allow optional trailing comma: `require("sdk",)`
  if (tokens[closeIdx]?.kind === 'punct' && tokens[closeIdx]?.value === ',') closeIdx += 1;
  if (tokens[closeIdx]?.kind !== 'punct' || tokens[closeIdx]?.value !== ')') return undefined;
  const mod = resolveStringToken(arg);
  if (!mod) return undefined;
  return { mod, nextIndex: closeIdx + 1 };
}

/**
 * Match an inline `require("sdk")`, `(await import("sdk"))`, `await import("sdk")`,
 * or `import("sdk")` expression anywhere in code.
 */
function tryParseInlineLoad(tokens: Token[], idx: number): ParseResult | undefined {
  const tok = tokens[idx]!;

  // `(await import("sdk")).default` or `(require("sdk")).default`
  if (tok.kind === 'punct' && tok.value === '(') {
    const close = findMatchingClose(tokens, idx, '(', ')');
    if (close > idx + 1) {
      const inner = matchCoreLoad(tokens, idx + 1);
      if (inner && inner.nextIndex === close) {
        const consumed = consumeRedundantMember(tokens, close + 1, inner.mod);
        return { nextIndex: consumed, replacement: inner.mod.expr };
      }
    }
    return undefined;
  }

  // `require("sdk")` (with optional `.default` / `.sdk` / `.lib`)
  const req = matchRequireCall(tokens, idx);
  if (req) {
    const consumed = consumeRedundantMember(tokens, req.nextIndex, req.mod);
    return { nextIndex: consumed, replacement: req.mod.expr };
  }

  // `await import("sdk")`
  if (tok.kind === 'ident' && tok.value === 'await') {
    const imp = matchDynamicImportCall(tokens, idx + 1);
    if (imp) {
      return { nextIndex: imp.nextIndex, replacement: imp.mod.expr };
    }
  }

  // Unawaited `import("sdk")` -> `Promise.resolve(sdk)`
  const dynImp = matchDynamicImportCall(tokens, idx);
  if (dynImp) {
    return { nextIndex: dynImp.nextIndex, replacement: `Promise.resolve(${dynImp.mod.expr})` };
  }

  return undefined;
}

/** Consume `.default`, `.sdk` (on `sdk`), or `.lib` (on `lib`) right after a load expression. */
function consumeRedundantMember(tokens: Token[], idx: number, mod: BuiltinModule): number {
  if (tokens[idx]?.kind !== 'punct' || tokens[idx]?.value !== '.') return idx;
  const prop = tokens[idx + 1];
  if (!prop || prop.kind !== 'ident') return idx;
  if (prop.value === 'default') return idx + 2;
  if (mod.kind === 'sdk' && prop.value === 'sdk') return idx + 2;
  if (mod.kind === 'lib' && prop.value === 'lib') return idx + 2;
  return idx;
}

/* ------------------------------------------------------------- helpers */

function isInitializerEnd(tokens: Token[], idx: number): boolean {
  if (idx >= tokens.length) return true;
  const t = tokens[idx]!;
  if (t.kind === 'punct' && (t.value === ';' || t.value === ',' || t.value === '}')) return true;
  if (!t.lineBefore) return false;
  // On a new line, only operators/member-access/calls continue the expression.
  if (t.kind === 'punct') {
    return !CONTINUATION_PUNCTS.has(t.value);
  }
  if (t.kind === 'ident') {
    return t.value !== 'instanceof' && t.value !== 'in' && t.value !== 'as' && t.value !== 'satisfies';
  }
  return true;
}

const CONTINUATION_PUNCTS = new Set([
  '.',
  '?.',
  '(',
  '[',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&&',
  '||',
  '??',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
]);

function skipTrailingTsAssertions(tokens: Token[], idx: number, limit: number): number {
  while (idx < limit) {
    const t = tokens[idx]!;
    if (t.kind === 'punct' && t.value === '!' && !t.lineBefore) {
      idx += 1;
      continue;
    }
    if (t.kind === 'ident' && (t.value === 'as' || t.value === 'satisfies') && !t.lineBefore) {
      const after = skipTypeUntil(tokens, idx + 1, new Set([',', ';', ')', '}']), limit);
      if (after < 0) break;
      idx = after;
      continue;
    }
    break;
  }
  return idx;
}

/** Skip a TypeScript type expression until one of `stops` (or a new-line statement boundary) at depth 0. */
function skipTypeUntil(tokens: Token[], start: number, stops: ReadonlySet<string>, limit = tokens.length): number {
  let idx = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;

  while (idx < limit) {
    const t = tokens[idx]!;
    const atTop = paren === 0 && bracket === 0 && brace === 0 && angle === 0;
    if (atTop) {
      if (t.kind === 'punct' && stops.has(t.value)) return idx;
      if (t.kind === 'ident' && (t.value === 'as' || t.value === 'satisfies') && idx > start) return idx;
      if (idx > start && t.lineBefore && !(t.kind === 'punct' && (t.value === '|' || t.value === '&' || t.value === '.'))) {
        const prev = tokens[idx - 1]!;
        if (!(prev.kind === 'punct' && (prev.value === '|' || prev.value === '&' || prev.value === '.'))) {
          return idx;
        }
      }
    }
    if (t.kind === 'punct') {
      if (t.value === '(') paren += 1;
      else if (t.value === ')') {
        if (paren === 0) return idx;
        paren -= 1;
      } else if (t.value === '[') bracket += 1;
      else if (t.value === ']') {
        if (bracket === 0) return idx;
        bracket -= 1;
      } else if (t.value === '{') brace += 1;
      else if (t.value === '}') {
        if (brace === 0) return idx;
        brace -= 1;
      } else if (t.value === '<') angle += 1;
      else if (t.value === '>') {
        if (angle > 0) angle -= 1;
      } else if (t.value === '>>' && angle >= 2) {
        angle -= 2;
      } else if (t.value === '>>>' && angle >= 3) {
        angle -= 3;
      }
    }
    idx += 1;
  }
  return paren === 0 && bracket === 0 && brace === 0 && angle === 0 ? idx : -1;
}

/** Skip an arbitrary declarator initializer expression until `,`, `;`, `}`, EOF, or ASI newline at depth 0. */
function skipExpressionUntilTerminator(tokens: Token[], start: number): number {
  let idx = start;
  let depth = 0;
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (depth === 0) {
      if (t.kind === 'punct' && (t.value === ',' || t.value === ';' || t.value === '}')) return idx;
      if (idx > start && isInitializerEnd(tokens, idx)) {
        const prev = tokens[idx - 1]!;
        const prevContinues = prev.kind === 'punct' && CONTINUATION_PUNCTS.has(prev.value);
        if (!prevContinues) return idx;
      }
    }
    if (t.kind === 'punct') {
      if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
      else if (t.value === ')' || t.value === ']' || t.value === '}') {
        if (depth === 0) return idx;
        depth -= 1;
      }
    }
    idx += 1;
  }
  return depth === 0 ? idx : -1;
}

function findMatchingClose(tokens: Token[], openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct') {
      if (t.value === open) depth += 1;
      else if (t.value === close) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function skipOptionalSemicolon(tokens: Token[], idx: number): number {
  return tokens[idx]?.kind === 'punct' && tokens[idx]?.value === ';' ? idx + 1 : idx;
}

function resolveStringToken(tok: Token): BuiltinModule | undefined {
  const value = decodeString(tok.value);
  return value === undefined ? undefined : resolveModule(value);
}

function decodeString(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  const quote = raw[0];
  if ((quote !== '"' && quote !== "'") || raw[raw.length - 1] !== quote) return undefined;
  const body = raw.slice(1, -1);
  if (!body.includes('\\')) return body;
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== '\\') {
      out += c;
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) return undefined;
    if (next === '\n') {
      i += 1;
      continue;
    }
    if (next === '\r' && body[i + 2] === '\n') {
      i += 2;
      continue;
    }
    switch (next) {
      case 'n':
        out += '\n';
        break;
      case 'r':
        out += '\r';
        break;
      case 't':
        out += '\t';
        break;
      case '\\':
      case "'":
      case '"':
        out += next;
        break;
      default:
        out += next;
        break;
    }
    i += 1;
  }
  return out;
}

/**
 * Build an edit for a stripped or rewritten statement, preserving the exact newline
 * count and guarding against ASI fusion when a statement is removed between two
 * semicolon-less statements (e.g. `const a = 1\nconst sdk = require("sdk")\n(f)()`).
 */
function makeStatementEdit(code: string, tokens: Token[], startIdx: number, endIdx: number, replacement: string): Edit {
  const start = tokens[startIdx]!.start;
  const end = tokens[endIdx - 1]!.end;
  let text = replacement;
  if (text === '' && needsAsiGuard(tokens, startIdx, endIdx)) {
    text = ';';
  }
  return { start, end, replacement: preserveNewlines(code.slice(start, end), text) };
}

function needsAsiGuard(tokens: Token[], startIdx: number, endIdx: number): boolean {
  if (startIdx === 0) return false;
  const prev = tokens[startIdx - 1]!;
  // Keep a `;` empty statement after a control-flow header (`if (x) var sdk = ...;`)
  // so removing the statement cannot swallow the next statement into that branch.
  if (prev.kind === 'punct' && prev.value === ')') return true;
  if (prev.kind === 'ident' && (prev.value === 'else' || prev.value === 'do')) return true;
  if (endIdx >= tokens.length) return false;
  if (prev.kind === 'punct' && (prev.value === ';' || prev.value === '{' || prev.value === '}' || prev.value === ':')) {
    return false;
  }
  const next = tokens[endIdx]!;
  if (next.kind === 'punct' && (next.value === '(' || next.value === '[' || next.value === '/' || next.value === '+' || next.value === '-')) {
    return true;
  }
  if (next.kind === 'other' && next.value.startsWith('`')) return true;
  return false;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count += 1;
  return count;
}

function preserveNewlines(original: string, replacement: string): string {
  const origLines = countNewlines(original);
  const replLines = countNewlines(replacement);
  if (origLines <= replLines) return replacement;
  return replacement + '\n'.repeat(origLines - replLines);
}

function applyEdits(code: string, edits: Edit[]): string {
  let out = '';
  let cursor = 0;
  for (const edit of edits) {
    out += code.slice(cursor, edit.start);
    out += edit.replacement;
    cursor = edit.end;
  }
  out += code.slice(cursor);
  return out;
}

/* ------------------------------------------------------------- tokenizer */

function isIdentStart(c: string): boolean {
  const code = c.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 128;
}

function isIdentPart(c: string): boolean {
  const code = c.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function regexMayFollow(prev: Token | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'ident') return REGEX_MAY_FOLLOW.has(prev.value);
  if (prev.kind === 'punct') return prev.value !== ')' && prev.value !== ']' && prev.value !== '++' && prev.value !== '--';
  return false;
}

function endOfString(code: string, start: number): number {
  const quote = code[start];
  for (let i = start + 1; i < code.length; i++) {
    const c = code[i]!;
    if (c === '\\') {
      i += 1;
      if (code[i] === '\r' && code[i + 1] === '\n') i += 1;
    } else if (c === quote) return i + 1;
    else if (c === '\n') return -1;
  }
  return -1;
}

function endOfRegex(code: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < code.length; i++) {
    const c = code[i]!;
    if (c === '\\') i += 1;
    else if (c === '\n') return -1;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '/') {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end]!)) end += 1;
      return end;
    }
  }
  return -1;
}

/**
 * Scan `code` into a flat token stream, skipping comments and string/template/regex
 * interiors. Returns `null` when an unterminated string, template, or block comment
 * makes lexing unreliable, so callers leave broken source untouched for esbuild.
 */
function tokenize(code: string): Token[] | null {
  const tokens: Token[] = [];
  const interpolations: number[] = [];
  let inTemplate = false;
  let templateStart = 0;
  let braceDepth = 0;
  let sawNewline = false;
  let i = 0;

  while (i < code.length) {
    const c = code[i]!;

    if (inTemplate) {
      if (c === '\\') {
        i += 2;
      } else if (c === '`') {
        tokens.push({ kind: 'other', value: code.slice(templateStart, i + 1), start: templateStart, end: i + 1, lineBefore: sawNewline });
        sawNewline = false;
        inTemplate = false;
        i += 1;
      } else if (c === '$' && code[i + 1] === '{') {
        tokens.push({ kind: 'other', value: code.slice(templateStart, i + 2), start: templateStart, end: i + 2, lineBefore: sawNewline });
        sawNewline = false;
        interpolations.push(braceDepth);
        inTemplate = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    // Whitespace
    if (c === '\n' || c === '\u2028' || c === '\u2029') {
      sawNewline = true;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\v' || c === '\f' || c === '\uFEFF') {
      i += 1;
      continue;
    }

    // Comments
    if (c === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < code.length && code[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      if (close < 0) return null;
      if (code.slice(i + 2, close).includes('\n')) sawNewline = true;
      i = close + 2;
      continue;
    }

    // Regex literal
    if (c === '/' && regexMayFollow(tokens.at(-1))) {
      const end = endOfRegex(code, i);
      if (end > 0) {
        tokens.push({ kind: 'other', value: code.slice(i, end), start: i, end, lineBefore: sawNewline });
        sawNewline = false;
        i = end;
        continue;
      }
    }

    // String literal
    if (c === '"' || c === "'") {
      const end = endOfString(code, i);
      if (end < 0) return null;
      tokens.push({ kind: 'string', value: code.slice(i, end), start: i, end, lineBefore: sawNewline });
      sawNewline = false;
      i = end;
      continue;
    }

    // Template literal start
    if (c === '`') {
      inTemplate = true;
      templateStart = i;
      i += 1;
      continue;
    }

    // Closing `}` of a `${ ... }` template interpolation
    if (c === '}' && interpolations.length > 0 && braceDepth === interpolations.at(-1)) {
      interpolations.pop();
      inTemplate = true;
      templateStart = i;
      i += 1;
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(c)) {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end]!)) end += 1;
      tokens.push({ kind: 'ident', value: code.slice(i, end), start: i, end, lineBefore: sawNewline });
      sawNewline = false;
      i = end;
      continue;
    }

    // Numbers
    if (c >= '0' && c <= '9') {
      let end = i + 1;
      while (end < code.length && /[0-9A-Za-z._]/.test(code[end]!)) {
        if ((code[end] === 'e' || code[end] === 'E') && (code[end + 1] === '+' || code[end + 1] === '-')) {
          end += 2;
          continue;
        }
        end += 1;
      }
      tokens.push({ kind: 'other', value: code.slice(i, end), start: i, end, lineBefore: sawNewline });
      sawNewline = false;
      i = end;
      continue;
    }

    // Punctuators
    if (c === '{') braceDepth += 1;
    else if (c === '}') braceDepth -= 1;

    let punct = c;
    for (const candidate of MULTI_CHAR_PUNCTS) {
      if (code.startsWith(candidate, i)) {
        punct = candidate;
        break;
      }
    }
    tokens.push({ kind: 'punct', value: punct, start: i, end: i + punct.length, lineBefore: sawNewline });
    sawNewline = false;
    i += punct.length;
  }

  return inTemplate || interpolations.length > 0 ? null : tokens;
}
