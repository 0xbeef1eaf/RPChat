/**
 * `rpchat-server sandbox <pack>/<character>`: run a one-off script in a character's sandbox on the
 * running server, the same run as the Sandbox tab (`sandbox:run`): `sdk`, `lib`, `input` and
 * `console` in scope, the character's state, permissions and audit (trigger `sandbox`, run id
 * `cli-…`). It goes through the local control socket (`control.sock`, mode 0600), never by
 * writing data files, and the policy's `allowSandbox` closes it like it closes the tab.
 *
 * `--open-sandbox` opens it for this one run: the server sets `app.allowSandbox: true` through its
 * own policy service, runs the script, and puts the policy file back byte for byte afterwards,
 * whether the script returned, failed or threw. One open run at a time.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { Json, SandboxRunRequest, SandboxRunResult } from '@rp/shared';
import { RpError, SANDBOX_CODE_MAX, parseCharacterRef, refusalFor } from '@rp/shared';
import { sendControlRequest } from './control.js';
import type { ServerPolicyState } from './policy.js';

/** How long the command waits for a script by default (the sandbox has its own run limits). */
export const SANDBOX_COMMAND_TIMEOUT_SEC = 300;

/** Server side of the control command: checks the arguments and the policy, then runs it. */
export interface ControlSandboxDeps {
  policy: Pick<ServerPolicyState, 'restrictions' | 'managedBy'> & { rawText?: string | null };
  run: (req: SandboxRunRequest) => Promise<SandboxRunResult>;
  /** The server's policy service (`--open-sandbox`): write a policy text, read the current state. */
  setPolicy?: (text: string) => void;
  currentPolicy?: () => Pick<ServerPolicyState, 'restrictions' | 'managedBy'> & { rawText?: string | null };
  logger?: { info(m: string): void; warn(m: string): void };
}

let openRun: Promise<unknown> = Promise.resolve();

/** Pure: the policy text with `app.allowSandbox: true` (everything else as it was). */
export function withSandboxOpen(rawText: string): string {
  const json = JSON.parse(rawText) as Record<string, unknown>;
  const app = json['app'] && typeof json['app'] === 'object' && !Array.isArray(json['app']) ? (json['app'] as Record<string, unknown>) : {};
  return `${JSON.stringify({ ...json, app: { ...app, allowSandbox: true } }, null, 2)}\n`;
}

export async function controlSandboxRun(args: Record<string, unknown> | undefined, deps: ControlSandboxDeps): Promise<SandboxRunResult> {
  if (args?.['openSandbox'] === true) {
    const turn = openRun.then(() => openThenRun(args, deps));
    openRun = turn.catch(() => undefined);
    return turn;
  }
  return checkedRun(args, deps, deps.policy);
}

async function openThenRun(args: Record<string, unknown>, deps: ControlSandboxDeps): Promise<SandboxRunResult> {
  const now = deps.currentPolicy?.() ?? deps.policy;
  const raw = now.rawText;
  if (now.restrictions.allowSandbox || !raw) return checkedRun(args, deps, now);
  if (!deps.setPolicy) throw new RpError('CAPABILITY_FAILED', 'this server cannot open the sandbox for a run');
  deps.setPolicy(withSandboxOpen(raw));
  deps.logger?.info('[sandbox] policy opened (allowSandbox) for one command-line run');
  try {
    return await checkedRun(args, deps, { ...now, restrictions: { ...now.restrictions, allowSandbox: true } });
  } finally {
    try {
      deps.setPolicy(raw);
      deps.logger?.info('[sandbox] policy restored after the command-line run');
    } catch (e) {
      deps.logger?.warn(`[sandbox] could not restore the policy after the run: ${(e as Error).message}`);
    }
  }
}

async function checkedRun(
  args: Record<string, unknown> | undefined,
  deps: ControlSandboxDeps,
  policy: Pick<ServerPolicyState, 'restrictions' | 'managedBy'>,
): Promise<SandboxRunResult> {
  const refusal = refusalFor('sandbox:run', policy.restrictions, policy.managedBy ?? undefined);
  if (refusal) throw new RpError('PERMISSION_DENIED', refusal);
  const ref = typeof args?.['characterRef'] === 'string' ? args['characterRef'] : '';
  let packId: string;
  let characterId: string;
  try {
    ({ packId, characterId } = parseCharacterRef(ref));
  } catch {
    throw new RpError('INVALID_ARGUMENT', `"${ref}" is not <pack-id>/<character-id>`);
  }
  const code = typeof args?.['code'] === 'string' ? args['code'] : '';
  if (!code.trim()) throw new RpError('INVALID_ARGUMENT', 'the script is empty');
  if (code.length > SANDBOX_CODE_MAX) throw new RpError('INVALID_ARGUMENT', `the script is over ${SANDBOX_CODE_MAX} characters`);
  return deps.run({
    packId,
    characterId,
    code,
    input: (args?.['input'] ?? null) as Json,
    runId: `cli-${randomUUID().slice(0, 8)}`,
  });
}

export interface SandboxCommandOptions {
  dataDir: string;
  positional: string[];
  file?: string;
  evalCode?: string;
  inputJson?: string;
  timeoutSec?: number;
  json?: boolean;
  /** Open the policy's `allowSandbox` for this run only (restored afterwards). */
  openSandbox?: boolean;
  /** Tests: where the code comes from without --file / --eval, and where output goes. */
  readStdin?: () => Promise<string>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  send?: typeof sendControlRequest;
}

const USAGE = "Usage: rpchat-server sandbox <pack-id>/<character-id> [--file <script.ts> | --eval '<code>'] [--input '<json>'] [--json] [--timeout <s>] [--open-sandbox]";

async function readAll(stream: NodeJS.ReadStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

/** The CLI side. Resolves the exit code: 0 when the script returned, 1 when it failed, 2 on bad usage. */
export async function runSandboxCommand(o: SandboxCommandOptions): Promise<number> {
  const out = o.out ?? ((l: string) => console.log(l));
  const err = o.err ?? ((l: string) => console.error(l));
  const ref = o.positional[0];
  if (!ref || o.positional.length > 1 || (o.file !== undefined && o.evalCode !== undefined)) {
    err(USAGE);
    return 2;
  }
  let input: Json = null;
  if (o.inputJson !== undefined) {
    try {
      input = JSON.parse(o.inputJson) as Json;
    } catch (e) {
      err(`--input is not JSON: ${(e as Error).message}`);
      return 2;
    }
  }
  let code: string;
  try {
    code = o.evalCode ?? (o.file !== undefined ? fs.readFileSync(o.file, 'utf8') : await (o.readStdin ?? (() => readAll(process.stdin)))());
  } catch (e) {
    err(`could not read the script: ${(e as Error).message}`);
    return 2;
  }
  const send = o.send ?? sendControlRequest;
  let res: SandboxRunResult;
  try {
    res = await send<SandboxRunResult>(o.dataDir, { cmd: 'sandbox:run', args: { characterRef: ref, code, input, ...(o.openSandbox ? { openSandbox: true } : {}) } }, (o.timeoutSec ?? SANDBOX_COMMAND_TIMEOUT_SEC) * 1000);
  } catch (e) {
    err(`sandbox: ${(e as Error).message}`);
    return 1;
  }
  const r = res.result;
  if (o.json) {
    out(JSON.stringify(res, null, 2));
  } else {
    for (const l of r.logs) err(`[${l.level}] ${l.message}`);
    if (r.ok) out(JSON.stringify(r.returnValue ?? null, null, 2));
    else err(`error: ${r.error?.message ?? 'the script failed'}`);
    err(`(run ${res.runId} in session ${res.sessionId}, ${r.calls.length} host call(s), ${r.durationMs} ms)`);
  }
  return r.ok ? 0 : 1;
}
