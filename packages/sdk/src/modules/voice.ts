import type { CapabilityModuleSpec } from '@rp/shared';

export const voiceModule: CapabilityModuleSpec = {
  id: 'voice',
  version: '1.2.0',
  title: 'Voice',
  summary: "Speak out loud through the user's speakers and (with approval) listen through the microphone.",
  permission: 'pack',
  apiTypeName: 'VoiceApi',
  typings: `/**
 * Text to speech in the character's own voice, and speech to text through the user's configured
 * recorder. Neither fails silently: when no voice model, TTS command or built-in voice exists, or
 * no speech-to-text command is configured, the call throws CAPABILITY_FAILED.
 */
interface VoiceApi {
  /**
   * Say text out loud. Resolves when playback starts, unless wait is true.
   * @param text What to say. Keep it short; long text is spoken in full and cannot be interrupted except by stop().
   * @param opts rate: speed multiplier 0.5..2 (default 1); voice: a different voice model than the character's own, by name; wait: resolve only after playback ends;
   *   device: "phone" (or a paired device's id or name) plays it on the user's phone, under the phone's audio rules (headphones only by default).
   * @returns Nothing on the desktop; { device } (the phone's name) on a phone.
   * @example await sdk.voice.speak("Dinner is ready!", { rate: 1.1 });
   * @example await sdk.voice.speak("Good girl.", { device: "phone" });
   */
  speak(text: string, opts?: { rate?: number; voice?: string; wait?: boolean; device?: "desktop" | "phone" | string }): Promise<void | { device: string }>;
  /** Stop any speech in progress. */
  stop(): Promise<void>;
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
- \`speak(text, { device: "phone" })\` makes the voice on this computer and plays it on the user's paired phone. The phone's audio rules apply, as for \`sdk.media.playAudio\` with \`device\`: headphones only unless the user allows the speaker, silent mode and driving refuse it. It needs a voice model or a TTS command that writes a file; the built-in voice cannot go to the phone.
- Use \`wait: true\` only when the next thing depends on the speech having finished (e.g. before \`listen()\`).
- \`listen()\` returns plain text, possibly empty; confirm what you understood before acting on it.
- \`listenFor()\` is for spoken answers you can check without a model: a trigger word, "yes Velvet", counting thank-yous. It runs the same Listen command over and over in short chunks, so a word said right across two chunks can be missed now and then; listen a little longer rather than retrying at once. Stop a background listen with \`stopListening()\` when the game is over.
- \`listen()\` and \`listenFor()\` need a speech-to-text command (there is no platform default) and \`speak()\` a voice model, a TTS command or the built-in voice: a CAPABILITY_FAILED names what is missing and where (Settings → Commands) — tell the user rather than retrying.

\`\`\`ts
await sdk.voice.speak("Welcome back! Tea?", { wait: true });
const { text } = await sdk.voice.listen({ maxSeconds: 6 });
return { heard: text };
\`\`\``,
  methods: {
    speak: { description: 'Speak text through the speakers.' },
    stop: { description: 'Stop speech in progress.' },
    listen: { description: 'Record the microphone and transcribe it.', dangerous: true },
    listenFor: { description: 'Listen on the microphone until the user says one of some phrases.', dangerous: true },
    stopListening: { description: 'Stop a background listenFor.' },
  },
};
