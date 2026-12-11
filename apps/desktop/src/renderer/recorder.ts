/**
 * The voice recorder window (`recorder.record`, main/capabilities/recorder-window.ts). Records the
 * microphone as raw float PCM through an AudioWorklet (ScriptProcessor when worklets are not
 * available) — no MediaRecorder, the server cannot decode opus — and hands the samples to main,
 * which encodes the WAV. Its only API is `window.rpRecorder` (preload/recorder.ts).
 */

interface RecorderBridge {
  request(): Promise<{ who: string; reason: string; maxSeconds: number }>;
  finish(pcm: Float32Array, sampleRate: number): void;
  cancel(): void;
  fail(message: string): void;
}

const bridge = (window as unknown as { rpRecorder?: RecorderBridge }).rpRecorder;

/** Speech needs no more; the server's speech-to-text takes 16 kHz, and the file is a third of 48 kHz. */
const PREFERRED_RATE = 16_000;

const WORKLET_SOURCE = `
class RpRecorderTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('rp-recorder-tap', RpRecorderTap);
`;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};

const ui = {
  root: document.querySelector('.rec') as HTMLElement,
  who: $('who'),
  reason: $('reason'),
  level: $('level'),
  elapsed: $('elapsed'),
  limit: $('limit'),
  status: $('status'),
  record: $<HTMLButtonElement>('record'),
  stop: $<HTMLButtonElement>('stop'),
  play: $<HTMLButtonElement>('play'),
  rerecord: $<HTMLButtonElement>('rerecord'),
  send: $<HTMLButtonElement>('send'),
  cancel: $<HTMLButtonElement>('cancel'),
};

const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

type Phase = 'idle' | 'starting' | 'recording' | 'recorded';

let maxSeconds = 30;
let phase: Phase = 'idle';
let chunks: Float32Array[] = [];
let sampleCount = 0;
let sampleRate = PREFERRED_RATE;
let recorded: Float32Array<ArrayBuffer> | null = null;
let live: { stream: MediaStream; context: AudioContext; timer: number; startedAt: number } | null = null;
let player: AudioContext | null = null;

function show(next: Phase): void {
  phase = next;
  ui.root.classList.toggle('recording', next === 'recording');
  ui.record.hidden = next !== 'idle' && next !== 'starting';
  ui.record.disabled = next === 'starting';
  ui.stop.hidden = next !== 'recording';
  ui.play.hidden = next !== 'recorded';
  ui.rerecord.hidden = next !== 'recorded';
  ui.send.hidden = next !== 'recorded';
  ui.send.disabled = !recorded || recorded.length === 0;
}

function onSamples(samples: Float32Array): void {
  if (phase !== 'recording') return;
  const room = maxSeconds * sampleRate - sampleCount;
  const take = room < samples.length ? samples.subarray(0, Math.max(0, room)) : samples;
  if (take.length) {
    chunks.push(take);
    sampleCount += take.length;
  }
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += (samples[i] ?? 0) * (samples[i] ?? 0);
  const rms = Math.sqrt(sum / Math.max(1, samples.length));
  ui.level.style.width = `${Math.min(100, Math.round(rms * 400))}%`;
  if (sampleCount >= maxSeconds * sampleRate) stop();
}

async function openContext(): Promise<AudioContext> {
  try {
    return new AudioContext({ sampleRate: PREFERRED_RATE });
  } catch {
    return new AudioContext();
  }
}

async function start(): Promise<void> {
  if (phase !== 'idle') return;
  show('starting');
  ui.status.textContent = 'Opening the microphone…';
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (err) {
    const name = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    bridge?.fail(name);
    return;
  }
  const context = await openContext();
  sampleRate = context.sampleRate;
  chunks = [];
  sampleCount = 0;
  recorded = null;
  const source = context.createMediaStreamSource(stream);
  const sink = context.createGain();
  sink.gain.value = 0;
  sink.connect(context.destination);
  try {
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    await context.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(context, 'rp-recorder-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => onSamples(event.data);
    source.connect(node);
    node.connect(sink);
  } catch {
    const processor = context.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (event) => onSamples(new Float32Array(event.inputBuffer.getChannelData(0)));
    source.connect(processor);
    processor.connect(sink);
  }
  await context.resume().catch(() => undefined);
  const startedAt = performance.now();
  const timer = window.setInterval(() => {
    const ms = Math.min(maxSeconds * 1000, (sampleCount / sampleRate) * 1000);
    ui.elapsed.textContent = clock(ms);
    ui.status.textContent = `Recording — ${clock(maxSeconds * 1000 - ms)} left`;
    // The audio thread stalls only if something is wrong; the wall clock still ends the take.
    if (performance.now() - startedAt > (maxSeconds + 2) * 1000) stop();
  }, 100);
  live = { stream, context, timer, startedAt };
  show('recording');
  ui.status.textContent = 'Recording…';
}

function release(): void {
  if (!live) return;
  window.clearInterval(live.timer);
  for (const track of live.stream.getTracks()) track.stop();
  void live.context.close().catch(() => undefined);
  live = null;
}

function stop(): void {
  if (phase !== 'recording') return;
  release();
  const all = new Float32Array(sampleCount);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  chunks = [];
  recorded = all;
  ui.level.style.width = '0%';
  ui.elapsed.textContent = clock((all.length / sampleRate) * 1000);
  ui.status.textContent = all.length ? 'Send it, listen back, or record again.' : 'Nothing was recorded. Try again.';
  show('recorded');
}

function play(): void {
  if (!recorded || !recorded.length) return;
  void player?.close().catch(() => undefined);
  const context = new AudioContext();
  player = context;
  const buffer = context.createBuffer(1, recorded.length, sampleRate);
  buffer.copyToChannel(recorded, 0);
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  node.start();
}

function rerecord(): void {
  void player?.close().catch(() => undefined);
  player = null;
  recorded = null;
  sampleCount = 0;
  ui.elapsed.textContent = clock(0);
  ui.status.textContent = '';
  show('idle');
  void start();
}

function send(): void {
  if (!recorded || !recorded.length) return;
  ui.send.disabled = true;
  ui.status.textContent = 'Sending…';
  bridge?.finish(recorded, sampleRate);
}

function cancel(): void {
  release();
  bridge?.cancel();
}

async function boot(): Promise<void> {
  if (!bridge) {
    ui.status.textContent = 'This page must be opened by the rpchat desktop app.';
    ui.record.disabled = true;
    return;
  }
  const req = await bridge.request();
  maxSeconds = req.maxSeconds;
  ui.who.textContent = `${req.who} asks for a voice message`;
  ui.reason.textContent = req.reason;
  ui.limit.textContent = clock(maxSeconds * 1000);
  ui.record.addEventListener('click', () => void start());
  ui.stop.addEventListener('click', stop);
  ui.play.addEventListener('click', play);
  ui.rerecord.addEventListener('click', rerecord);
  ui.send.addEventListener('click', send);
  ui.cancel.addEventListener('click', cancel);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') cancel();
  });
  show('idle');
  ui.record.focus();
}

void boot();
