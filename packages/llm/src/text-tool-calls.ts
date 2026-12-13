/**
 * Tool calls a model wrote as plain text instead of making them natively.
 *
 * Some local models (Gemma with thinking off, for one) stop emitting native `tool_calls` and
 * write the call into their reply instead — `<execute_tool>run_action({...})</execute_tool>`, a
 * ```` ```tool_code ```` fence, a bare `run_action({...})` or `lib.foo(...)` line. Shown raw it is
 * gibberish to the user, and the action never happens. This module finds those calls so the
 * action loop can run them like native ones and take them out of the visible text; markup it
 * cannot make sense of is still taken out, never shown.
 *
 * Arguments are parsed with a small, tolerant literal parser (JSON, JS object literals with bare
 * keys and either quote, Python keyword arguments) — nothing is ever evaluated.
 */

/** One call recovered from the text. */
export interface TextToolCall {
  purpose: string;
  code: string;
}

/** One stretch of tool-call markup in the text. */
export interface TextToolRegion {
  start: number;
  end: number;
  /** The calls it held; empty when it could not be parsed (it is dropped all the same). */
  calls: TextToolCall[];
}

export interface TextToolExtraction {
  /** Calls to run, in the order they appear. */
  calls: TextToolCall[];
  /** The text with every markup region removed and the whitespace tidied. */
  text: string;
  /** Snippets of the regions that were removed without yielding a call, for the log. */
  dropped: string[];
}

const TAG_NAMES = ['execute_tool', 'tool_call', 'tool_code', 'function_call'];
const FENCE_INFOS = new Set(['tool_code', 'tool_call', 'tool_use', 'tool']);
/** Openers that start a region: a tag anywhere, or a `<think>` block to step over. */
const TAG_OPEN = new RegExp(`<(/?)(${TAG_NAMES.join('|')}|think)\\b[^>\\n]*>`, 'gi');
const FENCE_OPEN = /^[ \t]{0,3}(`{3,})[ \t]*([A-Za-z_][\w-]*)?[^\n`]*$/;
const CLOSE_FENCE = /^[ \t]{0,3}(`{3,})[ \t]*\r?$/;
/** A line that is a call on its own: `run_action(` (maybe `print(`-wrapped or namespaced) or `lib.x(`. */
const CALL_LINE = /^[ \t]*(?:print\(\s*)?(?:return\s+)?(?:await\s+)?(?:(?:[A-Za-z_]\w*\.)?run_action|lib(?:\.[A-Za-z_$][\w$]*)+)\s*\(/;
/** Line starts a whole-line call could still grow into while streaming. */
const CALL_LINE_PREFIXES = ['run_action(', 'lib.', 'await lib.', 'return lib.', 'return await lib.', 'print(run_action(', 'default_api.run_action('];
const SNIPPET_CHARS = 200;

export function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > SNIPPET_CHARS ? `${flat.slice(0, SNIPPET_CHARS)}…` : flat;
}

// ---------------------------------------------------------------------------
// Literal parser
// ---------------------------------------------------------------------------

class LiteralError extends Error {}

/**
 * Reads JSON, JS literals (bare keys, single/double/backtick quotes without `${}`, trailing commas,
 * comments, `+` between strings) and Python literals (`True`, `None`, triple quotes).
 */
class LiteralParser {
  i = 0;
  constructor(readonly s: string) {}

  ws(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) return;
      if (/\s/.test(c)) this.i += 1;
      else if (c === '/' && this.s[this.i + 1] === '/') {
        while (this.i < this.s.length && this.s[this.i] !== '\n') this.i += 1;
      } else if (c === '/' && this.s[this.i + 1] === '*') {
        const end = this.s.indexOf('*/', this.i + 2);
        if (end < 0) throw new LiteralError('unclosed comment');
        this.i = end + 2;
      } else return;
    }
  }

  peek(): string | undefined {
    this.ws();
    return this.s[this.i];
  }

  expect(c: string): void {
    if (this.peek() !== c) throw new LiteralError(`expected ${c} at ${this.i}`);
    this.i += 1;
  }

  ident(): string | undefined {
    this.ws();
    const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i));
    if (!m) return undefined;
    this.i += m[0].length;
    return m[0];
  }

  value(): unknown {
    const c = this.peek();
    if (c === undefined) throw new LiteralError('unexpected end');
    if (c === '{') return this.object();
    if (c === '[') return this.array();
    if (c === '"' || c === "'" || c === '`') return this.strings();
    if (/[-+.\d]/.test(c)) return this.number();
    const word = this.ident();
    switch (word) {
      case 'true':
      case 'True':
        return true;
      case 'false':
      case 'False':
        return false;
      case 'null':
      case 'None':
      case 'undefined':
        return null;
      default:
        throw new LiteralError(`unexpected ${word ?? c} at ${this.i}`);
    }
  }

  object(): Record<string, unknown> {
    this.expect('{');
    const out: Record<string, unknown> = {};
    for (;;) {
      const c = this.peek();
      if (c === '}') {
        this.i += 1;
        return out;
      }
      const key = c === '"' || c === "'" ? this.string() : this.ident();
      if (key === undefined) throw new LiteralError(`expected a key at ${this.i}`);
      const sep = this.peek();
      if (sep !== ':' && sep !== '=') throw new LiteralError(`expected : at ${this.i}`);
      this.i += 1;
      out[key] = this.value();
      const next = this.peek();
      if (next === ',') this.i += 1;
      else if (next !== '}') throw new LiteralError(`expected , or } at ${this.i}`);
    }
  }

  array(): unknown[] {
    this.expect('[');
    const out: unknown[] = [];
    for (;;) {
      if (this.peek() === ']') {
        this.i += 1;
        return out;
      }
      out.push(this.value());
      const next = this.peek();
      if (next === ',') this.i += 1;
      else if (next !== ']') throw new LiteralError(`expected , or ] at ${this.i}`);
    }
  }

  number(): number {
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i));
    if (!m) throw new LiteralError(`bad number at ${this.i}`);
    this.i += m[0].length;
    return Number(m[0]);
  }

  /** A string, or several joined with `+` (JS) or just side by side (Python). */
  strings(): string {
    let out = this.string();
    for (;;) {
      const save = this.i;
      let c = this.peek();
      if (c === '+') {
        this.i += 1;
        c = this.peek();
      }
      if (c === '"' || c === "'" || c === '`') out += this.string();
      else {
        this.i = save;
        return out;
      }
    }
  }

  string(): string {
    this.ws();
    const s = this.s;
    const quote = s[this.i]!;
    const triple = (quote === '"' || quote === "'") && s.startsWith(quote.repeat(3), this.i);
    const close = triple ? quote.repeat(3) : quote;
    this.i += close.length;
    let out = '';
    for (;;) {
      if (this.i >= s.length) throw new LiteralError('unclosed string');
      if (s.startsWith(close, this.i)) {
        this.i += close.length;
        return out;
      }
      const c = s[this.i]!;
      if (quote === '`' && c === '$' && s[this.i + 1] === '{') throw new LiteralError('template interpolation');
      if (c === '\n' && !triple && quote !== '`') throw new LiteralError('newline in string');
      if (c !== '\\') {
        out += c;
        this.i += 1;
        continue;
      }
      const e = s[this.i + 1];
      this.i += 2;
      switch (e) {
        case 'n':
          out += '\n';
          break;
        case 't':
          out += '\t';
          break;
        case 'r':
          out += '\r';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'v':
          out += '\v';
          break;
        case '0':
          out += '\0';
          break;
        case '\n':
          break; // line continuation
        case 'x': {
          const hex = s.slice(this.i, this.i + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new LiteralError('bad \\x escape');
          out += String.fromCharCode(parseInt(hex, 16));
          this.i += 2;
          break;
        }
        case 'u': {
          if (s[this.i] === '{') {
            const end = s.indexOf('}', this.i);
            const hex = end > 0 ? s.slice(this.i + 1, end) : '';
            if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) throw new LiteralError('bad \\u escape');
            out += String.fromCodePoint(parseInt(hex, 16));
            this.i = end + 1;
          } else {
            const hex = s.slice(this.i, this.i + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new LiteralError('bad \\u escape');
            out += String.fromCharCode(parseInt(hex, 16));
            this.i += 4;
          }
          break;
        }
        case undefined:
          throw new LiteralError('unclosed string');
        default:
          out += e; // \" \' \\ \` \/ and anything else stand for themselves
      }
    }
  }
}

/** Parse one literal (JSON or a JS/Python-ish object literal). Throws on anything else. */
export function parseLooseLiteral(text: string): unknown {
  const p = new LiteralParser(text);
  const value = p.value();
  if (p.peek() !== undefined) throw new LiteralError(`trailing text at ${p.i}`);
  return value;
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

/** End (just past the matching `)`) of the call whose `(` is at `open`, or -1. Strings and comments are skipped. */
function closeParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i]!;
    if (c === '"' || c === "'" || c === '`') {
      const triple = c !== '`' && s.startsWith(c.repeat(3), i);
      const close = triple ? c.repeat(3) : c;
      i += close.length;
      while (i < s.length && !s.startsWith(close, i)) i += s[i] === '\\' ? 2 : 1;
      if (i >= s.length) return -1;
      i += close.length - 1;
    } else if (c === '/' && s[i + 1] === '/') {
      const nl = s.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
    } else if (c === '(' || c === '{' || c === '[') depth += 1;
    else if (c === ')' || c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return c === ')' ? i + 1 : -1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

function firstLibCall(code: string): string | undefined {
  return /\blib(?:\.[A-Za-z_$][\w$]*)+/.exec(code)?.[0];
}

function genericPurpose(code: string): string {
  const name = firstLibCall(code);
  return name ? `Run ${name}` : 'Run an action';
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** A `{ purpose, code }` object, or one of the `{ name, arguments }` envelopes around it. */
function callFromObject(value: unknown): TextToolCall | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const code = str(o['code']);
  if (code !== undefined && code.trim().length > 0) return { purpose: str(o['purpose']) ?? genericPurpose(code), code };
  const fn = o['function'] && typeof o['function'] === 'object' ? (o['function'] as Record<string, unknown>) : o;
  const name = str(fn['name']) ?? str(fn['tool']) ?? str(fn['tool_name']);
  if (name !== undefined && !/run_action$/.test(name)) return undefined;
  for (const key of ['arguments', 'parameters', 'args', 'input', 'tool_input']) {
    let args = fn[key];
    if (typeof args === 'string') {
      try {
        args = parseLooseLiteral(args);
      } catch {
        continue;
      }
    }
    const call = callFromObject(args);
    if (call) return call;
  }
  return undefined;
}

/** The argument list of `run_action( … )`, `inner` being what is between the parens. */
function callFromArgs(inner: string): TextToolCall | undefined {
  const trimmed = inner.trim();
  if (trimmed.startsWith('{')) {
    try {
      return callFromObject(parseLooseLiteral(trimmed));
    } catch {
      return undefined;
    }
  }
  // Keyword (`purpose="…", code="…"`) or positional (`"purpose", "code"`) arguments.
  try {
    const p = new LiteralParser(trimmed);
    const named: Record<string, unknown> = {};
    const positional: unknown[] = [];
    while (p.peek() !== undefined) {
      const save = p.i;
      const key = p.ident();
      const sep = key !== undefined ? p.peek() : undefined;
      if (key !== undefined && (sep === '=' || sep === ':')) {
        p.i += 1;
        named[key] = p.value();
      } else {
        p.i = save;
        positional.push(p.value());
      }
      if (p.peek() === ',') p.i += 1;
      else if (p.peek() !== undefined) return undefined;
    }
    if (named['code'] === undefined && positional.length > 0) {
      if (positional.length === 1) named['code'] = positional[0];
      else [named['purpose'], named['code']] = positional;
    }
    return callFromObject(named);
  } catch {
    return undefined;
  }
}

/** Every `run_action( … )` in `body`, or undefined if one of them does not parse. */
function runActionCalls(body: string): TextToolCall[] | undefined {
  const calls: TextToolCall[] = [];
  const re = /\brun_action\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const open = m.index + m[0].length - 1;
    const end = closeParen(body, open);
    if (end < 0) return undefined;
    const call = callFromArgs(body.slice(open + 1, end - 1));
    if (!call) return undefined;
    calls.push(call);
    re.lastIndex = end;
  }
  return calls;
}

/** Strip one ```` ``` ```` fence wrapped around the whole body (a fence inside a tag, say). */
function unfence(body: string): string {
  const m = /^\s*`{3,}[^\n]*\n([\s\S]*?)\n?[ \t]*`{3,}\s*$/.exec(body);
  return m ? m[1]! : body;
}

/** The calls in the body of a recognised region: a `run_action(…)`, a JSON envelope, or `lib.` code. */
export function parseToolBody(rawBody: string): TextToolCall[] {
  const body = unfence(rawBody).trim();
  if (body.length === 0) return [];
  if (/\brun_action\s*\(/.test(body)) return runActionCalls(body) ?? [];
  if (body.startsWith('{') || body.startsWith('[')) {
    try {
      const value = parseLooseLiteral(body);
      const list = Array.isArray(value) ? value : [value];
      const calls = list.map(callFromObject);
      return calls.every((c): c is TextToolCall => c !== undefined) ? calls : [];
    } catch {
      return [];
    }
  }
  // Code that calls the library: run it as the action's code.
  if (firstLibCall(body)) return [{ purpose: genericPurpose(body), code: body }];
  return [];
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

interface Scan {
  regions: TextToolRegion[];
  /** Streaming only: where markup that is not resolved yet starts; nothing from here is shown. */
  holdFrom?: number;
}

function lineEnd(text: string, from: number): number {
  const nl = text.indexOf('\n', from);
  return nl < 0 ? text.length : nl;
}

/** A whole-line call starting at line `start`: its end (past `;` and trailing blanks) or why not. */
function callLine(text: string, start: number, final: boolean): { end: number; lineEnd: number } | 'no' | 'pending' {
  const lineStop = lineEnd(text, start);
  const m = CALL_LINE.exec(text.slice(start, lineStop));
  if (!m) return 'no';
  const open = start + m[0].length - 1;
  let end = closeParen(text, open);
  if (end < 0) return final ? 'no' : 'pending';
  if (/^[ \t]*print\(/.test(m[0])) {
    const after = /^\s*\)/.exec(text.slice(end));
    if (!after) return 'no';
    end += after[0].length;
  }
  const tail = /^[ \t]*;?[ \t]*(?:\r?\n|$)/.exec(text.slice(end));
  if (!tail) return 'no';
  if (!final && end + tail[0].length === text.length && !tail[0].endsWith('\n')) return 'pending';
  return { end, lineEnd: end + tail[0].length };
}

/** Whether the unfinished last line could still become a call or fence opener. */
function mightOpen(line: string): boolean {
  const t = line.trimStart();
  if (t.length === 0) return false;
  if (/^`{1,}/.test(t)) return true;
  return CALL_LINE_PREFIXES.some((p) => p.startsWith(t) || t.startsWith(p));
}

/** Whether `tail` (from its last `<`) could still become a tag opener. */
function partialTag(tail: string): boolean {
  if (tail.includes('>')) return false;
  const t = tail.slice(1).toLowerCase();
  return TAG_NAMES.some((name) => name.startsWith(t) || t.startsWith(name));
}

function scan(text: string, final: boolean): Scan {
  const regions: TextToolRegion[] = [];
  let pos = 0;
  // Everything up to a lone `</think>` is thinking the server left the opening tag off of.
  const loneClose = /<\/think>/i.exec(text);
  if (loneClose && !/<think>/i.test(text.slice(0, loneClose.index))) pos = loneClose.index + loneClose[0].length;

  const hold = (at: number): Scan => ({ regions, holdFrom: at });

  while (pos < text.length) {
    const atLineStart = pos === 0 || text[pos - 1] === '\n';
    if (atLineStart) {
      const stop = lineEnd(text, pos);
      const line = text.slice(pos, stop);
      const lastLine = stop === text.length;

      // ```tool_code fences
      const fence = FENCE_OPEN.exec(line);
      if (fence) {
        if (!final && lastLine) return hold(pos);
        if (FENCE_INFOS.has((fence[2] ?? '').toLowerCase())) {
          const ticks = fence[1]!.length;
          let p = stop + 1;
          let closedAt = -1;
          while (p <= text.length) {
            const e = lineEnd(text, p);
            const c = CLOSE_FENCE.exec(text.slice(p, e));
            if (c && c[1]!.length >= ticks) {
              closedAt = e;
              break;
            }
            if (e >= text.length) break;
            p = e + 1;
          }
          if (closedAt < 0) {
            if (!final) return hold(pos);
            regions.push({ start: pos, end: text.length, calls: parseToolBody(text.slice(stop + 1)) });
            break;
          }
          regions.push({ start: pos, end: closedAt, calls: parseToolBody(text.slice(stop + 1, p)) });
          pos = closedAt;
          continue;
        }
        // Some other fence: step over it whole, so code samples in it are never run.
        const ticks = fence[1]!.length;
        let p = stop + 1;
        while (p < text.length) {
          const e = lineEnd(text, p);
          const c = CLOSE_FENCE.exec(text.slice(p, e));
          p = e + 1;
          if (c && c[1]!.length >= ticks) break;
        }
        pos = Math.min(p, text.length);
        continue;
      }

      // Whole-line `run_action(…)` / `lib.x(…)`
      const call = callLine(text, pos, final);
      if (call === 'pending') return hold(pos);
      if (call !== 'no') {
        const body = text.slice(pos, call.end);
        regions.push({ start: pos, end: call.lineEnd, calls: parseToolBody(body) });
        pos = call.lineEnd;
        continue;
      }
      if (!final && lastLine && mightOpen(line)) return hold(pos);
    }

    // Tags, anywhere on the line.
    const stop = lineEnd(text, pos);
    TAG_OPEN.lastIndex = pos;
    const tag = TAG_OPEN.exec(text);
    if (!tag || tag.index > stop) {
      if (!final && stop === text.length) {
        const lt = text.lastIndexOf('<');
        if (lt >= pos && partialTag(text.slice(lt))) return hold(lt);
      }
      pos = stop + 1;
      continue;
    }
    const name = tag[2]!.toLowerCase();
    const closeRe = new RegExp(`</${name}\\s*>`, 'i');
    if (name === 'think') {
      if (tag[1]) {
        pos = tag.index + tag[0].length;
        continue;
      }
      const close = closeRe.exec(text.slice(tag.index + tag[0].length));
      if (!close) break; // still thinking: nothing after it is a call
      pos = tag.index + tag[0].length + close.index + close[0].length;
      continue;
    }
    if (tag[1]) {
      // A stray closing tag.
      regions.push({ start: tag.index, end: tag.index + tag[0].length, calls: [] });
      pos = tag.index + tag[0].length;
      continue;
    }
    const bodyStart = tag.index + tag[0].length;
    const close = closeRe.exec(text.slice(bodyStart));
    if (!close) {
      if (!final) return hold(tag.index);
      regions.push({ start: tag.index, end: text.length, calls: parseToolBody(text.slice(bodyStart)) });
      break;
    }
    const end = bodyStart + close.index + close[0].length;
    regions.push({ start: tag.index, end, calls: parseToolBody(text.slice(bodyStart, bodyStart + close.index)) });
    pos = end;
  }
  return { regions };
}

function tidy(text: string): string {
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

function without(text: string, regions: TextToolRegion[], upTo = text.length): string {
  let out = '';
  let cursor = 0;
  for (const r of regions) {
    if (r.start >= upTo) break;
    out += text.slice(cursor, r.start);
    cursor = r.end;
  }
  if (cursor < upTo) out += text.slice(cursor, upTo);
  return out;
}

/**
 * Find the tool-call markup in a finished reply: the calls it holds, the text without it, and
 * snippets of what had to be dropped unparsed. Text with no markup comes back as it was (trimmed).
 */
export function extractTextToolCalls(text: string): TextToolExtraction {
  const { regions } = scan(text, true);
  if (regions.length === 0) return { calls: [], text: text.trim(), dropped: [] };
  const calls: TextToolCall[] = [];
  const dropped: string[] = [];
  for (const r of regions) {
    if (r.calls.length > 0) calls.push(...r.calls);
    else if (text.slice(r.start, r.end).trim().length > 0 && !/^<\/[\w]+\s*>$/.test(text.slice(r.start, r.end).trim())) dropped.push(snippet(text.slice(r.start, r.end)));
  }
  return { calls, text: tidy(without(text, regions)).trim(), dropped };
}

/**
 * What of a reply still being streamed can be shown: finished markup removed, and nothing from
 * the start of markup that is not finished yet (or might be starting). As the text grows the
 * result only grows, so it can be sent as deltas.
 */
export function visibleWhileStreaming(text: string): string {
  const { regions, holdFrom } = scan(text, false);
  // Only blank lines are folded here: trimming spaces would take back text already sent.
  const visible = regions.length === 0 && holdFrom === undefined ? text : without(text, regions, holdFrom ?? text.length);
  return visible.replace(/\n{3,}/g, '\n\n');
}
