import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');
export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
export const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'hex'));
export const readJson = <T = any>(rel: string): T => JSON.parse(readFileSync(join(pkg, rel), 'utf8')) as T;
export const listJson = (rel: string): string[] => readdirSync(join(pkg, rel)).filter((f) => f.endsWith('.json')).sort();
