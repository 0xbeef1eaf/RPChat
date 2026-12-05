import { describe, expect, it } from 'vitest';
import {
  WidgetWindowControl,
  legacyWidgetResizeCommand,
  legacyWidgetRuleCommands,
  luaWidgetResizeCommand,
  luaWidgetRulesCommand,
  widgetInitialTitle,
} from './widget-windows.js';

const quiet = { info: () => undefined, warn: () => undefined, debug: () => undefined };

describe('widget window commands', () => {
  it('float, pin and keep focus off every rp-widget window', () => {
    expect(legacyWidgetRuleCommands('windowrulev2')).toEqual([
      'keyword windowrulev2 float,class:^(rp-widget)$',
      'keyword windowrulev2 pin,class:^(rp-widget)$',
      'keyword windowrulev2 noinitialfocus,class:^(rp-widget)$',
    ]);
    const lua = luaWidgetRulesCommand();
    expect(lua.startsWith('eval ')).toBe(true);
    expect(lua).not.toContain('\n');
    expect(lua).toContain('match = { class = "^(rp-widget)$" }, float = true, pin = true, no_initial_focus = true');
    expect(lua).toContain('r:set_enabled(false)'); // replaces an earlier registration
  });

  it('resize one window found by its initial title, never the active one', () => {
    expect(widgetInitialTitle('widget-deck')).toBe('rp-widget:widget-deck');
    const lua = luaWidgetResizeCommand('widget-deck', 480.4, 719.6);
    expect(lua).toContain('x.initial_title == "rp-widget:widget-deck"');
    expect(lua).toContain('if not w then return end');
    expect(lua).toContain('resize({ x = 480, y = 720, window = w })');
    expect(legacyWidgetResizeCommand('widget-a.b', 300, 200)).toBe('dispatch resizewindowpixel exact 300 200,initialtitle:^(rp-widget:widget-a\\.b)$');
  });
});

describe('WidgetWindowControl', () => {
  it('learns the Lua dialect from the refused keyword and keeps using it', async () => {
    const sent: string[] = [];
    const control = new WidgetWindowControl(
      {
        request: async (cmd: string) => {
          sent.push(cmd);
          if (cmd === 'j/version') return JSON.stringify({ tag: 'v0.57.2' });
          if (cmd.startsWith('[[BATCH]]')) return "keyword can't work with non-legacy parsers. Use eval.";
          return 'ok';
        },
      },
      quiet,
    );
    await control.ensureRules();
    await control.resize('widget-x', 400, 300);
    await control.ensureRules();
    await control.dispose();
    expect(sent.filter((c) => c.startsWith('[[BATCH]]'))).toHaveLength(1);
    expect(sent.filter((c) => c.includes('hl.window_rule'))).toHaveLength(2);
    expect(sent.some((c) => c.includes('resize({ x = 400, y = 300'))).toBe(true);
    expect(sent.at(-1)).toContain('set_enabled(false)');
  });

  it('stays on legacy commands when the keywords are accepted', async () => {
    const sent: string[] = [];
    const control = new WidgetWindowControl({ request: async (cmd: string) => (sent.push(cmd), cmd === 'j/version' ? '{}' : 'ok ok ok') }, quiet);
    await control.ensureRules();
    await control.resize('widget-x', 400, 300);
    await control.dispose();
    expect(sent.at(-1)).toBe('dispatch resizewindowpixel exact 400 300,initialtitle:^(rp-widget:widget-x)$');
  });
});
