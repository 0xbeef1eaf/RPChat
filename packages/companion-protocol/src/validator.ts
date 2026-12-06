/**
 * A small validator for the JSON Schema subset the protocol uses (see scripts/generate.ts). It
 * reads the schema files as they are, so the schema stays the single source of truth. The Dart
 * side gets generated checks with the same rules.
 *
 * String lengths are counted in UTF-16 code units, as in Dart.
 */

export type SchemaNode = { readonly [k: string]: unknown; readonly $defs?: Readonly<Record<string, SchemaNode>> };
export type SchemaDocument = SchemaNode;

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const patterns = new Map<string, RegExp>();
function regex(p: string): RegExp {
  let r = patterns.get(p);
  if (!r) {
    r = new RegExp(p);
    patterns.set(p, r);
  }
  return r;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isType(type: string, v: unknown): boolean {
  switch (type) {
    case 'string': return typeof v === 'string';
    case 'integer': return typeof v === 'number' && Number.isInteger(v);
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'boolean': return typeof v === 'boolean';
    case 'null': return v === null;
    case 'object': return isObject(v);
    case 'array': return Array.isArray(v);
    default: return false;
  }
}

function isJson(v: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((e) => isJson(e, depth + 1));
  if (isObject(v)) return Object.values(v).every((e) => isJson(e, depth + 1));
  return false;
}

function resolve(bundle: Readonly<Record<string, SchemaDocument>>, ref: string, file: string): [string, SchemaNode] {
  const [f, ptr = ''] = ref.split('#') as [string, string?];
  const target = f || file;
  const name = ptr.startsWith('/$defs/') ? ptr.slice('/$defs/'.length) : undefined;
  const node = name === undefined ? undefined : bundle[target]?.$defs?.[name];
  if (!node) throw new Error(`unresolved $ref ${ref}`);
  return [target, node];
}

function check(
  bundle: Readonly<Record<string, SchemaDocument>>,
  file: string,
  s: SchemaNode,
  v: unknown,
  path: string,
  errors: string[],
  parent: Record<string, unknown> | undefined,
): void {
  if (typeof s.$ref === 'string') {
    const [f, node] = resolve(bundle, s.$ref, file);
    check(bundle, f, node, v, path, errors, parent);
    return;
  }
  const byName = s['x-data-by-name'] as { property: string; schemas: string } | undefined;
  if (byName) {
    const key = parent?.[byName.property];
    const defsOf = bundle[byName.schemas]?.$defs;
    // An unknown name is reported on the name itself.
    if (typeof key === 'string' && defsOf && Object.hasOwn(defsOf, key)) {
      check(bundle, byName.schemas, defsOf[key]!, v, path, errors, undefined);
    }
    return;
  }
  if ('const' in s && v !== s.const) {
    errors.push(`${path}: must be ${JSON.stringify(s.const)}`);
    return;
  }
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
    if (!types.some((t) => isType(t, v))) {
      errors.push(`${path}: must be ${types.join(' or ')}`);
      return;
    }
  } else if (!('const' in s) && !isJson(v)) {
    errors.push(`${path}: must be a JSON value`);
    return;
  }
  if (Array.isArray(s.enum) && !s.enum.includes(v)) {
    errors.push(`${path}: must be one of ${s.enum.join(', ')}`);
    return;
  }
  if (typeof v === 'string') {
    if (typeof s.minLength === 'number' && v.length < s.minLength) errors.push(`${path}: shorter than ${s.minLength}`);
    if (typeof s.maxLength === 'number' && v.length > s.maxLength) errors.push(`${path}: longer than ${s.maxLength}`);
    if (typeof s.pattern === 'string' && !regex(s.pattern).test(v)) errors.push(`${path}: does not match ${s.pattern}`);
  } else if (typeof v === 'number') {
    if (typeof s.minimum === 'number' && v < s.minimum) errors.push(`${path}: below ${s.minimum}`);
    if (typeof s.maximum === 'number' && v > s.maximum) errors.push(`${path}: above ${s.maximum}`);
  } else if (Array.isArray(v)) {
    if (typeof s.minItems === 'number' && v.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
    if (typeof s.maxItems === 'number' && v.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
    if (s.items) v.forEach((e, i) => check(bundle, file, s.items as SchemaNode, e, `${path}[${i}]`, errors, undefined));
  } else if (isObject(v)) {
    const props = (s.properties ?? {}) as Record<string, SchemaNode>;
    if (s.type === 'object' && !s.properties) {
      if (!isJson(v)) errors.push(`${path}: must be a JSON object`);
      return;
    }
    for (const r of (s.required ?? []) as string[]) {
      if (!Object.hasOwn(v, r)) errors.push(`${path}.${r}: is required`);
    }
    for (const [k, value] of Object.entries(v)) {
      const sub = Object.hasOwn(props, k) ? props[k] : undefined;
      if (!sub) {
        if (s.additionalProperties === false) errors.push(`${path}.${k}: is not allowed`);
        continue;
      }
      check(bundle, file, sub, value, `${path}.${k}`, errors, v);
    }
  }
}

/** Checks a value against the definition `def` in schema file `file`. */
export function validate<T>(bundle: Readonly<Record<string, SchemaDocument>>, file: string, def: string, value: unknown): ValidationResult<T> {
  const node = bundle[file]?.$defs?.[def];
  if (!node) throw new Error(`no definition ${file}#${def}`);
  const errors: string[] = [];
  check(bundle, file, node, value, '$', errors, undefined);
  return errors.length ? { ok: false, errors } : { ok: true, value: value as T };
}
