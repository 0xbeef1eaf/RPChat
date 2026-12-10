/**
 * Root-owned policy file (docs/spec/system.md): forces selected settings keys. Pure parsing and
 * application helpers live in `@rp/shared` (so both `apps/server` and clients share them); this
 * file keeps the local `PolicyWatcher` / `loadPolicy` file reader and re-exports the pure helpers.
 */
import * as fs from 'node:fs/promises';
import type { AppPolicy, AppRestrictions, ManagedSettingsPaths, PolicyFile } from '@rp/shared';
import {
  POLICY_FILE_PATH,
  RUNTIME_POLICY_FILE,
  SEAL_MARKER_PATH,
  activeRestrictions,
  appPolicy,
  appRestrictions,
  applyPolicy,
  guardMode,
  managedPaths,
  parseCompanion,
  parseGuard,
  parseLock,
  parsePacks,
  parsePolicy,
  parsePolicyUrl,
  parseRemote,
  stripManagedPatch,
} from '@rp/shared';
import type { SealCache } from './seal-cache.js';
import { policyHash } from './seal-cache.js';

export {
  appPolicy,
  appRestrictions,
  applyPolicy,
  guardMode,
  managedPaths,
  parseCompanion,
  parseGuard,
  parseLock,
  parsePacks,
  parsePolicy,
  parsePolicyUrl,
  parseRemote,
  stripManagedPatch,
};

/** Where the policy the app is enforcing came from. */
export type PolicySource = 'runtime' | 'file' | 'seal' | 'cache' | 'server' | 'none';

export interface PolicyState {
  present: boolean;
  path: string;
  policy: PolicyFile | null;
  managed: ManagedSettingsPaths;
  /** `appPolicy(policy)`: defaults (quit allowed, nobody listed) without a file or with a broken one. */
  app: AppPolicy;
  /** `appRestrictions(policy)`: what the app refuses on the IPC boundary; permissive defaults without a file. */
  restrictions: AppRestrictions;
  managedBy?: string;
  /** Which source this came from. */
  source: PolicySource;
  /** SHA-256 of the policy, as the daemon and the seal compute it. */
  policyHash?: string;
  /** The machine is sealed as far as the app can tell (a marker, or its own memory of one). */
  sealed: boolean;
  /** The policy came from the app's own cache: nothing on the machine had one. */
  fromCache: boolean;
  error?: string;
}

/** The places `loadPolicy` looks, in order. Overridable so the tests need no root-owned paths. */
export interface PolicySources {
  file?: string;
  runtime?: string;
  marker?: string;
  cache?: SealCache;
}

function emptyState(path: string, extra: Partial<PolicyState> = {}): PolicyState {
  return {
    present: false,
    path,
    policy: null,
    managed: [],
    app: appPolicy(null),
    restrictions: appRestrictions(null),
    source: 'none',
    sealed: false,
    fromCache: false,
    ...extra,
  };
}

function stateFrom(policy: PolicyFile, path: string, source: PolicySource, sealed: boolean): PolicyState {
  const state: PolicyState = {
    present: true,
    path,
    policy,
    managed: managedPaths(policy),
    app: appPolicy(policy),
    restrictions: appRestrictions(policy),
    source,
    policyHash: policyHash(policy),
    sealed,
    fromCache: source === 'cache',
  };
  if (policy.managedBy) state.managedBy = policy.managedBy;
  return state;
}

async function readJson(path: string): Promise<{ value: unknown } | { missing: true } | { error: string }> {
  try {
    return { value: JSON.parse(await fs.readFile(path, 'utf8')) as unknown };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { missing: true };
    return { error: `cannot read ${path}: ${(err as Error).message}` };
  }
}

export async function loadPolicy(path: string = POLICY_FILE_PATH, sources: PolicySources = {}): Promise<PolicyState> {
  const runtimePath = sources.runtime ?? RUNTIME_POLICY_FILE;
  const markerPath = sources.marker ?? SEAL_MARKER_PATH;

  const runtime = await readJson(runtimePath);
  if ('value' in runtime) {
    try {
      const policy = parsePolicy(runtime.value);
      const marker = await readJson(markerPath);
      return stateFrom(policy, runtimePath, 'runtime', 'value' in marker);
    } catch (err) {
      return emptyState(runtimePath, { present: true, error: `${runtimePath}: ${(err as Error).message}` });
    }
  }

  const file = await readJson(path);
  if ('error' in file) return emptyState(path, { present: true, error: file.error });
  if ('value' in file) {
    try {
      const policy = parsePolicy(file.value);
      const marker = await readJson(markerPath);
      return stateFrom(policy, path, 'file', 'value' in marker);
    } catch (err) {
      return emptyState(path, { present: true, error: (err as Error).message });
    }
  }

  const marker = await readJson(markerPath);
  if ('value' in marker) {
    const sealed = marker.value as { policy?: unknown };
    try {
      const policy = parsePolicy(sealed.policy);
      return stateFrom(policy, markerPath, 'seal', true);
    } catch (err) {
      return emptyState(markerPath, { present: true, sealed: true, error: `${markerPath}: ${(err as Error).message}` });
    }
  }

  const cached = await sources.cache?.read();
  if (cached) {
    try {
      return stateFrom(parsePolicy(cached.policy), sources.cache!.path, 'cache', true);
    } catch (err) {
      return emptyState(path, { sealed: true, error: `the cached sealed policy is invalid: ${(err as Error).message}` });
    }
  }
  return emptyState(path);
}

/** How often `start()` re-stats the policy sources when nothing else asks for them. */
export const POLICY_POLL_INTERVAL_MS = 2000;

/** Caches the parsed policy, re-reads it when the file's mtime (or existence) changes, and tells `onChange` subscribers. */
export class PolicyWatcher {
  private state: PolicyState | undefined;
  private stamp: string | undefined;
  private inflight: Promise<PolicyState> | undefined;
  private readonly sources: PolicySources;
  private readonly listeners = new Set<(state: PolicyState) => void>();
  private signature: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    readonly path: string = POLICY_FILE_PATH,
    private readonly logger?: Pick<Console, 'info' | 'warn'>,
    sources: PolicySources = {},
  ) {
    this.sources = sources;
  }

  onChange(listener: (state: PolicyState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(intervalMs: number = POLICY_POLL_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.current().catch(() => undefined);
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private static signatureOf(state: PolicyState): string {
    return JSON.stringify([state.restrictions, state.managed, state.managedBy ?? null, state.app, state.policyHash ?? null, state.present]);
  }

  private notify(state: PolicyState): void {
    const signature = PolicyWatcher.signatureOf(state);
    const first = this.signature === undefined;
    if (signature === this.signature) return;
    this.signature = signature;
    if (first) return;
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (err) {
        this.logger?.warn?.(`[policy] a change listener failed: ${String(err)}`);
      }
    }
  }

  private watchedPaths(): string[] {
    return [this.sources.runtime ?? RUNTIME_POLICY_FILE, this.path, this.sources.marker ?? SEAL_MARKER_PATH];
  }

  invalidate(): void {
    this.state = undefined;
    this.stamp = undefined;
  }

  async current(): Promise<PolicyState> {
    const stamps = await Promise.all(
      this.watchedPaths().map(async (p) => {
        try {
          const st = await fs.stat(p);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return 'missing';
        }
      }),
    );
    const stamp = stamps.join('|');
    if (this.state && stamp === this.stamp) return this.state;
    if (this.inflight) return this.inflight;
    this.inflight = loadPolicy(this.path, this.sources)
      .then((state) => {
        const changed = this.stamp !== undefined && this.stamp !== stamp;
        this.state = state;
        this.stamp = stamp;
        if (state.error) this.logger?.warn?.(`[policy] ${state.error}`);
        else if (state.present && state.source !== 'file') {
          const from = state.source === 'runtime' ? `the daemon's runtime filesystem (${state.path})` : state.source === 'seal' ? `the policy seal (${state.path})` : `the app's cached copy of the sealed policy (${state.path})`;
          this.logger?.info?.(`[policy] ${changed ? 'reloaded' : 'loaded'} from ${from}: ${state.managed.length} managed setting(s)${state.managedBy ? ` (managed by ${state.managedBy})` : ''}`);
        } else if (state.present) {
          const restricted = activeRestrictions(state.restrictions);
          this.logger?.info?.(`[policy] ${changed ? 'reloaded' : 'loaded'} ${this.path}: ${state.managed.length} managed setting(s)${state.app.allowQuit ? '' : `, quitting disabled for ${state.app.users.length > 0 ? state.app.users.join(', ') : 'nobody (app.users is empty)'}`}${restricted.length > 0 ? `, restrictions: ${restricted.join(', ')}` : ''}${state.managedBy ? ` (managed by ${state.managedBy})` : ''}`);
        }
        this.notify(state);
        return state;
      })
      .finally(() => {
        this.inflight = undefined;
      });
    return this.inflight;
  }
}
