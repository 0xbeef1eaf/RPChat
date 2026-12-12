/**
 * The hidden listener page (`sdk.voice.listenFor`, main/capabilities/listen-window.ts). Opens the
 * microphone as soon as it loads and streams raw mono float PCM to main a few times a second,
 * through an AudioWorklet (ScriptProcessor when worklets are not available), until main closes the
 * page. Its only API is `window.rpListener` (preload/listener.ts).
 */

interface ListenerBridge {
  samples(pcm: Float32Array, sampleRate: number): void;
  fail(message: string): void;
}

const bridge = (window as unknown as { rpListener?: ListenerBridge }).rpListener;

/** The server's speech to text takes 16 kHz; asking for it keeps each chunk a third of 48 kHz. */
const PREFERRED_RATE = 16_000;
/** How often the collected samples go to main. */
const FLUSH_MS = 200;

const WORKLET_SOURCE = `
class RpListenerTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('rp-listener-tap', RpListenerTap);
`;

let pending: Float32Array[] = [];
let pendingLength = 0;

function collect(samples: Float32Array): void {
  pending.push(samples);
  pendingLength += samples.length;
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

async function start(): Promise<void> {
  if (!bridge) return;
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (err) {
    bridge.fail(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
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
    const node = new AudioWorkletNode(context, 'rp-listener-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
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
  window.setInterval(() => flush(context.sampleRate), FLUSH_MS);
}

void start();

export {};
