import { describe, expect, it } from 'vitest';
import type { SandboxRunRequest, SandboxRunResult } from '@rp/shared';
import { DEFAULT_APP_RESTRICTIONS, RpError } from '@rp/shared';
import { controlSandboxRun, runSandboxCommand } from './sandbox-command.js';

const ok = (req: SandboxRunRequest): SandboxRunResult => ({
  runId: req.runId!,
  sessionId: 's1',
  result: { ok: true, returnValue: { kept: true, input: req.input ?? null }, logs: [{ level: 'info', message: 'hello', at: 'x' }], calls: [], durationMs: 3 },
});

describe('the sandbox control command', () => {
  it('runs the script as a cli- run of that character', async () => {
    const runs: SandboxRunRequest[] = [];
    const res = await controlSandboxRun(
      { characterRef: 'com.x/nyx', code: 'return 1', input: { a: 1 } },
      { policy: { restrictions: DEFAULT_APP_RESTRICTIONS }, run: async (r) => (runs.push(r), ok(r)) },
    );
    expect(runs[0]).toMatchObject({ packId: 'com.x', characterId: 'nyx', code: 'return 1', input: { a: 1 } });
    expect(res.runId).toMatch(/^cli-[0-9a-f]{8}$/);
  });

  it('is refused while the policy closes the sandbox, and on bad arguments', async () => {
    const run = async (r: SandboxRunRequest) => ok(r);
    await expect(
      controlSandboxRun({ characterRef: 'com.x/nyx', code: 'return 1' }, { policy: { restrictions: { ...DEFAULT_APP_RESTRICTIONS, allowSandbox: false }, managedBy: 'IT' }, run }),
    ).rejects.toThrow(/managed by IT/);
    await expect(controlSandboxRun({ characterRef: 'nyx', code: 'return 1' }, { policy: { restrictions: DEFAULT_APP_RESTRICTIONS }, run })).rejects.toBeInstanceOf(RpError);
    await expect(controlSandboxRun({ characterRef: 'com.x/nyx', code: '  ' }, { policy: { restrictions: DEFAULT_APP_RESTRICTIONS }, run })).rejects.toThrow(/empty/);
  });
});

describe('rpchat-server sandbox', () => {
  function cli(opts: Partial<Parameters<typeof runSandboxCommand>[0]>, answer?: (req: SandboxRunRequest) => SandboxRunResult | Error) {
    const out: string[] = [];
    const err: string[] = [];
    const sent: unknown[] = [];
    const run = runSandboxCommand({
      dataDir: '/d',
      positional: ['com.x/nyx'],
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      readStdin: async () => 'return input',
      send: (async (_dir: string, req: { args: Record<string, unknown> }) => {
        sent.push(req);
        const a = req.args as { code: string; input: unknown };
        const r = (answer ?? ok)({ packId: 'com.x', characterId: 'nyx', code: a.code, input: a.input as never, runId: 'cli-1' });
        if (r instanceof Error) throw r;
        return r;
      }) as never,
      ...opts,
    });
    return { run, out, err, sent };
  }

  it('sends --eval with --input and prints the value and the console', async () => {
    const c = cli({ evalCode: 'return await lib.keepDare(input)', inputJson: '{"text":"x"}' });
    expect(await c.run).toBe(0);
    expect(c.sent).toEqual([{ cmd: 'sandbox:run', args: { characterRef: 'com.x/nyx', code: 'return await lib.keepDare(input)', input: { text: 'x' } } }]);
    expect(JSON.parse(c.out.join('\n'))).toEqual({ kept: true, input: { text: 'x' } });
    expect(c.err[0]).toBe('[info] hello');
  });

  it('reads stdin without --file or --eval, and exits 1 when the script fails', async () => {
    const c = cli({}, (req) => ({ ...ok(req), result: { ok: false, error: { name: 'Error', message: 'boom' } as never, logs: [], calls: [], durationMs: 1 } }));
    expect(await c.run).toBe(1);
    expect((c.sent[0] as { args: { code: string } }).args.code).toBe('return input');
    expect(c.err).toContain('error: boom');
  });

  it('exits 1 when the server refuses, 2 on bad usage', async () => {
    expect(await cli({ evalCode: 'return 1' }, () => new Error('Sandbox is disabled by the system policy')).run).toBe(1);
    expect(await cli({ evalCode: 'return 1', inputJson: '{nope' }).run).toBe(2);
    expect(await cli({ positional: [] }).run).toBe(2);
    expect(await cli({ evalCode: 'x', file: '/f' }).run).toBe(2);
  });
});
