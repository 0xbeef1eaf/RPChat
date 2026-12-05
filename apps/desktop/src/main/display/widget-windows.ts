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
import { escapeLua, evalCommand, isLuaParserResponse, luaMoveWindowCommand } from './hypr-lua.js';
import type { HyprParser } from './hypr-lua.js';
import type { MonitorInfo } from '@rp/shared';
import type { HyprClientJson, HyprMonitorJson, HyprTransport, RuleKeyword } from './hyprland.js';
import { batch, isOkResponse, normalizeAddress, parseHyprVersion, parseMonitors, ruleKeyword } from './hyprland.js';
import type { Bounds } from './placement.js';

/** Class (Wayland app id) of every widget window; `WINDOW_APP_ID` in native/overlay-wlr. */
export const WIDGET_WINDOW_CLASS = 'rp-widget';
export const WIDGET_WINDOW_CLASS_MATCH = `^(${WIDGET_WINDOW_CLASS})$`;
/** Lua global holding our widget rule handle, so re-registering replaces it. */
export const WIDGET_RULES_GLOBAL = '__rp_widget_rules';
export const WIDGET_RULE_NAME = 'rpchat-widgets';

/** Lua global: per-widget placement rules by overlay id, so a widget's rule can be replaced and dropped. */
export const WIDGET_PLACE_GLOBAL = '__rp_widget_places';

/** How far (px) a window may be from where we put it and still count as "not moved by the user". */
export const PLACED_TOLERANCE_PX = 4;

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

function initialTitleMatch(overlayId: string): string {
  return `^(${regexEscape(widgetInitialTitle(overlayId))})$`;
}

/**
 * Where a widget window should map: the monitor (by connector name) and the position relative to
 * that monitor's origin — a rule's `move` is monitor-local, unlike the `move` dispatcher.
 */
export interface WidgetMapPlacement {
  monitor: string;
  x: number;
  y: number;
}

/**
 * A rule that puts one widget window on its monitor at its position as it maps (no jump from where
 * Hyprland would have put it), replacing that widget's earlier rule.
 */
export function luaWidgetPlaceRuleCommand(overlayId: string, at: WidgetMapPlacement): string {
  const key = escapeLua(overlayId);
  return evalCommand(
    `_G.${WIDGET_PLACE_GLOBAL} = _G.${WIDGET_PLACE_GLOBAL} or {} ` +
      `local old = _G.${WIDGET_PLACE_GLOBAL}["${key}"] if old then pcall(function() old:set_enabled(false) end) end ` +
      `_G.${WIDGET_PLACE_GLOBAL}["${key}"] = hl.window_rule({ name = "${escapeLua(`${WIDGET_RULE_NAME}-${overlayId}`)}", match = { initial_title = "${escapeLua(initialTitleMatch(overlayId))}" }, monitor = "${escapeLua(at.monitor)}", move = "${Math.round(at.x)} ${Math.round(at.y)}" })`,
  );
}

export function luaDropWidgetPlaceRuleCommand(overlayId: string): string {
  const key = escapeLua(overlayId);
  return evalCommand(
    `if _G.${WIDGET_PLACE_GLOBAL} and _G.${WIDGET_PLACE_GLOBAL}["${key}"] then pcall(function() _G.${WIDGET_PLACE_GLOBAL}["${key}"]:set_enabled(false) end) _G.${WIDGET_PLACE_GLOBAL}["${key}"] = nil end`,
  );
}

export function legacyWidgetPlaceRuleCommands(overlayId: string, at: WidgetMapPlacement, keyword: RuleKeyword = 'windowrule'): string[] {
  const match = `initialtitle:${initialTitleMatch(overlayId)}`;
  return [`keyword ${keyword} monitor ${at.monitor},${match}`, `keyword ${keyword} move ${Math.round(at.x)} ${Math.round(at.y)},${match}`];
}

/** A monitor as widget placement needs it: its work area (below bars) and its origin. */
export interface WidgetMonitorFrame {
  /** The usable area, in global logical px: what positions are resolved against. */
  work: MonitorInfo;
  /** The monitor's top-left corner (global logical px): what a rule's `move` is relative to. */
  origin: { x: number; y: number };
}

/** Pure: the frame of the monitor named `name` in a `j/monitors` answer. */
export function monitorFrame(raw: HyprMonitorJson[], name: string): WidgetMonitorFrame | undefined {
  const usable = raw.filter((m) => !m.disabled);
  const index = usable.findIndex((m) => m.name === name);
  const m = usable[index];
  const work = parseMonitors(usable)[index];
  if (!m || !work) return undefined;
  return { work, origin: { x: m.x, y: m.y } };
}

/** Move a window found by address (after a resize, to keep its anchored corner where it was). */
export function widgetMoveCommand(parser: HyprParser, address: string, x: number, y: number): string {
  if (parser === 'lua') return luaMoveWindowCommand(address, { x, y }) as string;
  return `dispatch movewindowpixel exact ${Math.round(x)} ${Math.round(y)},address:${address}`;
}

/** Whether a window still sits where we placed it (the user has not dragged it away). */
export function stillPlaced(client: Pick<HyprClientJson, 'at'>, placed: Pick<Bounds, 'x' | 'y'>): boolean {
  const at = client.at;
  if (!at) return false;
  return Math.abs(at[0] - placed.x) <= PLACED_TOLERANCE_PX && Math.abs(at[1] - placed.y) <= PLACED_TOLERANCE_PX;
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
  private readonly placeRules = new Set<string>();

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
      // Lua first: a Lua config takes `eval` and refuses `keyword`, but over the socket that refusal
      // is a bare "unknown request" (only the hyprctl CLI words it as "non-legacy parser"), which
      // reads the same as a typo. A Hyprland older than the Lua configs does not know `eval` at all,
      // so an `eval` that is not accepted is what sends us to the legacy keywords.
      if (this.parser !== 'legacy') {
        const res = await this.transport.request(luaWidgetRulesCommand());
        if (isOkResponse(res)) {
          this.parser = 'lua';
          this.rulesSent = true;
          return;
        }
        if (this.parser === 'lua') {
          this.log.warn?.(`[display:widgets] widget window rules answered: ${res.trim()}`);
          return;
        }
        this.log.debug?.(`[display:widgets] eval answered "${res.trim()}"; using legacy window rules`);
      }
      const res = await this.transport.request(batch(legacyWidgetRuleCommands(await this.keyword())));
      if (isLuaParserResponse(res)) {
        // A CLI transport relays the hyprctl wording; Lua it is after all.
        this.parser = 'lua';
        this.log.warn?.(`[display:widgets] widget window rules: Hyprland wants Lua but refused the Lua rule`);
        return;
      }
      this.parser = 'legacy';
      if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] widget window rules answered: ${res.trim()}`);
      this.rulesSent = true;
    } catch (err) {
      this.log.warn?.('[display:widgets] could not register the widget window rules; widgets may tile', err);
    }
  }

  /** The work area and origin of the monitor named `name`, from Hyprland. */
  async frame(name: string): Promise<WidgetMonitorFrame | undefined> {
    try {
      const raw = JSON.parse(await this.transport.request('j/monitors')) as HyprMonitorJson[];
      return Array.isArray(raw) ? monitorFrame(raw, name) : undefined;
    } catch (err) {
      this.log.debug?.('[display:widgets] j/monitors unavailable for widget placement', err);
      return undefined;
    }
  }

  /** Have the widget window map at `at`. Call after `ensureRules` and before the window is shown. */
  async placeOnMap(overlayId: string, at: WidgetMapPlacement): Promise<void> {
    try {
      if (this.parser === undefined) await this.ensureRules();
      const command = this.parser === 'lua' ? luaWidgetPlaceRuleCommand(overlayId, at) : batch(legacyWidgetPlaceRuleCommands(overlayId, at, await this.keyword()));
      const res = await this.transport.request(command);
      if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] placement rule for ${overlayId} answered: ${res.trim()}`);
      this.placeRules.add(overlayId);
    } catch (err) {
      this.log.warn?.(`[display:widgets] placement rule for ${overlayId} failed; it opens where Hyprland puts it`, err);
    }
  }

  /** Forget a closed widget's placement rule (Lua; a legacy rule only matches that widget's title anyway). */
  async forget(overlayId: string): Promise<void> {
    if (!this.placeRules.delete(overlayId) || this.parser !== 'lua') return;
    try {
      await this.transport.request(luaDropWidgetPlaceRuleCommand(overlayId));
    } catch (err) {
      this.log.debug?.(`[display:widgets] could not drop the placement rule for ${overlayId}`, err);
    }
  }

  /** The widget's window as Hyprland lists it, if it is mapped. */
  async find(overlayId: string): Promise<HyprClientJson | undefined> {
    try {
      const clients = JSON.parse(await this.transport.request('j/clients')) as HyprClientJson[];
      const title = widgetInitialTitle(overlayId);
      return Array.isArray(clients) ? clients.find((c) => c.initialTitle === title) : undefined;
    } catch (err) {
      this.log.debug?.(`[display:widgets] client lookup for ${overlayId} failed`, err);
      return undefined;
    }
  }

  /**
   * Resize the widget window. With `reanchor`, a window still where `placed` put it (the user has
   * not moved it) is moved to `reanchor` as well, so a widget anchored to a corner stays there.
   */
  async resize(overlayId: string, width: number, height: number, placed?: Pick<Bounds, 'x' | 'y'>, reanchor?: Pick<Bounds, 'x' | 'y'>): Promise<boolean> {
    try {
      if (this.parser === undefined) await this.ensureRules();
      const parser = this.parser ?? 'legacy';
      const client = placed && reanchor ? await this.find(overlayId) : undefined;
      const command = parser === 'lua' ? luaWidgetResizeCommand(overlayId, width, height) : legacyWidgetResizeCommand(overlayId, width, height);
      const res = await this.transport.request(command);
      if (!isOkResponse(res)) this.log.warn?.(`[display:widgets] resize of ${overlayId} answered: ${res.trim()}`);
      if (client && placed && reanchor && stillPlaced(client, placed) && (reanchor.x !== placed.x || reanchor.y !== placed.y)) {
        const moved = await this.transport.request(widgetMoveCommand(parser, normalizeAddress(client.address), reanchor.x, reanchor.y));
        if (isOkResponse(moved)) return true;
        this.log.warn?.(`[display:widgets] re-anchoring ${overlayId} answered: ${moved.trim()}`);
      }
    } catch (err) {
      this.log.warn?.(`[display:widgets] resize of ${overlayId} failed`, err);
    }
    return false;
  }

  /** Drop the rules again on shutdown (Lua only: legacy keywords last until the next reload anyway). */
  async dispose(): Promise<void> {
    if (this.parser !== 'lua') return;
    for (const id of [...this.placeRules]) await this.forget(id);
    if (!this.rulesSent) return;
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
