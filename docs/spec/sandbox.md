# @rp/sandbox — QuickJS code runner

Depends on: `@rp/shared`, `@rp/sdk` (only for `describeSurface` in tests), `quickjs-emscripten` (use the **asyncify** release variant so host functions can be async: `import { newQuickJSAsyncWASMModule } from 'quickjs-emscripten'` or `quickjs-emscripten-core` + `@jitl/quickjs-wasmfile-release-asyncify`), `esbuild` (transform only, `loader: 'ts'`, `format: 'esm'` → we wrap as function body so use `format: 'iife'`-free approach: transform the TS then wrap).

## Exports

```ts
export class QuickJsRunner implements CodeRunner {
  constructor(options?: { limits?: Partial<RunLimits>; maxConcurrentRuns?: number; moduleLoader?: undefined })
  run(request: CodeRunRequest): Promise<CodeRunResult>;
  dispose(): Promise<void>;
}
export function transpile(code: string, language: 'ts' | 'js', options?: { prelude?: string }): { js: string; map?: string; preludeLines: number; preludeAt?: number } // throws RpError('SANDBOX_COMPILE', message, { line, column }); the prelude is spliced in untranspiled (§5)
export function stripSdkImports(code: string, options?: { hasPrelude?: boolean }): string
export function checkPrelude(prelude: string): void // throws RpError('SANDBOX_COMPILE', message, { library: true, libraryLine, libraryColumn }) (§5)
export function wrapAsAsyncFunctionBody(js: string): string;   // `(async () => {\n${js}\n})()` — must keep `return` valid
```

## Execution model

1. `transpile` first strips or rewrites redundant `sdk`/`lib` module-loading boilerplate (`stripSdkImports`: `const sdk = require("sdk")`, `import sdk from "sdk"`, `import { media } from "@rp/sdk"`, `const sdk = await import("sdk")`, `require("sdk/media")`, `require("lib")`, etc.) while keeping the exact newline count of every replaced span so source maps and error lines stay aligned, and leaving non-SDK modules (`"fs"`, `"./helper"`, …) untouched. It then transpiles with esbuild (`target: 'es2020'`, `format: 'esm'` is wrong for a body — use `loader: 'ts'` on `async function __rp_main(){ <code> }` then extract; simplest: transform the string `async function __rp_main() {\n${code}\n}` and append `__rp_main()` in the isolate).
2. Create a fresh `QuickJSAsyncContext` per run from the runtime of a **lane** (`setMemoryLimit`, `setMaxStackSize`). A lane is one `newQuickJSAsyncWASMModule()` and one `QuickJSAsyncRuntime`, used by one run at a time and reused afterwards; `maxConcurrentRuns` (default 4) of them are built lazily, and a run beyond that waits for one in arrival order. A module per lane rather than one shared by all of them is what bounds a crash: when an exception escapes wasm the lane is poisoned and dropped for the GC, and no other run was executing inside it. `1` restores strict serialisation.

   Concurrency is what lets the character's background code — event handlers, `code` timers — run while it is replying (docs/spec/core.md, ChatService). It is safe here because nothing is shared between two runs and because `__rp_host_call` never suspends the wasm stack (§4 below): every entry into wasm is synchronous, and the lanes only interleave at the `await` points between them. `RunClock` already excludes time spent waiting on a host call from both budgets, so a run that is parked does not burn its own `timeoutMs` while another lane works.
3. Interrupt handler: `shouldInterruptAfterDeadline(start + cpuMs)` and also honour `signal`. Wall-clock timeout via `Promise.race` in the host + interrupting; ensure the context is disposed either way.
4. Install globals in the isolate:
   - `__rp_host_call(module, method, argsJson) : Promise<string>` — `newAsyncifiedFunction`; host parses args, enforces `maxHostCalls` (throw SANDBOX_CALL_BUDGET), calls `request.invoker.invoke(...)`, records a `CallRecord`, returns `JSON.stringify(CapabilityResult)`. In the isolate, a small bootstrap script builds `sdk` from the `SdkSurface` JSON: for each module, an object with each method as `(...args) => __rp_host_call(mod, name, JSON.stringify(args)).then(r => { const x = JSON.parse(r); if (x.ok) return x.value; throw Object.assign(new Error(x.error.message), { code: x.error.code, details: x.error.details }) })`. Support one level of nesting for dotted method names (`session.get` → `sdk.state.session.get`). `sdk.lib` is not a module: a surface entry with the id `lib` is ignored. `__rp_lib(functions, internalNames?)` — a global the prelude calls (§5) — builds the character's library object out of the exports of its pack's `lib/` folder, freezes it and makes it the value `sdk.lib` reads back. `sdk.lib` is therefore the `lib` const itself (`sdk.lib === lib`), so `sdk.lib.<name>(...)` calls a library function without crossing to the host. Without a prelude it is an empty object.

  Every exported function on `lib` is wrapped, in every run, and the wrapper does two things. The first is `@internal` (docs/spec/core.md "Internal helpers"): `internalNames` carries those helpers, and the runner passes the bootstrap a fourth argument, `restrictInternals`, true only when `request.context.trigger.kind === 'llm'`. When it is, a call to one of them made while no library function is on the stack throws `lib.<name> is an internal helper …`, while a call made from inside another library function goes through; every other trigger (behaviour hooks, event handlers, `code` timers, the Sandbox tab) reaches them normally. It is a visibility boundary, not a sandbox one: overlapping library calls raise the depth for each other, and every function is the character's own code with the same permissions either way. Only calls through `lib` are wrapped: a library file that imports a sibling's export calls it directly, so that call is neither restricted nor reported. The wrapper keeps `String(lib.<name>)` the function's own (bundled) source, so the source still reads back in the isolate and a library function handed to `sdk.events.on` still serialises as itself (§4).
   - `__rp_lib_call(name, reportJson) : void` — the wrapper's second job, and the bootstrap's fifth argument: when a library call settles it hands the host `{ args, outcome, message?, durationMs }` so the call reaches the action log. `lib.<name>(...)` never crosses the boundary otherwise, which used to leave the log showing only the part of a run that happened to need the host. Synchronous and fire-and-forget like `console`, so it cannot change what the function already returned, and it costs no `maxHostCalls` budget. `outcome` is `allowed` (returned), `failed` (threw — `message` is `<name>: <message>`, cut at 1024 chars) or `denied` (an `@internal` helper refused above); the runner codes the error `SANDBOX_RUNTIME` or `PERMISSION_DENIED` respectively, since the host never saw the throw itself. Arguments are serialised with a replacer that writes a function as `"[function]"`, and one that cannot be serialised at all (a cycle) becomes the single argument `"[arguments are not JSON-serialisable]"` rather than losing the call. The runner forwards each report to `request.invoker.recordLibCall?.(LibCall)` — optional, so a runner whose invoker ignores them simply logs none — and stops after `MAX_LIB_CALL_REPORTS` (200) in one run, appending one `…[library calls past the first 200 of this run are not in the action log]` warning to `logs`: a library call is free, so a loop could otherwise fill a capped log with them. Nothing here may throw, since it runs inside a wasm entry.
   - `console.{log,info,debug,warn,error}` → appended to `logs` (JSON-stringify non-strings, join with spaces, enforce `maxLogBytes`, then truncate with a final "…[truncated]" entry).
   - No `setTimeout` etc. Provide `sleep(ms)` as a host-backed helper? No — keep v1 minimal; document that timers are via `sdk.timers`.
5. Evaluate the bootstrap, then the user code with `evalCodeAsync`; the result is a promise handle — `resolvePromise` → `runtime.executePendingJobs()` loop as required by quickjs-emscripten. Convert the settled value with `context.dump`, enforce `maxResultBytes` (truncate → error `SANDBOX_RUNTIME` "result too large").
6. Errors: compile → `SANDBOX_COMPILE`; interrupt/timeout → `SANDBOX_TIMEOUT`; out of memory → `SANDBOX_MEMORY`; thrown → `SANDBOX_RUNTIME` with message + stack (from the isolate error's `stack` property).

### 3.1 Failures the model can act on (`sourcemap.ts`, `stack.ts`)

The code that runs is not the code the model wrote: esbuild reformats it and the runner wraps it (`__rp_main`, then the async IIFE), so an isolate frame like `action.js:6:38` names a line the model never typed. `transpile` therefore also returns esbuild's source map, and `withSourceContext` rewrites every failure against the model's own source before it leaves the sandbox:

- `SourceMapper` (a base64-VLQ decoder, no dependency) maps a position in the evaluated code back through `ASYNC_WRAPPER_LINES` and `PRELUDE_LINES` to the model's line and column.
- `mapStack` rewrites each frame as `at <fn> (action.ts:<line>:<col>)`, keeps `(native)` frames, renames the entry function to `<your code>`, and drops what the model cannot act on: `bootstrap.js`, unmapped wrapper lines, frames past the end of its source, and anything after the first ten.
- `codeFrame` quotes the failing line with two lines of context and a caret under the column.
- Compile errors get the same `line`/`column`/`frame` from esbuild's location, and their host stack (the `RpError` thrown in `transpile`) is dropped — host paths are noise.

The result is `SerializedError` with a mapped `stack` and `details: { line, column, frame, … }`. Core's `errorForModel` (used by both the live tool result and the replayed `<action_result>`, so they read alike) forwards `code`, `message`, `line`, `column`, `frame`, `details` and `stack`, and the system prompt tells the model those fields point at its own `action.ts` lines and that it may fix them and run once more.
7. Always release every handle (use `Scope` / `using` helpers), dispose the context, and return `durationMs` and `compiledCode`.

## 4. Function arguments (handlers)

`sdk.events.on` and `sdk.timers.runLater` store code to run later, in a fresh isolate. Written as a
string it is unchecked and awkward; written as a function it is part of the model's own code. JSON has
no functions, so the bootstrap's `JSON.stringify` replacer turns a function argument into the action
body that calls it — `return await (<its source>)(input);` — using the source the isolate compiled,
which is already plain JavaScript (esbuild stripped the types). The host is unchanged: it still
receives, validates and stores a string, and `wrapBehaviourScript` binds `input` when it runs.

A handler therefore closes over nothing: no variable from the surrounding action, no helper defined
above it. Whatever it needs travels in `opts.input`. Arguments that are not serialisable at all still
reject with `sdk.<module>.<method>: arguments must be JSON-serialisable`.

## 5. Prelude (`CodeRunRequest.prelude`)

The host may put source in front of the user's code: the character's function library, which core's
`LibraryService` renders as `const lib = __rp_lib(<bundle>);` (or
`const lib = __rp_lib({});` when empty), `__rp_lib` being the bootstrap's library factory (§3) and
`<bundle>` the pack's `lib/` folder bundled by esbuild into one expression evaluating to the object of
its exports (docs/spec/pack.md "Function library"). What a file does not export lives inside that
expression — not on `lib`, not in the user's scope — and the bundle's top-level statements run once per run.
A library with `@internal` exports renders exactly the same way plus a second argument naming them —
`__rp_lib(<bundle>, ["<helper>"])` — never as a second, shadowing scope, whose rename (`lib` →
`lib2`) would travel into any handler the library stores through §4. `transpile(code, language, { prelude })` places it between
the wrapper's first line and the code, plus a newline, inside the same `async function __rp_main`, so
`lib` is a local const the user's code sees and nothing else changes: same isolate, same `sdk`, same
limits.

The prelude is already ES2020 JavaScript (the pack loader bundled it), so it is not transpiled per run:
esbuild sees only the wrapper and the user's code, and the prelude is spliced into its output right after
the wrapper's `"use strict";` line (below any helpers esbuild declared), verbatim. `Transpiled.preludeLines`
counts its lines and `Transpiled.preludeAt` says which line of `js` it starts on; the `SourceMapper` maps a
line inside that range straight to the library (column for column) and shifts every line below it back
before reading esbuild's map, so `line`, `column`, `frame` and `stack` keep pointing at the user's own lines.
The runner syntax-checks each distinct prelude once with `checkPrelude` and remembers the outcome for as
long as it lives (one per character in use; a changed library is a new prelude), so a character's library
is parsed by esbuild once per session rather than once per run. If the spliced result then fails to parse
in the isolate — the action redeclaring `lib`, say — the runner transpiles the action together with the
prelude once, on that failure path only, so the error still names the identifier and the user's line.
Caching compiled QuickJS bytecode would also skip the isolate's parse, but quickjs-emscripten 0.32 exposes
neither `JS_EvalFunction` nor bytecode-enabled `JS_WriteObject`/`JS_ReadObject`, so every fresh context
still parses the source it is given.

Failures that belong to the library are named as such rather than mapped onto the action: a stack frame
inside the prelude is kept as `at lib.<name> (library:<line>:<col>)` (QuickJS names the function after
the property it sits under) but never becomes the code frame, and a syntax error inside the prelude is a
`SANDBOX_COMPILE` whose message starts with `syntax error in your function library` and whose details
carry `{ library: true, libraryLine, libraryColumn }` instead of `line`/`column` — no caret ever points
into code the model did not write this turn. Without `prelude` nothing is prepended and `lib` is
undefined (`sdk.lib` is an empty library).

## Tests (must run in vitest under Node 22 — wasm only, no native)

- returns JSON value; `await sdk.x.y()` reaches the invoker with parsed args and context
- nested `sdk.state.session.get`
- console output captured and truncated
- infinite loop `while(true){}` → SANDBOX_TIMEOUT within ~cpuMs
- memory bomb (array growth) → SANDBOX_MEMORY or SANDBOX_TIMEOUT, process survives
- host call budget enforced
- host error propagates as a catchable Error inside the isolate with `.code`
- TypeScript syntax (types, generics, `satisfies`) transpiles; syntax error → SANDBOX_COMPILE with line
- a runtime failure reports the model's own line/column, a caret frame and a stack in `action.ts` coordinates
- `signal.abort()` mid-await rejects with SANDBOX_TIMEOUT
- prelude: `lib.double` defined by the prelude is callable from the code, and through `sdk.lib.double` too (`sdk.lib === lib`, frozen, nothing else on it and nothing crossing to the host); a bundled library keeps its private helpers out of the code's scope; without a prelude `sdk.lib` is empty even when a surface names a `lib` module; a failure in the code after a three-line prelude still reports the user's line; a failure inside a library function shows `at lib.<name> (library:…)`; a prelude syntax error is reported as a library problem without a caret into the action; a prelude is checked once per runner however many runs use it; lines below a spliced prelude map back even when esbuild adds helpers above it; an action declaring its own `lib` gets a compile error at its line
- runner survives 200 sequential runs without leaking (assert no exceptions; optional memory check)
