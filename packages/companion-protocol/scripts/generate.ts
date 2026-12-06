/**
 * Generates the TypeScript types and the Dart classes from schema/*.json.
 *
 *   node --experimental-strip-types scripts/generate.ts           write the files
 *   node --experimental-strip-types scripts/generate.ts --check   fail if they are stale
 *
 * The schema uses a small subset of JSON Schema, and this script refuses anything outside it, so
 * the TypeScript validator (src/validator.ts) and the generated Dart checks always agree. The
 * subset: $ref (to a $defs entry, in this file or another), type (one type, or one type plus
 * "null"), const, enum (named definitions only), properties, required, additionalProperties: false,
 * items, minItems, maxItems, minimum, maximum, minLength, maxLength, pattern; plus the protocol's
 * own x-direction, x-reliable, x-protocol-version and x-data-by-name.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Schema = { [k: string]: Json };

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['defs.json', 'events.json', 'pairing.json', 'frames.json'] as const;
const TS_OUT = 'src/generated/frames.ts';
const DART_OUT = 'dart/lib/src/generated/frames.dart';

const KEYWORDS = new Set([
  '$schema', '$id', 'title', 'description', '$comment', '$defs', 'oneOf', '$ref', 'type', 'enum',
  'const', 'properties', 'required', 'additionalProperties', 'items', 'minItems', 'maxItems',
  'minimum', 'maximum', 'minLength', 'maxLength', 'pattern', 'x-direction', 'x-reliable',
  'x-protocol-version', 'x-data-by-name',
]);

const bundle: Record<string, Schema> = {};
for (const f of FILES) bundle[f] = JSON.parse(readFileSync(join(root, 'schema', f), 'utf8')) as Schema;

function die(msg: string): never {
  throw new Error(`schema: ${msg}`);
}

// ---------------------------------------------------------------------------------------------
// Keyword check: anything outside the subset is an error.

function walk(s: Json, where: string): void {
  if (typeof s !== 'object' || s === null || Array.isArray(s)) die(`${where} is not a schema object`);
  for (const [k, v] of Object.entries(s)) {
    if (!KEYWORDS.has(k)) die(`${where}: unsupported keyword "${k}"`);
    if (k === 'properties' || k === '$defs') {
      for (const [name, sub] of Object.entries(v as Schema)) walk(sub, `${where}/${k}/${name}`);
    } else if (k === 'items') {
      walk(v, `${where}/items`);
    } else if (k === 'oneOf') {
      (v as Json[]).forEach((sub, i) => walk(sub, `${where}/oneOf/${i}`));
    } else if (k === 'additionalProperties' && v !== false) {
      die(`${where}: additionalProperties must be false or absent`);
    }
  }
}
for (const f of FILES) walk(bundle[f]!, f);

// ---------------------------------------------------------------------------------------------
// Definitions and the intermediate representation.

interface Def { file: string; key: string; name: string; schema: Schema; kind: 'object' | 'enum' | 'scalar' }

function pascal(s: string): string {
  return s.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
}
function camel(s: string): string {
  const p = pascal(s);
  return p[0]!.toLowerCase() + p.slice(1);
}
function constCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
}

const defs = new Map<string, Def>(); // `${file}#${key}`
const byName = new Map<string, Def>();
for (const f of FILES) {
  for (const [key, schema] of Object.entries((bundle[f]!.$defs ?? {}) as Record<string, Schema>)) {
    const name = f === 'events.json' ? `${pascal(key)}EventData` : key;
    if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) die(`${f}#${key}: definition names must be PascalCase`);
    const kind = schema.enum ? 'enum' : schema.type === 'object' && schema.properties ? 'object' : 'scalar';
    if (schema.type === 'object' && !schema.properties) die(`${f}#${key}: a named object needs properties`);
    const def: Def = { file: f, key, name, schema, kind };
    if (byName.has(name)) die(`duplicate definition name ${name}`);
    byName.set(name, def);
    defs.set(`${f}#${key}`, def);
  }
}

function resolve(ref: string, file: string): Def {
  const [f, ptr] = ref.split('#') as [string, string | undefined];
  const target = f || file;
  const m = /^\/\$defs\/(.+)$/.exec(ptr ?? '');
  if (!m) die(`unsupported $ref ${ref}`);
  const def = defs.get(`${target}#${m[1]}`);
  if (!def) die(`unresolved $ref ${ref} in ${file}`);
  return def;
}

type IR = (
  | { k: 'string'; minLength?: number; maxLength?: number; pattern?: string }
  | { k: 'integer' | 'number'; minimum?: number; maximum?: number }
  | { k: 'boolean' }
  | { k: 'any' }
  | { k: 'map' }
  | { k: 'array'; items: IR; minItems?: number; maxItems?: number }
  | { k: 'object'; name: string }
  | { k: 'enum'; name: string; values: string[] }
  | { k: 'const'; value: string | number }
  | { k: 'eventData'; property: string }
) & { nullable?: boolean; alias?: string };

const num = (s: Schema, k: string): number | undefined => (typeof s[k] === 'number' ? (s[k] as number) : undefined);

function toIR(s: Schema, file: string): IR {
  if (typeof s.$ref === 'string') {
    const def = resolve(s.$ref, file);
    if (def.kind === 'object') return { k: 'object', name: def.name };
    if (def.kind === 'enum') return { k: 'enum', name: def.name, values: def.schema.enum as string[] };
    return { ...toIR(def.schema, def.file), alias: def.name };
  }
  if (s['x-data-by-name']) {
    const x = s['x-data-by-name'] as { property: string; schemas: string };
    if (x.schemas !== 'events.json') die('x-data-by-name only supports events.json');
    return { k: 'eventData', property: x.property };
  }
  if ('const' in s) {
    if (typeof s.const !== 'string' && typeof s.const !== 'number') die('const must be a string or a number');
    return { k: 'const', value: s.const };
  }
  if (s.enum) die(`inline enum in ${file}: put it in a named definition`);
  let type = s.type;
  let nullable = false;
  if (Array.isArray(type)) {
    const rest = type.filter((t) => t !== 'null');
    if (type.length !== 2 || rest.length !== 1) die(`type arrays must be [T, "null"] in ${file}`);
    nullable = true;
    type = rest[0]!;
  }
  const base = ((): IR => {
    switch (type) {
      case undefined: return { k: 'any' };
      case 'string': return { k: 'string', minLength: num(s, 'minLength'), maxLength: num(s, 'maxLength'), pattern: s.pattern as string | undefined };
      case 'integer':
      case 'number': return { k: type, minimum: num(s, 'minimum'), maximum: num(s, 'maximum') };
      case 'boolean': return { k: 'boolean' };
      case 'object':
        if (s.properties) die(`inline object with properties in ${file}: name it in $defs`);
        return { k: 'map' };
      case 'array':
        if (!s.items) die(`array without items in ${file}`);
        return { k: 'array', items: toIR(s.items as Schema, file), minItems: num(s, 'minItems'), maxItems: num(s, 'maxItems') };
      default: return die(`unsupported type ${JSON.stringify(type)} in ${file}`);
    }
  })();
  return nullable ? { ...base, nullable: true } : base;
}

interface Prop { name: string; ir: IR; required: boolean; description?: string }
function propsOf(def: Def): Prop[] {
  const req = new Set((def.schema.required ?? []) as string[]);
  const props = def.schema.properties as Record<string, Schema>;
  for (const r of req) if (!(r in props)) die(`${def.name}: required "${r}" is not a property`);
  if (def.schema.additionalProperties !== false) die(`${def.name}: objects must set additionalProperties: false`);
  return Object.entries(props).map(([name, s]) => {
    const ir = toIR(s, def.file);
    const required = req.has(name);
    if (!required && ir.nullable) die(`${def.name}.${name}: a property is either optional or nullable, not both`);
    if (!/^[a-z][A-Za-z0-9]*$/.test(name)) die(`${def.name}.${name}: property names must be camelCase`);
    return { name, ir, required, description: (s.description as string | undefined) ?? undefined };
  });
}

// Frames: every frames.json definition, in oneOf order.
interface FrameDef { t: string; def: Def; direction: string; reliable: boolean }
const frames: FrameDef[] = (bundle['frames.json']!.oneOf as Schema[]).map((o) => {
  const def = resolve(o.$ref as string, 'frames.json');
  const p = def.schema.properties as Record<string, Schema>;
  const t = p.t?.const;
  if (typeof t !== 'string') die(`${def.name}: t must be a string const`);
  if (p.seq?.$ref !== 'defs.json#/$defs/Seq' || p.ack?.$ref !== 'defs.json#/$defs/Ack') die(`${def.name}: needs seq and ack`);
  const req = def.schema.required as string[];
  if (!req.includes('t') || !req.includes('seq')) die(`${def.name}: t and seq are required`);
  const direction = def.schema['x-direction'];
  if (direction !== 'phone-to-desktop' && direction !== 'desktop-to-phone' && direction !== 'both') die(`${def.name}: bad x-direction`);
  return { t, def, direction, reliable: def.schema['x-reliable'] === true };
});
const frameDefNames = new Set(frames.map((f) => f.def.name));
for (const d of defs.values()) if (d.file === 'frames.json' && !frameDefNames.has(d.name)) die(`${d.name} is not listed in frames.json oneOf`);
const protocolVersion = bundle['frames.json']!['x-protocol-version'];
if (typeof protocolVersion !== 'number') die('frames.json needs x-protocol-version');

const eventDefs = [...defs.values()].filter((d) => d.file === 'events.json');
const eventNames = (byName.get('EventName')?.schema.enum ?? []) as string[];
if (JSON.stringify(eventNames) !== JSON.stringify(eventDefs.map((d) => d.key))) {
  die('EventName in defs.json must list exactly the events.json definitions, in the same order');
}

// ---------------------------------------------------------------------------------------------
// TypeScript.

function tsDoc(text: string | undefined, indent = ''): string {
  if (!text) return '';
  return `${indent}/** ${text.replace(/\*\//g, '*\\/')} */\n`;
}

function tsType(ir: IR): string {
  let t: string;
  if (ir.alias) t = ir.alias;
  else {
    switch (ir.k) {
      case 'string': t = 'string'; break;
      case 'integer':
      case 'number': t = 'number'; break;
      case 'boolean': t = 'boolean'; break;
      case 'any': t = 'unknown'; break;
      case 'map': t = 'Record<string, unknown>'; break;
      case 'array': t = `${tsType(ir.items).includes(' ') ? `(${tsType(ir.items)})` : tsType(ir.items)}[]`; break;
      case 'object':
      case 'enum': t = ir.name; break;
      case 'const': t = JSON.stringify(ir.value).replace(/"/g, "'"); break;
      case 'eventData': t = 'unknown'; break;
    }
  }
  return ir.nullable ? `${t} | null` : t;
}

function emitTs(): string {
  const out: string[] = [];
  out.push(`// Generated by scripts/generate.ts from schema/*.json. Do not edit; run \`pnpm generate\`.

import { validate, type SchemaDocument, type ValidationResult } from '../validator.js';

/** The protocol version. Bumped on any incompatible change to the schema. */
export const PROTOCOL_VERSION = ${protocolVersion} as const;
`);
  for (const d of defs.values()) {
    if (d.kind === 'scalar') {
      out.push(`${tsDoc(d.schema.description as string)}export type ${d.name} = ${tsType({ ...toIR(d.schema, d.file), alias: undefined })};\n`);
    } else if (d.kind === 'enum') {
      const values = d.schema.enum as string[];
      out.push(`${tsDoc(d.schema.description as string)}export type ${d.name} = ${values.map((v) => `'${v}'`).join(' | ')};`);
      out.push(`export const ${constCase(d.name)}_VALUES: readonly ${d.name}[] = [${values.map((v) => `'${v}'`).join(', ')}];\n`);
    }
  }
  for (const d of defs.values()) {
    if (d.kind !== 'object') continue;
    const props = propsOf(d);
    const dataProp = props.find((p) => p.ir.k === 'eventData');
    const line = (p: Prop, override?: string): string =>
      `${tsDoc(p.description, '  ')}  ${p.name}${p.required ? '' : '?'}: ${override ?? tsType(p.ir)};`;
    if (dataProp && dataProp.ir.k === 'eventData') {
      const disc = dataProp.ir.property;
      out.push(`${tsDoc(d.schema.description as string)}export type ${d.name} = {
  [N in EventName]: {
${props.map((p) => line(p, p.name === disc ? 'N' : p === dataProp ? 'EventDataMap[N]' : undefined).replace(/^/gm, '  ')).join('\n')}
  };
}[EventName];\n`);
    } else {
      out.push(`${tsDoc(d.schema.description as string)}export interface ${d.name} {\n${props.map((p) => line(p)).join('\n')}\n}\n`);
    }
  }
  out.push(`/** The data of each event, by name. */
export interface EventDataMap {
${eventDefs.map((d) => `  '${d.key}': ${d.name};`).join('\n')}
}

/** Any frame. Switch on \`t\`. */
export type Frame =
${frames.map((f) => `  | ${f.def.name}`).join('\n')};

export type FrameType = Frame['t'];
export type FrameOf<T extends FrameType> = Extract<Frame, { t: T }>;
export type FrameDirection = 'phone-to-desktop' | 'desktop-to-phone' | 'both';

export const FRAME_TYPES: readonly FrameType[] = [${frames.map((f) => `'${f.t}'`).join(', ')}];

/**
 * Per frame type: the schema definition, who may send it, and whether it is reliable (kept in the
 * outbox until acked, replayed on reconnect, deduplicated by seq).
 */
export const FRAME_INFO: Readonly<Record<FrameType, { def: string; direction: FrameDirection; reliable: boolean }>> = {
${frames.map((f) => `  '${f.t}': { def: '${f.def.name}', direction: '${f.direction}', reliable: ${f.reliable} },`).join('\n')}
};

/** The schema files, as loaded by the validator. */
export const SCHEMAS: Readonly<Record<string, SchemaDocument>> = ${JSON.stringify(bundle, null, 2).replace(/"([A-Za-z_$][A-Za-z0-9_$]*)":/g, '$1:')};

/** Checks any value against the frame schema, picking the definition by \`t\`. */
export function validateFrame(value: unknown): ValidationResult<Frame> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, errors: ['$: must be an object'] };
  const t = (value as { t?: unknown }).t;
  if (typeof t !== 'string' || !Object.hasOwn(FRAME_INFO, t)) return { ok: false, errors: ['$.t: unknown frame type'] };
  return validate<Frame>(SCHEMAS, 'frames.json', FRAME_INFO[t as FrameType].def, value);
}

/** Checks the data of an event against its definition in events.json. */
export function validateEventData<N extends EventName>(name: N, data: unknown): ValidationResult<EventDataMap[N]> {
  if (!Object.hasOwn(SCHEMAS['events.json']!.$defs!, name)) return { ok: false, errors: ['$: unknown event'] };
  return validate<EventDataMap[N]>(SCHEMAS, 'events.json', name, data);
}
`);
  for (const d of defs.values()) {
    if (d.file !== 'pairing.json' || d.kind !== 'object') continue;
    out.push(`export function validate${d.name}(value: unknown): ValidationResult<${d.name}> {
  return validate<${d.name}>(SCHEMAS, 'pairing.json', '${d.key}', value);
}
`);
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------
// Dart.

const DART_RESERVED = new Set(['values', 'index', 'name', 'hashCode', 'runtimeType', 'toString', 'default', 'in', 'is', 'new', 'null', 'true', 'false', 'class', 'enum', 'switch', 'case']);

function dartStr(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\$/g, '\\$')}'`;
}
function dartDoc(text: string | undefined, indent = ''): string {
  if (!text) return '';
  return `${indent}/// ${text.replace(/`<([^>]+)>`/g, '`<$1>`')}\n`;
}

function dartType(ir: IR): string {
  let t: string;
  switch (ir.k) {
    case 'string': t = 'String'; break;
    case 'integer': t = 'int'; break;
    case 'number': t = 'double'; break;
    case 'boolean': t = 'bool'; break;
    case 'any': return 'Object?';
    case 'map': t = 'Map<String, Object?>'; break;
    case 'array': t = `List<${dartType(ir.items)}>`; break;
    case 'object':
    case 'enum': t = ir.name; break;
    case 'const': t = typeof ir.value === 'string' ? 'String' : 'int'; break;
    case 'eventData': t = 'EventData'; break;
  }
  return ir.nullable ? `${t}?` : t;
}

function dartArgs(pairs: Array<[string, number | string | undefined]>): string {
  return pairs
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `, ${k}: ${typeof v === 'string' ? `r'${v}'` : v}`)
    .join('');
}

function dartRead(ir: IR, v: string, p: string): string {
  const inner = ((): string => {
    switch (ir.k) {
      case 'string': return `checkString(${v}, ${p}${dartArgs([['minLength', ir.minLength], ['maxLength', ir.maxLength], ['pattern', ir.pattern]])})`;
      case 'integer': return `checkInt(${v}, ${p}${dartArgs([['minimum', ir.minimum], ['maximum', ir.maximum]])})`;
      case 'number': return `checkNumber(${v}, ${p}${dartArgs([['minimum', ir.minimum], ['maximum', ir.maximum]])})`;
      case 'boolean': return `checkBool(${v}, ${p})`;
      case 'any': return `checkJson(${v}, ${p})`;
      case 'map': return `checkMap(${v}, ${p})`;
      case 'array': return `checkList(${v}, ${p}, (e, ep) => ${dartRead(ir.items, 'e', 'ep')}${dartArgs([['minItems', ir.minItems], ['maxItems', ir.maxItems]])})`;
      case 'object':
      case 'enum': return `${ir.name}.fromJson(${v}, ${p})`;
      case 'const': return die('const is read by the class');
      case 'eventData': return die('eventData is read by the class');
    }
  })();
  return ir.nullable ? `(${v} == null ? null : ${inner})` : inner;
}

function dartWrite(ir: IR, x: string): string {
  const bang = ir.nullable ? '?' : '';
  switch (ir.k) {
    case 'object': return `${x}${bang}.toJson()`;
    case 'enum': return `${x}${bang}.wire`;
    case 'array': {
      const inner = dartWrite(ir.items, 'e');
      return inner === 'e' ? x : `${x}${bang}.map((e) => ${inner}).toList()`;
    }
    default: return x;
  }
}

function emitDartEnum(d: Def): string {
  const values = d.schema.enum as string[];
  const members = values.map((v) => {
    let m = camel(v);
    if (DART_RESERVED.has(m)) m = `${m}$`;
    return `  ${m}(${dartStr(v)})`;
  });
  return `${dartDoc(d.schema.description as string)}enum ${d.name} {
${members.join(',\n')};

  const ${d.name}(this.wire);

  /// The value on the wire.
  final String wire;

  static ${d.name} fromJson(Object? json, [String path = r'$']) {
    final s = checkString(json, path);
    for (final v in values) {
      if (v.wire == s) return v;
    }
    fail(path, ${dartStr(`must be one of ${values.join(', ')}`)});
  }
}
`;
}

function emitDartClass(d: Def): string {
  const frame = frames.find((f) => f.def === d);
  const isEvent = d.file === 'events.json';
  const props = propsOf(d);
  const dataProp = props.find((p) => p.ir.k === 'eventData');
  const disc = dataProp && dataProp.ir.k === 'eventData' ? dataProp.ir.property : undefined;
  const consts = props.filter((p) => p.ir.k === 'const');
  const fields = props.filter((p) => p.ir.k !== 'const' && p.name !== disc);
  const keys = props.map((p) => dartStr(p.name)).join(', ');
  const required = props.filter((p) => p.required).map((p) => dartStr(p.name)).join(', ');
  const ext = frame ? ' extends Frame' : isEvent ? ' extends EventData' : '';
  const ov = (p: Prop): string => (frame && (p.name === 'seq' || p.name === 'ack') ? '  @override\n' : '');

  const ctorParams = fields.map((f) => (f.required ? `required this.${f.name}` : `this.${f.name}`));
  const fieldDecls = fields.map((f) => {
    const t = dartType(f.ir);
    const opt = !f.required && !t.endsWith('?') ? '?' : '';
    return `${dartDoc(f.description, '  ')}${ov(f)}  final ${t}${opt} ${f.name};`;
  });
  const reads = fields.map((f) => {
    const p = `'$path.${f.name}'`;
    const v = `m['${f.name}']`;
    let expr: string;
    if (f.ir.k === 'eventData') expr = `EventData.fromJson(${disc}, ${v}, ${p})`;
    else expr = dartRead(f.ir, v, p);
    return f.required ? `      ${f.name}: ${expr},` : `      ${f.name}: m.containsKey('${f.name}') ? ${expr} : null,`;
  });
  const discProp = disc ? props.find((p) => p.name === disc) : undefined;
  const discRead = discProp ? `    final ${disc} = ${dartRead(discProp.ir, `m['${disc}']`, `'$path.${disc}'`)};\n` : '';
  const constChecks = consts.map((c) => `    checkConst(m['${c.name}'], '$path.${c.name}', ${typeof (c.ir as { value: unknown }).value === 'string' ? dartStr((c.ir as { value: string }).value) : (c.ir as { value: number }).value});\n`).join('');
  const writes = props.map((p) => {
    if (p.ir.k === 'const') return `        '${p.name}': ${p.name === 't' && frame ? 't' : p.name},`;
    if (p.name === disc) return `        '${p.name}': ${disc}.wire,`;
    if (p.ir.k === 'eventData') return `        '${p.name}': ${p.name}.toJson(),`;
    if (p.required) return `        '${p.name}': ${dartWrite(p.ir, p.name)},`;
    return `        if (${p.name} != null) '${p.name}': ${dartWrite({ ...p.ir, nullable: false }, `${p.name}!`)},`;
  });
  const constDecls = consts.map((c) => {
    const val = (c.ir as { value: string | number }).value;
    const lit = typeof val === 'string' ? dartStr(val) : String(val);
    if (frame && c.name === 't') return `  static const type = ${lit};\n\n  @override\n  String get t => type;\n`;
    return `  /// Always ${String(val)}.\n  ${typeof val === 'string' ? 'String' : 'int'} get ${c.name} => ${lit};\n`;
  });
  const extra: string[] = [];
  if (disc) extra.push(`  ${dartType(discProp!.ir)} get ${disc} => ${dataProp!.name}.name;\n`);
  if (isEvent) extra.push(`  @override\n  EventName get name => EventName.${camel(d.key)};\n`);
  if (frame) {
    const copy = fields.filter((f) => f.name !== 'seq' && f.name !== 'ack').map((f) => `${f.name}: ${f.name}`);
    extra.push(`  @override
  ${d.name} withHeader({required int seq, int? ack}) =>
      ${d.name}(seq: seq, ack: ${fields.find((f) => f.name === 'ack')?.required ? 'ack ?? this.ack' : 'ack'}${copy.length ? `, ${copy.join(', ')}` : ''});
`);
  }
  return `${dartDoc(d.schema.description as string)}final class ${d.name}${ext} {
  const ${d.name}(${ctorParams.length ? `{${ctorParams.join(', ')}}` : ''});

${constDecls.join('\n')}${constDecls.length ? '\n' : ''}${fieldDecls.join('\n\n')}
${extra.length ? `\n${extra.join('\n')}` : ''}
  static const _keys = <String>{${keys}};
  static const _required = <String>{${required}};

  factory ${d.name}.fromJson(Object? json, [String path = r'$']) {
    final m = checkObject(json, path, _keys, _required);
${constChecks}${discRead}    return ${d.name}(
${reads.join('\n')}
    );
  }

${frame || isEvent ? '  @override\n' : ''}  Map<String, Object?> toJson() => <String, Object?>{
${writes.join('\n')}
      };
}
`;
}

function emitDart(): string {
  const out: string[] = [];
  out.push(`// Generated by scripts/generate.ts from schema/*.json. Do not edit; run \`pnpm generate\`
// in packages/companion-protocol.

import 'dart:convert';

import '../json_check.dart';

/// The protocol version. Bumped on any incompatible change to the schema.
const int protocolVersion = ${protocolVersion};

/// Who may send a frame type.
enum FrameDirection { phoneToDesktop, desktopToPhone, both }

/// Per frame type: who may send it, and whether it is reliable (kept until acked, replayed on
/// reconnect, deduplicated by seq).
final class FrameInfo {
  const FrameInfo(this.direction, this.reliable);
  final FrameDirection direction;
  final bool reliable;
}

const Map<String, FrameInfo> frameInfo = <String, FrameInfo>{
${frames.map((f) => `  ${dartStr(f.t)}: FrameInfo(FrameDirection.${camel(f.direction)}, ${f.reliable}),`).join('\n')}
};

/// Any frame. Switch on the subtype, or on [t].
sealed class Frame {
  const Frame();

  /// The frame type.
  String get t;

  /// The per-direction counter.
  int get seq;

  /// The highest reliable seq received from the peer, if sent.
  int? get ack;

  FrameInfo get info => frameInfo[t]!;

  Map<String, Object?> toJson();

  /// The same frame with a new seq and ack.
  Frame withHeader({required int seq, int? ack});

  /// The frame as JSON text.
  String encode() => jsonEncode(toJson());

  /// Parses and checks JSON text. Throws [FormatException].
  static Frame decode(String text) => fromJson(jsonDecode(text));

  /// Checks a decoded JSON value. Throws [FrameFormatException].
  static Frame fromJson(Object? json, [String path = r'$']) {
    if (json is! Map) fail(path, 'must be an object');
    switch (json['t']) {
${frames.map((f) => `      case ${dartStr(f.t)}:\n        return ${f.def.name}.fromJson(json, path);`).join('\n')}
      default:
        fail('$path.t', 'unknown frame type');
    }
  }
}

/// The data of an event frame. The subtype follows the event name.
sealed class EventData {
  const EventData();

  EventName get name;

  Map<String, Object?> toJson();

  static EventData fromJson(EventName name, Object? json, [String path = r'$']) => switch (name) {
${eventDefs.map((d) => `        EventName.${camel(d.key)} => ${d.name}.fromJson(json, path),`).join('\n')}
      };
}
`);
  for (const d of defs.values()) {
    if (d.kind === 'enum') out.push(emitDartEnum(d));
    else if (d.kind === 'object') out.push(emitDartClass(d));
  }
  return out.join('\n');
}

// ---------------------------------------------------------------------------------------------

const outputs: Array<[string, string]> = [
  [TS_OUT, emitTs()],
  [DART_OUT, emitDart()],
];
const check = process.argv.includes('--check');
let stale = false;
for (const [rel, text] of outputs) {
  const path = join(root, rel);
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    current = '';
  }
  if (current === text) continue;
  if (check) {
    console.error(`${rel} is stale: run \`pnpm --filter @rp/companion-protocol generate\` and commit the result.`);
    stale = true;
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    console.log(`wrote ${rel}`);
  }
}
if (stale) process.exit(1);
