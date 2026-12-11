/**
 * Server-owned policy store and enforcement helper.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  AppPolicy,
  AppRestrictions,
  AppSettings,
  ClientConfigPush,
  CompanionPolicy,
  PolicyFile,
  ServerPolicyStatus,
} from '@rp/shared';
import {
  RpError,
  appPolicy,
  appRestrictions,
  applyPolicy,
  managedPaths,
  parsePolicy,
  stripManagedPatch,
} from '@rp/shared';

export interface ServerPolicyState {
  policy: PolicyFile | null;
  rawText: string | null;
  revision: number;
  restrictions: AppRestrictions;
  app: AppPolicy;
  managed: string[];
  managedBy?: string;
  companionPolicy?: CompanionPolicy;
  error?: string;
}

export class ServerPolicyService {
  private state: ServerPolicyState;
  private readonly listeners = new Set<(state: ServerPolicyState) => void>();

  constructor(private readonly file: string) {
    this.state = this.loadFromDisk(1);
  }

  current(): ServerPolicyState {
    return this.state;
  }

  status(): ServerPolicyStatus {
    return {
      present: this.state.policy !== null,
      policy: this.state.policy,
      revision: this.state.revision,
      ...(this.state.managedBy ? { managedBy: this.state.managedBy } : {}),
      restrictions: this.state.restrictions,
      app: this.state.app,
      managed: [...this.state.managed],
    };
  }

  applyToSettings(raw: AppSettings): { settings: AppSettings; managed: string[] } {
    return applyPolicy(raw, this.state.policy);
  }

  stripPatch(patch: Partial<AppSettings>): Partial<AppSettings> {
    return stripManagedPatch(patch, this.state.managed);
  }

  configPush(rawSettings: AppSettings, revisionOverride?: number): ClientConfigPush {
    const applied = applyPolicy(rawSettings, this.state.policy);
    return {
      revision: revisionOverride ?? this.state.revision,
      settings: applied.settings,
      policy: this.state.policy,
      restrictions: this.state.restrictions,
      app: this.state.app,
      managed: applied.managed,
      ...(this.state.managedBy ? { managedBy: this.state.managedBy } : {}),
      ...(this.state.companionPolicy ? { companionPolicy: this.state.companionPolicy } : {}),
    };
  }

  setPolicy(text: string): ServerPolicyState {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new RpError('INVALID_ARGUMENT', 'Policy text must be a non-empty JSON string');
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new RpError('INVALID_ARGUMENT', 'Policy must be valid JSON');
    }
    const parsed = parsePolicy(json);
    this.writeAtomic(text);
    const nextRevision = this.state.revision + 1;
    this.state = this.buildState(parsed, text, nextRevision);
    this.emit();
    return this.state;
  }

  clearPolicy(): ServerPolicyState {
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* already gone */
    }
    const nextRevision = this.state.revision + 1;
    this.state = this.buildState(null, null, nextRevision);
    this.emit();
    return this.state;
  }

  /**
   * `app.allowDeleteCalendarEvents` / `app.allowRemoveTodos` for the paths `refusalFor` cannot see
   * (a `todo:act` decline, the phones' events): throws PERMISSION_DENIED when the policy says no.
   */
  requireUserMay(what: 'deleteCalendarEvent' | 'removeTodo'): void {
    const { restrictions, managedBy } = this.state;
    if (what === 'deleteCalendarEvent' ? restrictions.allowDeleteCalendarEvents : restrictions.allowRemoveTodos) return;
    const subject = what === 'deleteCalendarEvent' ? 'Deleting a character’s calendar event' : 'Declining or deleting a to-do';
    throw new RpError('PERMISSION_DENIED', `${subject} is disabled by the system policy${managedBy ? ` (managed by ${managedBy})` : ''}`);
  }

  bumpRevision(): number {
    this.state = { ...this.state, revision: this.state.revision + 1 };
    return this.state.revision;
  }

  onChange(listener: (state: ServerPolicyState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(this.state);
      } catch {
        /* listener isolation */
      }
    }
  }

  private loadFromDisk(revision: number): ServerPolicyState {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return this.buildState(null, null, revision);
      return { ...this.buildState(null, null, revision), error: (err as Error).message };
    }
    try {
      const parsed = parsePolicy(JSON.parse(text));
      return this.buildState(parsed, text, revision);
    } catch (err) {
      return { ...this.buildState(null, text, revision), error: (err as Error).message };
    }
  }

  private buildState(policy: PolicyFile | null, rawText: string | null, revision: number): ServerPolicyState {
    return {
      policy,
      rawText,
      revision,
      restrictions: appRestrictions(policy),
      app: appPolicy(policy),
      managed: managedPaths(policy),
      ...(policy?.managedBy ? { managedBy: policy.managedBy } : {}),
      ...companionPush(policy),
    };
  }

  private writeAtomic(text: string): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* best effort */
    }
  }
}

/**
 * What the phones are sent: the `companion` block, plus the `app` switches for the characters'
 * calendar events and to-dos when they are off (the phone hides those buttons; the server refuses
 * the requests either way).
 */
function companionPush(policy: PolicyFile | null): { companionPolicy?: CompanionPolicy } {
  const r = appRestrictions(policy);
  const items: CompanionPolicy = {
    ...(r.allowDeleteCalendarEvents ? {} : { allowDeleteCalendarEvents: false }),
    ...(r.allowRemoveTodos ? {} : { allowRemoveTodos: false }),
  };
  if (!policy?.companion && Object.keys(items).length === 0) return {};
  return { companionPolicy: { ...(policy?.companion ?? {}), ...items } };
}
