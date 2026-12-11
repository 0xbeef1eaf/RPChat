import { contextBridge, ipcRenderer } from 'electron';
import { RECORDER_IPC } from '../main/capabilities/recorder-ipc.js';
import type { RecorderPageRequest } from '../main/capabilities/recorder-ipc.js';

/**
 * `window.rpRecorder`: the recorder window's whole API (renderer/recorder.ts). It gets no
 * `window.rp`; main answers these channels only for the open recorder window.
 */
contextBridge.exposeInMainWorld('rpRecorder', {
  request: (): Promise<RecorderPageRequest> => ipcRenderer.invoke(RECORDER_IPC.request),
  finish: (pcm: Float32Array, sampleRate: number): void => ipcRenderer.send(RECORDER_IPC.finish, { pcm, sampleRate }),
  cancel: (): void => ipcRenderer.send(RECORDER_IPC.finish, null),
  fail: (message: string): void => ipcRenderer.send(RECORDER_IPC.fail, String(message)),
});
