/**
 * Widget windows on Hyprland. The `rp-overlay-wlr` helper opens each widget as an ordinary window
 * (`show` with `window: true`) whose class is `rp-widget` and whose `initial_title` is
 * `rp-widget:<overlay id>`. What the helper cannot do from inside the window — keep it floating, put
 * it on every workspace, size it — the compositor does: a window rule matching the class floats and
 * pins it from the moment it maps, and a resize dispatcher found by the initial title sizes it.
 *
 * The command builders are pure; `WidgetWindowControl` sends them and learns from Hyprland's first
 * answer which config dialect (legacy `keyword`/`dispatch`, or Lua `eval`) the session speaks.
 */
import type { BackendLogger } from './backend.js';
import { escapeLua, evalCommand, isLuaParserResponse } from './hypr-lua.js';
import type { HyprParser } from './hypr-lua.js';
import type { HyprTransport, RuleKeyword } from './hyprland.js';
import { batch, isOkResponse, parseHyprVersion, ruleKeyword } from './hyprland.js';

/** Class (Wayland app id) of every widget window; `WINDOW_APP_ID` in native/overlay-wlr. */
export const WIDGET_WINDOW_CLASS = 'rp-widget';
export const WIDGET_WINDOW_CLASS_MATCH = `^(${WIDGET_WINDOW_CLASS})$`;
/** Lua global holding our widget rule handle, so re-registering replaces it. */
export const WIDGET_RULES_GLOBAL = '__rp_widget_rules';
export const WIDGET_RULE_NAME = 'rpchat-widgets';

/** The `initial_title` the helper maps a widget window under (`window_initial_title` there). */
export function widgetInitialTitle(overlayId: string): string {
  return `${WIDGET_WINDOW_CLASS}:${overlayId}`;
}

/** Floating, on every workspace, and not stealing focus from what the user is typing in when it opens. */
const LEGACY_RULES = ['float', 'pin', 'noinitialfocus'];

export function legacyWidgetRuleCommands(keyword: RuleKeyword = 'windowrule'): string[] {
  return LEGACY_RULES.map((rule) => `keyword ${keyword} ${rule},class:${WIDGET_WINDOW_CLASS_MATCH}`);
}

function disableLua(): string {
  return `if _G.${WIDGET_RULES_GLOBAL} then for _, r in ipairs(_G.${WIDGET_RULES_GLOBAL}) do pcall(function() r:set_enabled(false) end) end _G.${WIDGET_RULES_GLOBAL} = nil end`;
}

/** The same rule for a Lua config, replacing the one an earlier call registered. */
export function luaWidgetRulesCommand(): string {
  return evalCommand(`
    ${disableLua()}
    _G.${WIDGET_RULES_GLOBAL} = {
      hl.window_rule({ name = "${WIDGET_RULE_NAME}", match = { class = "${escapeLua(WIDGET_WINDOW_CLASS_MATCH)}" }, float = true, pin = true, no_initial_focus = true }),
    }
  `);
}

export function luaDisableWidgetRulesCommand(): string {
  return evalCommand(disableLua());
}

function size(n: number): number {
  return Math.max(1, Math.round(n));
}

/** Resize one widget window. A lookup that finds nothing does nothing (never the active window). */
export function luaWidgetResizeCommand(overlayId: string, width: number, height: number): string {
  const title = escapeLua(widgetInitialTitle(overlayId));
  return evalCommand(
    `local w for _, x in ipairs(hl.get_windows()) do if x.initial_title == "${title}" then w = x end end if not w then return end ` +
      `hl.dispatch(hl.dsp.window.resize({ x = ${size(width)}, y = ${size(height)}, window = w }))`,
  );
}

function regexEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function legacyWidgetResizeCommand(overlayId: string, width: number, height: number): string {
  return `dispatch resizewindowpixel exact ${size(width)} ${size(height)},initialtitle:^(${regexEscape(widgetInitialTitle(overlayId))})$`;
}

/** Sends the rule and resize commands, in whichever dialect the running Hyprland speaks. */
export class WidgetWindowControl {
  private parser: HyprParser | undefined;
  private rulesSent = false;

  constructor(
    private readonly transport: HyprTransport,
    private readonly log: BackendLogger,
  ) {}

  /**
   * (Re-)register the float/pin rule. Sent before every widget window opens: cheap, it replaces the
   * previous registration, and a `hyprctl reload` in between would otherwise have dropped it.
   */
  async ensureRules(): Promise<void> {
    try {
      if (this.parser !== 'lua') {
        const res = await this.transport.request(batch(legacyWidgetRuleCommands(await this.keyword())));
        if (!isLuaParserResponse(res)) {
          this.parser = 'legacy';
          if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] widget window rules answered: ${res.trim()}`);
          this.rulesSent = true;
          return;
        }
        this.parser = 'lua';
      }
      const res = await this.transport.request(luaWidgetRulesCommand());
      if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] widget window rules answered: ${res.trim()}`);
      this.rulesSent = true;
    } catch (err) {
      this.log.warn?.('[display:widgets] could not register the widget window rules; widgets may tile', err);
    }
  }

  async resize(overlayId: string, width: number, height: number): Promise<void> {
    try {
      if (this.parser === undefined) await this.ensureRules();
      const command = this.parser === 'lua' ? luaWidgetResizeCommand(overlayId, width, height) : legacyWidgetResizeCommand(overlayId, width, height);
      const res = await this.transport.request(command);
      if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] resize of ${overlayId} answered: ${res.trim()}`);
    } catch (err) {
      this.log.warn?.(`[display:widgets] resize of ${overlayId} failed`, err);
    }
  }

  /** Drop the rule again on shutdown (Lua only: legacy keywords last until the next reload anyway). */
  async dispose(): Promise<void> {
    if (!this.rulesSent || this.parser !== 'lua') return;
    try {
      await this.transport.request(luaDisableWidgetRulesCommand());
    } catch (err) {
      this.log.debug?.('[display:widgets] could not drop the widget window rules', err);
    }
  }

  private async keyword(): Promise<RuleKeyword> {
    try {
      return ruleKeyword(parseHyprVersion(await this.transport.request('j/version')));
    } catch {
      return ruleKeyword(undefined);
    }
  }
}
