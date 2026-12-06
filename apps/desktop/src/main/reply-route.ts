/**
 * Where a self-wake's reply goes (`sdk.llm.wake(prompt, { replyTo })`): the host's half of the
 * engine's `ReplyChannel`. `messaging` and `auto` send the reply to where the user reads: the
 * paired phone (the companion app) when one is connected or just dropped off, else the
 * character's own messaging thread (its Telegram bot). `auto` does so only when the user cannot
 * see the chat right now, on the desktop or on a phone.
 *
 * A reply in one of the character's chat threads goes to the same place; on Telegram it lands in the
 * thread's forum topic, or carries the thread's "[Title]" label (`sendOwn` with the thread id).
 */
import type { MessageVia, PresenceSnapshot } from '@rp/shared';

/** `MessageVia.kind` of the phone companion (the same as `COMPANION_KIND` in companion/gateway.ts). */
export const COMPANION_KIND = 'companion';

/** Away from the machine this long counts as not seeing the chat, even with the window up. */
export const CHAT_UNSEEN_IDLE_MS = 3 * 60_000;

export interface ChatSight {
  /** The main window exists and is shown (not hidden to the tray). */
  visible: boolean;
  minimized: boolean;
  screenLocked?: boolean | null;
  /** Machine idle time, when known. */
  idleMs?: number | null;
}

/**
 * Pure: whether the user can see the chat. The window must be up and not minimised, the screen
 * unlocked, and the user at the machine. Whether another window covers it is not something the
 * host can tell, so a visible, unminimised window on an active machine counts as seen.
 */
export function canSeeChat(sight: ChatSight): boolean {
  if (!sight.visible || sight.minimized) return false;
  if (sight.screenLocked === true) return false;
  if (typeof sight.idleMs === 'number' && sight.idleMs >= CHAT_UNSEEN_IDLE_MS) return false;
  return true;
}

export interface ReplyRouteDeps {
  mainWindow(): { isVisible(): boolean; isMinimized(): boolean; isDestroyed(): boolean } | undefined;
  presence(): Promise<Pick<PresenceSnapshot, 'screenLocked' | 'idleMs'>>;
  /** The character's own channel (name and kind), or undefined when it has none. */
  ownChannel(characterRef: string): Promise<{ name: string; kind: string } | undefined>;
  /**
   * Send one message to the character's own channel; resolves whether it was accepted. `threadId`
   * names the chat thread it belongs to (null or absent: the main conversation).
   */
  sendOwn(characterRef: string, text: string, threadId?: string | null): Promise<boolean>;
  /** The phone companion's gateway, when the app has one. */
  companion?: {
    /** The phone to reach: connected, or dropped off moments ago (it syncs when back). */
    reachableDevice(): { name: string } | undefined;
    /** Whether a phone shows this session's chat in the foreground. */
    chatVisible(sessionId: string): boolean;
  };
}

/** The engine's `ReplyChannel` over the desktop's windows, senses and messaging channels. */
export function createReplyChannel(deps: ReplyRouteDeps): {
  channelFor(characterRef: string, threadId?: string | null): Promise<MessageVia | undefined>;
  chatVisible(session?: { sessionId: string; characterRef: string }): Promise<boolean | null>;
  deliver(characterRef: string, texts: string[], via?: MessageVia, threadId?: string | null): Promise<boolean>;
} {
  const desktopVisible = async (): Promise<boolean> => {
    const win = deps.mainWindow();
    if (!win || win.isDestroyed()) return false;
    let presence: Pick<PresenceSnapshot, 'screenLocked' | 'idleMs'> | undefined;
    try {
      presence = await deps.presence();
    } catch {
      presence = undefined;
    }
    return canSeeChat({ visible: win.isVisible(), minimized: win.isMinimized(), screenLocked: presence?.screenLocked ?? null, idleMs: presence?.idleMs ?? null });
  };
  return {
    // The thread does not change which channel: the phone shows threads natively, and Telegram
    // places the message in the thread's topic when it is sent (`deliver`).
    async channelFor(characterRef, _threadId) {
      const phone = deps.companion?.reachableDevice();
      if (phone) return { kind: COMPANION_KIND, channel: phone.name };
      const own = await deps.ownChannel(characterRef);
      return own ? { kind: own.kind, channel: own.name } : undefined;
    },
    async chatVisible(session) {
      if (session && deps.companion?.chatVisible(session.sessionId)) return true;
      return desktopVisible();
    },
    async deliver(characterRef, texts, via, threadId) {
      // The reply is in the transcript already: sync carries it to the phone, which raises its own
      // notification. All that is left is to say whether a phone is there to get it.
      if (via?.kind === COMPANION_KIND) return texts.length > 0 && deps.companion?.reachableDevice() !== undefined;
      let ok = texts.length > 0;
      for (const text of texts) ok = (await deps.sendOwn(characterRef, text, threadId ?? null)) && ok;
      return ok;
    },
  };
}
