import type { CapabilityRegistry } from '@rp/sdk';
import type {
  ActionContext,
  AssetKind,
  AuditEntry,
  CapabilityCall,
  CapabilityHandler,
  CapabilityInvoker,
  CapabilityResult,
  Json,
  LibCall,
  LoadedPack,
  SerializedError,
} from '@rp/shared';
import { HOME_ASSET_PREFIX, REMOTE_ASSET_PREFIX, RpError, characterRef, homeAsset, parseAssetSource, serializeError, redactCallArgs } from '@rp/shared';
import { coerceAssetArg } from './assets.js';
import type { RemoteAssetLookup } from './services/media-sources.js';
import type { AuditService } from './services/audit.js';
import type { PermissionService } from './services/permissions.js';
import type { Clock, Logger } from './types.js';
import { NOOP_LOGGER, toJson } from './types.js';

export interface DispatcherOptions {
  registry: CapabilityRegistry;
  /** Core handlers first, host handlers after; a later handler for the same module wins (with a warning). */
  handlers: CapabilityHandler[];
  permissions: Pick<PermissionService, 'isAllowed' | 'prompt' | 'buildRequest'> & Partial<Pick<PermissionService, 'denialReason'>>;
  audit: Pick<AuditService, 'record'>;
  /** Used to normalise `media.*` asset arguments to pack-root-relative paths. */
  packs?: { tryGetLoaded(packId: string): LoadedPack | undefined };
  /** Remote media sources, so `media.*` can take the items `sdk.mediaSources.search` returned. */
  remote?: RemoteAssetLookup;
  now?: Clock;
  logger?: Logger;
}

/**
 * `module.method` calls whose first argument is an asset (string or AssetRef): the kinds it may
 * have, and whether it also takes a file from the character's home directory or an item of a remote
 * media source. `sdk.media` serves the home over the asset protocol like a pack root, and remote
 * items from the download cache the same way; `sdk.wallpaper` hands a path to the user's wallpaper
 * command and takes pack assets only.
 */
const ASSET_ARG_METHODS: Record<string, { kinds: readonly AssetKind[]; home: boolean; remote: boolean; homeFallback?: boolean }> = {
  'media.showImage': { kinds: ['image'], home: true, remote: true },
  'media.playVideo': { kinds: ['video'], home: true, remote: true },
  'media.playAudio': { kinds: ['audio'], home: true, remote: true },
  'media.overlay': { kinds: ['image', 'video'], home: true, remote: true },
  'media.analyze': { kinds: ['audio', 'video'], home: true, remote: true },
  'wallpaper.set': { kinds: ['image'], home: false, remote: false },
  // A plain path that is not in the pack is looked for in the character home (a photo the user dropped there).
  'vision.look': { kinds: ['image', 'video'], home: true, remote: true, homeFallback: true },
  'vision.meta': { kinds: ['image'], home: true, remote: true, homeFallback: true },
  // A widget page's URL for a picture or video of the pack or the character's own home.
  'widgets.assetUrl': { kinds: ['image', 'video'], home: true, remote: true },
  'mediaSources.lookup': { kinds: ['image', 'video', 'audio'], home: true, remote: false },
};

/** Calls whose first argument is a list of assets, each normalised like an `ASSET_ARG_METHODS` argument. */
const ASSET_LIST_ARG_METHODS: Record<string, { kinds: readonly AssetKind[]; home: boolean; remote: boolean; max: number }> = {
  'media.playPlaylist': { kinds: ['audio'], home: true, remote: true, max: 200 },
};

/**
 * Calls whose options (the argument at this index) may carry `attach`: files sent with a message.
 * Each item is normalised like a media asset, a plain path the pack lacks looked for in the home;
 * one that cannot be is an INVALID_ARGUMENT, so nothing is sent.
 */
const ATTACH_OPTION_METHODS: Record<string, number> = { 'messaging.notify': 1, 'messaging.send': 2, 'chat.say': 1 };
const ATTACH_WANTED = { kinds: ['image', 'audio', 'video'] as const, home: true, remote: false, homeFallback: true };
const ATTACH_MAX = 4;
/** A thread cast member's avatar (`chat.threads.create({ cast })`). */
const AVATAR_WANTED = { kinds: ['image'] as const, home: true, remote: false, homeFallback: true };

/**
 * Calls whose options (the argument at `at`) name an asset under `key`: normalised like a media
 * asset (a pack path or `home:<path>`), a plain path the pack lacks looked for in the home.
 */
const ASSET_OPTION_METHODS: Record<string, { at: number; key: string; wanted: { kinds: readonly AssetKind[]; home: boolean; remote: boolean; homeFallback?: boolean } }> = {
  'videos.generate': { at: 0, key: 'image', wanted: { kinds: ['image'], home: true, remote: false, homeFallback: true } },
};

/** "an image", "an image or video" — for the message naming what a method accepts. */
function kindPhrase(kinds: readonly AssetKind[]): string {
  const list = kinds.join(' or ');
  return `${/^[aeiou]/.test(list) ? 'an' : 'a'} ${list}`;
}

/** `module.method` calls whose first argument is a `MediaHandle` (or its id) that host handlers receive as the id string. */
const HANDLE_ARG_METHODS = new Set(['media.close', 'media.update']);

const AUDIT_STRING_CAP = 1024;

/** Copy of `args` for the audit log with long strings shortened. */
function auditArgs(args: unknown[]): unknown[] {
  const shorten = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') return v.length > AUDIT_STRING_CAP ? `${v.slice(0, AUDIT_STRING_CAP)}… (${v.length} chars)` : v;
    if (depth > 4 || v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => shorten(x, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = shorten(val, depth + 1);
    return out;
  };
  return args.map((a) => shorten(a, 0));
}

/**
 * Routes `sdk.<module>.<method>` calls from the sandbox to handlers:
 * registry check → permission check (with prompt) → argument normalisation →
 * handler → JSON-clean result. Every outcome (allowed / denied / failed) is audited, as is
 * each `lib.<name>(...)` the sandbox reports (`recordLibCall`), which never gets this far.
 */
export class CapabilityDispatcher implements CapabilityInvoker {
  private readonly handlers = new Map<string, CapabilityHandler>();
  private readonly registry: CapabilityRegistry;
  private readonly permissions: DispatcherOptions['permissions'];
  private readonly audit: DispatcherOptions['audit'];
  private readonly packs: DispatcherOptions['packs'];
  private readonly remote: DispatcherOptions['remote'];
  private readonly now: Clock;
  private readonly logger: Logger;

  constructor(options: DispatcherOptions) {
    this.registry = options.registry;
    this.permissions = options.permissions;
    this.audit = options.audit;
    this.packs = options.packs;
    this.remote = options.remote;
    this.now = options.now ?? (() => new Date());
    this.logger = options.logger ?? NOOP_LOGGER;
    for (const handler of options.handlers) this.registerHandler(handler);
  }

  registerHandler(handler: CapabilityHandler): void {
    if (this.handlers.has(handler.moduleId)) {
      this.logger.warn(`[dispatcher] handler for module "${handler.moduleId}" replaced`);
    }
    this.handlers.set(handler.moduleId, handler);
  }

  handlerFor(moduleId: string): CapabilityHandler | undefined {
    return this.handlers.get(moduleId);
  }

  /** Alias of `registerHandler` for runtime (plugin) registration. */
  addHandler(handler: CapabilityHandler): void {
    this.registerHandler(handler);
  }

  /** Remove a handler and await its `dispose`. Resolves `false` when no handler was registered. */
  async removeHandler(moduleId: string): Promise<boolean> {
    const handler = this.handlers.get(moduleId);
    if (!handler) return false;
    this.handlers.delete(moduleId);
    try {
      await handler.dispose?.();
    } catch (err) {
      this.logger.warn(`[dispatcher] dispose of ${moduleId} failed`, err);
    }
    return true;
  }

  /** Modules that have both a registry spec and a handler. */
  availableModules(): string[] {
    return this.registry
      .list()
      .map((s) => s.id)
      .filter((id) => this.handlers.has(id));
  }

  async invoke(call: CapabilityCall): Promise<CapabilityResult> {
    const started = this.now().getTime();
    const context = call.context;
    const args: Json[] = Array.isArray(call.args) ? call.args : [];
    const module = String(call.module ?? '');
    const method = String(call.method ?? '');

    const finish = async (outcome: AuditEntry['outcome'], error?: SerializedError, finalArgs: unknown[] = args): Promise<void> => {
      const entry: Omit<AuditEntry, 'id' | 'at'> = {
        sessionId: context?.sessionId ?? '',
        characterRef: context ? characterRef(context.packId, context.characterId) : '',
        module,
        method,
        args: auditArgs(redactCallArgs(module, method, finalArgs)),
        outcome,
        durationMs: this.now().getTime() - started,
      };
      if (error) entry.error = error;
      await this.audit.record(entry);
    };

    const fail = async (err: unknown, outcome: 'denied' | 'failed', finalArgs?: unknown[]): Promise<CapabilityResult> => {
      const error = serializeError(err);
      await finish(outcome, error, finalArgs);
      return { ok: false, error };
    };

    if (!context || typeof context.packId !== 'string' || typeof context.sessionId !== 'string') {
      return fail(new RpError('INVALID_ARGUMENT', 'Capability call has no valid ActionContext'), 'failed');
    }

    // 1. Registry knows the module + method?
    try {
      this.registry.methodSpec(module, method);
    } catch (err) {
      return fail(err, 'denied');
    }
    const handler = this.handlers.get(module);
    if (!handler) {
      return fail(new RpError('CAPABILITY_UNKNOWN', `No host handler for sdk.${module}`, { module }), 'denied');
    }

    // 2. Permission.
    try {
      const verdict = await this.permissions.isAllowed(context, module, method);
      if (verdict === 'deny') {
        const reason = this.permissions.denialReason ? await this.permissions.denialReason(context.packId, module, method) : 'switched off under Settings → Permissions';
        return fail(
          new RpError('PERMISSION_DENIED', `sdk.${module}.${method} is not available: ${reason}`, { module, method, reason }),
          'denied',
        );
      }
      if (verdict === 'prompt') {
        let preauthorized = false;
        if (handler.preauthorize) {
          try {
            preauthorized = (await handler.preauthorize(method, args, context)) === true;
          } catch (err) {
            this.logger.warn(`[dispatcher] preauthorize of sdk.${module}.${method} threw; prompting instead`, err);
          }
        }
        const decision = preauthorized ? 'allow-once' : await this.permissions.prompt(this.permissions.buildRequest(context, module, method, args, call.callId));
        if (decision === 'deny') {
          return fail(
            new RpError('PERMISSION_PROMPT_REJECTED', `The user declined sdk.${module}.${method}`, { module, method }),
            'denied',
          );
        }
      }
    } catch (err) {
      return fail(err, 'failed');
    }

    // 3. Argument normalisation (media asset paths → pack-root-relative strings).
    let finalArgs = args;
    try {
      finalArgs = this.normaliseArgs(context, module, method, args);
    } catch (err) {
      return fail(err, 'failed');
    }

    // 4. Handler.
    try {
      const value = await handler.invoke(method, finalArgs, context);
      const json = toJson(value);
      await finish('allowed', undefined, finalArgs);
      return { ok: true, value: json };
    } catch (err) {
      const rp = err instanceof RpError ? err : RpError.from(err, 'CAPABILITY_FAILED');
      return fail(rp, 'failed', finalArgs);
    }
  }

  /**
   * Audit a library call the sandbox reports. `lib.<name>(...)` runs inside the isolate and has
   * already returned by the time this is called, so there is nothing to check and nothing to
   * return: the entry is appended in the background (`AuditService.record` never throws) and the
   * run is not held up by the write.
   */
  recordLibCall(call: LibCall): void {
    const context = call.context;
    const entry: Omit<AuditEntry, 'id' | 'at'> = {
      sessionId: context.sessionId,
      characterRef: characterRef(context.packId, context.characterId),
      module: 'lib',
      method: call.name,
      args: auditArgs(call.args),
      outcome: call.outcome,
      durationMs: call.durationMs,
    };
    if (call.error) entry.error = call.error;
    void this.audit.record(entry);
  }

  async dispose(): Promise<void> {
    for (const handler of this.handlers.values()) {
      try {
        await handler.dispose?.();
      } catch (err) {
        this.logger.warn(`[dispatcher] dispose of ${handler.moduleId} failed`, err);
      }
    }
    this.handlers.clear();
  }

  /**
   * Asset arguments (`media.showImage/playVideo/playAudio/overlay/analyze`, each item of `media.playPlaylist`, `wallpaper.set`) become validated
   * path strings of one of the kinds the method takes: pack-root-relative, or `home:<path>` for a file
   * in the character's home directory where the method takes one. Handle arguments (`media.close/update`)
   * become the handle's id string. Everything else passes through unchanged.
   */
  private normaliseArgs(context: ActionContext, module: string, method: string, args: Json[]): Json[] {
    const key = `${module}.${method}`;
    const list = ASSET_LIST_ARG_METHODS[key];
    if (list) {
      const items = args[0];
      if (!Array.isArray(items) || items.length === 0) throw new RpError('INVALID_ARGUMENT', `sdk.${key} needs a non-empty array of assets`);
      if (items.length > list.max) throw new RpError('INVALID_ARGUMENT', `sdk.${key} takes at most ${list.max} assets (got ${items.length})`);
      const out = [...args];
      out[0] = items.map((item) => this.normaliseAsset(context, key, list, item));
      return out;
    }
    const attachAt = ATTACH_OPTION_METHODS[key];
    if (attachAt !== undefined) {
      const opts = args[attachAt];
      const attach = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, Json>)['attach'] : undefined;
      if (attach === undefined || attach === null) return args;
      if (!Array.isArray(attach)) throw new RpError('INVALID_ARGUMENT', `sdk.${key}: attach must be an array of assets (AssetRef or path)`);
      if (attach.length > ATTACH_MAX) throw new RpError('INVALID_ARGUMENT', `sdk.${key}: attach takes at most ${ATTACH_MAX} files (got ${attach.length})`, { reason: 'too-many', max: ATTACH_MAX });
      const items = attach.map((item) => {
        try {
          return this.normaliseAsset(context, `${key} attach`, ATTACH_WANTED, item);
        } catch (err) {
          if (err instanceof RpError && err.code === 'NOT_FOUND') throw new RpError('INVALID_ARGUMENT', `sdk.${key}: ${err.message}`, { ...(err.details && typeof err.details === 'object' ? (err.details as Record<string, unknown>) : {}), reason: 'missing' });
          throw err;
        }
      });
      const out = [...args];
      out[attachAt] = { ...(opts as Record<string, Json>), attach: items };
      return out;
    }
    if (key === 'chat.threads.create') {
      // A cast member's avatar: an image in the pack (or the character's home), like an attachment.
      const opts = args[0];
      const cast = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, Json>)['cast'] : undefined;
      if (!Array.isArray(cast)) return args;
      const members = cast.map((m, i) => {
        if (!m || typeof m !== 'object' || Array.isArray(m)) return m;
        const avatar = (m as Record<string, Json>)['avatar'];
        if (avatar === undefined || avatar === null) return m;
        return { ...(m as Record<string, Json>), avatar: this.normaliseAsset(context, `${key} cast[${i}].avatar`, AVATAR_WANTED, avatar) };
      });
      const out = [...args];
      out[0] = { ...(opts as Record<string, Json>), cast: members };
      return out;
    }
    const option = ASSET_OPTION_METHODS[key];
    if (option) {
      const opts = args[option.at];
      const value = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, Json>)[option.key] : undefined;
      if (value === undefined || value === null) return args;
      const out = [...args];
      out[option.at] = { ...(opts as Record<string, Json>), [option.key]: this.normaliseAsset(context, `${key} ${option.key}`, option.wanted, value) };
      return out;
    }
    const wanted = ASSET_ARG_METHODS[key];
    if (wanted) {
      const out = [...args];
      out[0] = this.normaliseAsset(context, key, wanted, args[0]);
      return out;
    }
    if (HANDLE_ARG_METHODS.has(key)) {
      const handle = args[0];
      const id =
        typeof handle === 'string'
          ? handle
          : handle && typeof handle === 'object' && !Array.isArray(handle) && typeof handle.id === 'string'
            ? handle.id
            : undefined;
      if (id === undefined || id.length === 0) {
        throw new RpError('INVALID_ARGUMENT', `sdk.${key} needs a MediaHandle or its id string`);
      }
      const out = [...args];
      out[0] = id;
      return out;
    }
    return args;
  }

  /** One asset argument as the handler takes it: a pack path, `home:<path>` or `remote:<path>`, of a kind `wanted` allows. */
  private normaliseAsset(context: ActionContext, key: string, wanted: { kinds: readonly AssetKind[]; home: boolean; remote: boolean; homeFallback?: boolean }, arg: unknown): string {
    const pack = this.packs?.tryGetLoaded(context.packId);
    if (!pack) throw new RpError('NOT_FOUND', `Pack "${context.packId}" is not installed`, { packId: context.packId });
    const coerce = (value: unknown) => coerceAssetArg(pack, value, { home: wanted.home, ...(wanted.remote && this.remote ? { remote: this.remote } : {}), call: `sdk.${key}` });
    let ref: ReturnType<typeof coerceAssetArg>;
    try {
      ref = coerce(arg);
    } catch (err) {
      const plain = typeof arg === 'string' && parseAssetSource(arg).source === 'pack';
      if (!wanted.homeFallback || !plain || !(err instanceof RpError) || err.code !== 'NOT_FOUND') throw err;
      ref = coerce(homeAsset(arg as string));
    }
    if (!wanted.kinds.includes(ref.kind)) {
      throw new RpError('INVALID_ARGUMENT', `sdk.${key} needs ${kindPhrase(wanted.kinds)} asset; "${ref.path}" is ${ref.kind}`, {
        path: ref.path,
        kind: ref.kind,
      });
    }
    // The handler tells the roots apart by the `home:`/`remote:` prefix, so a pack path may not wear one.
    if (ref.source !== 'home' && ref.source !== 'remote' && (ref.path.startsWith(HOME_ASSET_PREFIX) || ref.path.startsWith(REMOTE_ASSET_PREFIX))) {
      throw new RpError('INVALID_ARGUMENT', `sdk.${key} cannot take "${ref.path}": a pack path may not start with "${HOME_ASSET_PREFIX}" or "${REMOTE_ASSET_PREFIX}", which name a file in the character home and a remote media item`, { path: ref.path });
    }
    return ref.source === 'home' ? homeAsset(ref.path) : ref.source === 'remote' ? `${REMOTE_ASSET_PREFIX}${ref.path}` : ref.path;
  }
}
