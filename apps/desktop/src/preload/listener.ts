import { contextBridge, ipcRenderer } from 'electron';
import { LISTENER_IPC } from '../main/capabilities/listen-ipc.js';

/**
 * `window.rpListener`: the hidden listener page's whole API (renderer/listener.ts). It gets no
 * `window.rp`; main answers these channels only for the open listener page.
 */
contextBridge.exposeInMainWorld('rpListener', {
  samples: (pcm: Float32Array, sampleRate: number): void => ipcRenderer.send(LISTENER_IPC.samples, { pcm, sampleRate }),
  fail: (message: string): void => ipcRenderer.send(LISTENER_IPC.fail, String(message)),
});
