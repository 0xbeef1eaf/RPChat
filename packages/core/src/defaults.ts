import { DEFAULT_RUN_LIMITS, DEFAULT_SETTINGS, clampChatZoom, clampToyMaxDuration, clampToyMaxStrength, clampVideoGenSettings, clampVisionMaxImagePx, mergeLegacyModuleAllow } from '@rp/shared';
import type { AppSettings, CommandTemplates, RunLimits } from '@rp/shared';

/** A fresh, fully populated `AppSettings` (deep copies of the defaults). */
export function defaultSettings(): AppSettings {
  const { runLimits, media, ...rest } = DEFAULT_SETTINGS;
  return {
    ...rest,
    providers: [],
    vision: { ...rest.vision },
    images: { ...rest.images },
    videos: { ...rest.videos },
    toys: { ...rest.toys },
    companion: { ...rest.companion },
    runLimits: { ...(runLimits ?? DEFAULT_RUN_LIMITS) },
    media: { maxConcurrent: { ...media.maxConcurrent }, maxQueued: { ...media.maxQueued } },
  };
}

/** Merge a stored/partial settings object onto the defaults (run limits merged field by field). */
/** `contextTokenBudget` default before the abridged SDK index; migrated on load. */
export const LEGACY_CONTEXT_TOKEN_BUDGET = 24_000;
/** `history.keepActionDetailFor` default before it became 0; migrated on load. */
export const LEGACY_KEEP_ACTION_DETAIL_FOR = 2;
/** `history.compressAboveTokens` default before it was derived from the budget; migrated on load. */
export const LEGACY_COMPRESS_ABOVE_TOKENS = 6_000;

export function mergeSettings(stored: Partial<AppSettings> | undefined, base: AppSettings = defaultSettings()): AppSettings {
  if (!stored) return base;
  const runLimits: RunLimits = { ...base.runLimits, ...(stored.runLimits ?? {}) };
  const merged: AppSettings = { ...base, ...stored, runLimits };
  if (!Array.isArray(merged.providers)) merged.providers = [];
  // Every read goes through here, so a value from an older build or a hand-edited file cannot
  // leave the chat unreadably small or large.
  merged.chatZoom = clampChatZoom(merged.chatZoom);
  // The 24k default of early builds left almost no room for the transcript; move it to the current default.
  if (stored.contextTokenBudget === LEGACY_CONTEXT_TOKEN_BUDGET) merged.contextTokenBudget = base.contextTokenBudget;
  // Nested records are merged per key so a patch of one entry keeps the others. Command templates
  // are also filtered to the known names so keys from older versions (e.g. the removed input
  // templates) are dropped instead of carried along forever.
  if (stored.commandTemplates && typeof stored.commandTemplates === 'object') {
    merged.commandTemplates = { ...base.commandTemplates };
    for (const name of Object.keys(base.commandTemplates) as Array<keyof CommandTemplates>) {
      const tpl = (stored.commandTemplates as Partial<CommandTemplates>)[name];
      if (tpl && typeof tpl === 'object') merged.commandTemplates[name] = tpl;
    }
  }
  if (stored.memory && typeof stored.memory === 'object') {
    merged.memory = { ...base.memory, ...stored.memory };
  }
  if (stored.history && typeof stored.history === 'object') {
    merged.history = { ...base.history, ...stored.history };
    // Early builds defaulted to re-sending the last two turns' tool calls; that overloads smaller models.
    if (stored.history.keepActionDetailFor === LEGACY_KEEP_ACTION_DETAIL_FOR) merged.history.keepActionDetailFor = base.history.keepActionDetailFor;
    // 6000 was an absolute threshold that fired at a fraction of a 64k budget; move it back to auto.
    if (stored.history.compressAboveTokens === LEGACY_COMPRESS_ABOVE_TOKENS) merged.history.compressAboveTokens = base.history.compressAboveTokens;
  }
  if (stored.autonomy && typeof stored.autonomy === 'object') {
    merged.autonomy = { ...base.autonomy, ...stored.autonomy };
  }
  // The desktop voice engine's settings (`voice`), from before speech moved to the server.
  delete (merged as { voice?: unknown }).voice;
  if (stored.senses && typeof stored.senses === 'object') merged.senses = { ...base.senses, ...stored.senses };
  if (stored.web && typeof stored.web === 'object') merged.web = { ...base.web, ...stored.web };
  if (stored.desktop && typeof stored.desktop === 'object') merged.desktop = { ...base.desktop, ...stored.desktop };
  if (stored.browser && typeof stored.browser === 'object') {
    // `trustedExtensionIds` is gone: the app only talks to the extension it supplies.
    const { trustedExtensionIds: _gone, ...browser } = stored.browser as AppSettings['browser'] & { trustedExtensionIds?: unknown };
    merged.browser = { ...base.browser, ...browser };
  }
  // Two levels deep, so a patch of one kind's cap keeps the other five numbers.
  if (stored.media && typeof stored.media === 'object') {
    merged.media = {
      maxConcurrent: { ...base.media.maxConcurrent, ...(stored.media.maxConcurrent ?? {}) },
      maxQueued: { ...base.media.maxQueued, ...(stored.media.maxQueued ?? {}) },
    };
  }
  // The removed outside messaging channels: an older file's `messaging` key (and any service
  // tokens in it) is dropped rather than carried along.
  delete (merged as { messaging?: unknown }).messaging;
  if (stored.updates && typeof stored.updates === 'object') merged.updates = { ...base.updates, ...stored.updates };
  if (stored.debug && typeof stored.debug === 'object') merged.debug = { ...base.debug, ...stored.debug };
  if (stored.vision && typeof stored.vision === 'object') merged.vision = { ...base.vision, ...stored.vision };
  else if (!merged.vision || typeof merged.vision !== 'object') merged.vision = { ...base.vision };
  merged.vision = { ...merged.vision, maxImagePx: clampVisionMaxImagePx(merged.vision.maxImagePx) };
  merged.images = stored.images && typeof stored.images === 'object' ? { ...base.images, ...stored.images } : { ...base.images };
  merged.stash = mergeStash(stored.stash, base.stash);
  merged.videos = clampVideoGenSettings(stored.videos);
  const storedToys = stored.toys && typeof stored.toys === 'object' ? stored.toys : undefined;
  // The caps are safety limits: a hand-edited file must not be able to lift them out of range.
  // Legacy desktop-Intiface fields (enabled, connection, serverUrl, pairedDevices) are dropped.
  merged.toys = {
    maxStrength: clampToyMaxStrength(storedToys?.maxStrength ?? base.toys.maxStrength),
    maxDurationMs: clampToyMaxDuration(storedToys?.maxDurationMs ?? base.toys.maxDurationMs),
  };
  if (stored.companion && typeof stored.companion === 'object') merged.companion = { ...base.companion, ...stored.companion };
  else if (!merged.companion || typeof merged.companion !== 'object') merged.companion = { ...base.companion };
  if (stored.permissions && typeof stored.permissions === 'object') {
    // `functionAllow` is replaced, not merged: the map only holds decisions that differ from "on",
    // so switching a function back on has to be able to take its key out again.
    // Permissions were per module before they were per function, under `moduleAllow`; its keys are
    // exactly what a module-level entry is now, so an older settings file keeps its decisions.
    const legacy = (stored.permissions as { moduleAllow?: Record<string, boolean> }).moduleAllow;
    const functionAllow = stored.permissions.functionAllow ?? base.permissions.functionAllow;
    const characterAllow = stored.permissions.characterAllow ?? base.permissions.characterAllow;
    merged.permissions = {
      ...base.permissions,
      ...stored.permissions,
      functionAllow: mergeLegacyModuleAllow(functionAllow, legacy),
      ...(characterAllow !== undefined ? { characterAllow } : {}),
    };
    delete (merged.permissions as { moduleAllow?: unknown }).moduleAllow;
  }
  return merged;
}

/** Stash settings from a stored file: known fields only; a missing deny list is the default one. */
function mergeStash(raw: unknown, base: AppSettings['stash']): AppSettings['stash'] {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Partial<AppSettings['stash']>) : {};
  return {
    enabled: typeof s.enabled === 'boolean' ? s.enabled : base.enabled,
    url: typeof s.url === 'string' && s.url.trim().length > 0 ? s.url.trim() : base.url,
    deny: Array.isArray(s.deny) ? [...new Set(s.deny.filter((d): d is string => typeof d === 'string').map((d) => d.trim().toLowerCase()).filter((d) => d.length > 0))].slice(0, 500) : [...base.deny],
  };
}
