/**
 * Pure policy parser and application helpers shared by the server (authoritative policy holder)
 * and clients (applying pushed policy & restrictions locally).
 */
import { ANY_PACK, EXTENSION_ID_RE, normaliseFetchPattern } from './browser.js';
import { COMPANION_DEVICE_OWNER_KEYS, COMPANION_POLICY_SETTINGS, type CompanionPolicy } from './companion-policy.js';
import { RpError } from './errors.js';
import { parseFunctionKey } from './permissions.js';
import { RESTART_COUNTDOWN_MAX_SECONDS, RESTART_COUNTDOWN_MIN_SECONDS, UNLIMITED, capOf, type AppSettings } from './settings.js';
import {
  APP_ALLOW_KEYS,
  APP_REQUIRE_KEYS,
  DEFAULT_APP_RESTRICTIONS,
  GUARD_COMPOSITOR_IPC,
  GUARD_IPC_GUARD,
  GUARD_MODES,
  GUARD_PLUGIN_SOURCES,
  GUARD_SHELLS,
  type AppPolicy,
  type AppRestrictions,
  type GuardPolicy,
  type GuardShell,
  type ManagedSettingsPaths,
  type PackSource,
  type PacksPolicy,
  type PolicyFetchOrigin,
  type PolicyFile,
  type PolicyLock,
  type RemotePolicy,
} from './system.js';

const AUTONOMY_KEYS = ['maxSelfWakesPerHour', 'maxConsecutiveSelfWakes', 'maxTimersPerSession', 'minRepeatIntervalMs', 'minDelayMs'] as const;
const MEMORY_KEYS = ['enabled', 'semanticRanking', 'consolidateEveryTurns', 'maxEntriesPerCharacter', 'promptBudgetTokens'] as const;
const SENSES_KEYS = ['includeInPrompt', 'watchDirs', 'calendarSources', 'pollMs', 'idleThresholdMs', 'appIdleThresholdMs'] as const;
const SENSES_TIMINGS = { pollMs: 1000, idleThresholdMs: 10_000, appIdleThresholdMs: 10_000 } as const;
const UPDATES_FLAGS = ['automatic', 'forceRestart', 'enabled', 'allowDowngrade', 'updateServer', 'updateClients'] as const;
const UPDATES_MANAGED_KEYS = [
  'automatic',
  'checkIntervalHours',
  'forceRestart',
  'restartCountdownSeconds',
  'applyMode',
  'windowStart',
  'windowEnd',
  'updateServer',
  'updateClients',
  'enabled',
] as const;
const UPDATES_APPLY_MODES = new Set(['immediate', 'window', 'manual']);
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const RUN_LIMITS = { timeoutMs: 100, cpuMs: 50, memoryBytes: 8 * 1024 * 1024, maxHostCalls: 1, maxLogBytes: 1024, maxResultBytes: 1024 } as const;
const RUN_LIMIT_KEYS = Object.keys(RUN_LIMITS) as Array<keyof typeof RUN_LIMITS>;
const DEBUG_KEYS = ['showModelTraffic'] as const;
const WINDOW_KEYS = ['closeToTray', 'mediaAlwaysOnTop'] as const;
const BROWSER_KEYS = ['allowBlocking', 'allowEval', 'allowHistory', 'autoLaunch'] as const;
/** A pack id as `settings.browser.fetchOrigins` names it: `*` (every pack) or a pack id. */
const FETCH_PACK_RE = /^[a-z0-9._-]{1,64}$/;
const MEDIA_SIDES = ['maxConcurrent', 'maxQueued'] as const;
const MEDIA_KINDS = ['image', 'video', 'audio'] as const;
const BACKENDS = new Set(['auto', 'electron', 'hyprland']);
const MEMORY_LIMIT_KEYS: ReadonlySet<string> = new Set(['maxEntriesPerCharacter', 'promptBudgetTokens']);

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isLimit(v: unknown): v is number {
  return isNumber(v) && (v >= 0 || v === UNLIMITED);
}

function stringList(v: unknown, what: string, problems: string[]): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) {
    problems.push(`${what} must be an array of strings`);
    return undefined;
  }
  return v as string[];
}

/**
 * `settings.browser.fetchOrigins`: `{ packId, origin }` entries, `packId` a pack id or `*`, `origin`
 * a site or pattern as Settings → Browser takes it (normalised, so `example.com` is stored as
 * `https://example.com`). Undefined after reporting a problem.
 */
function parsePolicyFetchOrigins(v: unknown, problems: string[]): PolicyFetchOrigin[] | undefined {
  const what = 'settings.browser.fetchOrigins';
  if (!Array.isArray(v)) {
    problems.push(`${what} must be an array of { packId, origin }`);
    return undefined;
  }
  const out: PolicyFetchOrigin[] = [];
  let ok = true;
  v.forEach((e, i) => {
    const r = e && typeof e === 'object' && !Array.isArray(e) ? (e as Record<string, unknown>) : undefined;
    const packId = r?.['packId'];
    const origin = typeof r?.['origin'] === 'string' ? normaliseFetchPattern(r['origin']) : undefined;
    if (typeof packId !== 'string' || (packId !== ANY_PACK && !FETCH_PACK_RE.test(packId))) {
      problems.push(`${what}[${i}].packId must be a pack id or "*" for every pack`);
      ok = false;
    } else if (!origin) {
      problems.push(`${what}[${i}].origin must be a site such as "example.com", a pattern such as "*.example.com", or "*" for every website`);
      ok = false;
    } else if (r?.['approvedAt'] !== undefined && typeof r['approvedAt'] !== 'string') {
      problems.push(`${what}[${i}].approvedAt must be a string`);
      ok = false;
    } else if (!out.some((o) => o.packId === packId && o.origin === origin)) {
      out.push({ packId, origin, ...(typeof r?.['approvedAt'] === 'string' ? { approvedAt: r['approvedAt'] } : {}) });
    }
  });
  return ok ? out : undefined;
}

/** Validate the shape of a policy JSON document; unknown keys are ignored, wrong types rejected. */
export function parsePolicy(json: unknown): PolicyFile {
  const problems: string[] = [];
  const raw = json && typeof json === 'object' && !Array.isArray(json) ? (json as Record<string, unknown>) : undefined;
  if (!raw) throw new RpError('INVALID_ARGUMENT', 'policy must be a JSON object');
  if (raw.version !== 1) problems.push('version must be 1');
  const out: PolicyFile = { version: 1 };
  if (typeof raw.managedBy === 'string') out.managedBy = raw.managedBy.slice(0, 200);
  const s = raw.settings && typeof raw.settings === 'object' ? (raw.settings as Record<string, unknown>) : undefined;
  if (s) {
    const settings: NonNullable<PolicyFile['settings']> = {};
    if (s.autonomy && typeof s.autonomy === 'object') {
      const a: Partial<AppSettings['autonomy']> = {};
      for (const k of AUTONOMY_KEYS) {
        const v = (s.autonomy as Record<string, unknown>)[k];
        if (v === undefined) continue;
        if (isLimit(v)) a[k] = v === UNLIMITED && k.startsWith('min') ? 0 : Math.round(v);
        else problems.push(`settings.autonomy.${k} must be a non-negative number, or -1 for unlimited`);
      }
      settings.autonomy = a;
    }
    if (s.maxInputLockMs !== undefined) {
      if (isNumber(s.maxInputLockMs) && (s.maxInputLockMs >= 1000 || s.maxInputLockMs === UNLIMITED)) settings.maxInputLockMs = Math.round(s.maxInputLockMs);
      else problems.push('settings.maxInputLockMs must be a number ≥ 1000, or -1 for unlimited');
    }
    if (s.permissions && typeof s.permissions === 'object') {
      const rawPerms = s.permissions as { functionAllow?: unknown; moduleAllow?: unknown };
      const maps: Record<string, boolean> = {};
      let any = false;
      for (const key of ['moduleAllow', 'functionAllow'] as const) {
        const allow = rawPerms[key];
        if (allow === undefined) continue;
        if (allow && typeof allow === 'object' && !Array.isArray(allow) && Object.values(allow as object).every((v) => typeof v === 'boolean')) {
          Object.assign(maps, allow as Record<string, boolean>);
          any = true;
        } else problems.push(`settings.permissions.${key} must map "module" or "module.function" keys to booleans`);
      }
      if (any) settings.permissions = { functionAllow: maps };
    }
    if (s.web && typeof s.web === 'object') {
      const list = stringList((s.web as { allowlist?: unknown }).allowlist, 'settings.web.allowlist', problems);
      if (list) settings.web = { allowlist: list };
    }
    if (s.desktop && typeof s.desktop === 'object') {
      const list = stringList((s.desktop as { launchAllowlist?: unknown }).launchAllowlist, 'settings.desktop.launchAllowlist', problems);
      if (list) settings.desktop = { launchAllowlist: list };
    }
    if (s.memory && typeof s.memory === 'object') {
      const m: Partial<AppSettings['memory']> = {};
      for (const k of MEMORY_KEYS) {
        const v = (s.memory as Record<string, unknown>)[k];
        if (v === undefined) continue;
        if (k === 'enabled' || k === 'semanticRanking') {
          if (typeof v === 'boolean') m[k] = v;
          else problems.push(`settings.memory.${k} must be a boolean`);
        } else if (isNumber(v) && (v >= 0 || (v === UNLIMITED && MEMORY_LIMIT_KEYS.has(k)))) m[k] = Math.round(v);
        else problems.push(`settings.memory.${k} must be a non-negative number${MEMORY_LIMIT_KEYS.has(k) ? ', or -1 for unlimited' : ''}`);
      }
      settings.memory = m;
    }
    if (s.senses && typeof s.senses === 'object') {
      const se: NonNullable<NonNullable<PolicyFile['settings']>['senses']> = {};
      const raw2 = s.senses as Record<string, unknown>;
      if (raw2.includeInPrompt !== undefined) {
        if (typeof raw2.includeInPrompt === 'boolean') se.includeInPrompt = raw2.includeInPrompt;
        else problems.push('settings.senses.includeInPrompt must be a boolean');
      }
      const wd = stringList(raw2.watchDirs, 'settings.senses.watchDirs', problems);
      if (wd) se.watchDirs = wd;
      const cs = stringList(raw2.calendarSources, 'settings.senses.calendarSources', problems);
      if (cs) se.calendarSources = cs;
      for (const [k, floor] of Object.entries(SENSES_TIMINGS) as Array<[keyof typeof SENSES_TIMINGS, number]>) {
        const v = raw2[k];
        if (v === undefined) continue;
        if (isNumber(v) && v >= floor) se[k] = Math.round(v);
        else problems.push(`settings.senses.${k} must be a number ≥ ${floor}`);
      }
      settings.senses = se;
    }
    if (s.displayBackend !== undefined) {
      if (typeof s.displayBackend === 'string' && BACKENDS.has(s.displayBackend)) settings.displayBackend = s.displayBackend as AppSettings['displayBackend'];
      else problems.push('settings.displayBackend must be auto, electron or hyprland');
    }
    if (s.updates && typeof s.updates === 'object') {
      const u: NonNullable<NonNullable<PolicyFile['settings']>['updates']> = {};
      for (const k of UPDATES_FLAGS) {
        const v = (s.updates as Record<string, unknown>)[k];
        if (v === undefined) continue;
        if (typeof v === 'boolean') u[k] = v;
        else problems.push(`settings.updates.${k} must be a boolean`);
      }
      const hours = (s.updates as Record<string, unknown>).checkIntervalHours;
      if (hours !== undefined) {
        if (isNumber(hours) && hours >= 1) u.checkIntervalHours = Math.round(hours);
        else problems.push('settings.updates.checkIntervalHours must be a number ≥ 1');
      }
      const countdown = (s.updates as Record<string, unknown>).restartCountdownSeconds;
      if (countdown !== undefined) {
        if (isNumber(countdown) && countdown >= RESTART_COUNTDOWN_MIN_SECONDS && countdown <= RESTART_COUNTDOWN_MAX_SECONDS) u.restartCountdownSeconds = Math.round(countdown);
        else problems.push(`settings.updates.restartCountdownSeconds must be a number from ${RESTART_COUNTDOWN_MIN_SECONDS} to ${RESTART_COUNTDOWN_MAX_SECONDS}`);
      }
      const applyMode = (s.updates as Record<string, unknown>).applyMode;
      if (applyMode !== undefined) {
        if (typeof applyMode === 'string' && UPDATES_APPLY_MODES.has(applyMode)) u.applyMode = applyMode as 'immediate' | 'window' | 'manual';
        else problems.push('settings.updates.applyMode must be immediate, window or manual');
      }
      for (const wk of ['windowStart', 'windowEnd'] as const) {
        const wv = (s.updates as Record<string, unknown>)[wk];
        if (wv === undefined) continue;
        if (typeof wv === 'string' && HHMM_RE.test(wv)) u[wk] = wv;
        else problems.push(`settings.updates.${wk} must be HH:MM (00:00–23:59)`);
      }
      settings.updates = u;
    }
    if (s.browser && typeof s.browser === 'object') {
      const b: NonNullable<NonNullable<PolicyFile['settings']>['browser']> = {};
      const raw3 = s.browser as Record<string, unknown>;
      for (const k of BROWSER_KEYS) {
        const v = raw3[k];
        if (v === undefined) continue;
        if (typeof v === 'boolean') b[k] = v;
        else problems.push(`settings.browser.${k} must be a boolean`);
      }
      const ids = stringList(raw3['trustedExtensionIds'], 'settings.browser.trustedExtensionIds', problems);
      if (ids) {
        const bad = ids.filter((id) => !EXTENSION_ID_RE.test(id));
        if (bad.length > 0) problems.push(`settings.browser.trustedExtensionIds: ${bad.map((id) => JSON.stringify(id)).join(', ')} is not an extension id (32 letters a–p)`);
        else b.trustedExtensionIds = [...new Set(ids)];
      }
      if (raw3['fetchOrigins'] !== undefined) {
        const origins = parsePolicyFetchOrigins(raw3['fetchOrigins'], problems);
        if (origins) b.fetchOrigins = origins;
      }
      settings.browser = b;
    }
    if (s.media && typeof s.media === 'object') {
      const m: NonNullable<NonNullable<PolicyFile['settings']>['media']> = {};
      for (const side of MEDIA_SIDES) {
        const raw4 = (s.media as Record<string, unknown>)[side];
        if (raw4 === undefined) continue;
        if (!raw4 || typeof raw4 !== 'object' || Array.isArray(raw4)) {
          problems.push(`settings.media.${side} must be an object`);
          continue;
        }
        const limits: Record<string, number> = {};
        for (const kind of MEDIA_KINDS) {
          const v = (raw4 as Record<string, unknown>)[kind];
          if (v === undefined) continue;
          if (isLimit(v)) limits[kind] = Math.round(v);
          else problems.push(`settings.media.${side}.${kind} must be a non-negative number, or -1 for unlimited`);
        }
        m[side] = limits;
      }
      settings.media = m;
    }
    if (s.runLimits !== undefined) {
      if (!s.runLimits || typeof s.runLimits !== 'object' || Array.isArray(s.runLimits)) problems.push('settings.runLimits must be an object');
      else {
        const r: Partial<AppSettings['runLimits']> = {};
        for (const k of RUN_LIMIT_KEYS) {
          const v = (s.runLimits as Record<string, unknown>)[k];
          if (v === undefined) continue;
          if (isNumber(v) && v >= RUN_LIMITS[k]) r[k] = Math.round(v);
          else problems.push(`settings.runLimits.${k} must be a number ≥ ${RUN_LIMITS[k]}`);
        }
        settings.runLimits = r;
      }
    }
    if (s.debug !== undefined) {
      if (!s.debug || typeof s.debug !== 'object' || Array.isArray(s.debug)) problems.push('settings.debug must be an object');
      else {
        const d: Partial<AppSettings['debug']> = {};
        for (const k of DEBUG_KEYS) {
          const v = (s.debug as Record<string, unknown>)[k];
          if (v === undefined) continue;
          if (typeof v === 'boolean') d[k] = v;
          else problems.push(`settings.debug.${k} must be a boolean`);
        }
        settings.debug = d;
      }
    }
    for (const k of WINDOW_KEYS) {
      if (s[k] === undefined) continue;
      if (typeof s[k] === 'boolean') settings[k] = s[k] as boolean;
      else problems.push(`settings.${k} must be a boolean`);
    }
    out.settings = settings;
  }
  if (raw.inputLock && typeof raw.inputLock === 'object') {
    const il = raw.inputLock as Record<string, unknown>;
    const lock: NonNullable<PolicyFile['inputLock']> = {};
    if (il.maxDurationMs !== undefined) {
      if (isNumber(il.maxDurationMs) && (il.maxDurationMs >= 1000 || il.maxDurationMs === UNLIMITED)) lock.maxDurationMs = Math.round(il.maxDurationMs);
      else problems.push('inputLock.maxDurationMs must be a number ≥ 1000, or -1 for unlimited');
    }
    if (il.emergencyKey !== undefined) {
      if (typeof il.emergencyKey === 'string' && ['esc', 'f1', 'f12', 'pause'].includes(il.emergencyKey)) lock.emergencyKey = il.emergencyKey as 'esc';
      else problems.push('inputLock.emergencyKey must be esc, f1, f12 or pause');
    }
    if (il.emergencyHoldMs !== undefined) {
      if (isNumber(il.emergencyHoldMs) && il.emergencyHoldMs >= 500) lock.emergencyHoldMs = Math.round(il.emergencyHoldMs);
      else problems.push('inputLock.emergencyHoldMs must be a number ≥ 500');
    }
    if (il.enabled !== undefined) {
      if (typeof il.enabled === 'boolean') lock.enabled = il.enabled;
      else problems.push('inputLock.enabled must be a boolean');
    }
    out.inputLock = lock;
  }
  if (raw.app !== undefined) {
    if (!raw.app || typeof raw.app !== 'object' || Array.isArray(raw.app)) problems.push('app must be an object');
    else {
      const a = raw.app as Record<string, unknown>;
      const appBlock: NonNullable<PolicyFile['app']> = {};
      if (a.allowQuit !== undefined) {
        if (typeof a.allowQuit === 'boolean') appBlock.allowQuit = a.allowQuit;
        else problems.push('app.allowQuit must be a boolean');
      }
      if (a.users !== undefined) {
        if (Array.isArray(a.users) && a.users.length > 0 && a.users.every((u) => typeof u === 'string' && u.trim().length > 0)) appBlock.users = (a.users as string[]).map((u) => u.trim());
        else problems.push('app.users must be a non-empty array of user names');
      }
      for (const k of [...APP_ALLOW_KEYS, ...APP_REQUIRE_KEYS]) {
        const v = a[k];
        if (v === undefined) continue;
        if (typeof v === 'boolean') appBlock[k] = v;
        else problems.push(`app.${k} must be a boolean`);
      }
      out.app = appBlock;
    }
  }
  if (raw.dev !== undefined) {
    if (!raw.dev || typeof raw.dev !== 'object' || Array.isArray(raw.dev)) problems.push('dev must be an object');
    else {
      const d = raw.dev as Record<string, unknown>;
      const devBlock: NonNullable<PolicyFile['dev']> = {};
      for (const k of ['allow', 'devTools'] as const) {
        const v = d[k];
        if (v === undefined) continue;
        if (typeof v === 'boolean') devBlock[k] = v;
        else problems.push(`dev.${k} must be a boolean`);
      }
      out.dev = devBlock;
    }
  }
  if (raw.remote !== undefined) {
    const remote = parseRemote(raw.remote, problems);
    if (remote) out.remote = remote;
  }
  if (raw.packs !== undefined) {
    const packs = parsePacks(raw.packs, problems);
    if (packs) out.packs = packs;
  }
  if (raw.lock !== undefined) {
    const lock = parseLock(raw.lock, problems);
    if (lock) out.lock = lock;
  }
  if (raw.companion !== undefined) {
    const companion = parseCompanion(raw.companion, problems);
    if (companion) out.companion = companion;
  }
  if (raw.guard !== undefined) {
    const guard = parseGuard(raw.guard, problems);
    if (guard) out.guard = guard;
    const listed = (out.app?.users?.length ?? 0) > 0;
    if (guard && guard.mode !== undefined && guard.mode !== 'off' && !listed) problems.push("guard.mode needs app.users: the guard confines the listed users' sessions");
  }
  if (problems.length > 0) throw new RpError('INVALID_ARGUMENT', `Invalid policy file:\n${problems.join('\n')}`, { problems });
  return out;
}

export function parsePolicyUrl(value: unknown, what: string, problems: string[]): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    problems.push(`${what} must be a URL`);
    return undefined;
  }
  if (/[\s"\\]/.test(value) || /[\u0000-\u001f]/.test(value)) {
    problems.push(`${what} must not contain spaces, quotes or control characters`);
    return undefined;
  }
  if (/^https:\/\/./i.test(value)) return value;
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(value);
  if (loopback) return value;
  problems.push(`${what} must be an https:// URL (plain http is only allowed on 127.0.0.1)`);
  return undefined;
}

export function parseRemote(raw: unknown, problems: string[]): RemotePolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('remote must be an object');
    return undefined;
  }
  const r = raw as Record<string, unknown>;
  const url = parsePolicyUrl(r.url, 'remote.url', problems);
  if (url === undefined) return undefined;
  const out: RemotePolicy = { url };
  if (r.enabled !== undefined) {
    if (typeof r.enabled === 'boolean') out.enabled = r.enabled;
    else problems.push('remote.enabled must be a boolean');
  }
  if (r.intervalMinutes !== undefined) {
    if (isNumber(r.intervalMinutes) && r.intervalMinutes >= 5 && r.intervalMinutes <= 1440) out.intervalMinutes = Math.round(r.intervalMinutes);
    else problems.push('remote.intervalMinutes must be a number between 5 and 1440');
  }
  return out;
}

export function parsePacks(raw: unknown, problems: string[]): PacksPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('packs must be an object');
    return undefined;
  }
  const p = raw as Record<string, unknown>;
  const out: PacksPolicy = {};
  if (p.sources !== undefined) {
    if (!Array.isArray(p.sources) || p.sources.length > 64) {
      problems.push('packs.sources must be an array of at most 64 entries');
    } else {
      const sources: PackSource[] = [];
      const seen = new Set<string>();
      for (const entry of p.sources) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          problems.push('packs.sources entries must be objects');
          continue;
        }
        const e = entry as Record<string, unknown>;
        const id = typeof e.id === 'string' ? e.id : '';
        if (!/^[a-z0-9._-]{1,64}$/.test(id)) {
          problems.push(`packs.sources[].id must be a pack id (lower-case letters, digits, -, . and _); got ${JSON.stringify(e.id)}`);
          continue;
        }
        if (seen.has(id)) {
          problems.push(`packs.sources lists "${id}" twice`);
          continue;
        }
        seen.add(id);
        const url = parsePolicyUrl(e.url, `packs.sources[${id}].url`, problems);
        if (url === undefined) continue;
        const source: PackSource = { id, url };
        if (e.sha256 !== undefined) {
          if (typeof e.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(e.sha256)) source.sha256 = e.sha256.toLowerCase();
          else problems.push(`packs.sources[${id}].sha256 must be 64 hex characters`);
        }
        if (e.signature !== undefined) {
          if (typeof e.signature === 'string' && /^[A-Za-z0-9+/_-]{86,88}={0,2}$/.test(e.signature)) source.signature = e.signature;
          else problems.push(`packs.sources[${id}].signature must be a base64 Ed25519 signature`);
        }
        if (e.version !== undefined) {
          if (typeof e.version === 'string' && e.version.length > 0 && e.version.length <= 64) source.version = e.version;
          else problems.push(`packs.sources[${id}].version must be 1..64 characters`);
        }
        sources.push(source);
      }
      out.sources = sources;
    }
  }
  if (p.removeUnlisted !== undefined) {
    if (typeof p.removeUnlisted === 'boolean') out.removeUnlisted = p.removeUnlisted;
    else problems.push('packs.removeUnlisted must be a boolean');
  }
  if (p.refreshMinutes !== undefined) {
    if (isNumber(p.refreshMinutes) && p.refreshMinutes >= 5 && p.refreshMinutes <= 1440) out.refreshMinutes = Math.round(p.refreshMinutes);
    else problems.push('packs.refreshMinutes must be a number between 5 and 1440');
  }
  return out;
}

export function parseLock(raw: unknown, problems: string[]): PolicyLock | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('lock must be an object');
    return undefined;
  }
  const l = raw as Record<string, unknown>;
  const out: PolicyLock = {};
  if (l.algorithm !== undefined) {
    if (l.algorithm === 'SHA1' || l.algorithm === 'SHA256' || l.algorithm === 'SHA512') out.algorithm = l.algorithm;
    else problems.push('lock.algorithm must be SHA1, SHA256 or SHA512');
  }
  if (l.digits !== undefined) {
    if (isNumber(l.digits) && l.digits >= 6 && l.digits <= 8) out.digits = Math.round(l.digits);
    else problems.push('lock.digits must be 6, 7 or 8');
  }
  if (l.period !== undefined) {
    if (isNumber(l.period) && l.period >= 15 && l.period <= 300) out.period = Math.round(l.period);
    else problems.push('lock.period must be between 15 and 300 seconds');
  }
  if (l.window !== undefined) {
    if (isNumber(l.window) && l.window >= 0 && l.window <= 10) out.window = Math.round(l.window);
    else problems.push('lock.window must be between 0 and 10');
  }
  for (const k of ['selfHeal', 'immutable', 'refuseManualStop', 'denyEscapes'] as const) {
    if (l[k] === undefined) continue;
    if (typeof l[k] === 'boolean') out[k] = l[k] as boolean;
    else problems.push(`lock.${k} must be a boolean`);
  }
  return out;
}

function guardPathList(v: unknown, what: string, allowHome: boolean, problems: string[]): string[] | undefined {
  const list = stringList(v, what, problems);
  if (!list) return undefined;
  for (const p of list) {
    const okPrefix = p.startsWith('/') || (allowHome && (p.startsWith('~/') || p.startsWith('@{HOME}/')));
    if (p.length === 0 || !okPrefix || /[\s"\\]/.test(p) || p.length > 1024) {
      problems.push(`${what} entries must be absolute paths${allowHome ? ' (or start with ~/ or @{HOME}/)' : ''} without spaces or quotes (got "${p}")`);
      return undefined;
    }
  }
  return list;
}

export function parseGuard(raw: unknown, problems: string[]): GuardPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('guard must be an object');
    return undefined;
  }
  const g = raw as Record<string, unknown>;
  const out: GuardPolicy = {};
  if (g.mode !== undefined) {
    if (typeof g.mode === 'string' && (GUARD_MODES as readonly string[]).includes(g.mode)) out.mode = g.mode as GuardPolicy['mode'];
    else problems.push('guard.mode must be off, audit or enforce');
  }
  for (const k of ['protectApp', 'protectAppData', 'wallpaper', 'ipcAllowCompositor'] as const) {
    if (g[k] === undefined) continue;
    if (typeof g[k] === 'boolean') out[k] = g[k] as boolean;
    else problems.push(`guard.${k} must be a boolean`);
  }
  if (g.compositorIpc !== undefined) {
    if (typeof g.compositorIpc === 'string' && (GUARD_COMPOSITOR_IPC as readonly string[]).includes(g.compositorIpc)) out.compositorIpc = g.compositorIpc as GuardPolicy['compositorIpc'];
    else problems.push('guard.compositorIpc must be allow, shell-only or deny');
  }
  if (g.ipcGuard !== undefined) {
    if (typeof g.ipcGuard === 'string' && (GUARD_IPC_GUARD as readonly string[]).includes(g.ipcGuard)) out.ipcGuard = g.ipcGuard as GuardPolicy['ipcGuard'];
    else problems.push('guard.ipcGuard must be auto or off');
  }
  if (g.noctaliaPluginSources !== undefined) {
    if (typeof g.noctaliaPluginSources === 'string' && (GUARD_PLUGIN_SOURCES as readonly string[]).includes(g.noctaliaPluginSources)) out.noctaliaPluginSources = g.noctaliaPluginSources as GuardPolicy['noctaliaPluginSources'];
    else problems.push('guard.noctaliaPluginSources must be allow or deny');
  }
  if (g.shell !== undefined) {
    const named = (v: unknown): v is GuardShell => typeof v === 'string' && (GUARD_SHELLS as readonly string[]).includes(v);
    if (named(g.shell)) out.shell = g.shell;
    else if (Array.isArray(g.shell) && g.shell.length > 0 && g.shell.every(named)) out.shell = [...g.shell];
    else problems.push('guard.shell must be auto, noctalia, quickshell, hyprpaper, swww or none (or a non-empty list of them)');
  }
  const helpers = guardPathList(g.loginHelpers, 'guard.loginHelpers', false, problems);
  if (helpers) {
    if (helpers.length === 0) problems.push('guard.loginHelpers must not be empty (omit it to auto-detect)');
    else out.loginHelpers = helpers;
  }
  const denyPaths = guardPathList(g.extraDenyPaths, 'guard.extraDenyPaths', true, problems);
  if (denyPaths) out.extraDenyPaths = denyPaths;
  const denySockets = guardPathList(g.extraDenySockets, 'guard.extraDenySockets', true, problems);
  if (denySockets) out.extraDenySockets = denySockets;
  const allowSockets = guardPathList(g.ipcAllowSockets, 'guard.ipcAllowSockets', true, problems);
  if (allowSockets) out.ipcAllowSockets = allowSockets;
  const allow = guardPathList(g.allowBinaries, 'guard.allowBinaries', false, problems);
  if (allow) out.allowBinaries = allow;
  return out;
}

export function parseCompanion(raw: unknown, problems: string[]): CompanionPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('companion must be an object');
    return undefined;
  }
  const c = raw as Record<string, unknown>;
  const out: CompanionPolicy = {};
  for (const k of Object.keys(c)) {
    if (!['settings', 'allowUnpair', 'allowCharacterOverrides', 'allowClearGeofences', 'deviceOwner'].includes(k)) problems.push(`companion.${k} is not a companion policy key`);
  }
  if (c.settings !== undefined) {
    if (!c.settings || typeof c.settings !== 'object' || Array.isArray(c.settings)) problems.push('companion.settings must be an object');
    else {
      const settings: NonNullable<CompanionPolicy['settings']> = {};
      const given = c.settings as Record<string, unknown>;
      for (const k of Object.keys(given)) {
        const spec = COMPANION_POLICY_SETTINGS.find((x) => x.key === k);
        const v = given[k];
        if (!spec) problems.push(`companion.settings.${k} is not a phone setting a policy can pin`);
        else if (spec.kind === 'boolean') {
          if (typeof v === 'boolean') settings[spec.key] = v;
          else problems.push(`companion.settings.${k} must be a boolean`);
        } else if (isNumber(v) && v >= spec.min && v <= spec.max) settings[spec.key] = v;
        else problems.push(`companion.settings.${k} must be a number from ${spec.min} to ${spec.max}`);
      }
      out.settings = settings;
    }
  }
  for (const k of ['allowUnpair', 'allowCharacterOverrides', 'allowClearGeofences'] as const) {
    if (c[k] === undefined) continue;
    if (typeof c[k] === 'boolean') out[k] = c[k] as boolean;
    else problems.push(`companion.${k} must be a boolean`);
  }
  if (c.deviceOwner !== undefined) {
    if (!c.deviceOwner || typeof c.deviceOwner !== 'object' || Array.isArray(c.deviceOwner)) problems.push('companion.deviceOwner must be an object');
    else {
      const d = c.deviceOwner as Record<string, unknown>;
      const owner: NonNullable<CompanionPolicy['deviceOwner']> = {};
      for (const k of Object.keys(d)) {
        if (!(COMPANION_DEVICE_OWNER_KEYS as readonly string[]).includes(k)) problems.push(`companion.deviceOwner.${k} is not a device-owner switch`);
      }
      for (const k of COMPANION_DEVICE_OWNER_KEYS) {
        if (d[k] === undefined) continue;
        if (typeof d[k] === 'boolean') owner[k] = d[k] as boolean;
        else problems.push(`companion.deviceOwner.${k} must be a boolean`);
      }
      out.deviceOwner = owner;
    }
  }
  return out;
}

/** Pure: the effective guard mode of a policy (`off` without a file or a `guard` block). */
export function guardMode(policy: PolicyFile | null | undefined): NonNullable<GuardPolicy['mode']> {
  return policy?.guard?.mode ?? 'off';
}

/** Pure: the effective restrictions — every key the policy does not mention keeps its permissive default. */
export function appRestrictions(policy: PolicyFile | null | undefined): AppRestrictions {
  const a = policy?.app;
  const out: AppRestrictions = { ...DEFAULT_APP_RESTRICTIONS };
  if (!a) return out;
  for (const k of [...APP_ALLOW_KEYS, ...APP_REQUIRE_KEYS]) {
    const v = a[k];
    if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/** Pure: the effective `app` block — `allowQuit` is true unless a policy says `false`; `users` empty unless listed. */
export function appPolicy(policy: PolicyFile | null | undefined): AppPolicy {
  return { allowQuit: policy?.app?.allowQuit !== false, users: [...(policy?.app?.users ?? [])] };
}

/** Dotted settings paths forced by `policy` (sorted, deduplicated). */
export function managedPaths(policy: PolicyFile | null | undefined): ManagedSettingsPaths {
  const out = new Set<string>();
  const s = policy?.settings;
  if (!s) return [];
  for (const k of AUTONOMY_KEYS) if (s.autonomy?.[k] !== undefined) out.add(`autonomy.${k}`);
  if (s.maxInputLockMs !== undefined) out.add('maxInputLockMs');
  for (const m of Object.keys(s.permissions?.functionAllow ?? {})) out.add(`permissions.functionAllow.${m}`);
  if (s.web?.allowlist !== undefined) out.add('web.allowlist');
  if (s.desktop?.launchAllowlist !== undefined) out.add('desktop.launchAllowlist');
  for (const k of MEMORY_KEYS) if (s.memory?.[k] !== undefined) out.add(`memory.${k}`);
  for (const k of SENSES_KEYS) if (s.senses?.[k] !== undefined) out.add(`senses.${k}`);
  if (s.displayBackend !== undefined) out.add('displayBackend');
  for (const k of UPDATES_MANAGED_KEYS) if (s.updates?.[k] !== undefined) out.add(`updates.${k}`);
  for (const k of BROWSER_KEYS) if (s.browser?.[k] !== undefined) out.add(`browser.${k}`);
  if (s.browser?.trustedExtensionIds !== undefined) out.add('browser.trustedExtensionIds');
  if (s.browser?.fetchOrigins !== undefined) out.add('browser.fetchOrigins');
  for (const side of MEDIA_SIDES) for (const kind of MEDIA_KINDS) if (s.media?.[side]?.[kind] !== undefined) out.add(`media.${side}.${kind}`);
  for (const k of RUN_LIMIT_KEYS) if (s.runLimits?.[k] !== undefined) out.add(`runLimits.${k}`);
  for (const k of DEBUG_KEYS) if (s.debug?.[k] !== undefined) out.add(`debug.${k}`);
  for (const k of WINDOW_KEYS) if (s[k] !== undefined) out.add(k);
  return [...out].sort();
}

/** Pure: settings with every policy-forced key overwritten. Also caps `maxInputLockMs` by `inputLock.maxDurationMs`. */
export function applyPolicy(settings: AppSettings, policy: PolicyFile | null | undefined): { settings: AppSettings; managed: ManagedSettingsPaths } {
  if (!policy) return { settings, managed: [] };
  const s = policy.settings ?? {};
  const next: AppSettings = { ...settings };
  if (s.autonomy) next.autonomy = { ...settings.autonomy, ...definedOnly(s.autonomy) };
  if (s.maxInputLockMs !== undefined) next.maxInputLockMs = s.maxInputLockMs;
  if (s.permissions?.functionAllow) {
    const pinned = s.permissions.functionAllow;
    const kept: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(settings.permissions.functionAllow)) {
      const { module, method } = parseFunctionKey(key);
      if (method !== undefined && pinned[module] !== undefined) continue;
      kept[key] = value;
    }
    next.permissions = { ...settings.permissions, functionAllow: { ...kept, ...pinned } };
  }
  if (s.web?.allowlist !== undefined) next.web = { ...settings.web, allowlist: [...s.web.allowlist] };
  if (s.desktop?.launchAllowlist !== undefined) next.desktop = { ...settings.desktop, launchAllowlist: [...s.desktop.launchAllowlist] };
  if (s.memory) next.memory = { ...settings.memory, ...definedOnly(s.memory) };
  if (s.senses) next.senses = { ...settings.senses, ...definedOnly(s.senses) };
  if (s.displayBackend !== undefined) next.displayBackend = s.displayBackend;
  if (s.updates?.automatic !== undefined) next.updates = { ...settings.updates, automatic: s.updates.automatic };
  if (s.updates?.checkIntervalHours !== undefined) next.updates = { ...next.updates, checkIntervalHours: s.updates.checkIntervalHours };
  if (s.updates?.forceRestart !== undefined) next.updates = { ...next.updates, forceRestart: s.updates.forceRestart };
  if (s.updates?.restartCountdownSeconds !== undefined) next.updates = { ...next.updates, restartCountdownSeconds: s.updates.restartCountdownSeconds };
  if (s.updates?.applyMode !== undefined) next.updates = { ...next.updates, applyMode: s.updates.applyMode };
  if (s.updates?.windowStart !== undefined) next.updates = { ...next.updates, windowStart: s.updates.windowStart };
  if (s.updates?.windowEnd !== undefined) next.updates = { ...next.updates, windowEnd: s.updates.windowEnd };
  if (s.updates?.updateServer !== undefined) next.updates = { ...next.updates, updateServer: s.updates.updateServer };
  if (s.updates?.updateClients !== undefined) next.updates = { ...next.updates, updateClients: s.updates.updateClients };
  if (s.updates?.enabled === false) next.updates = { ...next.updates, automatic: false };
  if (s.browser) {
    const { trustedExtensionIds, fetchOrigins, ...flags } = s.browser;
    next.browser = { ...settings.browser, ...definedOnly(flags) };
    if (trustedExtensionIds !== undefined) next.browser.trustedExtensionIds = [...trustedExtensionIds];
    if (fetchOrigins !== undefined) next.browser.fetchOrigins = fetchOrigins.map((f) => ({ packId: f.packId, origin: f.origin, approvedAt: f.approvedAt ?? '' }));
  }
  if (s.media) {
    next.media = {
      maxConcurrent: { ...settings.media.maxConcurrent, ...definedOnly(s.media.maxConcurrent ?? {}) },
      maxQueued: { ...settings.media.maxQueued, ...definedOnly(s.media.maxQueued ?? {}) },
    };
  }
  if (s.runLimits) next.runLimits = { ...settings.runLimits, ...definedOnly(s.runLimits) };
  if (s.debug) next.debug = { ...settings.debug, ...definedOnly(s.debug) };
  for (const k of WINDOW_KEYS) if (s[k] !== undefined) next[k] = s[k];
  const hardMax = policy.inputLock?.maxDurationMs;
  if (hardMax !== undefined && hardMax !== UNLIMITED && capOf(next.maxInputLockMs) > hardMax) next.maxInputLockMs = hardMax;
  if (policy.inputLock?.enabled === false) next.maxInputLockMs = Math.min(capOf(next.maxInputLockMs), 1000);
  return { settings: next, managed: managedPaths(policy) };
}

function definedOnly<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

/** Pure: a settings patch with every managed path removed (so `settings.update` cannot touch them). */
export function stripManagedPatch(patch: Partial<AppSettings>, managed: ManagedSettingsPaths): Partial<AppSettings> {
  if (managed.length === 0 || !patch || typeof patch !== 'object') return patch;
  const out: Record<string, unknown> = { ...(patch as Record<string, unknown>) };
  const managedSet = new Set(managed);
  for (const key of Object.keys(out)) {
    if (managedSet.has(key)) {
      delete out[key];
      continue;
    }
    const nested = out[key];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const copy: Record<string, unknown> = { ...(nested as Record<string, unknown>) };
    for (const sub of Object.keys(copy)) {
      const p = `${key}.${sub}`;
      if (managedSet.has(p)) {
        delete copy[sub];
        continue;
      }
      const inner = copy[sub];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        const innerCopy: Record<string, unknown> = { ...(inner as Record<string, unknown>) };
        for (const leaf of Object.keys(innerCopy)) if (managedSet.has(`${p}.${leaf}`)) delete innerCopy[leaf];
        copy[sub] = innerCopy;
      }
    }
    out[key] = copy;
  }
  return out as Partial<AppSettings>;
}
