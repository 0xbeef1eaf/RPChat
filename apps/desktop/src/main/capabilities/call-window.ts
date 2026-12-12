/**
 * The Electron side of `voice-call` (call.ts): one visible call window (renderer/call.html) at a
 * time, in an in-memory `call` session partition. That session grants the microphone, and only
 * audio, and only to the open call window; everything else is denied. The page asks for the
 * microphone only after the user pressed Answer, streams float PCM over CALL_IPC and plays the
 * lines main sends it. Closing the window hangs up.
 */
import { ipcMain, session as electronSession } from 'electron';
import type { BrowserWindow, IpcMainEvent, Session } from 'electron';
import { RpError } from '@rp/shared';
import type { Logger } from '@rp/core';
import type { WindowManager } from '../windows.js';
import type { CallScreen, CallScreenEvents } from './call.js';
import { CALL_IPC } from './call-ipc.js';
import type { CallPageInfo } from './call-ipc.js';

export const CALL_PARTITION = 'call';
/** How long "Call ended" stays up before the window closes. */
const ENDED_CLOSE_MS = 1500;

export interface CallWindowDeps {
  windows: Pick<WindowManager, 'createCallWindow' | 'rendererUrl'>;
  logger: Logger;
}

interface Open {
  win: BrowserWindow;
  info: CallPageInfo;
  events: CallScreenEvents;
}

export function callWindowScreen(deps: CallWindowDeps): CallScreen {
  let current: Open | undefined;
  let callSession: Session | undefined;

  const isCurrent = (contentsId: number | undefined): boolean => current !== undefined && !current.win.isDestroyed() && contentsId === current.win.webContents.id;
  const on = (channel: string, fn: (open: Open, payload: unknown) => void): void => {
    ipcMain.on(channel, (event: IpcMainEvent, payload: unknown) => {
      if (isCurrent(event.sender.id) && current) fn(current, payload);
    });
  };

  const sessionFor = (): Session => {
    if (callSession) return callSession;
    const s = electronSession.fromPartition(CALL_PARTITION, { cache: false });
    s.setPermissionRequestHandler((contents, permission, callback, details) => {
      const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
      callback(permission === 'media' && isCurrent(contents?.id) && types.length > 0 && types.every((t) => t === 'audio'));
    });
    s.setPermissionCheckHandler((contents, permission, _origin, details) => permission === 'media' && isCurrent(contents?.id ?? undefined) && details.mediaType !== 'video');
    s.setDevicePermissionHandler(() => false);
    const dev = deps.windows.rendererUrl;
    const policy = [
      `default-src 'self'`,
      `script-src 'self' blob:${dev ? " 'unsafe-inline'" : ''}`,
      `style-src 'self' 'unsafe-inline'`,
      `img-src 'self' data:`,
      `media-src 'self' blob:`,
      `connect-src 'self'${dev ? ' ws: http://localhost:* http://127.0.0.1:*' : ''}`,
      `object-src 'none'`,
      `base-uri 'self'`,
      `form-action 'none'`,
    ].join('; ');
    s.webRequest.onHeadersReceived((details, callback) => {
      const headers = { ...details.responseHeaders };
      if (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame') {
        for (const key of Object.keys(headers)) if (key.toLowerCase() === 'content-security-policy') delete headers[key];
        headers['Content-Security-Policy'] = [policy];
      }
      callback({ responseHeaders: headers });
    });
    ipcMain.handle(CALL_IPC.info, (event) => {
      if (!isCurrent(event.sender.id)) throw new Error('not the call window');
      return current?.info;
    });
    on(CALL_IPC.answer, (open) => open.events.answer());
    on(CALL_IPC.decline, (open) => open.events.decline());
    on(CALL_IPC.hangUp, (open) => open.events.hangUp());
    on(CALL_IPC.samples, (open, payload) => {
      const rec = payload as { pcm?: unknown; sampleRate?: unknown };
      if (!(rec?.pcm instanceof Float32Array) || typeof rec.sampleRate !== 'number' || rec.sampleRate < 3000 || rec.sampleRate > 384_000) return;
      open.events.samples(rec.pcm, rec.sampleRate);
    });
    on(CALL_IPC.fail, (open, message) => {
      deps.logger.warn(`[call] microphone: ${String(message)}`);
      open.events.fail(String(message));
    });
    callSession = s;
    return s;
  };

  const send = (channel: string, payload?: unknown): void => {
    const open = current;
    if (!open || open.win.isDestroyed()) return;
    open.win.webContents.send(channel, payload);
  };

  return {
    open: (info, events) => {
      if (current && !current.win.isDestroyed()) throw new RpError('CAPABILITY_FAILED', 'A call window is already open', { reason: 'busy' });
      let win: BrowserWindow;
      try {
        win = deps.windows.createCallWindow({ title: `${info.name} is calling`, session: sessionFor() });
      } catch (err) {
        throw new RpError('CAPABILITY_FAILED', `Could not open the call window: ${(err as Error).message}`);
      }
      const open: Open = { win, info: { name: info.name, ...(info.picture ? { picture: info.picture } : {}) }, events };
      current = open;
      // Closing the window is hanging up (or declining, while it rings).
      win.once('closed', () => {
        if (current === open) current = undefined;
        events.hangUp();
      });
      win.webContents.on('render-process-gone', (_event, details) => {
        deps.logger.warn(`[call] call window gone: ${details.reason}`);
        events.fail('the call window crashed');
      });
    },
    play: (wav) => send(CALL_IPC.play, wav),
    stopPlayback: () => send(CALL_IPC.stop),
    ended: (reason) => {
      const open = current;
      if (!open) return;
      current = undefined;
      if (open.win.isDestroyed()) return;
      open.win.webContents.send(CALL_IPC.ended, reason);
      setTimeout(() => {
        if (!open.win.isDestroyed()) open.win.destroy();
      }, ENDED_CLOSE_MS);
    },
  };
}
