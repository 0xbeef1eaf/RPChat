/**
 * Who is on a call, sharing the screen or holding the camera, read from `pw-dump` output and from
 * `/proc`. `pw-dump-record.json` is a trimmed real dump taken while `pw-record` recorded the
 * microphone; the browser, Zoom and portal cases are built in the same shape.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CallSampler,
  PROC_SCAN_MS,
  combineCallSources,
  descendantsOf,
  holdersToApps,
  parentFromStat,
  parseCallStateOutput,
  parsePwDump,
  readParents,
  scanVideoHolders,
  type OwnProcesses,
} from './calls.js';

const recording: unknown = JSON.parse(fs.readFileSync(new URL('./fixtures/pw-dump-record.json', import.meta.url), 'utf8'));
const nobody: OwnProcesses = { isOwn: () => false };
const own = (...pids: number[]): OwnProcesses => ({ isOwn: (pid) => pids.includes(pid) });

const node = (id: number, props: Record<string, unknown>, state = 'running') => ({ id, type: 'PipeWire:Interface:Node', info: { state, props } });
const link = (id: number, from: number, to: number, state = 'active') => ({ id, type: 'PipeWire:Interface:Link', info: { 'output-node-id': from, 'input-node-id': to, state } });
const client = (id: number, props: Record<string, unknown>) => ({ id, type: 'PipeWire:Interface:Client', info: { props } });

const MIC = node(58, { 'media.class': 'Audio/Source', 'device.api': 'alsa', 'node.name': 'alsa_input.usb-webcam' }, 'suspended');
const SPEAKERS = node(57, { 'media.class': 'Audio/Sink', 'node.name': 'alsa_output.hdmi' });
const CAMERA = node(65, { 'media.class': 'Video/Source', 'device.api': 'v4l2', 'api.v4l2.path': '/dev/video0', 'media.role': 'Camera' }, 'suspended');
/** What xdg-desktop-portal-hyprland/-wlr publish for a screencast: a Video/Source with no device behind it. */
const SCREENCAST = node(90, { 'media.class': 'Video/Source', 'node.name': 'xdph-streaming-0', 'client.id': 45 });
const PORTAL = client(45, { 'application.name': 'xdg-desktop-portal-hyprland', 'application.process.binary': 'xdg-desktop-portal-hyprland', 'application.process.id': 2094 });

describe('parsePwDump', () => {
  it('sees a real recording of the microphone, with the app from its client', () => {
    expect(parsePwDump(recording, nobody)).toEqual({ mic: [{ app: 'pw-record', pid: 83109 }], camera: [], share: [] });
  });

  it("leaves out rpchat's own captures by process", () => {
    expect(parsePwDump(recording, own(83109)).mic).toEqual([]);
  });

  it('names a browser call on the microphone and the camera through PipeWire', () => {
    const dump = [
      MIC,
      CAMERA,
      client(69, { 'application.name': 'Google Chrome', 'application.process.binary': 'chrome', 'application.process.id': 4242 }),
      node(80, { 'media.class': 'Stream/Input/Audio', 'client.id': 69, 'node.name': 'Google Chrome input' }),
      node(81, { 'media.class': 'Stream/Input/Video', 'client.id': 69, 'application.name': 'Google Chrome' }),
      link(100, 58, 80),
      link(101, 58, 80),
      link(102, 65, 81),
    ];
    expect(parsePwDump(dump, nobody)).toEqual({ mic: [{ app: 'Google Chrome', pid: 4242 }], camera: [{ app: 'Google Chrome', pid: 4242 }], share: [] });
  });

  it('does not count recording what plays (a sink monitor) as the microphone', () => {
    const dump = [SPEAKERS, node(80, { 'media.class': 'Stream/Input/Audio', 'application.name': 'obs', 'application.process.id': 77 }), link(100, 57, 80)];
    expect(parsePwDump(dump, nobody).mic).toEqual([]);
  });

  it('ignores peak meters and always-on filters', () => {
    const dump = [
      MIC,
      node(80, { 'media.class': 'Stream/Input/Audio', 'application.name': 'PulseAudio Volume Control', 'application.process.binary': 'pavucontrol', 'application.process.id': 5 }),
      node(81, { 'media.class': 'Stream/Input/Audio', 'application.name': 'EasyEffects', 'application.process.binary': 'easyeffects' }),
      link(100, 58, 80),
      link(101, 58, 81),
    ];
    expect(parsePwDump(dump, nobody).mic).toEqual([]);
  });

  it('counts a virtual source (a noise-suppressed mic) as the microphone', () => {
    const dump = [node(70, { 'media.class': 'Audio/Source/Virtual', 'node.name': 'rnnoise_source' }), node(80, { 'media.class': 'Stream/Input/Audio', 'application.name': 'ZOOM VoiceEngine', 'application.process.id': 9 }), link(100, 70, 80)];
    expect(parsePwDump(dump, nobody).mic).toEqual([{ app: 'ZOOM VoiceEngine', pid: 9 }]);
  });

  it('tells a portal screencast from the camera', () => {
    const dump = [
      CAMERA,
      SCREENCAST,
      PORTAL,
      client(70, { 'application.name': 'Firefox', 'application.process.binary': 'firefox', 'application.process.id': 3000 }),
      node(82, { 'media.class': 'Stream/Input/Video', 'client.id': 70 }),
      link(103, 90, 82),
    ];
    expect(parsePwDump(dump, nobody)).toEqual({ mic: [], camera: [], share: [{ app: 'Firefox', pid: 3000 }] });
  });

  it('does not count a capture stream that is linked to nothing, or whose link failed', () => {
    const dump = [MIC, node(80, { 'media.class': 'Stream/Input/Audio', 'application.name': 'idle' }), node(81, { 'media.class': 'Stream/Input/Audio', 'application.name': 'broken' }), link(100, 58, 81, 'error')];
    expect(parsePwDump(dump, nobody).mic).toEqual([]);
  });

  it('survives anything that is not a dump', () => {
    for (const bad of [null, {}, 'x', [null, 1, { id: 'a' }, { id: 3, type: 'PipeWire:Interface:Node' }]]) {
      expect(parsePwDump(bad, nobody)).toEqual({ mic: [], camera: [], share: [] });
    }
  });
});

describe('the /proc side', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  /** A fake /proc: each process has fd symlinks, an exe link, comm and stat. */
  function fakeProc(procs: Array<{ pid: number; ppid: number; exe?: string; comm: string; fds: string[] }>): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-proc-'));
    for (const p of procs) {
      const base = path.join(dir, String(p.pid));
      fs.mkdirSync(path.join(base, 'fd'), { recursive: true });
      p.fds.forEach((target, i) => fs.symlinkSync(target, path.join(base, 'fd', String(i))));
      if (p.exe) fs.symlinkSync(p.exe, path.join(base, 'exe'));
      fs.writeFileSync(path.join(base, 'comm'), `${p.comm}\n`);
      fs.writeFileSync(path.join(base, 'stat'), `${p.pid} (${p.comm}) S ${p.ppid} 1 1 0 -1`);
    }
    fs.mkdirSync(path.join(dir, 'self'));
    return dir;
  }

  it('finds the processes holding /dev/video* and names them by executable', async () => {
    const root = fakeProc([
      { pid: 10, ppid: 1, exe: '/opt/zoom/zoom', comm: 'zoom', fds: ['/dev/null', '/dev/video0'] },
      { pid: 11, ppid: 1, comm: 'Web Content', fds: ['/dev/video2', '/dev/video3'] },
      { pid: 12, ppid: 1, comm: 'bash', fds: ['/dev/pts/1'] },
    ]);
    expect(await scanVideoHolders(root)).toEqual([
      { pid: 10, name: 'zoom' },
      { pid: 11, name: 'Web Content' },
    ]);
  });

  it("works out rpchat's family from the parent pids", async () => {
    const root = fakeProc([
      { pid: 100, ppid: 1, comm: 'rpchat', fds: [] },
      { pid: 101, ppid: 100, comm: 'rpchat (renderer)', fds: [] },
      { pid: 102, ppid: 101, comm: 'ffmpeg', fds: ['/dev/video0'] },
      { pid: 200, ppid: 1, comm: 'zoom', fds: ['/dev/video0'] },
    ]);
    const family = descendantsOf(100, await readParents(root));
    expect([...family].sort()).toEqual([100, 101, 102]);
    expect(holdersToApps(await scanVideoHolders(root), { isOwn: (pid) => family.has(pid) })).toEqual(['zoom']);
  });

  it('reads the parent past a comm with spaces and parentheses', () => {
    expect(parentFromStat('42 (Web (Content) x) S 7 42 42 0')).toBe(7);
    expect(parentFromStat('garbage')).toBeNull();
  });

  it('drops PipeWire itself and repeats of one app', () => {
    expect(holdersToApps([{ pid: 1, name: 'pipewire' }, { pid: 2, name: 'chrome' }, { pid: 3, name: 'chrome' }], nobody)).toEqual(['chrome']);
  });
});

describe('combineCallSources', () => {
  it('is all unknown with no source', () => {
    expect(combineCallSources(null, null)).toMatchObject({ inCall: null, screenSharing: null, cameraInUseBy: null, cameraKnown: false });
  });

  it('merges the PipeWire camera users with the /proc ones', () => {
    const state = combineCallSources({ mic: [{ app: 'Google Chrome', pid: 1 }], camera: [], share: [] }, ['zoom']);
    expect(state).toEqual({ inCall: true, screenSharing: false, cameraInUseBy: 'zoom', cameraKnown: true, micApps: ['Google Chrome'], cameraApps: ['zoom'], shareApps: [] });
  });

  it('without PipeWire, knows the camera but not the microphone or the screen', () => {
    expect(combineCallSources(null, [])).toMatchObject({ inCall: null, screenSharing: null, cameraInUseBy: null, cameraKnown: true });
    expect(combineCallSources(null, ['zoom'])).toMatchObject({ inCall: true, screenSharing: null, cameraInUseBy: 'zoom' });
  });
});

describe('parseCallStateOutput (the callState command)', () => {
  it('reads the keys it is given and leaves the rest unknown', () => {
    expect(parseCallStateOutput('{"inCall":true,"screenSharing":false,"cameraInUseBy":"Teams"}')).toMatchObject({ inCall: true, screenSharing: false, cameraInUseBy: 'Teams', cameraKnown: true });
    expect(parseCallStateOutput('{"screenSharing":true}')).toMatchObject({ inCall: null, screenSharing: true, cameraInUseBy: null, cameraKnown: false });
    expect(parseCallStateOutput('{"cameraInUseBy":null}')).toMatchObject({ cameraKnown: true });
    expect(parseCallStateOutput('{"cameraInUseBy":"zoom"}')).toMatchObject({ inCall: true });
  });

  it('is null for anything but a JSON object', () => {
    expect(parseCallStateOutput('yes')).toBeNull();
    expect(parseCallStateOutput('[1]')).toBeNull();
  });
});

describe('CallSampler', () => {
  const commands = (command?: { stdout: string; code?: number }) => ({
    isConfigured: async (name: string) => name === 'callState' && command !== undefined,
    runQuiet: async () => ({ code: command?.code ?? 0, stdout: command?.stdout ?? '', stderr: '' }),
  });

  it('uses the command when one is set, on any platform', async () => {
    const sampler = new CallSampler({ commands: commands({ stdout: '{"inCall":false,"screenSharing":true}' }) as never, platform: 'darwin' });
    expect(await sampler.sample()).toMatchObject({ inCall: false, screenSharing: true });
  });

  it('is unknown without a command outside Linux', async () => {
    const sampler = new CallSampler({ commands: commands() as never, platform: 'win32' });
    expect(await sampler.sample()).toMatchObject({ inCall: null, screenSharing: null, cameraKnown: false });
  });

  it('stops spawning pw-dump once it is known to be missing, and rate-limits the /proc scan', async () => {
    let dumps = 0;
    let clock = 0;
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-proc-'));
    try {
      const sampler = new CallSampler({
        commands: commands() as never,
        platform: 'linux',
        procRoot,
        now: () => clock,
        pwDump: async () => {
          dumps += 1;
          throw Object.assign(new Error('spawn pw-dump ENOENT'), { code: 'ENOENT' });
        },
      });
      expect(await sampler.sample()).toMatchObject({ inCall: null, screenSharing: null, cameraKnown: true });
      // A camera taken right after the scan is only seen once the scan may run again.
      fs.mkdirSync(path.join(procRoot, '55', 'fd'), { recursive: true });
      fs.symlinkSync('/dev/video0', path.join(procRoot, '55', 'fd', '3'));
      fs.writeFileSync(path.join(procRoot, '55', 'comm'), 'zoom\n');
      fs.writeFileSync(path.join(procRoot, '55', 'stat'), '55 (zoom) S 1 1 1');
      clock = PROC_SCAN_MS - 1;
      expect((await sampler.sample()).cameraInUseBy).toBeNull();
      clock = PROC_SCAN_MS;
      expect(await sampler.sample()).toMatchObject({ inCall: true, cameraInUseBy: 'zoom' });
      expect(dumps).toBe(1);
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it("leaves out rpchat's own children when PipeWire reports them", async () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-proc-'));
    try {
      for (const [pid, ppid] of [[500, 1], [83109, 500]] as const) {
        fs.mkdirSync(path.join(procRoot, String(pid), 'fd'), { recursive: true });
        fs.writeFileSync(path.join(procRoot, String(pid), 'stat'), `${pid} (x) S ${ppid} 1 1`);
      }
      const sampler = new CallSampler({ commands: commands() as never, platform: 'linux', procRoot, pid: 500, pwDump: async () => JSON.stringify(recording) });
      expect(await sampler.sample()).toMatchObject({ inCall: false, micApps: [] });
      const stranger = new CallSampler({ commands: commands() as never, platform: 'linux', procRoot, pid: 999, pwDump: async () => JSON.stringify(recording) });
      expect(await stranger.sample()).toMatchObject({ inCall: true, micApps: ['pw-record'] });
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });
});
