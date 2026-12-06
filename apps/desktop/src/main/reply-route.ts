/**
 * Where a self-wake's reply goes (`sdk.llm.wake(prompt, { replyTo })`): the host's half of the
 * engine's `ReplyChannel`. `messaging` and `auto` send the reply to the character's own messaging
 * thread (its Telegram bot) — `auto` only when the user cannot see the chat right now.
 */
import type { MessageVia, PresenceSnapshot } from '@rp/shared';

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
  /** Send one message to the character's own channel; resolves whether it was accepted. */
  sendOwn(characterRef: string, text: string): Promise<boolean>;
}

/** The engine's `ReplyChannel` over the desktop's windows, senses and messaging channels. */
export function createReplyChannel(deps: ReplyRouteDeps): {
  channelFor(characterRef: string): Promise<MessageVia | undefined>;
  chatVisible(): Promise<boolean | null>;
  deliver(characterRef: string, texts: string[]): Promise<boolean>;
} {
  return {
    async channelFor(characterRef) {
      const own = await deps.ownChannel(characterRef);
      return own ? { kind: own.kind, channel: own.name } : undefined;
    },
    async chatVisible() {
      const win = deps.mainWindow();
      if (!win || win.isDestroyed()) return false;
      let presence: Pick<PresenceSnapshot, 'screenLocked' | 'idleMs'> | undefined;
      try {
        presence = await deps.presence();
      } catch {
        presence = undefined;
      }
      return canSeeChat({ visible: win.isVisible(), minimized: win.isMinimized(), screenLocked: presence?.screenLocked ?? null, idleMs: presence?.idleMs ?? null });
    },
    async deliver(characterRef, texts) {
      let ok = texts.length > 0;
      for (const text of texts) ok = (await deps.sendOwn(characterRef, text)) && ok;
      return ok;
    },
  };
}
