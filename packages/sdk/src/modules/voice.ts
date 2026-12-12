import type { CapabilityModuleSpec } from '@rp/shared';

export const voiceModule: CapabilityModuleSpec = {
  id: 'voice',
  version: '2.3.0',
  title: 'Voice',
  summary: 'Speak out loud in your own voice, transcribe recordings, ask the user to record something for you, and listen for a word.',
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
  /** Your open recording requests, oldest first. */
  pending(): Promise<VoiceRequest[]>;
  /**
   * Withdraw an open recording request (by the id you gave ask). Returns false when there was none.
   * @example await sdk.voice.cancel("goodnight");
   */
  cancel(id: string): Promise<boolean>;
  /**
   * Listen on the user's desktop microphone until they say one of the phrases. The desktop records
   * short chunks back to back and the server's speech engine transcribes them; nothing is kept.
   * Small recognition mistakes, case and punctuation are forgiven, a filler word inside a phrase
   * ("yes, um, Nyx") still counts, and a phrase cut in half between two chunks is still caught.
   * Only a desktop listens (online, no other app on a call with the microphone); not a phone.
   * @param phrases What to listen for: one phrase or 1..20 (e.g. ["red"], ["yes nyx", "thank you"]).
   * @param opts timeoutMs: how long to listen, 1000..300000 (default 10000); the wait does not count
   *   against your action's time budget. chunkSeconds: length of each chunk, 1..15 (default 3; shorter
   *   answers sooner, longer recognises better). background: return { id } at once and keep listening
   *   for up to 30 minutes (timeoutMs up to 1800000), raising a 'voice-heard' event
   *   { id, heard, hits, text, device } for every chunk with a hit; one background listen per
   *   character, a new one replaces it. once: with background, stop after the first hit. device:
   *   "auto" / "desktop" (default) or a desktop's id or name.
   * @returns heard: the first phrase heard, as you wrote it, or null at the timeout; text: what was
   *   said in that chunk (everything heard, when nothing matched); hits: each phrase heard in that
   *   chunk with how often; elapsedMs; device: the desktop that listened. With background:
   *   { id, timeoutMs, device }.
   * @throws CAPABILITY_FAILED { reason: 'no-device', ability: 'listen' } when no desktop can listen,
   *   { reason: 'no-speech' } without the server's speech engine, { reason: 'microphone' } when the
   *   microphone could not be opened.
   * @example const r = await sdk.voice.listenFor(["yes nyx"], { timeoutMs: 15000 });
   *   return r.heard ? "said it" : "silence";
   * @example const { id } = await sdk.voice.listenFor(["red"], { background: true, timeoutMs: 1800000 });
   *   await sdk.events.on("voice-heard", async () => { await lib.stop({ what: "all" }); }, { filter: { id } });
   */
  listenFor(phrases: string | string[], opts?: { timeoutMs?: number; chunkSeconds?: number; background?: boolean; once?: boolean; device?: "auto" | "desktop" | string }): Promise<{ heard: string | null; text: string; hits: Array<{ phrase: string; count: number }>; elapsedMs: number; device: string } | { id: string; timeoutMs: number; device: string }>;
  /**
   * Stop your background listenFor.
   * @param id Only stop it if it is this one.
   * @returns true if one was stopped.
   */
  stopListening(id?: string): Promise<boolean>;
}`,
  docs: `Talk out loud, transcribe recordings, ask the user to record something, and listen for a word. Requires the \`voice\` capability.

- Speak for short, spoken-worthy lines (a greeting when the user comes back, a reminder, a joke) — not your whole reply. Your chat text still appears as usual, so avoid saying and typing the same sentence.
- You already sound like yourself: the server clones your voice from the recording in your character's configuration. Without one, \`speak\` fails.
- Write the line as plain speech, the way you would say it. The server directs the performance for you just before it is spoken: it adds the laughs, sighs and whispers and switches between your moods. You may give the starting mood with \`{ emotion }\` (one of \`emotions()\`). Never write bracketed tags or stage directions, in a spoken line or in your chat.
- It plays where the user is, like \`sdk.media.playAudio\`; \`device: "phone"\` (or "desktop") picks one. The phone's audio rules apply: headphones only unless the user allows the speaker, silent mode and driving refuse it.
- Use \`wait: true\` only when the next thing depends on the speech having finished.
- \`transcribe()\` returns plain text, possibly empty; confirm what you understood before acting on it. Phone voice messages arrive already transcribed in the chat; \`transcribe()\` is for other recordings.
- To hear the user, ask: \`ask({ id, reason })\` returns at once; the user records it on their phone or desktop, or says no. Handle \`voice-recorded\` (with \`text\`, the transcript, and \`asset\` in your home), \`voice-declined\` and \`voice-expired\` in \`sdk.events.on\` with \`filter: { id }\`. One open request per \`id\`, at most 10; \`pending()\`, \`cancel(id)\`. \`listenFor\` (below) listens without asking each time; the user can switch it off under Settings → Permissions.
- \`listenFor()\` is for spoken words you can check without a model: a trigger word, a safeword, "yes Nyx", counting thank-yous. It only listens on a desktop (a phone cannot yet) and while no call has the microphone, so treat it as an extra way in, never the only one. A word said across a chunk boundary is caught; recognition can still miss a mumble, so listen a little longer rather than retrying at once. Stop a background listen with \`stopListening()\` when the scene is over.
- \`speak()\`, \`transcribe()\` and \`listenFor()\` need the server's speech engine (without it \`voice-recorded\` has \`text: ''\` and \`transcribeError\`). A CAPABILITY_FAILED from any method names what is missing — tell the user rather than retrying.

\`\`\`ts
const said = await sdk.voice.speak("Welcome back! Tea?");
return { clip: said.file.path, ms: said.durationMs };
\`\`\``,
  methods: {
    speak: { description: 'Speak text through the speakers.' },
    stop: { description: 'Stop speech in progress.' },
    emotions: { description: "List the moods of the character's voice." },
    transcribe: { description: 'Transcribe an audio file to text.' },
    ask: { description: 'Ask the user to record something on one of their devices.', dangerous: true },
    pending: { description: 'Read your open recording requests.' },
    cancel: { description: 'Withdraw an open recording request.' },
    listenFor: { description: 'Listen on the desktop microphone until the user says one of some phrases.', dangerous: true },
    stopListening: { description: 'Stop a background listenFor.' },
  },
};
