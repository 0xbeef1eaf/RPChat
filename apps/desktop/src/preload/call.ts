import { contextBridge, ipcRenderer } from 'electron';
import { CALL_IPC } from '../main/capabilities/call-ipc.js';
import type { CallPageInfo } from '../main/capabilities/call-ipc.js';

/**
 * `window.rpCall`: the call window's whole API (renderer/call.ts). It gets no `window.rp`; main
 * answers these channels only for the open call window.
 */
contextBridge.exposeInMainWorld('rpCall', {
  info: (): Promise<CallPageInfo> => ipcRenderer.invoke(CALL_IPC.info),
  answer: (): void => ipcRenderer.send(CALL_IPC.answer),
  decline: (): void => ipcRenderer.send(CALL_IPC.decline),
  hangUp: (): void => ipcRenderer.send(CALL_IPC.hangUp),
  samples: (pcm: Float32Array, sampleRate: number): void => ipcRenderer.send(CALL_IPC.samples, { pcm, sampleRate }),
  fail: (message: string): void => ipcRenderer.send(CALL_IPC.fail, String(message)),
  onPlay: (fn: (wav: Uint8Array) => void): void => {
    ipcRenderer.on(CALL_IPC.play, (_event, wav: Uint8Array) => fn(wav));
  },
  onStop: (fn: () => void): void => {
    ipcRenderer.on(CALL_IPC.stop, () => fn());
  },
  onEnded: (fn: (reason: string) => void): void => {
    ipcRenderer.on(CALL_IPC.ended, (_event, reason: string) => fn(String(reason)));
  },
});
