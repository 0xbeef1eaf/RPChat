/**
 * The hidden listener page's IPC (preload/listener.ts ↔ listen-window.ts). Only that page's own
 * preload speaks it, and main answers only that page's webContents.
 */
export const LISTENER_IPC = {
  /** send `{ pcm: Float32Array, sampleRate: number }`: the newest samples, a few times a second. */
  samples: 'listener:samples',
  /** send `string`: the microphone could not be opened, or stopped. */
  fail: 'listener:fail',
} as const;
