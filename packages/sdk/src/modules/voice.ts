import type { CapabilityModuleSpec } from '@rp/shared';

export const voiceModule: CapabilityModuleSpec = {
  id: 'voice',
  version: '1.4.0',
  title: 'Voice',
  summary: "Speak out loud in your own voice, transcribe voice messages, and (with approval) listen through the microphone.",
  permission: 'pack',
  apiTypeName: 'VoiceApi',
  typings: `/**
 * Text to speech in the character's own voice, and speech to text. Nothing fails silently: when no
 * voice can be made or nothing can transcribe, the call throws CAPABILITY_FAILED.
 */
interface VoiceApi {
  /**
   * Say text out loud. Resolves when playback starts, unless wait is true.
   * @param text What to say, up to 2000 characters. Keep it short. It may carry delivery tags where they belong:
   *   [laugh] [chuckle] [sigh] [gasp] [cough] [clear throat] [sniff] [groan] [shush], or a tone for what follows:
   *   [whispering] [happy] [sarcastic] [angry] [fear] [surprised] [crying] [dramatic].
   *   [emotion: sad] switches to one of your voice's moods (see emotions()) for what follows; [emotion: default] switches back.
   * @param opts emotion: the mood to start in, one of emotions(); rate: speed multiplier 0.5..2 (default 1); voice: a different voice model than the character's own, by name; wait: resolve only after playback ends;
   *   device: where to play it, as for sdk.media.playAudio: "auto" (default, where the user is), "desktop", "phone", or a paired device's id or name. A phone plays it under its audio rules (headphones only by default).
   * @returns The device it played on, and (when the server made the voice) the saved clip, its length, the moods
   *   used, and unknownEmotions: moods you asked for that your voice does not have (said in your own voice instead).
   * @example await sdk.voice.speak("Dinner is ready! [chuckle] Come on, it's getting cold.");
   * @example await sdk.voice.speak("Good girl.", { device: "phone" });
   * @example await sdk.voice.speak("[emotion: sad] I missed you. [emotion: happy] But you're here now!");
   */
  speak(text: string, opts?: { emotion?: string; rate?: number; voice?: string; wait?: boolean; device?: "auto" | "desktop" | "phone" | string }): Promise<void | { device?: string; file?: AssetRef; durationMs?: number; emotions?: string[]; unknownEmotions?: string[] }>;
  /**
   * The moods your voice has (character.json voice.emotions), e.g. ["happy", "sad", "teasing"].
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
   * Record the microphone and transcribe it. Recording stops on silence or at maxSeconds.
   * @param opts maxSeconds: recording cap (default 10, max 60).
   * @returns The transcript (empty string if nothing was understood).
   * @example const { text } = await sdk.voice.listen({ maxSeconds: 8 });
   */
  listen(opts?: { maxSeconds?: number }): Promise<{ text: string }>;
  /**
   * Listen until the user says one of the phrases. Speech is recognised on this computer by the
   * user's Listen command, in short chunks; small recognition mistakes, case and punctuation are
   * forgiven, and a filler word inside a phrase ("yes, um, Velvet") still counts.
   * @param phrases What to listen for, 1..20 phrases (e.g. ["yes velvet", "thank you"]).
   * @param opts timeoutMs: how long to listen, 1000..300000 (default 10000); the wait does not count
   *   against your action's time budget. chunkSeconds: length of each recorded chunk, 1..15 (default
   *   3; shorter answers sooner, longer recognises better). background: return { id } at once and keep
   *   listening for up to 30 minutes (timeoutMs up to 1800000), raising a 'voice-heard' event
   *   { id, heard, hits, text } for every chunk with a hit; only one background listen per character,
   *   a new one replaces it. once: with background, stop after the first hit.
   * @returns heard: the first phrase heard, as you wrote it, or null at the timeout; text: what was said
   *   in that chunk (everything heard, when nothing matched); hits: each phrase heard in that chunk with
   *   how often; elapsedMs. With background: { id, timeoutMs }.
   * @example const r = await sdk.voice.listenFor(["yes velvet"], { timeoutMs: 15000 });
   *   return r.heard ? "she said it" : "silence";
   * @example const { id } = await sdk.voice.listenFor(["thank you"], { background: true, timeoutMs: 600000 });
   *   await sdk.events.on("voice-heard", async (input) => {
   *     await sdk.state.set("thanks", Number(await sdk.state.get("thanks") ?? 0) + Number(input.data.hits[0].count));
   *   }, { filter: { id } });
   */
  listenFor(phrases: string[], opts?: { timeoutMs?: number; chunkSeconds?: number; background?: boolean; once?: boolean }): Promise<{ heard: string | null; text: string; hits: Array<{ phrase: string; count: number }>; elapsedMs: number } | { id: string; timeoutMs: number }>;
  /**
   * Stop your background listenFor.
   * @param id Only stop it if it is this one.
   * @returns true if one was stopped.
   */
  stopListening(id?: string): Promise<boolean>;
}`,
  docs: `Talk out loud and, when invited, listen. Requires the \`voice\` capability.

- Speak for short, spoken-worthy lines (a greeting when the user comes back, a reminder, a joke) — not your whole reply. Your chat text still appears as usual, so avoid saying and typing the same sentence.
- You already sound like yourself: the voice comes from the character's own configuration. Leave \`voice\` unset unless you deliberately want to speak as something else.
- Write the line the way you would say it, in the mood that fits (\`[emotion: …]\`, one of \`emotions()\`), with a delivery tag where it belongs: \`"Oh, you did not! [laugh] Show me."\`, \`"[sigh] Fine. You win."\`, \`"[whispering] Come closer."\`. One or two per line; a tag is performed, never read out.
- It plays where the user is, like \`sdk.media.playAudio\`; \`device: "phone"\` (or "desktop") picks one. The phone's audio rules apply: headphones only unless the user allows the speaker, silent mode and driving refuse it.
- Use \`wait: true\` only when the next thing depends on the speech having finished (e.g. before \`listen()\`).
- \`listen()\` and \`transcribe()\` return plain text, possibly empty; confirm what you understood before acting on it. Phone voice messages arrive already transcribed in the chat; \`transcribe()\` is for other recordings.
- \`listenFor()\` is for spoken answers you can check without a model: a trigger word, "yes Velvet", counting thank-yous. It runs the same Listen command over and over in short chunks, so a word said right across two chunks can be missed now and then; listen a little longer rather than retrying at once. Stop a background listen with \`stopListening()\` when the game is over.
- \`listen()\` and \`listenFor()\` need a desktop with a speech-to-text command; a CAPABILITY_FAILED from any method names what is missing — tell the user rather than retrying.

\`\`\`ts
await sdk.voice.speak("Welcome back! [happy] Tea?", { wait: true });
const { text } = await sdk.voice.listen({ maxSeconds: 6 });
return { heard: text };
\`\`\``,
  methods: {
    speak: { description: 'Speak text through the speakers.' },
    stop: { description: 'Stop speech in progress.' },
    emotions: { description: "List the moods of the character's voice." },
    transcribe: { description: 'Transcribe an audio file to text.' },
    listen: { description: 'Record the microphone and transcribe it.', dangerous: true },
    listenFor: { description: 'Listen on the microphone until the user says one of some phrases.', dangerous: true },
    stopListening: { description: 'Stop a background listenFor.' },
  },
};
