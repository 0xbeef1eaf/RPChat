import { describe, expect, it } from 'vitest';
import { RpError } from '@rp/shared';
import { checkPrelude, transpile, wrapAsAsyncFunctionBody } from './transpile.js';

describe('transpile', () => {
  it('strips TypeScript and keeps the async entry function', () => {
    const { js } = transpile(`const x: number = 1 satisfies number;\nreturn x;`, 'ts');
    expect(js).toContain('async function __rp_main()');
    expect(js).not.toContain(': number');
    expect(js).toContain('return x;');
  });

  it('accepts plain JavaScript', () => {
    const { js } = transpile(`return await Promise.resolve(2 ?? 1);`, 'js');
    expect(js).toContain('__rp_main');
  });

  it('throws SANDBOX_COMPILE with a 1-based line relative to the user code', () => {
    let caught: unknown;
    try {
      transpile(`const ok = 1;\nconst bad = ;`, 'ts');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RpError);
    const e = caught as RpError;
    expect(e.code).toBe('SANDBOX_COMPILE');
    expect(e.details).toMatchObject({ line: 2, column: 13 });
    expect(e.message).toContain('line 2');
  });

  it('splices a prelude into the wrapper untouched and counts its lines', () => {
    // Odd spacing esbuild would reformat: the prelude is already JavaScript, so it is not transpiled again.
    const prelude = 'const lib = Object.freeze({\n  "double":   (async (n) => n * 2),\n});';
    const out = transpile('const x: number = 2;\nreturn await lib.double(x);', 'ts', { prelude });
    expect(out.preludeLines).toBe(3);
    expect(out.js).toContain(prelude);
    expect(out.js.indexOf('const lib')).toBeGreaterThan(out.js.indexOf('async function __rp_main()'));
    expect(out.js.indexOf('const lib')).toBeLessThan(out.js.indexOf('lib.double(x)'));
    expect(out.js.split('\n')[out.preludeAt!]).toBe('const lib = Object.freeze({');
    expect(transpile('return 1;', 'ts').preludeLines).toBe(0);
    expect(transpile('return 1;', 'ts', { prelude: '' }).preludeLines).toBe(0);
  });

  it('puts the prelude after any helpers esbuild declares for the user code', () => {
    const out = transpile('class A { x = 1 }\nreturn new A().x;', 'ts', { prelude: 'const lib = 1;' });
    const lines = out.js.split('\n');
    expect(lines.findIndex((l) => l.includes('__publicField ='))).toBeLessThan(out.preludeAt!);
    expect(lines[out.preludeAt! - 1]).toBe('  "use strict";');
    expect(lines[out.preludeAt!]).toBe('const lib = 1;');
  });

  it('reports user line numbers without counting the prelude', () => {
    const prelude = 'const lib = Object.freeze({\n  "id": ((x) => x),\n});';
    expect(() => transpile('const ok = 1;\nconst bad = ;', 'ts', { prelude })).toThrow(expect.objectContaining({ details: expect.objectContaining({ line: 2 }) }));
  });

  it('rejects import statements at compile time', () => {
    expect(() => transpile(`import fs from "fs";`, 'ts')).toThrow(RpError);
  });

  it('strips sdk requires and imports while preserving compile-error line numbers', () => {
    const out = transpile('const sdk = require("sdk");\nimport { media } from "@rp/sdk";\nreturn media;', 'ts');
    expect(out.js).not.toContain('require');
    expect(out.js).toContain('const { media } = sdk;');

    expect(() => transpile('import {\n  media,\n} from "sdk";\nconst bad = ;', 'ts')).toThrow(
      expect.objectContaining({ details: expect.objectContaining({ line: 4 }) }),
    );
  });
});

describe('checkPrelude', () => {
  function libraryError(prelude: string): RpError | undefined {
    try {
      checkPrelude(prelude);
    } catch (err) {
      return err as RpError;
    }
    return undefined;
  }

  it('accepts a valid library and an empty one', () => {
    expect(libraryError('const lib = Object.freeze({\n  "id": ((x) => x),\n});')).toBeUndefined();
    expect(libraryError('')).toBeUndefined();
  });

  it('flags a syntax error as the library\'s, at its own line', () => {
    const caught = libraryError('const lib = Object.freeze({\n  "id": ((x) => x,\n});');
    expect(caught?.code).toBe('SANDBOX_COMPILE');
    expect(caught?.message).toMatch(/function library/);
    expect(caught?.details).toMatchObject({ library: true, libraryLine: 3 });
    expect((caught?.details as { line?: number }).line).toBeUndefined();
  });

  it('keeps an error found only at the closing brace inside the library', () => {
    const caught = libraryError('const lib = Object.freeze({\n  "id": ((x) => x),');
    expect(caught?.details).toMatchObject({ library: true, libraryLine: 2 });
  });

  it('parses the library as JavaScript, not TypeScript', () => {
    expect(libraryError('const lib = ((n: number) => n);')?.details).toMatchObject({ library: true, libraryLine: 1 });
  });
});

describe('wrapAsAsyncFunctionBody', () => {
  it('keeps return valid', async () => {
    const src = wrapAsAsyncFunctionBody('return 1;');
    expect(src.startsWith('(async () => {')).toBe(true);
    expect(src.endsWith('})()')).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    await expect(new Function(`return ${src}`)()).resolves.toBe(1);
  });
});
