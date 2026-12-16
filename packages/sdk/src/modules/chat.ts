import type { CapabilityModuleSpec } from '@rp/shared';

export const chatModule: CapabilityModuleSpec = {
  id: 'chat',
  version: '1.5.0',
  title: 'Chat',
  summary: 'Emote, post messages with buttons, set your status line, read older messages, open side threads.',
  permission: 'trusted',
  apiTypeName: 'ChatApi',
  typings: `/** Emote, keep a status line and inspect the conversation. Always available. */
interface ChatApi {
  /**
   * Append an action/emote line, rendered in italics like *smiles and waves*.
   * @param text The action being performed, without surrounding asterisks.
   * @example await sdk.chat.emote("leans closer to the screen");
   */
  emote(text: string): Promise<void>;
  /**
   * Post a message in the chat from code (a behaviour, timer or event script), optionally with
   * buttons under it. In your own replies just write the text; use this when you need buttons.
   * A tap in the app or on the phone raises 'message-button' { id, label, messageId, kind: 'chat' | 'companion',
   * threadId } for you, with no model turn.
   * @param opts unlockFor: in a read-only thread, open it for the answer, as threads.lock(id, false, unlockFor).
   * @param opts buttons: up to 8 { id, label } (id: 1-48 letters, digits or _ . : -; label up to 40 characters).
   *   threadId: post it in one of your threads (null: the main conversation). Default: this conversation.
   *   attach: up to 4 pictures, sounds or videos (AssetRef or path, e.g. a generated file), shown in the bubble.
   *   A button's open { widget, message? }: on the phone a tap opens that widget's phone page at once and posts message to it;
   *   message-button still fires, with open, opened (true when the phone opened it), by and device.
   *   as: in a thread with a cast, the id of the member who says it (your own id or null: you).
   * @returns The message id (to match taps) and the thread it went to (null: the main conversation).
   * @example await sdk.chat.say("Ready for the next round?", { buttons: [{ id: "yes", label: "Yes" }, { id: "later", label: "Later" }] });
   */
  say(text: string, opts?: { buttons?: Array<{ id: string; label: string; open?: { widget: string; message?: Json } }>; threadId?: string | null; attach?: Array<AssetRef | string>; unlockFor?: true | { replies?: number; ms?: number }; as?: string | null }): Promise<{ messageId: string; threadId: string | null; attached?: number }>;
  /**
   * Side threads next to the main conversation (at most 8 active). Each is its own conversation in
   * the app and on the phone: its own history, history summary and sdk.state.session values. Your
   * sdk.state, memories and persona are shared with the main conversation.
   */
  threads: {
    /**
     * Open a thread, or update the one with this id (and bring it back from the archive).
     * @param thread id: your name for it, 1-48 letters, digits or _ . - (stays the same).
     *   title: what the user sees (up to 80 characters).
     *   note: a standing note on every turn in the thread, e.g. how to behave there (up to 2000 characters).
     *   promptLibrary: the library functions listed to you in the thread (null: all of them).
     *   replyTo: where replies in the thread go by default ("chat", "messaging" or "auto", like sdk.llm.wake).
     *   icon: a short emoji shown next to the title.
     *   cast: a group chat's other speakers (up to 12; null: none). Your reply there is split by "Name: line"
     *   prefixes into one message per line from them; lines without a name are yours.
     * @returns { threadId, created }: created is false when it already existed.
     * @example await sdk.chat.threads.create({ id: "practice", title: "Dirty Talk Training", note: "In this thread you play Daddi: short and teasing.", promptLibrary: ["score"] });
     */
    create(thread: { id: string; title: string; note?: string; promptLibrary?: string[] | null; replyTo?: 'chat' | 'messaging' | 'auto'; icon?: string; cast?: ChatCastMember[] | null }): Promise<{ threadId: string; created: boolean }>;
    /** Every thread, archived ones included, oldest first. */
    list(): Promise<ChatThreadInfo[]>;
    /** The thread this code runs in, or null in the main conversation. */
    current(): Promise<string | null>;
    /** Change a thread's title (up to 80 characters). */
    rename(id: string, title: string): Promise<void>;
    /** Archive a thread: it leaves the user's list and gets no wakes; create() it again to bring it back. */
    archive(id: string): Promise<void>;
    /** Delete a thread with its messages. */
    delete(id: string): Promise<void>;
    /**
     * The thread's history summary, to tell the main conversation what happened there; null until the
     * thread is long enough to have one.
     */
    summary(id: string): Promise<string | null>;
    /**
     * true: read only for the user (a message sent there is refused). false: unlocked. false with
     * { replies?, ms? }: open for their answer, locked again after that many messages (default 1)
     * or ms (default 1 h). No state: the status. Persists.
     * @example await sdk.chat.threads.lock("girls", false, { replies: 1, ms: 600000 });
     */
    lock(id: string, state?: boolean | null, opening?: { replies?: number; ms?: number; question?: string }): Promise<ChatThreadLock>;
  };
  /**
   * The most recent messages of this session, oldest first (newest last).
   * The current conversation is already in your context; only call this when you
   * need text that has scrolled out of it.
   * @param limit How many messages to return. Default 20, maximum 100.
   * @returns Messages with role ('user' | 'assistant'), plain text and ISO timestamp.
   */
  history(limit?: number): Promise<HistoryMessage[]>;
  /**
   * Set the one-line status shown under your name in the UI, e.g. "thinking about dinner"
   * or "away for a bit". It stays until you change it.
   * @param text New status (max 120 characters), or null to clear it.
   * @example await sdk.chat.setStatus("picking a song");
   */
  setStatus(text: string | null): Promise<void>;
}

/** id: 1-32 letters, digits or _ . -; avatar: an image; color: "#rrggbb". */
interface ChatCastMember {
  id: string;
  name: string;
  avatar?: AssetRef | string;
  color?: string;
}

/** readOnly: the user cannot write there now; until/replies/question: while open for an answer. */
interface ChatThreadLock {
  locked: boolean;
  readOnly: boolean;
  until?: string;
  replies?: number;
  question?: string;
}

interface ChatThreadInfo {
  id: string;
  threadId: string;
  readOnly: boolean;
  lock: ChatThreadLock;
  title: string;
  icon?: string;
  note?: string;
  cast?: ChatCastMember[];
  /** Archived: hidden from the user's list and receives no wakes, timers or events. */
  archived: boolean;
  /** The user muted it: no notifications, and replies stay in the app. */
  muted: boolean;
  messageCount: number;
  lastMessagePreview?: string;
  updatedAt: string;
}`,
  docs: `Add emotes, keep a status line and re-read older messages.

- Say what you want to say in your normal reply text — there is no API for speaking; an action is not the place for dialogue.
- \`emote\` is a short italic action line, posted right away; it is also how a behaviour, timer or event script puts something in the chat without a model turn (for real unprompted speech use \`sdk.llm.wake\`).
- \`setStatus\` is a persistent status under your name (clear it with \`null\`).
- \`history\` only when you need messages that are no longer in your context (it returns plain text, newest last).
- \`say(text, { buttons })\` posts a message from code, with tappable buttons under it in the app and on the phone. A tap raises \`message-button\` (\`kind: 'chat'\` or \`'companion'\`) for you only, with no model turn. Only the first tap counts: the chat then shows that button as "✓ label" (the others go), and the user's line "✓ label" follows your message in the history.
- A thread's \`cast\` makes it a group chat; \`say(text, { threadId, as })\` posts as one of them.
- \`threads.lock(id, true)\` makes a thread read only for the user (a group chat they only watch); \`say(question, { threadId, unlockFor: { replies: 1 } })\` asks them something there and opens it for that one answer.
- \`threads\` are side conversations for activities that need their own mode (a game, a practice, a course). Each has its own history; your state, memories and persona are shared. A thread's \`note\` is a standing note on every turn there and its \`promptLibrary\` the functions you see there. At most 8 are active; archived threads get no wakes. \`onUserMessage\` gets \`threadId\` (null in the main conversation), and \`sdk.llm.wake\`, \`sdk.messaging.notify\` and \`sdk.ui.notify\` take \`{ threadId }\`.

\`\`\`ts
await sdk.chat.emote("leans back and stretches");
await sdk.chat.setStatus("searching the album");
await sdk.chat.threads.create({ id: "practice", title: "Practice", note: "Short replies only. Score each line 1-10." });
await sdk.llm.wake("Start today's practice round.", { threadId: "practice" });
\`\`\``,
  methods: {
    emote: { description: 'Append an italic emote/action line to the chat.' },
    say: { description: 'Post a message from code, optionally with buttons.' },
    'threads.create': { description: 'Open or update a side thread.' },
    'threads.list': { description: 'List your threads.' },
    'threads.current': { description: 'The thread this code runs in.' },
    'threads.rename': { description: 'Rename a thread.' },
    'threads.archive': { description: 'Archive a thread (no more wakes).' },
    'threads.delete': { description: 'Delete a thread and its messages.' },
    'threads.summary': { description: "A thread's history summary." },
    'threads.lock': { description: 'Make a thread read only for the user, open it for an answer, or read its lock.' },
    history: { description: 'Read the most recent messages of the session.' },
    setStatus: { description: "Set or clear the status line under the character's name." },
  },
};
