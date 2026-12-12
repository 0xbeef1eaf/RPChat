/**
 * The call window (`voice-call`, main/capabilities/call-window.ts): an incoming call from a
 * character with Answer and Decline; once answered, the microphone streams raw mono float PCM to
 * main a few times a second (an AudioWorklet, ScriptProcessor when worklets are not available) and
 * the character's lines play here. Hang up is always on screen during the call. The microphone
 * opens only after Answer and closes when the call ends. Its only API is `window.rpCall`
 * (preload/call.ts).
 */

interface CallBridge {
  info(): Promise<{ name: string; picture?: string }>;
  answer(): void;
  decline(): void;
  hangUp(): void;
  samples(pcm: Float32Array, sampleRate: number): void;
  fail(message: string): void;
  onPlay(fn: (wav: Uint8Array) => void): void;
  onStop(fn: () => void): void;
  onEnded(fn: (reason: string) => void): void;
}

const bridge = (window as unknown as { rpCall?: CallBridge }).rpCall;

/** The server's speech to text takes 16 kHz. */
const PREFERRED_RATE = 16_000;
/** How often the collected samples go to main. */
const FLUSH_MS = 100;

const WORKLET_SOURCE = `
class RpCallTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('rp-call-tap', RpCallTap);
`;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};

const ui = {
  root: document.querySelector('.call') as HTMLElement,
  picture: $<HTMLImageElement>('picture'),
  initial: $('initial'),
  name: $('name'),
  status: $('status'),
  level: $('level'),
  answer: $<HTMLButtonElement>('answer'),
  decline: $<HTMLButtonElement>('decline'),
  hangup: $<HTMLButtonElement>('hangup'),
};

const ENDED_TEXT: Record<string, string> = {
  'hung-up': 'Call ended',
  ended: 'They hung up',
  'time-limit': 'Call ended (time is up)',
  stopped: 'Call ended (Stop)',
  driving: 'Call ended (driving)',
  lost: 'Call lost',
  declined: 'Declined',
  unanswered: 'Missed call',
  microphone: 'The microphone could not be opened',
};

let pending: Float32Array[] = [];
let pendingLength = 0;
let live: { stream: MediaStream; context: AudioContext; flush: number; clock: number } | null = null;
let player: HTMLAudioElement | null = null;
let playerUrl: string | null = null;
let over = false;

const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

function collect(samples: Float32Array): void {
  pending.push(samples);
  pendingLength += samples.length;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += (samples[i] ?? 0) * (samples[i] ?? 0);
  ui.level.style.width = `${Math.min(100, Math.round(Math.sqrt(sum / Math.max(1, samples.length)) * 400))}%`;
}

function flush(sampleRate: number): void {
  if (!bridge || pendingLength === 0) return;
  const all = new Float32Array(pendingLength);
  let offset = 0;
  for (const part of pending) {
    all.set(part, offset);
    offset += part.length;
  }
  pending = [];
  pendingLength = 0;
  bridge.samples(all, sampleRate);
}

async function openContext(): Promise<AudioContext> {
  try {
    return new AudioContext({ sampleRate: PREFERRED_RATE });
  } catch {
    return new AudioContext();
  }
}

async function openMicrophone(): Promise<void> {
  if (!bridge) return;
  let stream: MediaStream;
  try {
    // Echo cancellation keeps the character's own voice out of what the server hears.
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (err) {
    bridge.fail(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    return;
  }
  if (over) {
    for (const track of stream.getTracks()) track.stop();
    return;
  }
  const context = await openContext();
  const source = context.createMediaStreamSource(stream);
  const sink = context.createGain();
  sink.gain.value = 0;
  sink.connect(context.destination);
  try {
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
    await context.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const node = new AudioWorkletNode(context, 'rp-call-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    node.port.onmessage = (event: MessageEvent<Float32Array>) => collect(event.data);
    source.connect(node);
    node.connect(sink);
  } catch {
    const processor = context.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (event) => collect(new Float32Array(event.inputBuffer.getChannelData(0)));
    source.connect(processor);
    processor.connect(sink);
  }
  await context.resume().catch(() => undefined);
  for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => bridge.fail('the microphone was disconnected'));
  const startedAt = performance.now();
  live = {
    stream,
    context,
    flush: window.setInterval(() => flush(context.sampleRate), FLUSH_MS),
    clock: window.setInterval(() => {
      ui.status.textContent = clock(performance.now() - startedAt);
    }, 500),
  };
}

function closeMicrophone(): void {
  pending = [];
  pendingLength = 0;
  if (!live) return;
  window.clearInterval(live.flush);
  window.clearInterval(live.clock);
  for (const track of live.stream.getTracks()) track.stop();
  void live.context.close().catch(() => undefined);
  live = null;
  ui.level.style.width = '0%';
}

function stopPlayback(): void {
  if (player) {
    player.pause();
    player.removeAttribute('src');
    player = null;
  }
  if (playerUrl) {
    URL.revokeObjectURL(playerUrl);
    playerUrl = null;
  }
}

function play(wav: Uint8Array): void {
  if (over) return;
  stopPlayback();
  playerUrl = URL.createObjectURL(new Blob([new Uint8Array(wav)], { type: 'audio/wav' }));
  player = new Audio(playerUrl);
  player.addEventListener('ended', stopPlayback, { once: true });
  void player.play().catch(() => undefined);
}

function answer(): void {
  if (over) return;
  ui.root.classList.remove('ringing');
  ui.root.classList.add('connected');
  ui.answer.hidden = true;
  ui.decline.hidden = true;
  ui.hangup.hidden = false;
  ui.hangup.focus();
  ui.status.textContent = 'Connecting…';
  bridge?.answer();
  void openMicrophone();
}

function hangUp(): void {
  if (over) return;
  closeMicrophone();
  stopPlayback();
  bridge?.hangUp();
}

function ended(reason: string): void {
  over = true;
  closeMicrophone();
  stopPlayback();
  ui.root.classList.remove('ringing', 'connected');
  ui.answer.hidden = true;
  ui.decline.hidden = true;
  ui.hangup.hidden = true;
  ui.status.textContent = ENDED_TEXT[reason] ?? 'Call ended';
}

async function boot(): Promise<void> {
  if (!bridge) {
    ui.status.textContent = 'This page must be opened by the rpchat desktop app.';
    ui.answer.disabled = true;
    return;
  }
  const info = await bridge.info();
  ui.name.textContent = info.name;
  document.title = `${info.name} is calling`;
  if (info.picture) {
    ui.picture.src = info.picture;
    ui.picture.hidden = false;
    ui.initial.hidden = true;
  } else {
    ui.initial.textContent = info.name.slice(0, 1).toUpperCase();
  }
  ui.answer.addEventListener('click', answer);
  ui.decline.addEventListener('click', () => {
    if (!over) bridge.decline();
  });
  ui.hangup.addEventListener('click', hangUp);
  bridge.onPlay(play);
  bridge.onStop(stopPlayback);
  bridge.onEnded(ended);
  ui.answer.focus();
}

void boot();

export {};
