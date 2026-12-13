import { describe, expect, it } from 'vitest';
import { extractTextToolCalls, parseLooseLiteral, visibleWhileStreaming } from './text-tool-calls.js';

const EXECUTE_TOOL = [
  "Mm, she's here.",
  '',
  '<execute_tool>',
  'run_action(',
  '  {',
  '    purpose: "Send a message to Tammy",',
  '    code: "return await lib.send({ text: \\"Hey, she\'s asking for you. 😉\\" });"',
  '  }',
  ')',
  '</execute_tool>',
].join('\n');

describe('parseLooseLiteral', () => {
  it('reads JSON and JS object literals without evaluating anything', () => {
    expect(parseLooseLiteral('{"a": 1, "b": [true, null]}')).toEqual({ a: 1, b: [true, null] });
    expect(parseLooseLiteral("{ a: 'x\\'y', b: \"q\\\"\\n\", c: `t`, }")).toEqual({ a: "x'y", b: 'q"\n', c: 't' });
    expect(parseLooseLiteral("{ s: 'a' + 'b', u: '\\u00e9\\u{1F609}' }")).toEqual({ s: 'ab', u: 'é😉' });
    expect(parseLooseLiteral('{ x: True, y: None, z: """multi\nline""" }')).toEqual({ x: true, y: null, z: 'multi\nline' });
    expect(() => parseLooseLiteral('{ a: process.exit(1) }')).toThrow();
    expect(() => parseLooseLiteral('{ a: `${evil()}` }')).toThrow();
  });
});

describe('extractTextToolCalls', () => {
  it('runs and strips an <execute_tool> run_action call', () => {
    const r = extractTextToolCalls(EXECUTE_TOOL);
    expect(r.calls).toEqual([{ purpose: 'Send a message to Tammy', code: 'return await lib.send({ text: "Hey, she\'s asking for you. 😉" });' }]);
    expect(r.text).toBe("Mm, she's here.");
    expect(r.dropped).toEqual([]);
  });

  it('runs and strips a bare lib.x(...) line with a generic purpose', () => {
    const r = extractTextToolCalls("Let's go shopping!\nlib.challenge({ kind: 'shopping', id: 'cosy-outfit' })\nCome on.");
    expect(r.calls).toEqual([{ purpose: 'Run lib.challenge', code: "lib.challenge({ kind: 'shopping', id: 'cosy-outfit' })" }]);
    expect(r.text).toBe("Let's go shopping!\nCome on.");
  });

  it('reads single-quoted, JSON, keyword and envelope variants', () => {
    const single = extractTextToolCalls("<tool_call>run_action({ purpose: 'Wave', code: 'return lib.wave(\\'hi\\');' })</tool_call>");
    expect(single.calls).toEqual([{ purpose: 'Wave', code: "return lib.wave('hi');" }]);
    expect(single.text).toBe('');

    const json = extractTextToolCalls('Ok.\n<tool_call>\n{"name": "run_action", "arguments": {"purpose": "Wave", "code": "lib.wave()"}}\n</tool_call>');
    expect(json.calls).toEqual([{ purpose: 'Wave', code: 'lib.wave()' }]);
    expect(json.text).toBe('Ok.');

    const fence = extractTextToolCalls('Sure.\n```tool_code\nprint(default_api.run_action(purpose="Wave", code="lib.wave()"))\n```\nDone.');
    expect(fence.calls).toEqual([{ purpose: 'Wave', code: 'lib.wave()' }]);
    expect(fence.text).toBe('Sure.\n\nDone.');

    const bare = extractTextToolCalls('run_action({"purpose": "Wave", "code": "lib.wave()"});');
    expect(bare.calls).toEqual([{ purpose: 'Wave', code: 'lib.wave()' }]);

    const libFence = extractTextToolCalls("```tool_call\nawait lib.send({ text: 'hi' });\n```");
    expect(libFence.calls).toEqual([{ purpose: 'Run lib.send', code: "await lib.send({ text: 'hi' });" }]);
  });

  it('drops markup it cannot parse and reports a snippet', () => {
    const r = extractTextToolCalls('Hi!\n<execute_tool>\nrun_action({ purpose: "x", code: oops })\n</execute_tool>\nBye.');
    expect(r.calls).toEqual([]);
    expect(r.text).toBe('Hi!\n\nBye.');
    expect(r.dropped).toHaveLength(1);
    expect(r.dropped[0]).toContain('run_action({ purpose: "x", code: oops })');

    const unclosed = extractTextToolCalls('Hi!\n<tool_call>{"name": "run_action", "argum');
    expect(unclosed.text).toBe('Hi!');
    expect(unclosed.dropped).toHaveLength(1);
  });

  it('leaves prose that mentions lib. or run_action alone', () => {
    const prose = [
      'You could use lib.send to text me.',
      'lib.send() is how I reach you, by the way.',
      'I keep thinking about run_action and what it means.',
      '```js',
      'lib.wave();',
      '```',
    ].join('\n');
    const r = extractTextToolCalls(prose);
    expect(r.calls).toEqual([]);
    expect(r.dropped).toEqual([]);
    expect(r.text).toBe(prose);
  });

  it('never runs what is inside <think>', () => {
    const r = extractTextToolCalls('<think>\nlib.wave()\n<execute_tool>run_action({code: "lib.x()"})</execute_tool>\n</think>\nHello.');
    expect(r.calls).toEqual([]);
  });
});

describe('visibleWhileStreaming', () => {
  /** Feed the text in small chunks and collect what is visible after each. */
  function stream(text: string, size = 3): string[] {
    const seen: string[] = [];
    for (let i = size; i < text.length + size; i += size) seen.push(visibleWhileStreaming(text.slice(0, i)));
    return seen;
  }

  it('holds back markup from its first character and never takes text back', () => {
    const seen = stream(EXECUTE_TOOL);
    for (const v of seen) {
      expect(v).not.toMatch(/<e|execute|run_action|lib\./);
    }
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.startsWith(seen[i - 1]!)).toBe(true);
    expect(seen.at(-1)!.trim()).toBe("Mm, she's here.");
  });

  it('holds back a ```tool_code fence and a lib. line until resolved', () => {
    const text = 'Sure.\n```tool_code\nrun_action(code="lib.wave()")\n```\nlib.challenge({ id: "x" })\nDone.';
    const seen = stream(text, 2);
    for (const v of seen) expect(v).not.toMatch(/`|tool_code|run_action|lib/);
    for (let i = 1; i < seen.length; i++) expect(seen[i]!.startsWith(seen[i - 1]!)).toBe(true);
    expect(seen.at(-1)).toBe('Sure.\n\nDone.');
  });

  it('releases text that only looked like markup', () => {
    expect(visibleWhileStreaming('Hello <to')).toBe('Hello ');
    expect(visibleWhileStreaming('Hello <ta')).toBe('Hello <ta');
    expect(visibleWhileStreaming('Hello <tag> there')).toBe('Hello <tag> there');
    expect(visibleWhileStreaming('Hi\nlib')).toBe('Hi\n');
    expect(visibleWhileStreaming('Hi\nlibrary is open\n')).toBe('Hi\nlibrary is open\n');
    expect(visibleWhileStreaming('Hi\nlib.send() is neat\n')).toBe('Hi\nlib.send() is neat\n');
  });
});
