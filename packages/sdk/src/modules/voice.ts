import type { CapabilityModuleSpec } from '@rp/shared';

export const voiceModule: CapabilityModuleSpec = {
  id: 'voice',
  version: '2.0.0',
  title: 'Voice',
  summary: 'Speak out loud in your own voice and transcribe recordings.',
  permission: 'pack',
  apiTypeName: 'VoiceApi',
  typings: `/**
 * Text to speech in the character's own voice, and speech to text of recordings, both made by the
 * server's speech engine. Nothing fails silently: when no voice can be made or nothing can
 * transcribe, the call throws CAPABILITY_FAILED.
 */
interface VoiceApi {
  /**
   * Say text out loud. Resolves when playback starts, unless wait is true.
   * @param text What to say, up to 2000 characters. Keep it short. It may carry delivery tags where they belong:
   *   [laugh] [chuckle] [sigh] [gasp] [cough] [clear throat] [sniff] [groan] [shush], or a tone for what follows:
   *   [whispering] [happy] [sarcastic] [angry] [fear] [surprised] [crying] [dramatic].
   *   [emotion: sad] switches to one of your voice's moods (see emotions()) for what follows; [emotion: default] switches back.
   * @param opts emotion: the mood to start in, one of emotions(); wait: resolve only after playback ends;
   *   device: where to play it, as for sdk.media.playAudio: "auto" (default, where the user is), "desktop", "phone", or a paired device's id or name. A phone plays it under its audio rules (headphones only by default).
   * @returns The device it played on, the saved clip, its length, the moods used, and unknownEmotions: moods you asked for that your voice does not have (said in your own voice instead).
   * @example await sdk.voice.speak("Dinner is ready! [chuckle] Come on, it's getting cold.");
   * @example await sdk.voice.speak("Good girl.", { device: "phone" });
   * @example await sdk.voice.speak("[emotion: sad] I missed you. [emotion: happy] But you're here now!");
   */
  speak(text: string, opts?: { emotion?: string; wait?: boolean; device?: "auto" | "desktop" | "phone" | string }): Promise<{ device?: string; file: AssetRef; durationMs: number; emotions: string[]; unknownEmotions?: string[] }>;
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
}`,
  docs: `Talk out loud and transcribe recordings. Requires the \`voice\` capability.

- Speak for short, spoken-worthy lines (a greeting when the user comes back, a reminder, a joke) — not your whole reply. Your chat text still appears as usual, so avoid saying and typing the same sentence.
- You already sound like yourself: the server clones your voice from the recording in your character's configuration. Without one, \`speak\` fails.
- Write the line the way you would say it, in the mood that fits (\`[emotion: …]\`, one of \`emotions()\`), with a delivery tag where it belongs: \`"Oh, you did not! [laugh] Show me."\`, \`"[sigh] Fine. You win."\`, \`"[whispering] Come closer."\`. One or two per line; a tag is performed, never read out.
- It plays where the user is, like \`sdk.media.playAudio\`; \`device: "phone"\` (or "desktop") picks one. The phone's audio rules apply: headphones only unless the user allows the speaker, silent mode and driving refuse it.
- Use \`wait: true\` only when the next thing depends on the speech having finished.
- \`transcribe()\` returns plain text, possibly empty; confirm what you understood before acting on it. Phone voice messages arrive already transcribed in the chat; \`transcribe()\` is for other recordings.
- \`speak()\` and \`transcribe()\` need the server's speech engine; there is no microphone listening. A CAPABILITY_FAILED from any method names what is missing — tell the user rather than retrying.

\`\`\`ts
const said = await sdk.voice.speak("Welcome back! [chuckle] Tea?");
return { clip: said.file.path, ms: said.durationMs };
\`\`\``,
  methods: {
    speak: { description: 'Speak text through the speakers.' },
    stop: { description: 'Stop speech in progress.' },
    emotions: { description: "List the moods of the character's voice." },
    transcribe: { description: 'Transcribe an audio file to text.' },
  },
};
