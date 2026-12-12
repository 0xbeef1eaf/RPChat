import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RpError } from '@rp/shared';
import type { ActionContext, CapabilityCall, CapabilityInvoker, CapabilityResult, CodeRunRequest, LibCall, SdkSurface } from '@rp/shared';
import { QuickJsRunner } from './runner.js';
import { checkPrelude } from './transpile.js';

// The real check, watched: the runner should run it once per distinct prelude, not once per run.
vi.mock('./transpile.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./transpile.js')>();
  return { ...actual, checkPrelude: vi.fn(actual.checkPrelude) };
});

const surface: SdkSurface = {
  modules: [
    { id: 'media', methods: ['showImage', 'close'] },
    { id: 'state', methods: ['get', 'set', 'session.get', 'session.set'] },
    { id: 'events', methods: ['on'] },
  ],
};

const context: ActionContext = {
  packId: 'com.example.test',
  characterId: 'luna',
  sessionId: 'session-1',
  packRoot: '/tmp/packs/com.example.test/1.0.0',
  trigger: { kind: 'llm', actionId: 'a1', messageId: 'm1' },
};

type Handler = (call: CapabilityCall) => Promise<CapabilityResult> | CapabilityResult;

function makeInvoker(handler?: Handler): CapabilityInvoker & { calls: CapabilityCall[]; libCalls: LibCall[] } {
  const calls: CapabilityCall[] = [];
  const libCalls: LibCall[] = [];
  return {
    calls,
    libCalls,
    async invoke(call) {
      calls.push(call);
      if (handler) return handler(call);
      return { ok: true, value: { echo: { module: call.module, method: call.method, args: call.args } } };
    },
    recordLibCall(call) {
      libCalls.push(call);
    },
  };
}

function req(code: string, extra: Partial<CodeRunRequest> = {}): CodeRunRequest {
  return { code, language: 'ts', context, surface, invoker: makeInvoker(), ...extra };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `ready()` holds. Lanes boot a wasm module, so a fixed sleep would be a guess. */
async function until(ready: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the runner');
    await sleep(10);
  }
}

describe('QuickJsRunner', () => {
  let runner: QuickJsRunner;
  beforeAll(() => {
    runner = new QuickJsRunner();
  });
  afterAll(async () => {
    await runner.dispose();
  });

  it('returns a JSON value and reaches the invoker with parsed args and context', async () => {
    const invoker = makeInvoker();
    const result = await runner.run(
      req(
        `const pic = "images/a.png";
         const r = await sdk.media.showImage(pic, { durationMs: 8000, position: "bottom-right" });
         return { shown: true, r, n: 1 + 1, list: [1, "two", null] };`,
        { invoker },
      ),
    );
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.returnValue).toEqual({
      shown: true,
      r: { echo: { module: 'media', method: 'showImage', args: ['images/a.png', { durationMs: 8000, position: 'bottom-right' }] } },
      n: 2,
      list: [1, 'two', null],
    });
    expect(invoker.calls).toHaveLength(1);
    const call = invoker.calls[0]!;
    expect(call.module).toBe('media');
    expect(call.method).toBe('showImage');
    expect(call.args).toEqual(['images/a.png', { durationMs: 8000, position: 'bottom-right' }]);
    expect(call.context).toEqual(context);
    expect(typeof call.callId).toBe('string');
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({ callId: call.callId, module: 'media', method: 'showImage', ok: true });
    expect(result.compiledCode).toContain('async function __rp_main()');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('keeps a secret value out of the recorded call while the host still receives it', async () => {
    const invoker = makeInvoker();
    const secretSurface: SdkSurface = { modules: [...surface.modules, { id: 'secrets', methods: ['set'] }] };
    const result = await runner.run(req(`await sdk.secrets.set("tok", "very-secret-value");`, { surface: secretSurface, invoker }));
    expect(result.ok).toBe(true);
    expect(invoker.calls[0]!.args).toEqual(['tok', 'very-secret-value']);
    expect(result.calls[0]!.args).toEqual(['tok', '[redacted]']);
  });

  it('maps undefined return to null and supports no return at all', async () => {
    const a = await runner.run(req(`await sdk.state.set("k", 1);`));
    expect(a.ok).toBe(true);
    expect(a.returnValue).toBeNull();
    const b = await runner.run(req(`return undefined;`));
    expect(b.returnValue).toBeNull();
    const c = await runner.run(req(`return "text";`));
    expect(c.returnValue).toBe('text');
  });

  it('exposes nested dotted methods (sdk.state.session.get)', async () => {
    const invoker = makeInvoker(async (call) => ({ ok: true, value: `${call.method}:${String(call.args[0])}` }));
    const result = await runner.run(
      req(`const v = await sdk.state.session.get("mood"); await sdk.state.session.set("mood", "happy"); return v;`, { invoker }),
    );
    expect(result.ok).toBe(true);
    expect(result.returnValue).toBe('session.get:mood');
    expect(invoker.calls.map((c) => c.method)).toEqual(['session.get', 'session.set']);
    expect(invoker.calls[0]!.module).toBe('state');
  });

  it('only exposes modules present in the surface', async () => {
    const result = await runner.run(req(`return { hasMedia: typeof sdk.media, hasSystem: typeof sdk.system, hasHostCall: typeof globalThis.__rp_host_call };`));
    expect(result.returnValue).toEqual({ hasMedia: 'object', hasSystem: 'undefined', hasHostCall: 'undefined' });
  });

  it('captures console output without host calls', async () => {
    const invoker = makeInvoker();
    const result = await runner.run(
      req(
        `console.log("hello", 42, { a: 1 }, [1, 2], null, undefined);
         console.warn("careful");
         console.error(new Error("boom"));
         console.debug("dbg");
         console.info("inf", 1);
         const r = console.warn("sync");
         return r === undefined;`,
        { invoker },
      ),
    );
    expect(result.ok).toBe(true);
    expect(result.returnValue).toBe(true);
    expect(invoker.calls).toHaveLength(0);
    expect(result.logs.map((l) => [l.level, l.message])).toEqual([
      ['info', 'hello 42 {"a":1} [1,2] null undefined'],
      ['warn', 'careful'],
      ['error', 'Error: boom'],
      ['debug', 'dbg'],
      ['info', 'inf 1'],
      ['warn', 'sync'],
    ]);
    for (const entry of result.logs) expect(() => new Date(entry.at).toISOString()).not.toThrow();
  });

  it('truncates log output at maxLogBytes with a final marker', async () => {
    const result = await runner.run(
      req(`for (let i = 0; i < 100; i++) console.log("line-" + i + "-" + "x".repeat(50)); return "done";`, {
        limits: { maxLogBytes: 300 },
      }),
    );
    expect(result.ok).toBe(true);
    const last = result.logs[result.logs.length - 1]!;
    expect(last.message).toBe('…[truncated]');
    const bytes = result.logs.slice(0, -1).reduce((n, l) => n + Buffer.byteLength(l.message, 'utf8'), 0);
    expect(bytes).toBeLessThanOrEqual(300);
    expect(result.logs.length).toBeLessThan(100);
  });

  it('interrupts an infinite loop with SANDBOX_TIMEOUT within ~cpuMs', async () => {
    const started = Date.now();
    const result = await runner.run(req(`while (true) {}`, { limits: { cpuMs: 300, timeoutMs: 5000 } }));
    const took = Date.now() - started;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
    expect(took).toBeLessThan(2000);
  });

  it('interrupts an infinite loop after an await (inside a pending job)', async () => {
    const result = await runner.run(req(`await sdk.state.get("x"); try { while (true) {} } catch (e) { return "caught" }`, { limits: { cpuMs: 300 } }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
  });

  it('survives a memory bomb with SANDBOX_MEMORY (or SANDBOX_TIMEOUT) and keeps working afterwards', async () => {
    const result = await runner.run(
      req(`const a = []; while (true) a.push({ i: a.length, s: "x".repeat(100) });`, {
        limits: { memoryBytes: 8 * 1024 * 1024, cpuMs: 4000, timeoutMs: 8000 },
      }),
    );
    expect(result.ok).toBe(false);
    expect(['SANDBOX_MEMORY', 'SANDBOX_TIMEOUT']).toContain(result.error?.code);
    const after = await runner.run(req(`return 1 + 1;`));
    expect(after.returnValue).toBe(2);
  }, 30_000);

  it('reports a huge string allocation as SANDBOX_MEMORY', async () => {
    const result = await runner.run(req(`const s = "x".repeat(2 ** 28); return s.length;`, { limits: { memoryBytes: 16 * 1024 * 1024 } }));
    expect(result.error?.code).toBe('SANDBOX_MEMORY');
  });

  it('enforces the host call budget', async () => {
    const invoker = makeInvoker();
    const result = await runner.run(
      req(`for (let i = 0; i < 10; i++) await sdk.state.get("k" + i); return "unreachable";`, { invoker, limits: { maxHostCalls: 3 } }),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_CALL_BUDGET');
    expect(invoker.calls).toHaveLength(3);
    expect(result.calls).toHaveLength(3);

    const caught = await runner.run(
      req(
        `let code = null; for (let i = 0; i < 10; i++) { try { await sdk.state.get("k") } catch (e) { code = e.code; break; } } return code;`,
        { invoker: makeInvoker(), limits: { maxHostCalls: 2 } },
      ),
    );
    expect(caught.ok).toBe(true);
    expect(caught.returnValue).toBe('SANDBOX_CALL_BUDGET');
  });

  it('propagates host errors as catchable Errors with .code inside the isolate', async () => {
    const invoker = makeInvoker(async (call) =>
      call.method === 'showImage'
        ? { ok: false, error: { code: 'PERMISSION_DENIED', message: 'media switched off under Settings → Permissions', details: { module: 'media' } } }
        : { ok: true, value: 'fine' },
    );
    const result = await runner.run(
      req(
        `try {
           await sdk.media.showImage("a.png");
           return "no error";
         } catch (e) {
           const ok = await sdk.state.get("x");
           return { isError: e instanceof Error, message: e.message, code: e.code, details: e.details, ok };
         }`,
        { invoker },
      ),
    );
    expect(result.ok).toBe(true);
    expect(result.returnValue).toEqual({
      isError: true,
      message: 'media switched off under Settings → Permissions',
      code: 'PERMISSION_DENIED',
      details: { module: 'media' },
      ok: 'fine',
    });
    expect(result.calls[0]).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('turns an invoker that throws into a failed call, and an uncaught host error into SANDBOX_RUNTIME', async () => {
    const invoker = makeInvoker(async () => {
      throw new RpError('CAPABILITY_FAILED', 'handler exploded');
    });
    const result = await runner.run(req(`await sdk.media.close("id");`, { invoker }));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_RUNTIME');
    expect(result.error?.message).toContain('handler exploded');
    expect(result.error?.details).toMatchObject({ code: 'CAPABILITY_FAILED' });
    expect(result.calls[0]).toMatchObject({ ok: false, error: { code: 'CAPABILITY_FAILED', message: 'handler exploded' } });
  });

  it('runs concurrent host calls issued via Promise.all', async () => {
    const invoker = makeInvoker(async (call) => {
      await sleep(5);
      return { ok: true, value: call.args[0] ?? null };
    });
    const result = await runner.run(req(`const r = await Promise.all([sdk.state.get("a"), sdk.state.get("b"), sdk.state.get("c")]); return r;`, { invoker }));
    expect(result.returnValue).toEqual(['a', 'b', 'c']);
    expect(invoker.calls).toHaveLength(3);
  });

  it('transpiles TypeScript syntax (types, generics, satisfies, class fields)', async () => {
    const result = await runner.run(
      req(
        `interface Point { x: number; y: number }
         const p = { x: 1, y: 2 } satisfies Point;
         const id = <T,>(v: T): T => v;
         class Box<T> { value: T; constructor(v: T) { this.value = v } }
         enum Color { Red = "red" }
         const total: number = [1, 2, 3].reduce((a, b) => a + b, 0);
         return { p, v: id("ok"), boxed: new Box(3).value, color: Color.Red, total, opt: (null as { a?: number } | null)?.a ?? "d" };`,
      ),
    );
    expect(result.error).toBeUndefined();
    expect(result.returnValue).toEqual({ p: { x: 1, y: 2 }, v: 'ok', boxed: 3, color: 'red', total: 6, opt: 'd' });
  });

  it('reports syntax errors as SANDBOX_COMPILE with the line number', async () => {
    const result = await runner.run(req(`const a = 1;\nconst b = ;\nreturn a;`));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_COMPILE');
    expect(result.error?.details).toMatchObject({ line: 2 });
    expect(result.error?.message).toMatch(/line 2/);
    expect(result.compiledCode).toBeUndefined();

    const js = await runner.run(req(`const x: number = 1; return x;`, { language: 'js' }));
    expect(js.error?.code).toBe('SANDBOX_COMPILE');
  });

  it('reports thrown errors as SANDBOX_RUNTIME with message and stack', async () => {
    const result = await runner.run(req(`function deep() { throw new RangeError("deep trouble") }\nawait null;\ndeep();`));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_RUNTIME');
    expect(result.error?.message).toBe('RangeError: deep trouble');
    expect(result.error?.stack).toContain('deep');
    expect(result.error?.details).toMatchObject({ name: 'RangeError' });

    const thrown = await runner.run(req(`throw { weird: true };`));
    expect(thrown.error?.code).toBe('SANDBOX_RUNTIME');
    expect(thrown.error?.details).toMatchObject({ thrown: { weird: true } });
  });

  it('points a failure at the line the model wrote, with a caret and a mapped stack', async () => {
    const code = ['const items = [1, 2, 3];', 'function pick(list: any[]) {', '  return list.find((x) => x.missing.deep);', '}', 'return pick(items);'].join('\n');
    const result = await runner.run(req(code));
    expect(result.ok).toBe(false);
    const details = result.error?.details as { line?: number; column?: number; frame?: string };
    // esbuild reformats and the runner wraps the code, so the isolate reports
    // other line numbers; what comes back is the model's own line 3.
    expect(details.line).toBe(3);
    expect(details.frame).toContain('> 3 |   return list.find((x) => x.missing.deep);');
    expect(details.frame).toContain('^');
    expect(result.error?.stack).toContain('at pick (action.ts:3:');
    expect(result.error?.stack).not.toContain('action.js');
    expect(result.error?.stack).not.toContain('__rp_main');
  });

  it('gives a compile error the same frame, without the host stack', async () => {
    const result = await runner.run(req('const a = 1;\nconst b = ;'));
    expect(result.error?.code).toBe('SANDBOX_COMPILE');
    const details = result.error?.details as { line?: number; column?: number; frame?: string };
    expect(details.line).toBe(2);
    expect(details.frame).toContain('> 2 | const b = ;');
    // The RpError was thrown on the host: those frames say nothing to the model.
    expect(result.error?.stack).toBeUndefined();
  });

  describe('re-entrancy', () => {
    /**
     * Runs on a runner are serialised (one runtime, one context per run), so a host call that
     * *awaits* another run on the same runner waits for something queued behind the run it is
     * serving, and both hang until the outer one is aborted by its run limit. That is why core's
     * EventService starts a handler without awaiting it (`EventService.fire`) — a handler may raise
     * a custom event of its own, and the subscriber's run is queued behind the handler's own.
     *
     * Only the working shape is asserted here: a deliberately deadlocked run would hold the
     * runner's lock for the rest of the file, disposal included.
     */
    it('serves a host call that starts another run without awaiting it', async () => {
      const own = new QuickJsRunner();
      try {
        let inner: Promise<CodeRunResult> | undefined;
        const invoker: CapabilityInvoker = {
          async invoke() {
            inner = own.run({ code: 'return "inner";', language: 'ts', context, surface, invoker: makeInvoker() });
            return { ok: true, value: null };
          },
        };
        const outer = await own.run({ code: 'await sdk.media.showImage("x"); return "outer";', language: 'ts', context, surface, invoker });
        expect(outer.returnValue).toBe('outer');
        expect((await inner!).returnValue).toBe('inner');
      } finally {
        await own.dispose();
      }
    }, 30_000);
  });

  describe('prelude (the character\'s function library)', () => {
    const prelude = ['const lib = __rp_lib({', '  "double": (async (n) => n * 2),', '});'].join('\n');

    it('keeps the library out of the result\'s compiledCode (it can be megabytes; every action card stores it)', async () => {
      const result = await runner.run(req('return await lib.double(2);', { prelude }));
      expect(result.returnValue).toBe(4);
      expect(result.compiledCode).toContain('return await lib.double(2);');
      expect(result.compiledCode).toContain('/* function library (3 lines) */');
      expect(result.compiledCode).not.toContain('__rp_lib(');
    });

    it('defines lib in front of the user code, inside the same async wrapper', async () => {
      const result = await runner.run(req('const four = await lib.double(2);\nreturn { four, keys: Object.keys(lib), source: String(lib.double) };', { prelude }));
      expect(result.error).toBeUndefined();
      // the source is right there in the isolate, which is what replaces the old sdk.lib.source()
      expect(result.returnValue).toEqual({ four: 4, keys: ['double'], source: 'async (n) => n * 2' });
    });

    // What LibraryService.buildPrelude emits for a library with an @internal helper: one flat
    // object holding everything, plus the names the action body may not call.
    const withInternal = [
      'const lib = __rp_lib({',
      '  "pick": ((n) => n + 1),',
      '  "double": (async (n) => lib.pick(n) * 2),',
      '  "watch": (async () => { await sdk.events.on("widget-message", async () => { return await lib.pick(1); }); }),',
      '}, ["pick"]);',
    ].join('\n');

    it('refuses an internal function to the action body of an LLM run, while its siblings still call it', async () => {
      const result = await runner.run(
        req('return { six: await lib.double(2), keys: Object.keys(lib), source: String(lib.pick) };', { prelude: withInternal }),
      );
      expect(result.error).toBeUndefined();
      // it is on the object (one lib, no second scope) and its source still reads back...
      expect(result.returnValue).toEqual({ six: 6, keys: ['pick', 'double', 'watch'], source: '(n) => n + 1' });

      // ...but the action body itself cannot call it, through `lib` or through `sdk.lib`
      for (const code of ['return await lib.pick(1);', 'return await sdk.lib.pick(1);']) {
        const denied = await runner.run(req(code, { prelude: withInternal }));
        expect(denied.error?.message).toContain('lib.pick is an internal helper');
      }
    });

    it('lets every other trigger call an internal function directly', async () => {
      for (const trigger of [
        { kind: 'event', subscriptionId: 's1', event: 'widget-message' },
        { kind: 'behaviour', hook: 'onSessionStart' },
        { kind: 'timer', timerId: 't1' },
        { kind: 'sandbox', runId: 'r1' },
      ] as const) {
        const result = await runner.run(
          req('return await lib.pick(1);', { prelude: withInternal, context: { ...context, trigger } }),
        );
        expect(result.error, `trigger ${trigger.kind}`).toBeUndefined();
        expect(result.returnValue).toBe(2);
      }
    });

    // The shape of what buildPrelude emits: the lib/ folder bundled by esbuild into an iife whose
    // value is the object of its exports, with every file's private declarations inside it.
    const bundled = [
      'const lib = __rp_lib((() => {',
      'var __rp_library = (() => {',
      '  // lib/greet.ts',
      '  const mark = "!";',
      '  function shout(text) { return text.toUpperCase() + mark; }',
      '  const greet = (name) => shout("hi " + name);',
      '  // lib/farewell.ts',
      '  const mark2 = "?";',
      '  function shout2(text) { return text.toLowerCase() + mark2; }',
      '  const farewell = (name) => shout2("BYE " + name);',
      '  return { greet, farewell };',
      '})();',
      'return __rp_library;',
      '})());',
    ].join('\n');

    it('runs a bundled library, whose private helpers stay out of the action body', async () => {
      const result = await runner.run(
        req('return { hi: await lib.greet("ada"), bye: await lib.farewell("ada"), keys: Object.keys(lib), leaked: [typeof shout, typeof __rp_library] };', {
          prelude: bundled,
        }),
      );
      expect(result.error).toBeUndefined();
      expect(result.returnValue).toEqual({ hi: 'HI ADA!', bye: 'bye ada?', keys: ['greet', 'farewell'], leaked: ['undefined', 'undefined'] });
    });

    it('stores a handler a library function installs without a renamed binding', async () => {
      const invoker = makeInvoker();
      const result = await runner.run(req('return await lib.watch();', { prelude: withInternal, invoker }));
      expect(result.error).toBeUndefined();
      // The prelude declares one `lib`, so nothing is renamed to `lib2` on the way into the stored code.
      const stored = String(invoker.calls.find((c) => c.module === 'events' && c.method === 'on')!.args[1]);
      expect(stored).toContain('lib.pick(1)');
      expect(stored).not.toMatch(/\blib\d+\b/);
    });

    it('makes sdk.lib the very lib object, frozen, with nothing of its own on it', async () => {
      const invoker = makeInvoker();
      const result = await runner.run(
        req('return { same: sdk.lib === lib, four: await sdk.lib.double(2), keys: Object.keys(lib), frozen: Object.isFrozen(lib), register: typeof lib.register };', {
          prelude,
          invoker,
        }),
      );
      expect(result.error).toBeUndefined();
      expect(result.returnValue).toEqual({ same: true, four: 4, keys: ['double'], frozen: true, register: 'undefined' });
      // the function ran inside the isolate: nothing crossed to the host
      expect(invoker.calls).toEqual([]);
    });

    it('gives sdk.lib an empty library without a prelude, even when a surface names a lib module', async () => {
      const stale: SdkSurface = { modules: [...surface.modules, { id: 'lib', methods: ['register'] }] };
      const result = await runner.run(req('return { keys: Object.keys(sdk.lib), register: typeof sdk.lib.register };', { surface: stale }));
      expect(result.error).toBeUndefined();
      expect(result.returnValue).toEqual({ keys: [], register: 'undefined' });
    });

    it('still reports the user\'s own line numbers after a three-line prelude', async () => {
      const code = ['const items = [1, 2, 3];', 'function pick(list: any[]) {', '  return list.find((x) => x.missing.deep);', '}', 'return pick(items);'].join('\n');
      const result = await runner.run(req(code, { prelude }));
      expect(result.ok).toBe(false);
      const details = result.error?.details as { line?: number; frame?: string };
      expect(details.line).toBe(3);
      expect(details.frame).toContain('> 3 |   return list.find((x) => x.missing.deep);');
      expect(result.error?.stack).toContain('at pick (action.ts:3:');
      expect(result.error?.stack).not.toContain('library');
    });

    it('names the library function when the failure is inside it, and keeps the frame in the user\'s code', async () => {
      const broken = ['const lib = __rp_lib({', '  "boom": (async (x) => {', '    return x.missing.deep;', '  }),', '});'].join('\n');
      const result = await runner.run(req('const a = 1;\nreturn await lib.boom(a);', { prelude: broken }));
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('SANDBOX_RUNTIME');
      expect(result.error?.stack).toMatch(/at lib\.boom \(library:3:/);
      const details = result.error?.details as { line?: number; frame?: string };
      // The caret never points into the library: `line`/`frame` are the user's call site (if any frame of theirs is left).
      if (details.line !== undefined) {
        expect(details.line).toBe(2);
        expect(details.frame).toContain('lib.boom(a)');
      }
    });

    it('reports a syntax error in the prelude as a library problem, not as a line of the action', async () => {
      const result = await runner.run(req('return 1;', { prelude: 'const lib = __rp_lib({\n  "bad": (async ( => 1),\n});' }));
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('SANDBOX_COMPILE');
      expect(result.error?.message).toMatch(/function library/);
      expect(result.error?.message).toMatch(/library line 2/);
      expect(result.error?.details).toMatchObject({ library: true, libraryLine: 2 });
      expect((result.error?.details as { line?: number }).line).toBeUndefined();
      expect((result.error?.details as { frame?: string }).frame).toBeUndefined();
    });

    it('compile errors in the user code are still reported against its own lines', async () => {
      const result = await runner.run(req('const a = 1;\nconst b = ;', { prelude }));
      expect(result.error?.code).toBe('SANDBOX_COMPILE');
      expect(result.error?.details).toMatchObject({ line: 2 });
      expect((result.error?.details as { frame?: string }).frame).toContain('> 2 | const b = ;');
    });

    it('checks a prelude once per runner and only transpiles the action on later runs', async () => {
      const own = new QuickJsRunner();
      try {
        vi.mocked(checkPrelude).mockClear();
        for (const n of [1, 2, 3]) {
          const result = await own.run(req(`const n: number = ${n};\nreturn await lib.double(n);`, { prelude }));
          expect(result.returnValue).toBe(n * 2);
        }
        expect(checkPrelude).toHaveBeenCalledTimes(1);

        // A changed library is a different prelude, checked once in turn.
        const changed = prelude.replace('n * 2', 'n * 3');
        expect((await own.run(req('return await lib.double(2);', { prelude: changed }))).returnValue).toBe(6);
        expect((await own.run(req('return await lib.double(3);', { prelude: changed }))).returnValue).toBe(9);
        expect(checkPrelude).toHaveBeenCalledTimes(2);

        // A broken library keeps failing the same way without being parsed again.
        const broken = 'const lib = __rp_lib({\n  "bad": (async ( => 1),\n});';
        for (let i = 0; i < 2; i++) {
          const result = await own.run(req('return 1;', { prelude: broken }));
          expect(result.error?.details).toMatchObject({ library: true, libraryLine: 2 });
        }
        expect(checkPrelude).toHaveBeenCalledTimes(3);
      } finally {
        await own.dispose();
      }
    });

    it('maps lines below the prelude even when esbuild adds helpers above it', async () => {
      const code = ['class Box { items: number[] = [] }', 'const box = new Box();', 'return (box as any).missing.deep;'].join('\n');
      const result = await runner.run(req(code, { prelude }));
      expect(result.ok).toBe(false);
      expect((result.error?.details as { line?: number }).line).toBe(3);
      expect(result.error?.stack).toContain('action.ts:3:');
    });

    it('still names the line of an action that declares its own lib', async () => {
      const result = await runner.run(req('const a = 1;\nconst lib = 1;\nreturn lib;', { prelude }));
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('SANDBOX_COMPILE');
      expect(result.error?.message).toMatch(/"lib" has already been declared/);
      expect(result.error?.details).toMatchObject({ line: 2 });
      expect((result.error?.details as { frame?: string }).frame).toContain('> 2 | const lib = 1;');
    });

    it('leaves a nested lib in the action alone', async () => {
      const code = 'const f = (lib: number) => lib;\nconst g = () => { const lib = 2; return lib; };\nreturn [f(1), g(), Object.keys(lib)];';
      const result = await runner.run(req(code, { prelude }));
      expect(result.error).toBeUndefined();
      expect(result.returnValue).toEqual([1, 2, ['double']]);
    });

    // A library call never reaches the invoker, so without this the action log would show
    // only the part of a run that happened to need the host.
    describe('reporting library calls for the action log', () => {
      it('reports each call with its arguments, outcome and duration', async () => {
        const invoker = makeInvoker();
        const result = await runner.run(req('return await lib.double(21);', { prelude, invoker }));
        expect(result.error).toBeUndefined();
        expect(result.returnValue).toBe(42);
        expect(invoker.libCalls).toHaveLength(1);
        expect(invoker.libCalls[0]).toMatchObject({ name: 'double', args: [21], outcome: 'allowed', context });
        expect(invoker.libCalls[0]!.error).toBeUndefined();
        expect(invoker.libCalls[0]!.durationMs).toBeGreaterThanOrEqual(0);
        // the report is not a capability call: nothing was invoked
        expect(invoker.calls).toEqual([]);
      });

      it('reports a call one library function makes to another', async () => {
        const invoker = makeInvoker();
        const result = await runner.run(req('return await lib.double(2);', { prelude: withInternal, invoker }));
        expect(result.error).toBeUndefined();
        expect(invoker.libCalls.map((c) => `${c.name}(${c.args.join()})`)).toEqual(['pick(2)', 'double(2)']);
      });

      it('reports a throwing call as failed, with the message', async () => {
        const invoker = makeInvoker();
        const boom = ['const lib = __rp_lib({', '  "boom": (async () => { throw new Error("no"); }),', '});'].join('\n');
        const result = await runner.run(req('return await lib.boom();', { prelude: boom, invoker }));
        expect(result.ok).toBe(false);
        expect(invoker.libCalls[0]).toMatchObject({ name: 'boom', outcome: 'failed', error: { code: 'SANDBOX_RUNTIME', message: 'Error: no' } });
      });

      it('reports an internal helper an action may not call as denied', async () => {
        const invoker = makeInvoker();
        const result = await runner.run(req('return await lib.pick(1);', { prelude: withInternal, invoker }));
        expect(result.ok).toBe(false);
        expect(invoker.libCalls).toHaveLength(1);
        expect(invoker.libCalls[0]).toMatchObject({ name: 'pick', args: [1], outcome: 'denied', error: { code: 'PERMISSION_DENIED' } });
        expect(invoker.libCalls[0]!.error?.message).toContain('internal helper');
      });

      it('names an argument it cannot serialise rather than dropping the call', async () => {
        const invoker = makeInvoker();
        const echo = ['const lib = __rp_lib({', '  "echo": ((x) => typeof x),', '});'].join('\n');
        const callback = await runner.run(req('return await lib.echo(() => 1);', { prelude: echo, invoker }));
        expect(callback.returnValue).toBe('function');
        expect(invoker.libCalls[0]!.args).toEqual(['[function]']);

        const cyclic = await runner.run(req('const a: any = {};\na.self = a;\nreturn await lib.echo(a);', { prelude: echo, invoker }));
        expect(cyclic.returnValue).toBe('object');
        expect(invoker.libCalls[1]!.args).toEqual(['[arguments are not JSON-serialisable]']);
      });

      it('stops reporting after 200 calls in one run and says so in the log', async () => {
        const invoker = makeInvoker();
        const result = await runner.run(req('for (let i = 0; i < 250; i++) await lib.double(i);\nreturn "done";', { prelude, invoker }));
        expect(result.returnValue).toBe('done');
        expect(invoker.libCalls).toHaveLength(200);
        expect(result.logs.at(-1)?.message).toContain('past the first 200');
      });

      it('reports library calls from a trigger that is not the model, where nothing is hidden', async () => {
        const invoker = makeInvoker();
        const result = await runner.run(
          req('return await lib.pick(1);', {
            prelude: withInternal,
            invoker,
            context: { ...context, trigger: { kind: 'timer', timerId: 't1' } },
          }),
        );
        expect(result.returnValue).toBe(2);
        expect(invoker.libCalls[0]).toMatchObject({ name: 'pick', outcome: 'allowed' });
      });

      it('leaves the run alone when the invoker does not take library calls', async () => {
        const invoker: CapabilityInvoker = { async invoke() { return { ok: true, value: null }; } };
        const result = await runner.run(req('return await lib.double(4);', { prelude, invoker }));
        expect(result.error).toBeUndefined();
        expect(result.returnValue).toBe(8);
      });
    });
  });

  it('sends a function argument as the action body that calls it, and runs that body later', async () => {
    const invoker = makeInvoker();
    const stored = await runner.run(
      req(
        [
          'await sdk.events.on("user-idle", async (input: { data: { idleMs: number } }) => {',
          '  await sdk.state.set("lastIdle", input.data.idleMs);',
          '});',
          // A string handler still works, unchanged.
          'await sdk.events.on("user-back", \'await sdk.state.set("back", true);\');',
          'return "subscribed";',
        ].join('\n'),
        { invoker },
      ),
    );
    expect(stored.error).toBeUndefined();
    const [asFunction, asString] = invoker.calls.map((c) => c.args[1] as string);
    expect(asFunction).toBe('return await (async (input) => {\n    await sdk.state.set("lastIdle", input.data.idleMs);\n  })(input);');
    expect(asString).toBe('await sdk.state.set("back", true);');

    // What the host stored is a normal action body: bind `input` and run it.
    const later = makeInvoker();
    const fired = await runner.run(req(`const input = { data: { idleMs: 900000 } }; ${asFunction}`, { invoker: later }));
    expect(fired.error).toBeUndefined();
    expect(later.calls.map((c) => [c.module, c.method, c.args])).toEqual([['state', 'set', ['lastIdle', 900000]]]);
  });

  it('still refuses arguments that are not serialisable at all', async () => {
    const result = await runner.run(req('const cycle: any = {}; cycle.self = cycle; await sdk.state.set("x", cycle); return 1;'));
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('sdk.state.set');
  });

  it('catches runaway recursion as a runtime error and keeps the runner usable', async () => {
    const result = await runner.run(req(`function f(n: number): number { return f(n + 1) + 1 } return f(0);`));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_RUNTIME');
    expect(result.error?.message).toMatch(/stack overflow/);
    const after = await runner.run(req(`function f(n: number): number { return n === 0 ? 0 : 1 + f(n - 1) } return f(300);`));
    expect(after.returnValue).toBe(300);
  });

  it('recovers when an overflow escapes to the host (module is replaced), on this and other runners', async () => {
    // Pathological parser nesting can exhaust the host's native stack before
    // QuickJS's own check fires; either way it must surface as a runtime error
    // and every runner must keep working afterwards.
    const other = new QuickJsRunner();
    try {
      expect((await other.run(req(`return "warm";`))).returnValue).toBe('warm');
      const result = await runner.run(req(`const s = "(".repeat(60000) + "1" + ")".repeat(60000); return eval(s);`));
      expect(result.ok).toBe(false);
      expect(['SANDBOX_RUNTIME', 'SANDBOX_MEMORY', 'INTERNAL']).toContain(result.error?.code);
      expect((await runner.run(req(`return "same runner";`))).returnValue).toBe('same runner');
      expect((await other.run(req(`await sdk.state.get("x"); return "other runner";`))).returnValue).toBe('other runner');
    } finally {
      await other.dispose();
    }
  });

  it('rejects with SANDBOX_TIMEOUT when signal.abort() fires mid-await, without waiting for the host call', async () => {
    const controller = new AbortController();
    let resolveHost: ((r: CapabilityResult) => void) | undefined;
    let hostCallStarted!: () => void;
    const started = new Promise<void>((resolve) => (hostCallStarted = resolve));
    const invoker = makeInvoker(() => {
      hostCallStarted();
      return new Promise<CapabilityResult>((resolve) => (resolveHost = resolve));
    });
    const startedAt = Date.now();
    const pending = runner.run(req(`console.log("before"); const v = await sdk.state.get("k"); console.log("after"); return v;`, { invoker, signal: controller.signal }));
    // Abort only once the isolate is parked in the host call, so the test exercises the
    // mid-await path deterministically (slow CI runners otherwise abort during bootstrap).
    await started;
    await sleep(10);
    controller.abort();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
    expect(result.error?.message).toMatch(/abort/);
    expect(result.logs.map((l) => l.message)).toEqual(['before']);
    expect(result.calls).toHaveLength(0);
    resolveHost?.({ ok: true, value: 'late' });
    const after = await runner.run(req(`return "still alive";`));
    expect(after.returnValue).toBe('still alive');
  });

  it('reports SANDBOX_TIMEOUT when the abort lands during bootstrap (before any host call)', async () => {
    const controller = new AbortController();
    const pending = runner.run(req(`console.log("x"); return 1;`, { signal: controller.signal }));
    controller.abort(); // fires while the run is still starting up
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
    const after = await runner.run(req(`return "still alive";`));
    expect(after.returnValue).toBe('still alive');
  });

  it('returns SANDBOX_TIMEOUT immediately for an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runner.run(req(`return 1;`, { signal: controller.signal }));
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
  });

  it('does not count time spent in a host call towards timeoutMs/cpuMs', async () => {
    const invoker = makeInvoker(async () => {
      await sleep(400);
      return { ok: true, value: 'answered' };
    });
    const result = await runner.run(
      req(`const a = await sdk.state.get("slow"); let n = 0; for (let i = 0; i < 1e5; i++) n += i; return { a, n };`, {
        invoker,
        limits: { timeoutMs: 150, cpuMs: 100 },
      }),
    );
    expect(result.error).toBeUndefined();
    expect(result.returnValue).toEqual({ a: 'answered', n: 4999950000 });
    expect(result.calls[0]!.durationMs).toBeGreaterThanOrEqual(350);
  });

  it('still applies timeoutMs to isolate time spread across host calls', async () => {
    const invoker = makeInvoker(async () => ({ ok: true, value: null }));
    const result = await runner.run(
      req(`for (let i = 0; i < 50; i++) { await sdk.state.get("k"); const end = Date.now() + 20; while (Date.now() < end) {} } return "done";`, {
        invoker,
        limits: { timeoutMs: 200, cpuMs: 5000 },
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
    expect(result.error?.message).toMatch(/time limit/);
  });

  it('caps a single host call with hostCallTimeoutMs', async () => {
    const slow = new QuickJsRunner({ hostCallTimeoutMs: 80 });
    try {
      const invoker = makeInvoker(() => new Promise<CapabilityResult>(() => undefined));
      const result = await slow.run(req(`await sdk.media.showImage("x"); return 1;`, { invoker }));
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('SANDBOX_TIMEOUT');
      expect(result.error?.message).toMatch(/sdk\.media\.showImage/);
    } finally {
      await slow.dispose();
    }
  });

  it('fails a run that awaits a promise which can never settle', async () => {
    const result = await runner.run(req(`await new Promise(() => {}); return 1;`));
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SANDBOX_RUNTIME');
    expect(result.error?.message).toMatch(/stalled/);
  });

  it('rejects oversized and non-serialisable results', async () => {
    const big = await runner.run(req(`return "x".repeat(20000);`, { limits: { maxResultBytes: 1024 } }));
    expect(big.error?.code).toBe('SANDBOX_RUNTIME');
    expect(big.error?.message).toMatch(/too large/);
    const circular = await runner.run(req(`const o: any = {}; o.self = o; return o;`));
    expect(circular.error?.code).toBe('SANDBOX_RUNTIME');
    expect(circular.error?.message).toMatch(/JSON/);
  });

  it('has no ambient authority inside the isolate', async () => {
    const result = await runner.run(
      req(`return [typeof require, typeof fetch, typeof setTimeout, typeof process, typeof globalThis.__rp_log, typeof XMLHttpRequest];`),
    );
    expect(result.returnValue).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined']);
  });

  describe('redundant sdk/lib imports and requires', () => {
    it('runs actions that open with const sdk = require("sdk") or equivalent import forms', async () => {
      const invoker = makeInvoker();
      const variants = [
        'const sdk = require("sdk");\nreturn await sdk.state.get("k");',
        "let sdk = require('sdk')\nreturn await sdk.state.get('k');",
        'const sdk = require("@rp/sdk").default;\nreturn await sdk.state.get("k");',
        'const { sdk } = require("./sdk");\nreturn await sdk.state.get("k");',
        'const rp = require("sdk");\nreturn await rp.state.get("k");',
        'const { state } = require("sdk");\nreturn await state.get("k");',
        'const state = require("sdk/state");\nreturn await state.get("k");',
        'import sdk from "sdk";\nreturn await sdk.state.get("k");',
        'import * as sdk from "@rp/sdk";\nreturn await sdk.state.get("k");',
        'import { state as st } from "sdk";\nreturn await st.get("k");',
        'import sdk = require("sdk");\nreturn await sdk.state.get("k");',
        'const sdk = await import("sdk");\nreturn await sdk.state.get("k");',
        'const input = null; const sdk = require("sdk");\nreturn await sdk.state.get("k");',
      ];
      for (const code of variants) {
        const result = await runner.run(req(code, { invoker }));
        expect(result.error, code).toBeUndefined();
        expect(result.returnValue, code).toEqual({ echo: { module: 'state', method: 'get', args: ['k'] } });
      }
    });

    it('handles lib requires/imports alongside a prelude without colliding with const lib', async () => {
      const prelude = ['const lib = __rp_lib({', '  "double": (async (n) => n * 2),', '});'].join('\n');
      for (const code of [
        'const lib = require("lib");\nreturn await lib.double(3);',
        'import lib from "lib";\nreturn await lib.double(3);',
        'const { double } = require("lib");\nreturn await double(3);',
        'import { double } from "sdk/lib";\nreturn await double(3);',
        'const { sdk, lib } = require("sdk");\nreturn await lib.double(3);',
      ]) {
        const result = await runner.run(req(code, { prelude }));
        expect(result.error, code).toBeUndefined();
        expect(result.returnValue, code).toBe(6);
      }
    });

    it('strips sdk requires inside event handler callbacks before they are serialised', async () => {
      const invoker = makeInvoker();
      const result = await runner.run(
        req(
          [
            'await sdk.events.on("tick", async (input: any) => {',
            '  const sdk = require("sdk");',
            '  await sdk.state.set("t", input.data);',
            '});',
          ].join('\n'),
          { invoker },
        ),
      );
      expect(result.error).toBeUndefined();
      const stored = String(invoker.calls[0]!.args[1]);
      expect(stored).not.toContain('require');
      expect(stored).toContain('sdk.state.set');
    });

    it('keeps runtime error line numbers and code frames aligned after stripped multi-line imports', async () => {
      const code = [
        'import {',
        '  media,',
        '  state,',
        '} from "sdk";',
        'const x: any = null;',
        'return x.boom;',
      ].join('\n');
      const result = await runner.run(req(code));
      expect(result.ok).toBe(false);
      const details = result.error?.details as { line?: number; frame?: string };
      expect(details.line).toBe(6);
      expect(details.frame).toContain('> 6 | return x.boom;');
      expect(result.error?.stack).toContain('action.ts:6:');
    });

    it('still fails on requires and imports of non-sdk modules', async () => {
      const reqFs = await runner.run(req('const fs = require("fs"); return fs;'));
      expect(reqFs.ok).toBe(false);
      expect(reqFs.error?.code).toBe('SANDBOX_RUNTIME');
      expect(reqFs.error?.message).toMatch(/require/);

      const impFs = await runner.run(req('import fs from "fs"; return fs;'));
      expect(impFs.ok).toBe(false);
      expect(impFs.error?.code).toBe('SANDBOX_COMPILE');
    });
  });

  it('refuses runs after dispose and keeps concurrent runs apart', async () => {
    const local = new QuickJsRunner();
    const results = await Promise.all([1, 2, 3].map((n) => local.run(req(`await sdk.state.get("k"); return ${n};`))));
    expect(results.map((r) => r.returnValue)).toEqual([1, 2, 3]);
    await local.dispose();
    await expect(local.run(req(`return 1;`))).rejects.toThrow(/disposed/);
  });

  it('runs up to maxConcurrentRuns at a time and queues the rest', async () => {
    const local = new QuickJsRunner({ maxConcurrentRuns: 2 });
    let inside = 0;
    let peak = 0;
    const waiting: Array<() => void> = [];
    const invoker = makeInvoker(async () => {
      inside++;
      peak = Math.max(peak, inside);
      await new Promise<void>((resolve) => waiting.push(resolve));
      inside--;
      return { ok: true, value: null };
    });
    try {
      const runs = [1, 2, 3, 4].map((n) => local.run(req(`await sdk.state.get("k"); return ${n};`, { invoker })));
      await until(() => waiting.length === 2);
      expect(peak).toBe(2); // the other two are still queued for a lane
      for (const resolve of waiting.splice(0)) resolve();
      await until(() => waiting.length === 2);
      for (const resolve of waiting.splice(0)) resolve();
      const results = await Promise.all(runs);
      expect(results.map((r) => r.returnValue)).toEqual([1, 2, 3, 4]);
      expect(peak).toBe(2);
    } finally {
      await local.dispose();
    }
  });

  it('lets a run that is waiting on the host give the interpreter to another run', async () => {
    const local = new QuickJsRunner({ maxConcurrentRuns: 2 });
    let releaseSlow: (() => void) | undefined;
    let started = false;
    const invoker = makeInvoker(async () => {
      started = true;
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      return { ok: true, value: null };
    });
    try {
      const slow = local.run(req(`await sdk.state.get("k"); return "slow";`, { invoker }));
      await until(() => started);
      // The slow run still holds its lane mid-host-call; a second run must not wait for it.
      const quick = await local.run(req(`return "quick";`));
      expect(quick.returnValue).toBe('quick');
      releaseSlow?.();
      expect((await slow).returnValue).toBe('slow');
    } finally {
      await local.dispose();
    }
  });

  it('keeps overlapping runs in separate isolates', async () => {
    const local = new QuickJsRunner({ maxConcurrentRuns: 2 });
    let releaseWriter: (() => void) | undefined;
    let written = false;
    const invoker = makeInvoker(async () => {
      written = true;
      await new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });
      return { ok: true, value: null };
    });
    try {
      const writer = local.run(req(`(globalThis as any).leaked = "yes"; await sdk.state.get("k"); return "writer";`, { invoker }));
      await until(() => written);
      const reader = await local.run(req(`return typeof (globalThis as any).leaked;`));
      expect(reader.returnValue).toBe('undefined');
      releaseWriter?.();
      expect((await writer).returnValue).toBe('writer');
    } finally {
      await local.dispose();
    }
  });

  it('survives 200 sequential runs without leaking or throwing', async () => {
    const invoker = makeInvoker();
    const before = process.memoryUsage().rss;
    for (let i = 0; i < 200; i++) {
      const kind = i % 4;
      const code =
        kind === 0
          ? `const v = await sdk.state.get("k${i}"); console.log("i", ${i}); return { i: ${i}, v };`
          : kind === 1
            ? `throw new Error("fail ${i}");`
            : kind === 2
              ? `const a = []; for (let j = 0; j < 2000; j++) a.push({ j, s: "y".repeat(50) }); return a.length;`
              : `try { await sdk.media.close("x") } catch {} return ${i};`;
      const result = await runner.run(req(code, { invoker }));
      if (kind === 1) expect(result.error?.code).toBe('SANDBOX_RUNTIME');
      else expect(result.ok).toBe(true);
    }
    const after = process.memoryUsage().rss;
    expect(after - before).toBeLessThan(200 * 1024 * 1024);
  }, 60_000);
});
