/**
 * Per-character secrets (`sdk.secrets`, `sdk.oauth`): values a pack can store and use in requests
 * but never read back. The value only exists on the host: requests name it with a
 * `{{secret:NAME}}` placeholder that the host fills in, and every argument that carries a value
 * is redacted before it reaches a log, the audit trail or the model.
 */

/** Names a pack may give its secrets. `oauth:` and other colon-prefixed names are the host's own. */
export const SECRET_NAME_PATTERN = /^[a-zA-Z0-9_.-]{1,64}$/;
/** Longest secret value, in characters. */
export const SECRET_VALUE_MAX_CHARS = 16 * 1024;
/** Most secrets one character may hold (OAuth connections not counted). */
export const SECRETS_PER_CHARACTER = 32;
/** What a redacted secret value is replaced with in logs and results. */
export const REDACTED = '[redacted]';

/** `{{secret:NAME}}`, whitespace around the name tolerated. */
export const SECRET_PLACEHOLDER_RE = /\{\{\s*secret:\s*([a-zA-Z0-9_.-]{1,64})\s*\}\}/g;

/** Whether a string contains at least one `{{secret:NAME}}` placeholder. */
export function hasSecretPlaceholder(text: string): boolean {
  return new RegExp(SECRET_PLACEHOLDER_RE.source).test(text);
}

/** The names a string's placeholders refer to, in order of first appearance. */
export function secretPlaceholderNames(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(new RegExp(SECRET_PLACEHOLDER_RE.source, 'g'))) if (!names.includes(m[1]!)) names.push(m[1]!);
  return names;
}

/** Replace every placeholder with `values[name]`. Pure; the caller has checked every name resolves. */
export function fillSecretPlaceholders(text: string, values: Readonly<Record<string, string>>): string {
  return text.replace(new RegExp(SECRET_PLACEHOLDER_RE.source, 'g'), (whole, name: string) => values[name] ?? whole);
}

/**
 * Remove every occurrence of the given secret values from a string (an echoed header, an error
 * message that quotes the value), replacing each with `[secret:NAME]`. Values shorter than four
 * characters are left alone: scrubbing them would mangle ordinary text and they protect nothing.
 */
export function scrubSecrets(text: string, values: Readonly<Record<string, string>>): string {
  let out = text;
  const entries = Object.entries(values).filter(([, v]) => v.length >= 4).sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of entries) out = out.split(value).join(`[secret:${name}]`);
  return out;
}

/**
 * Arguments of `module.method` calls that carry a secret value, by position. They are replaced
 * with `[redacted]` wherever a call is recorded (the sandbox's call log, the audit trail).
 */
const SECRET_ARGS: Readonly<Record<string, readonly number[]>> = {
  'secrets.set': [1],
};

/** `args` with the positions that carry a secret value replaced by `[redacted]` (a copy; same array when nothing applies). */
export function redactCallArgs<T>(module: string, method: string, args: T[]): Array<T | typeof REDACTED> {
  const positions = SECRET_ARGS[`${module}.${method}`];
  if (!positions) return args;
  return args.map((a, i) => (positions.includes(i) && a !== undefined ? REDACTED : a));
}
