import { describe, expect, it } from 'vitest';
import {
  WidgetWindowControl,
  legacyWidgetPlaceRuleCommands,
  monitorFrame,
  luaDropWidgetPlaceRuleCommand,
  luaWidgetPlaceRuleCommand,
  stillPlaced,
  widgetMoveCommand,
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

describe('widget window placement', () => {
  it('places one window on its monitor as it maps, by its initial title, replacing its earlier rule', () => {
    const lua = luaWidgetPlaceRuleCommand('widget-a.b', { monitor: 'DP-1', x: 3406.4, y: 34 });
    expect(lua).toContain('match = { initial_title = "^(rp-widget:widget-a\\\\.b)$" }, monitor = "DP-1", move = "3406 34"');
    expect(lua).toContain('_G.__rp_widget_places["widget-a.b"]');
    expect(lua).toContain('old:set_enabled(false)');
    expect(luaDropWidgetPlaceRuleCommand('widget-a.b')).toContain('_G.__rp_widget_places["widget-a.b"] = nil');
    expect(legacyWidgetPlaceRuleCommands('widget-x', { monitor: 'HDMI-A-1', x: 10, y: 20 })).toEqual([
      'keyword windowrule monitor HDMI-A-1,initialtitle:^(rp-widget:widget-x)$',
      'keyword windowrule move 10 20,initialtitle:^(rp-widget:widget-x)$',
    ]);
  });

  it('frames a monitor by its work area and its origin', () => {
    const raw = [
      { id: 0, name: 'DP-1', x: 0, y: 0, width: 3840, height: 2160, scale: 1, reserved: [0, 34, 0, 0] },
      { id: 1, name: 'DP-2', x: 3840, y: 0, width: 3840, height: 2160, scale: 2, reserved: [0, 34, 0, 0] },
    ];
    expect(monitorFrame(raw as never, 'DP-2')).toMatchObject({ origin: { x: 3840, y: 0 }, work: { name: 'DP-2', x: 3840, y: 34, width: 1920, height: 1046 } });
    expect(monitorFrame(raw as never, 'nope')).toBeUndefined();
  });

  it('moves by address in either dialect, and tells a window the user moved', () => {
    expect(widgetMoveCommand('legacy', '0xabc', 5, 6)).toBe('dispatch movewindowpixel exact 5 6,address:0xabc');
    expect(widgetMoveCommand('lua', '0xabc', 5, 6)).toContain('move({ x = 5, y = 6, window = w })');
    expect(stillPlaced({ at: [102, 99] }, { x: 100, y: 100 })).toBe(true);
    expect(stillPlaced({ at: [400, 100] }, { x: 100, y: 100 })).toBe(false);
    expect(stillPlaced({}, { x: 100, y: 100 })).toBe(false);
  });
});

describe('WidgetWindowControl', () => {
  it('speaks Lua when eval is accepted, as Hyprland 0.57 with a Lua config answers over the socket', async () => {
    const sent: string[] = [];
    const control = new WidgetWindowControl(
      {
        request: async (cmd: string) => {
          sent.push(cmd);
          // What the raw socket really answers: `keyword` is a bare "unknown request", `eval` is "ok".
          if (cmd.startsWith('eval ')) return 'ok';
          return 'unknown request';
        },
      },
      quiet,
    );
    await control.ensureRules();
    await control.resize('widget-x', 400, 300);
    await control.ensureRules();
    await control.dispose();
    expect(sent.filter((c) => c.startsWith('[[BATCH]]') || c.startsWith('keyword'))).toHaveLength(0);
    expect(sent.filter((c) => c.includes('hl.window_rule'))).toHaveLength(2);
    expect(sent.some((c) => c.includes('resize({ x = 400, y = 300'))).toBe(true);
    expect(sent.at(-1)).toContain('set_enabled(false)');
  });

  it('falls back to legacy keywords on a Hyprland that does not know eval', async () => {
    const sent: string[] = [];
    const control = new WidgetWindowControl({ request: async (cmd: string) => (sent.push(cmd), cmd === 'j/version' ? '{}' : cmd.startsWith('eval ') ? 'unknown request' : 'ok ok ok') }, quiet);
    await control.ensureRules();
    expect(sent.filter((c) => c.startsWith('[[BATCH]]'))).toHaveLength(1);
    await control.resize('widget-x', 400, 300);
    await control.dispose();
    expect(sent.at(-1)).toBe('dispatch resizewindowpixel exact 400 300,initialtitle:^(rp-widget:widget-x)$');
  });

  it('re-anchors after a resize only while the window is where it was put', async () => {
    let at: [number, number] = [3406, 58];
    const sent: string[] = [];
    const control = new WidgetWindowControl(
      {
        request: async (cmd: string) => {
          sent.push(cmd);
          if (cmd === 'j/version') return '{}';
          if (cmd.startsWith('eval ')) return 'unknown request';
          if (cmd === 'j/clients') return JSON.stringify([{ address: '0xAB', initialTitle: 'rp-widget:widget-d', at }]);
          return 'ok';
        },
      },
      quiet,
    );
    await control.ensureRules();
    expect(await control.resize('widget-d', 500, 700, { x: 3406, y: 58 }, { x: 3316, y: 58 })).toBe(true);
    expect(sent.at(-1)).toBe('dispatch movewindowpixel exact 3316 58,address:0xab');
    at = [1000, 500]; // the user dragged it
    const before = sent.length;
    expect(await control.resize('widget-d', 300, 300, { x: 3316, y: 58 }, { x: 3516, y: 58 })).toBe(false);
    expect(sent.slice(before).some((c) => c.includes('movewindowpixel'))).toBe(false);
  });
});
