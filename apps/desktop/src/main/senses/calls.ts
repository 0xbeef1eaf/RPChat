/**
 * Calls, camera and screen sharing for presence (`inCall`, `screenSharing`, `cameraInUseBy` and the
 * `call-*`, `camera-*`, `screen-share-*` events).
 *
 * On Linux there are two built-in sources, both read without asking anyone for permission:
 * - **PipeWire** (`pw-dump`): every capture is a stream node linked to what it captures. A
 *   `Stream/Input/Audio` linked from an `Audio/Source` is an app using the microphone (one linked
 *   from a sink is recording what plays, e.g. a visualiser, and does not count). A
 *   `Stream/Input/Video` linked from a camera node (`device.api` v4l2/libcamera) is an app using the
 *   camera; one linked from any other `Video/Source` is consuming a screencast from the desktop portal.
 * - **`/proc/<pid>/fd`**: browsers and Zoom open `/dev/video*` directly, which PipeWire never sees.
 *   This scan is the costly part, so it runs at most every `PROC_SCAN_MS`.
 *
 * rpchat's own captures (the webcam and voice commands, Chromium's capture processes) are excluded by
 * process: anything run by rpchat or one of its descendants is not "another app".
 *
 * The `callState` command template replaces both when it is set, for setups without PipeWire.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandRunner } from '../capabilities/commands-runner.js';

export interface CallState {
  /** Another app uses the microphone or the camera. null when unknown. */
  inCall: boolean | null;
  /** Another app consumes a screencast. null when unknown. */
  screenSharing: boolean | null;
  /** The (first) app using the camera, or null. */
  cameraInUseBy: string | null;
  /** False when nothing could tell whether the camera is in use (then `cameraInUseBy` null means unknown). */
  cameraKnown: boolean;
  /** Every app seen using the microphone. */
  micApps: string[];
  /** Every app seen using the camera. */
  cameraApps: string[];
  /** Every app seen consuming a screencast. */
  shareApps: string[];
}

export const UNKNOWN_CALL_STATE: CallState = { inCall: null, screenSharing: null, cameraInUseBy: null, cameraKnown: false, micApps: [], cameraApps: [], shareApps: [] };

/**
 * Apps whose captures are not calls: mixers and patchbays (peak meters), always-on filters that sit
 * between the microphone and every other app, and PipeWire's own processes.
 */
export const IGNORED_CAPTURE_APPS: readonly string[] = [
  'pavucontrol', 'pwvucontrol', 'easyeffects', 'pulseeffects', 'noisetorch', 'helvum', 'qpwgraph', 'coppwr', 'cava', 'pipewire', 'wireplumber',
];

/** What `parsePwDump` and `holdersToApps` need to know about the processes. */
export interface OwnProcesses {
  /** True for rpchat and its descendants. */
  isOwn(pid: number): boolean;
}

/** Who captures what, according to PipeWire. */
export interface PwCaptures {
  mic: Array<{ app: string; pid: number | null }>;
  camera: Array<{ app: string; pid: number | null }>;
  share: Array<{ app: string; pid: number | null }>;
}

type Props = Record<string, unknown>;
interface PwNode {
  id: number;
  cls: string;
  props: Props;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v)) return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return null;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/** A camera device node (as opposed to a screencast stream that also calls itself `Video/Source`). */
function isCameraNode(n: PwNode): boolean {
  const api = str(n.props['device.api']);
  return api === 'v4l2' || api === 'libcamera' || n.props['api.v4l2.path'] !== undefined || n.props['api.libcamera.path'] !== undefined || n.props['media.role'] === 'Camera';
}

function isIgnored(names: Array<string | undefined>): boolean {
  return names.some((name) => name !== undefined && IGNORED_CAPTURE_APPS.includes(name.toLowerCase()));
}

/**
 * Parse `pw-dump` output into the captures of other apps. Pure; `own` says which processes are
 * rpchat's. Malformed input yields no captures rather than an error.
 */
export function parsePwDump(dump: unknown, own: OwnProcesses): PwCaptures {
  const out: PwCaptures = { mic: [], camera: [], share: [] };
  if (!Array.isArray(dump)) return out;
  const nodes = new Map<number, PwNode>();
  const clients = new Map<number, Props>();
  /** input node id → output node ids feeding it */
  const feeds = new Map<number, Set<number>>();
  for (const item of dump) {
    const o = obj(item);
    const id = num(o?.id);
    const info = obj(o?.info);
    if (!o || id === null || !info) continue;
    const props = obj(info.props) ?? {};
    switch (o.type) {
      case 'PipeWire:Interface:Node':
        nodes.set(id, { id, cls: str(props['media.class']) ?? '', props });
        break;
      case 'PipeWire:Interface:Client':
        clients.set(id, props);
        break;
      case 'PipeWire:Interface:Link': {
        if (info.state === 'error') break;
        const from = num(info['output-node-id']);
        const to = num(info['input-node-id']);
        if (from === null || to === null) break;
        if (!feeds.has(to)) feeds.set(to, new Set());
        feeds.get(to)!.add(from);
        break;
      }
      default:
        break;
    }
  }
  for (const node of nodes.values()) {
    const audio = node.cls === 'Stream/Input/Audio';
    const video = node.cls === 'Stream/Input/Video';
    if (!audio && !video) continue;
    // Stream nodes rarely carry the process; the client that owns them does.
    const client = clients.get(num(node.props['client.id']) ?? -1) ?? {};
    const pid = num(node.props['application.process.id']) ?? num(client['application.process.id']);
    if (pid !== null && own.isOwn(pid)) continue;
    const binary = str(node.props['application.process.binary']) ?? str(client['application.process.binary']);
    const appName = str(node.props['application.name']) ?? str(client['application.name']);
    if (isIgnored([binary, appName])) continue;
    const app = appName ?? binary ?? str(node.props['node.name']) ?? 'unknown';
    const sources = [...(feeds.get(node.id) ?? [])].map((id) => nodes.get(id)).filter((n): n is PwNode => n !== undefined);
    if (audio) {
      // A sink feeding a capture stream is its monitor: recording what plays, not the microphone.
      if (sources.some((s) => s.cls.startsWith('Audio/Source') || s.cls === 'Audio/Duplex')) out.mic.push({ app, pid });
    } else {
      if (sources.some((s) => s.cls.startsWith('Video/Source') && isCameraNode(s))) out.camera.push({ app, pid });
      if (sources.some((s) => s.cls.startsWith('Video/Source') && !isCameraNode(s))) out.share.push({ app, pid });
    }
  }
  return out;
}

/** One process holding a `/dev/video*` device open. */
export interface VideoHolder {
  pid: number;
  /** The executable's base name, else `comm`. */
  name: string;
}

/** Processes that hold a camera open but are not an app using it. */
const IGNORED_VIDEO_HOLDERS = new Set(['pipewire', 'wireplumber', 'v4l2-relayd']);

/** The holders that are other apps, as app names (deduplicated, in order). */
export function holdersToApps(holders: VideoHolder[], own: OwnProcesses): string[] {
  const apps: string[] = [];
  for (const h of holders) {
    if (own.isOwn(h.pid) || IGNORED_VIDEO_HOLDERS.has(h.name.toLowerCase())) continue;
    if (!apps.includes(h.name)) apps.push(h.name);
  }
  return apps;
}

/** The set of `root` and its descendants, from a pid → parent pid map. */
export function descendantsOf(root: number, parentOf: ReadonlyMap<number, number>): Set<number> {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of parentOf) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid)!.push(pid);
  }
  const out = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const next = queue.pop()!;
    for (const c of children.get(next) ?? []) {
      if (!out.has(c)) {
        out.add(c);
        queue.push(c);
      }
    }
  }
  return out;
}

/** The parent pid from `/proc/<pid>/stat` (the field after the parenthesised comm, which may contain spaces). */
export function parentFromStat(stat: string): number | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const fields = stat.slice(close + 2).split(' ');
  return num(fields[1]);
}

/** Read the parent of every process. Unreadable entries are skipped. */
export async function readParents(procRoot = '/proc'): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  let entries: string[];
  try {
    entries = await fs.promises.readdir(procRoot);
  } catch {
    return out;
  }
  await Promise.all(
    entries
      .filter((e) => /^\d+$/.test(e))
      .map(async (e) => {
        try {
          const ppid = parentFromStat(await fs.promises.readFile(path.join(procRoot, e, 'stat'), 'utf8'));
          if (ppid !== null) out.set(Number(e), ppid);
        } catch {
          /* gone or not ours */
        }
      }),
  );
  return out;
}

/**
 * Every process with a `/dev/video*` open. Processes of other users (and confined ones) cannot be
 * read and are skipped: what is left is the user's own apps, which is the question.
 */
export async function scanVideoHolders(procRoot = '/proc'): Promise<VideoHolder[]> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(procRoot);
  } catch {
    return [];
  }
  const holders: VideoHolder[] = [];
  await Promise.all(
    entries
      .filter((e) => /^\d+$/.test(e))
      .map(async (e) => {
        const dir = path.join(procRoot, e);
        let fds: string[];
        try {
          fds = await fs.promises.readdir(path.join(dir, 'fd'));
        } catch {
          return;
        }
        for (const fd of fds) {
          let target: string;
          try {
            target = await fs.promises.readlink(path.join(dir, 'fd', fd));
          } catch {
            continue;
          }
          if (!target.startsWith('/dev/video')) continue;
          holders.push({ pid: Number(e), name: await processName(dir) });
          return;
        }
      }),
  );
  return holders.sort((a, b) => a.pid - b.pid);
}

async function processName(dir: string): Promise<string> {
  try {
    return path.basename(await fs.promises.readlink(path.join(dir, 'exe')));
  } catch {
    try {
      return (await fs.promises.readFile(path.join(dir, 'comm'), 'utf8')).trim() || 'unknown';
    } catch {
      return 'unknown';
    }
  }
}

/** The `callState` template's output: `{inCall?, screenSharing?, cameraInUseBy?}`; missing keys are unknown. */
export function parseCallStateOutput(text: string): CallState | null {
  let j: Record<string, unknown> | undefined;
  try {
    j = obj(JSON.parse(text.trim()));
  } catch {
    return null;
  }
  if (!j) return null;
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);
  const camera = str(j.cameraInUseBy) ?? null;
  const inCall = bool(j.inCall) ?? (camera ? true : null);
  const cameraKnown = camera !== null || j.cameraInUseBy === null;
  return { inCall, screenSharing: bool(j.screenSharing), cameraInUseBy: camera, cameraKnown, micApps: [], cameraApps: camera ? [camera] : [], shareApps: [] };
}

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

/**
 * Combine the two built-in sources. `pw` null means PipeWire could not be asked; `holders` null means
 * the `/proc` scan did not run. Without PipeWire, the microphone and the screen are unknown, so
 * `inCall` is only ever true (a camera in use) or null.
 */
export function combineCallSources(pw: PwCaptures | null, holders: string[] | null): CallState {
  if (!pw && !holders) return { ...UNKNOWN_CALL_STATE };
  const micApps = unique((pw?.mic ?? []).map((c) => c.app));
  const cameraApps = unique([...(pw?.camera ?? []).map((c) => c.app), ...(holders ?? [])]);
  const shareApps = unique((pw?.share ?? []).map((c) => c.app));
  const busy = micApps.length > 0 || cameraApps.length > 0;
  return {
    inCall: pw ? busy : busy ? true : null,
    screenSharing: pw ? shareApps.length > 0 : null,
    cameraInUseBy: cameraApps[0] ?? null,
    cameraKnown: true,
    micApps,
    cameraApps,
    shareApps,
  };
}

/** How often the `/proc` camera scan may run; in between its last answer is reused. */
export const PROC_SCAN_MS = 15_000;
const PW_DUMP_MAX_BYTES = 32 * 1024 * 1024;

export interface CallSamplerOptions {
  commands: Pick<CommandRunner, 'isConfigured' | 'runQuiet'>;
  platform?: NodeJS.Platform;
  /** rpchat's own pid (the root of the processes that do not count). */
  pid?: number;
  procRoot?: string;
  /** Run `pw-dump` and return its stdout; injectable for tests. */
  pwDump?(): Promise<string>;
  now?(): number;
  logger?: Pick<Console, 'debug'>;
}

function runPwDump(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('pw-dump', [], { maxBuffer: PW_DUMP_MAX_BYTES, timeout: 3000, windowsHide: true }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/** Samples `CallState`: the `callState` template when set, else PipeWire and `/proc` on Linux. */
export class CallSampler {
  /** False once `pw-dump` turned out not to be installed: no point spawning it every poll. */
  private pwAvailable = true;
  private lastScan: { at: number; holders: VideoHolder[] } | undefined;
  private scanning: Promise<VideoHolder[]> | undefined;

  constructor(private readonly o: CallSamplerOptions) {}

  async sample(): Promise<CallState> {
    if (await this.o.commands.isConfigured('callState')) {
      const r = await this.o.commands.runQuiet('callState', {});
      return (r.code === 0 ? parseCallStateOutput(r.stdout) : null) ?? { ...UNKNOWN_CALL_STATE };
    }
    if ((this.o.platform ?? process.platform) !== 'linux') return { ...UNKNOWN_CALL_STATE };
    const [dump, holders] = await Promise.all([this.dump(), this.holders()]);
    // Who is rpchat is only worked out when something is capturing at all: it is a walk over /proc.
    const nobody: OwnProcesses = { isOwn: () => false };
    const first = dump === null ? null : parsePwDump(dump, nobody);
    const capturing = (first !== null && first.mic.length + first.camera.length + first.share.length > 0) || (holders !== null && holders.length > 0);
    const own = capturing ? await this.ownProcesses() : nobody;
    const pw = dump === null ? null : own === nobody ? first : parsePwDump(dump, own);
    return combineCallSources(pw, holders === null ? null : holdersToApps(holders, own));
  }

  private async ownProcesses(): Promise<OwnProcesses> {
    const root = this.o.pid ?? process.pid;
    const own = descendantsOf(root, await readParents(this.o.procRoot));
    return { isOwn: (pid) => own.has(pid) };
  }

  private async dump(): Promise<unknown> {
    if (!this.pwAvailable) return null;
    try {
      const text = await (this.o.pwDump ?? runPwDump)();
      return JSON.parse(text) as unknown;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') this.pwAvailable = false;
      this.o.logger?.debug('[senses] pw-dump failed', err);
      return null;
    }
  }

  private async holders(): Promise<VideoHolder[] | null> {
    const now = this.o.now?.() ?? Date.now();
    if (this.lastScan && now - this.lastScan.at < PROC_SCAN_MS) return this.lastScan.holders;
    if (!this.scanning) {
      this.scanning = scanVideoHolders(this.o.procRoot)
        .then((holders) => {
          this.lastScan = { at: this.o.now?.() ?? Date.now(), holders };
          return holders;
        })
        .finally(() => {
          this.scanning = undefined;
        });
    }
    try {
      return await this.scanning;
    } catch {
      return null;
    }
  }
}
