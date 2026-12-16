import type { CapabilityModuleSpec } from '@rp/shared';

export const voiceModule: CapabilityModuleSpec = {
  id: 'voice',
  version: '2.4.0',
  title: 'Voice',
  summary: 'Speak out loud in your own voice, transcribe recordings, ask the user to record something for you, and call them.',
  permission: 'pack',
  apiTypeName: 'VoiceApi',
  typings: `/** One open recording request, as sdk.voice.pending() lists it. */
interface VoiceRequest {
  requestId: string;
  /** Your own id, as passed to ask. */
  id: string;
  reason: string;
  /** The longest the recording may be, in seconds. */
  maxSeconds: number;
  /** The device it went (or goes) to. */
  device: string;
  /** What you asked for: "auto", "phone", "desktop", an id or a name. */
  asked: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * Text to speech in the character's own voice, and speech to text of recordings, both made by the
 * server's speech engine, and recordings asked of the user. Nothing fails silently: when no voice
 * can be made or nothing can transcribe, the call throws CAPABILITY_FAILED.
 */
interface VoiceApi {
  /**
   * Say text out loud. Resolves when playback starts, unless wait is true.
   * @param text What to say, up to 2000 characters, as plain speech. Keep it short. The server directs the delivery (laughs, sighs, whispering, your moods) itself just before it is spoken.
   * @param opts emotion: the mood to start in, one of emotions(); wait: resolve only after playback ends;
   *   device: where to play it, as for sdk.media.playAudio: "auto" (default, where the user is), "desktop", "phone", or a paired device's id or name. A phone plays it under its audio rules (headphones only by default).
   * @returns The device it played on, the saved clip, its length, text: the line as it was performed, the moods used, and unknownEmotions: moods you asked for that your voice does not have (said in your own voice instead).
   * @example await sdk.voice.speak("Dinner is ready! Come on, it's getting cold.");
   * @example await sdk.voice.speak("Good girl.", { device: "phone" });
   * @example await sdk.voice.speak("I missed you.", { emotion: "sad" });
   */
  speak(text: string, opts?: { emotion?: string; wait?: boolean; device?: "auto" | "desktop" | "phone" | string }): Promise<{ device?: string; file: AssetRef; durationMs: number; text: string; emotions: string[]; unknownEmotions?: string[] }>;
  /**
   * Make a line of speech without playing it: the same voice, moods and direction as speak, saved
   * as a wav in your home (voice/, the most recent 200 lines kept). Send it on with
   * sdk.messaging.notify(text, { attach: [file] }) or play it later with sdk.media.playAudio(file).
   * @param text What to say, up to 2000 characters, as plain speech.
   * @param opts emotion: the mood to start in, one of emotions().
   * @returns The saved clip, its length, text: the line as it was performed, the moods used, and unknownEmotions as for speak.
   * @example const note = await sdk.voice.render("Good morning, sleepyhead.", { emotion: "happy" });
   */
  render(text: string, opts?: { emotion?: string }): Promise<{ file: AssetRef; durationMs: number; text: string; emotions: string[]; unknownEmotions?: string[] }>;
  /**
   * The moods your voice has (character.json voice.emotions), e.g. ["happy", "sad", "teasing"], for speak's emotion option.
   * @returns Their names; empty when your voice has only one.
   */
  emotions(): Promise<string[]>;
  /** Stop any speech in progress. */
  stop(): Promise<void>;
  /**
   * Transcribe an audio file: a phone voice message ("companion/….m4a" in your home), a pack asset, a recording.
   * @param file The audio, as an AssetRef or a pack path ("home:<path>" for a home file).
   * @param opts language: a hint such as "en" or "de" (default: detected).
   * @returns What was said (empty if nothing was understood), the language heard when known, and the audio's length.
   * @example const { text } = await sdk.voice.transcribe({ source: "home", path: "companion/2026-12-11T09-00-00-000Z-ab12cd34.m4a" });
   */
  transcribe(file: AssetRef | string, opts?: { language?: string }): Promise<{ text: string; language: string | null; durationMs: number }>;
  /**
   * Ask the user to record something for you. Nothing is recorded without them: on a phone a
   * notification opens the recording screen, on a desktop (only while they are at it) a prompt opens
   * a recording window. Returns at once; listen for 'voice-recorded' { id, requestId, asset,
   * durationMs, device, text, language?, transcribeError?, capture?, recordedAt } (text is the
   * server's transcript; '' with transcribeError when it could not be made), 'voice-declined'
   * { id, requestId, device } or 'voice-expired' { id, requestId }. An offline phone gets the
   * request when it comes back, until it expires.
   * @param req id: your own name for it (one open request per id, at most 10 open); reason: shown
   *   to the user, up to 200 characters; maxSeconds: 1..120 (default 30); device: 'auto' (default:
   *   the device the user is on, else a phone), "phone", "desktop", an id or a name; expiresInMs:
   *   60000..21600000 (default 30 minutes).
   * @returns requestId, the device it went to, and whether that device is online now.
   * @throws CAPABILITY_FAILED { reason: 'no-device', ability: 'voice-ask', devices } when no device can.
   * @example await sdk.voice.ask({ id: "goodnight", reason: "Say goodnight to me", maxSeconds: 15 });
   */
  ask(req: { id: string; reason: string; maxSeconds?: number; device?: 'auto' | 'phone' | 'desktop' | string; expiresInMs?: number }): Promise<{ requestId: string; device: string; online: boolean }>;
  /**
   * Ask for a recording and wait for it, as ask does (the voice-* event still fires, with an id of its own).
   * @param req as ask, without id and expiresInMs; device defaults to the one whose event started this run
   *   (a ticked to-do), else 'auto'; timeoutMs: 60000..540000 (default 300000), then { expired: true }.
   * @returns The recording as in voice-recorded, or { declined: true } / { expired: true }.
   * @example const r = await sdk.voice.record({ reason: "Say the magic word" }); const ok = "text" in r && /please/i.test(r.text);
   */
  record(req: { reason: string; maxSeconds?: number; device?: 'auto' | 'phone' | 'desktop' | string; timeoutMs?: number }): Promise<{ asset: AssetRef; text: string; durationMs: number; device: string; language?: string; transcribeError?: string; capture?: { takenAt: string; location?: { lat: number; lon: number; accuracyM?: number }; device: string; verified: true }; recordedAt: string } | { declined: true } | { expired: true }>;
  /** Your open recording requests, oldest first. */
  pending(): Promise<VoiceRequest[]>;
  /**
   * Withdraw an open recording request (by the id you gave ask). Returns false when there was none.
   * @example await sdk.voice.cancel("goodnight");
   */
  cancel(id: string): Promise<boolean>;
  /**
   * Call the user live: their device rings (~45 s) with your name and picture. Once answered you
   * say \`opening\`, then each thing they say gets your reply spoken in your voice; they can talk
   * over you, hang up, or press Stop. Returns at once; then 'voice-call-answered',
   * 'voice-call-declined' { reason } or 'voice-call-ended' { seconds, transcript, reason }.
   * @param opts opening: first line (≤2000 chars); maxMinutes: default 10, max 30; device: 'auto'
   *   (default), "desktop", "phone", an id or name; note: a turn note for every reply (≤1000 chars).
   * @throws CAPABILITY_FAILED { reason: 'busy' | 'driving' | 'no-device' | 'no-speech' | 'no-voice' }.
   * @example const { callId } = await sdk.voice.call({ opening: "Hey you. Got a minute?", note: "Keep it light." });
   */
  call(opts?: { opening?: string; maxMinutes?: number; device?: 'auto' | 'desktop' | 'phone' | string; note?: string }): Promise<{ callId: string; device: string }>;
  /**
   * Hang up your call (ringing or answered). Returns false when that call is not in progress.
   * @example await sdk.voice.endCall(callId);
   */
  endCall(callId: string): Promise<boolean>;
}`,
  docs: `Talk out loud, transcribe recordings, ask the user to record something, and call them. Requires the \`voice\` capability.

- Speak for short, spoken-worthy lines (a greeting when the user comes back, a reminder, a joke) — not your whole reply. Your chat text still appears as usual, so avoid saying and typing the same sentence.
- You already sound like yourself: the server clones your voice from the recording in your character's configuration. Without one, \`speak\` fails.
- Write the line as plain speech, the way you would say it. The server directs the performance for you just before it is spoken: it adds the laughs, sighs and whispers and switches between your moods. You may give the starting mood with \`{ emotion }\` (one of \`emotions()\`). Never write bracketed tags or stage directions, in a spoken line or in your chat.
- It plays where the user is, like \`sdk.media.playAudio\`; \`device: "phone"\` (or "desktop") picks one. The phone's audio rules apply: headphones only unless the user allows the speaker, silent mode and driving refuse it.
- \`render(text)\` makes the same speech without playing it and returns the file, for a voice note: \`sdk.messaging.notify(text, { attach: [file] })\`.
- Use \`wait: true\` only when the next thing depends on the speech having finished.
- \`transcribe()\` returns plain text, possibly empty; confirm what you understood before acting on it. Phone voice messages arrive already transcribed in the chat; \`transcribe()\` is for other recordings.
- To hear the user, ask: \`ask({ id, reason })\` returns at once; the user records it on their phone or desktop, or says no. Handle \`voice-recorded\` (with \`text\`, the transcript, and \`asset\` in your home), \`voice-declined\` and \`voice-expired\` in \`sdk.events.on\` with \`filter: { id }\`. One open request per \`id\`, at most 10; \`pending()\`, \`cancel(id)\`. Nothing ever listens without the user.
- To talk live, \`call({ opening, note })\` rings the user; handle \`voice-call-answered\`, \`-declined\` and \`-ended\` (with the \`transcript\`) with \`filter: { callId }\`. Your call replies are spoken: short, no emotes or formatting. One call at a time, never while driving; a decline is an answer, do not ring again at once.
- \`speak()\`, \`transcribe()\` and \`call()\` need the server's speech engine (without it \`voice-recorded\` has \`text: ''\` and \`transcribeError\`). A CAPABILITY_FAILED from any method names what is missing — tell the user rather than retrying.

\`\`\`ts
const said = await sdk.voice.speak("Welcome back! Tea?");
return { clip: said.file.path, ms: said.durationMs };
\`\`\``,
  methods: {
    speak: { description: 'Speak text through the speakers.' },
    render: { description: 'Make a line of speech into an audio file without playing it.' },
    stop: { description: 'Stop speech in progress.' },
    emotions: { description: "List the moods of the character's voice." },
    transcribe: { description: 'Transcribe an audio file to text.' },
    ask: { description: 'Ask the user to record something on one of their devices.', dangerous: true },
    record: { description: 'Ask the user to record something and wait for it.', dangerous: true },
    pending: { description: 'Read your open recording requests.' },
    cancel: { description: 'Withdraw an open recording request.' },
    call: { description: 'Call the user: a live voice call they answer on a device.', dangerous: true },
    endCall: { description: 'Hang up your voice call.' },
  },
};
