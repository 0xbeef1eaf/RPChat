/**
 * The Electron side of `listen` (listen.ts): the microphone as a hidden page (renderer/listener.ts)
 * in an in-memory `listener` session partition. That session is the only one that grants the
 * microphone to it, and only audio, and only to the open listener page; everything else is
 * denied. The page streams float PCM over LISTENER_IPC; closing the page closes the microphone.
 */
import { ipcMain, session as electronSession } from 'electron';
import type { BrowserWindow, IpcMainEvent, Session } from 'electron';
import { RpError } from '@rp/shared';
import type { Logger } from '@rp/core';
import type { WindowManager } from '../windows.js';
import type { MicSource } from './listen.js';
import { LISTENER_IPC } from './listen-ipc.js';

export const LISTENER_PARTITION = 'listener';
/** How long the page may take to open the microphone and send its first samples. */
const OPEN_TIMEOUT_MS = 10_000;

export interface ListenerWindowDeps {
  windows: Pick<WindowManager, 'createListenerWindow' | 'rendererUrl'>;
  logger: Logger;
}

interface Open {
  win: BrowserWindow;
  onSamples(samples: Float32Array): void;
  onFail(message: string): void;
  sampleRate?: number;
  started?: (sampleRate: number) => void;
}

export function listenerMicSource(deps: ListenerWindowDeps): MicSource {
  let current: Open | undefined;
  let listenerSession: Session | undefined;

  const isCurrent = (contentsId: number | undefined): boolean => current !== undefined && !current.win.isDestroyed() && contentsId === current.win.webContents.id;

  const sessionFor = (): Session => {
    if (listenerSession) return listenerSession;
    const s = electronSession.fromPartition(LISTENER_PARTITION, { cache: false });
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
    ipcMain.on(LISTENER_IPC.samples, (event: IpcMainEvent, payload: unknown) => {
      if (!isCurrent(event.sender.id) || !current) return;
      const rec = payload as { pcm?: unknown; sampleRate?: unknown };
      if (!(rec.pcm instanceof Float32Array) || typeof rec.sampleRate !== 'number') return;
      const rate = Math.round(rec.sampleRate);
      if (current.sampleRate === undefined) {
        current.sampleRate = rate;
        current.started?.(rate);
        current.started = undefined;
      }
      if (rate === current.sampleRate) current.onSamples(rec.pcm);
    });
    ipcMain.on(LISTENER_IPC.fail, (event: IpcMainEvent, message: unknown) => {
      if (!isCurrent(event.sender.id) || !current) return;
      const open = current;
      deps.logger.warn(`[listen] microphone: ${String(message)}`);
      open.onFail(String(message));
    });
    listenerSession = s;
    return s;
  };

  const close = (): void => {
    const open = current;
    current = undefined;
    if (open && !open.win.isDestroyed()) open.win.destroy();
  };

  return {
    open: (onSamples, onFail) =>
      new Promise<{ sampleRate: number }>((resolve, reject) => {
        close();
        let win: BrowserWindow;
        try {
          win = deps.windows.createListenerWindow({ session: sessionFor() });
        } catch (err) {
          reject(new RpError('CAPABILITY_FAILED', `Could not open the microphone: ${(err as Error).message}`, { reason: 'microphone' }));
          return;
        }
        let settled = false;
        const timer = setTimeout(() => fail('the microphone did not start'), OPEN_TIMEOUT_MS);
        const fail = (message: string): void => {
          if (settled) {
            onFail(message);
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (current?.win === win) close();
          reject(new RpError('CAPABILITY_FAILED', `Could not record from the microphone: ${message}`, { reason: 'microphone' }));
        };
        current = {
          win,
          onSamples,
          onFail: fail,
          started: (sampleRate) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ sampleRate });
          },
        };
        win.webContents.on('render-process-gone', (_event, details) => {
          deps.logger.warn(`[listen] listener page gone: ${details.reason}`);
          if (current?.win === win) fail('the listener page crashed');
        });
      }),
    close,
  };
}
