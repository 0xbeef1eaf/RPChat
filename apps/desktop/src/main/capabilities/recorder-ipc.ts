/**
 * The recorder window's IPC (preload/recorder.ts ↔ recorder-window.ts). Only the recorder
 * window's own preload speaks it, and main answers only that window's webContents.
 */
export const RECORDER_IPC = {
  /** invoke → `RecorderPageRequest`: what to show. */
  request: 'recorder:request',
  /** send `RecorderPageResult | null` (null = cancelled). */
  finish: 'recorder:finish',
  /** send `string`: the microphone could not be opened. */
  fail: 'recorder:fail',
} as const;

export interface RecorderPageRequest {
  who: string;
  reason: string;
  maxSeconds: number;
}

export interface RecorderPageResult {
  /** Mono float samples in [-1, 1]. */
  pcm: Float32Array;
  sampleRate: number;
}
