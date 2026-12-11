/**
 * The Electron side of `recorder.record`: one recorder window (renderer/recorder.html) at a time,
 * in an in-memory `recorder` session partition. That session is the only one that grants the
 * microphone, and only audio, and only to the open recorder window's webContents; everything
 * else asked for is denied. The page hands back float PCM over RECORDER_IPC, which is encoded
 * here as a 16-bit mono WAV (wav.ts).
 */
import { ipcMain, session as electronSession, systemPreferences } from 'electron';
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, Session } from 'electron';
import { RpError } from '@rp/shared';
import type { Logger } from '@rp/core';
import type { WindowManager } from '../windows.js';
import type { RecordRequest, Recording } from './recorder.js';
import { RECORDER_IPC } from './recorder-ipc.js';
import type { RecorderPageRequest } from './recorder-ipc.js';
import { durationMsOf, encodeWav } from './wav.js';

export const RECORDER_PARTITION = 'recorder';

/** macOS asks the user once per app; elsewhere there is no OS gate to pass. */
export async function askMicrophoneAccess(): Promise<boolean> {
  if (process.platform !== 'darwin') return true;
  if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') return true;
  return systemPreferences.askForMediaAccess('microphone');
}

interface OpenRecording {
  contentsId: number;
  request: RecorderPageRequest;
  settle(outcome: Recording | null | Error): void;
}

export interface RecorderWindowDeps {
  windows: Pick<WindowManager, 'createRecorderWindow' | 'rendererUrl'>;
  logger: Logger;
}

export function recorderWindowOpener(deps: RecorderWindowDeps): (request: RecordRequest) => Promise<Recording | null> {
  let current: OpenRecording | undefined;
  let recorderSession: Session | undefined;

  const isCurrent = (contentsId: number | undefined): boolean => current !== undefined && contentsId === current.contentsId;

  const sessionFor = (): Session => {
    if (recorderSession) return recorderSession;
    const s = electronSession.fromPartition(RECORDER_PARTITION, { cache: false });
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

    ipcMain.handle(RECORDER_IPC.request, (event: IpcMainInvokeEvent) => {
      if (!isCurrent(event.sender.id)) throw new Error('not the recorder window');
      return current?.request;
    });
    ipcMain.on(RECORDER_IPC.finish, (event: IpcMainEvent, payload: unknown) => {
      if (!isCurrent(event.sender.id) || !current) return;
      if (payload === null || payload === undefined) {
        current.settle(null);
        return;
      }
      try {
        current.settle(decodeFinish(payload, current.request.maxSeconds));
      } catch (err) {
        current.settle(err as Error);
      }
    });
    ipcMain.on(RECORDER_IPC.fail, (event: IpcMainEvent, message: unknown) => {
      if (!isCurrent(event.sender.id) || !current) return;
      current.settle(new RpError('CAPABILITY_FAILED', `Could not record from the microphone: ${String(message)}`, { reason: 'microphone' }));
    });
    recorderSession = s;
    return s;
  };

  return (request) =>
    new Promise<Recording | null>((resolve, reject) => {
      if (current) {
        reject(new RpError('CAPABILITY_FAILED', 'A voice recording is already in progress', { reason: 'busy' }));
        return;
      }
      let win: BrowserWindow;
      try {
        win = deps.windows.createRecorderWindow({ title: `${request.who} asks for a voice message`, session: sessionFor() });
      } catch (err) {
        reject(new RpError('CAPABILITY_FAILED', `Could not open the recorder window: ${(err as Error).message}`));
        return;
      }
      let done = false;
      const entry: OpenRecording = {
        contentsId: win.webContents.id,
        request: { who: request.who, reason: request.reason, maxSeconds: request.maxSeconds },
        settle: (outcome) => {
          if (done) return;
          done = true;
          if (current === entry) current = undefined;
          if (!win.isDestroyed()) win.destroy();
          if (outcome instanceof Error) reject(outcome);
          else resolve(outcome);
        },
      };
      current = entry;
      win.once('closed', () => entry.settle(null));
      win.webContents.on('render-process-gone', (_event, details) => {
        deps.logger.warn(`[recorder] window renderer gone: ${details.reason}`);
        entry.settle(new RpError('CAPABILITY_FAILED', 'The recorder window crashed'));
      });
    });
}

/** The page's `{ pcm, sampleRate }` → WAV, cut at `maxSeconds` (plus a little slack for the stop timer). */
export function decodeFinish(payload: unknown, maxSeconds: number): Recording {
  const rec = payload as { pcm?: unknown; sampleRate?: unknown };
  const sampleRate = typeof rec.sampleRate === 'number' ? Math.round(rec.sampleRate) : NaN;
  if (!Number.isFinite(sampleRate) || sampleRate < 3000 || sampleRate > 384_000) throw new RpError('CAPABILITY_FAILED', 'The recorder sent a bad sample rate');
  if (!(rec.pcm instanceof Float32Array)) throw new RpError('CAPABILITY_FAILED', 'The recorder sent no audio');
  const limit = Math.ceil((maxSeconds + 0.5) * sampleRate);
  const pcm = rec.pcm.length > limit ? rec.pcm.subarray(0, limit) : rec.pcm;
  if (pcm.length === 0) throw new RpError('CAPABILITY_FAILED', 'The recording is empty');
  return { wav: encodeWav(pcm, sampleRate), durationMs: durationMsOf(pcm.length, sampleRate) };
}
