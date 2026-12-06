import { describe, expect, it } from 'vitest';
import { stripSdkImports } from './strip-sdk-imports.js';

describe('stripSdkImports', () => {
  describe('CommonJS require()', () => {
    it('strips direct sdk require declarations with const, let, var and optional semicolons', () => {
      expect(stripSdkImports('const sdk = require("sdk");\nreturn sdk;')).toBe('\nreturn sdk;');
      expect(stripSdkImports("let sdk = require('sdk')\nreturn sdk;")).toBe('\nreturn sdk;');
      expect(stripSdkImports('var sdk = require("sdk");\nreturn sdk;')).toBe('\nreturn sdk;');
    });

    it('matches common sdk specifier variants', () => {
      for (const spec of [
        '"sdk"',
        "'sdk'",
        '"./sdk"',
        '"./sdk.js"',
        '"./sdk.ts"',
        '"./sdk.d.ts"',
        '"sdk/index"',
        '"@rp/sdk"',
        '"@rp/sdk/index.ts"',
        '"rp-sdk"',
        '"rp/sdk"',
        '"SDK"',
      ]) {
        expect(stripSdkImports(`const sdk = require(${spec});\nreturn 1;`), spec).toBe('\nreturn 1;');
      }
    });

    it('strips .default, .sdk, parens, and TypeScript annotations on sdk requires', () => {
      expect(stripSdkImports('const sdk = require("sdk").default;\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const sdk = require("sdk").sdk;\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const sdk = (require("sdk"));\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const sdk: Sdk = require("sdk");\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const sdk = require("sdk") as Sdk;\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const sdk = (require("sdk") as any).default;\nreturn 1;')).toBe('\nreturn 1;');
    });

    it('rewrites aliased and destructured sdk requires', () => {
      expect(stripSdkImports('const rp = require("sdk");\nreturn rp;')).toBe('const rp = sdk;\nreturn rp;');
      expect(stripSdkImports('const rp = require("sdk").default;\nreturn rp;')).toBe('const rp = sdk;\nreturn rp;');
      expect(stripSdkImports('const { sdk } = require("sdk");\nreturn sdk;')).toBe('\nreturn sdk;');
      expect(stripSdkImports('const { default: sdk } = require("sdk");\nreturn sdk;')).toBe('\nreturn sdk;');
      expect(stripSdkImports('const { sdk: s } = require("sdk");\nreturn s;')).toBe('const s = sdk;\nreturn s;');
      expect(stripSdkImports('const { media, state } = require("sdk");\nreturn media;')).toBe('const { media, state } = sdk;\nreturn media;');
      expect(stripSdkImports('const { sdk, media, state: st } = require("sdk");\nreturn st;')).toBe('const { media, state: st } = sdk;\nreturn st;');
      expect(stripSdkImports('const { sdk: s, media } = require("sdk");\nreturn s;')).toBe('const s = sdk, { media } = sdk;\nreturn s;');
      expect(stripSdkImports('const { media: { showImage } } = require("sdk");')).toBe('const { media: { showImage } } = sdk;');
    });

    it('handles sdk subpath requires and inline member chains', () => {
      expect(stripSdkImports('const media = require("sdk/media");')).toBe('const media = sdk.media;');
      expect(stripSdkImports('const { showImage } = require("@rp/sdk/media");')).toBe('const { showImage } = sdk.media;');
      expect(stripSdkImports('const media = require("sdk").media;')).toBe('const media = sdk.media;');
      expect(stripSdkImports('const { showImage } = require("sdk").media;')).toBe('const { showImage } = sdk.media;');
      expect(stripSdkImports('await require("sdk").media.showImage("a.png");')).toBe('await sdk.media.showImage("a.png");');
      expect(stripSdkImports('await require("sdk").default.media.showImage("a.png");')).toBe('await sdk.media.showImage("a.png");');
    });

    it('handles lib requires with and without a prelude', () => {
      expect(stripSdkImports('const lib = require("lib");\nreturn lib;', { hasPrelude: true })).toBe('\nreturn lib;');
      expect(stripSdkImports('const lib = require("./lib.ts");\nreturn lib;', { hasPrelude: true })).toBe('\nreturn lib;');
      expect(stripSdkImports('const lib = require("sdk").lib;\nreturn lib;', { hasPrelude: true })).toBe('\nreturn lib;');
      expect(stripSdkImports('const { lib } = require("sdk");\nreturn lib;', { hasPrelude: true })).toBe('\nreturn lib;');
      expect(stripSdkImports('const { sdk, lib } = require("sdk");\nreturn lib;', { hasPrelude: true })).toBe('\nreturn lib;');

      expect(stripSdkImports('const lib = require("lib");\nreturn lib;', { hasPrelude: false })).toBe('const lib = sdk.lib;\nreturn lib;');
      expect(stripSdkImports('const { lib } = require("sdk");\nreturn lib;', { hasPrelude: false })).toBe('const { lib } = sdk;\nreturn lib;');
      expect(stripSdkImports('const { cheer } = require("lib");', { hasPrelude: true })).toBe('const { cheer } = sdk.lib;');
      expect(stripSdkImports('const helpers = require("lib");', { hasPrelude: true })).toBe('const helpers = sdk.lib;');
    });

    it('handles multi-declarator statements, wrapBehaviourScript prefix, and bare assignment', () => {
      expect(stripSdkImports('const sdk = require("sdk"), count = 3;')).toBe('const count = 3;');
      expect(stripSdkImports('const a = 1, sdk = require("sdk"), b = 2;')).toBe('const a = 1, b = 2;');
      expect(stripSdkImports('const input = {"a":1}; const sdk = require("sdk");\nreturn input;')).toBe('const input = {"a":1}; \nreturn input;');
      expect(stripSdkImports('sdk = require("sdk");\nreturn 1;')).toBe('\nreturn 1;');
    });
  });

  describe('ES imports and dynamic import()', () => {
    it('strips direct, namespace, type-only, side-effect, and TS import=require forms', () => {
      expect(stripSdkImports('import sdk from "sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import * as sdk from "@rp/sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import { sdk } from "sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import { default as sdk } from "sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import "sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import type { Sdk } from "sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import type sdk from "@rp/sdk";\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import sdk = require("sdk");\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('import lib from "lib";\nreturn 1;', { hasPrelude: true })).toBe('\nreturn 1;');
    });

    it('rewrites aliased, named, mixed, and subpath ES imports', () => {
      expect(stripSdkImports('import rp from "sdk";')).toBe('const rp = sdk;');
      expect(stripSdkImports('import * as rp from "sdk";')).toBe('const rp = sdk;');
      expect(stripSdkImports('import { media, state as st } from "sdk";')).toBe('const { media, state: st } = sdk;');
      expect(stripSdkImports('import { sdk, media } from "sdk";')).toBe('const { media } = sdk;');
      expect(stripSdkImports('import { sdk as s, media } from "sdk";')).toBe('const s = sdk, { media } = sdk;');
      expect(stripSdkImports('import { type MediaOptions, media } from "sdk";')).toBe('const { media } = sdk;');
      expect(stripSdkImports('import { type MediaOptions } from "sdk";')).toBe('');
      expect(stripSdkImports('import sdk, { media } from "sdk";')).toBe('const { media } = sdk;');
      expect(stripSdkImports('import rp, { media } from "sdk";')).toBe('const rp = sdk, { media } = sdk;');
      expect(stripSdkImports('import { showImage } from "sdk/media";')).toBe('const { showImage } = sdk.media;');
      expect(stripSdkImports('import media from "@rp/sdk/media";')).toBe('const media = sdk.media;');
      expect(stripSdkImports('import { cheer, greet as g } from "lib";', { hasPrelude: true })).toBe('const { cheer, greet: g } = sdk.lib;');
    });

    it('handles dynamic await import() and unawaited import()', () => {
      expect(stripSdkImports('const sdk = await import("sdk");\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('const { media } = await import("sdk");')).toBe('const { media } = sdk;');
      expect(stripSdkImports('const sdk = (await import("sdk")).default;\nreturn 1;')).toBe('\nreturn 1;');
      expect(stripSdkImports('await (await import("sdk")).media.showImage("a.png");')).toBe('await sdk.media.showImage("a.png");');
      expect(stripSdkImports('return import("sdk").then((s) => typeof s);')).toBe('return Promise.resolve(sdk).then((s) => typeof s);');
    });
  });

  describe('safety and line preservation', () => {
    it('leaves non-sdk imports and requires untouched', () => {
      for (const code of [
        'import fs from "fs";',
        'const fs = require("fs");',
        'const helper = require("./helper");',
        'const x = await import("node:path");',
        'const sdk = obj.require("sdk");',
        'const sdk = myRequire("sdk");',
        'const lib = 1;',
      ]) {
        expect(stripSdkImports(code, { hasPrelude: true }), code).toBe(code);
      }
    });

    it('ignores strings, template literals, comments, and regexes', () => {
      const code = [
        'const a = \'const sdk = require("sdk");\';',
        'const b = "import sdk from \\"sdk\\";";',
        'const c = `const sdk = require("sdk");\nimport sdk from "sdk";`;',
        '// const sdk = require("sdk");',
        '/* import sdk from "sdk"; */',
        'const re = /require\\("sdk"\\)/;',
      ].join('\n');
      expect(stripSdkImports(code)).toBe(code);
    });

    it('preserves exact line counts for multi-line statements', () => {
      const code = ['import {', '  media,', '  state,', '} from "sdk";', 'throw new Error("line 5");'].join('\n');
      const stripped = stripSdkImports(code);
      expect(stripped.split('\n')).toHaveLength(code.split('\n').length);
      expect(stripped.split('\n')[4]).toBe('throw new Error("line 5");');
    });

    it('guards against ASI and control-flow swallowing when removing a statement', () => {
      expect(stripSdkImports('const a = 1\nconst sdk = require("sdk");\n(await sdk.state.get("k"))')).toBe(
        'const a = 1\n;\n(await sdk.state.get("k"))',
      );
      expect(stripSdkImports('if (cond) var sdk = require("sdk");\nreturn 1;')).toBe('if (cond) ;\nreturn 1;');
      expect(stripSdkImports('if (cond) foo(); else var sdk = require("sdk");\nreturn 1;')).toBe('if (cond) foo(); else ;\nreturn 1;');
    });

    it('returns broken/unterminated source unchanged so esbuild reports the real syntax error', () => {
      const unterminated = 'const s = "unterminated\nconst sdk = require("sdk");';
      expect(stripSdkImports(unterminated)).toBe(unterminated);
    });
  });
});
