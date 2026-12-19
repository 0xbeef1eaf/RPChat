import type { CapabilityModuleSpec } from '@rp/shared';

export const llmModule: CapabilityModuleSpec = {
  id: 'llm',
  version: '1.4.0',
  title: 'Language model',
  summary: 'Ask the model a side question, or wake yourself with a prompt now or later so you can act without the user typing.',
  permission: 'trusted',
  apiTypeName: 'LlmApi',
  typings: `/**
 * Access to the language model that drives you. ask() is a private side call (no transcript,
 * nothing shown to the user) for generating or deciding something inside an action. wake() queues
 * a full turn for you with a prompt you write for your future self: use it to continue on your
 * own initiative after a delay or right after this action, without waiting for the user.
 */
interface LlmApi {
  /**
   * One-off completion, outside the conversation. Not shown to the user; not remembered.
   * @param prompt The user-side prompt. Include everything needed; the model has no context.
   * @param opts system: optional system prompt (default: a neutral assistant); maxTokens default 512, max 16000; temperature 0..1.
   * @returns The model's text.
   * @example const poem = await sdk.llm.ask("Write a four-line poem about rain on a window, gentle tone.");
   */
  ask(prompt: string, opts?: { system?: string; maxTokens?: number; temperature?: number }): Promise<string>;
  /**
   * Wake yourself with a prompt. With no delay, a new turn starts right after the current action
   * finishes; with delayMs, a timer fires the turn later. In that turn you receive the prompt as a
   * message from your past self and can speak and act as usual. Rate-limited per session by the user's
   * settings (Settings → Autonomy): at most 30 self-woken turns per hour and 10 in a row without a user
   * message by default (a user message resets the second count; delayed timer turns without an onTimer
   * behaviour count too). A wake over a limit is dropped silently when its turn would start — check
   * wakeBudget() first if it matters.
   * @param prompt What future-you should do or consider, e.g. "It's been an hour; ask how the interview went."
   * @param opts delayMs: omit or 0 to wake right after this action; otherwise at least 30000 (30 s, configurable — shorter
   *   values are raised to it) and at most 604800000 (7 days). label: shown in the timers list.
   *   priority: "high" for a wake that reacts to something that just happened (a guard attempt, a broken
   *   rule) rather than continuing your own chain — it skips the in-a-row limit, but still counts towards
   *   and is bounded by the per-hour limit. Default "normal"; do not use "high" for routine follow-ups.
   *   replyTo: where that turn's reply goes. "chat" (default) is the app. "messaging" also sends it to your own
   *   messaging thread (the user's phone), exactly like your answers to messages they send from there; just
   *   reply normally, never notify() the same words. "auto" sends it to the thread only when the user cannot
   *   see the chat (the window is hidden or minimised, the screen is locked, or they are away from the
   *   machine). Without a thread of your own the reply stays in the chat.
   *   catchUp (delayed wakes): if the app was closed when it was due, "once" (default) wakes you at the next
   *   start with a note saying it is late, "skip" drops it.
   * @returns timer: the created timer when delayed; queued: true when it will run right after this action.
   * @example await sdk.llm.wake("Check whether they started the essay and offer help.", { delayMs: 45 * 60 * 1000 });
   * @example await sdk.llm.wake("Continue the story from where you left off, one scene.");
   *   threadId: wake one of your threads (sdk.chat.threads) instead of this conversation; null wakes the
   *   main conversation. An archived thread receives no wakes (INVALID_ARGUMENT).
   * @example await sdk.llm.wake("Remind her the parcel arrives today.", { replyTo: "auto" });
   * @example await sdk.llm.wake("Start today's lesson.", { threadId: "course" });
   */
  wake(prompt: string, opts?: { delayMs?: number; label?: string; priority?: 'normal' | 'high'; replyTo?: 'chat' | 'messaging' | 'auto'; catchUp?: 'once' | 'skip'; threadId?: string | null }): Promise<{ queued: boolean; timer?: TimerInfo }>;
  /**
   * What is left of this session's self-wake allowance right now. A limit of null means the user set
   * no limit (remaining is then null too). Wakes already queued but not yet run are not counted yet.
   * @example const b = await sdk.llm.wakeBudget(); if ((b.perHour.remaining ?? 1) > 0) await sdk.llm.wake("…", { priority: "high" });
   */
  wakeBudget(): Promise<{ perHour: { limit: number | null; used: number; remaining: number | null }; consecutive: { limit: number | null; used: number; remaining: number | null } }>;
  /**
   * Choose which of your own lib functions your prompt lists, so it only names what fits the moment.
   * Unlisted functions still work when your code calls them; you are just not told about them.
   * @param names Public function names from your library (no "lib." prefix needed), or null to go back to the
   *   list in character.json (promptLibrary). Unknown names throw INVALID_ARGUMENT.
   * @param opts scope: "session" (default) keeps it for this conversation until changed; "turn" applies to the
   *   next turn only (from onUserMessage that is the reply to this message).
   * @example await sdk.llm.setPromptLibrary(["sendQuietOrder", "send"], { scope: "session" });
   */
  setPromptLibrary(names: string[] | null, opts?: { scope?: 'session' | 'turn' }): Promise<{ scope: 'session' | 'turn'; listed: string[] | null }>;
}`,
  docs: `Use the model as a tool inside actions, and drive yourself forward without the user having to type.

- \`ask()\` is for private generation or judgement ("pick one of these three ideas and say why"); keep it short and do not use it to talk to the user — just say it in your reply.
- \`wake()\` is how you take initiative: after this action, or after a delay, you get a turn with your own prompt. Write the prompt for someone with no memory of this moment: say what happened and what to do.
- Wakes are rate-limited (Settings → Autonomy; defaults 30 per hour and 10 in a row without a user message); a wake over the limit is dropped. \`wakeBudget()\` says what is left. Prefer one well-timed wake over many. Chain wakes only when the story genuinely needs it.
- \`replyTo: "messaging"\` sends the woken turn's reply to your own messaging thread as well (the user's phone), the way your answers to their phone messages go back there. \`"auto"\` does that only when they cannot see the chat. Reply normally in that turn; do not also call \`sdk.messaging.notify\`.
- \`setPromptLibrary(names, { scope })\` narrows which of your lib functions the prompt lists, e.g. only the work-safe ones while the user is at work. \`null\` goes back to the character's own list.
- \`threadId\` wakes one of your threads (\`sdk.chat.threads\`) instead of this conversation; \`null\` wakes the main one. Archived threads get no wakes.
- \`priority: "high"\` is for reactions to events (a guard attempt, a breach), so they are not lost behind your own routine wakes: it skips the in-a-row limit, never the hourly one.

\`\`\`ts
await sdk.llm.wake("You promised a plan for their weekend trip. Propose three options now, then ask which they prefer.", { delayMs: 60_000 });
\`\`\``,
  methods: {
    ask: { description: 'One-off model completion outside the conversation.' },
    wake: { description: 'Queue a self-triggered turn now or later.' },
    wakeBudget: { description: 'How many self-wakes this session has left.' },
    setPromptLibrary: { description: 'Choose which own library functions the prompt lists, for the session or the next turn.' },
  },
};
