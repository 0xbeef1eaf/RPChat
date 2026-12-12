/**
 * The call window's IPC (preload/call.ts ↔ call-window.ts). Only the call window's own preload
 * speaks it, and main answers only that window's webContents.
 */
export const CALL_IPC = {
  /** invoke → `CallPageInfo`: who is calling. */
  info: 'call:info',
  /** send: the user answered (the page opens the microphone next). */
  answer: 'call:answer',
  /** send: the user declined the incoming call. */
  decline: 'call:decline',
  /** send: the user hung up. */
  hangUp: 'call:hang-up',
  /** send `{ pcm: Float32Array, sampleRate: number }`: the newest microphone samples, a few times a second. */
  samples: 'call:samples',
  /** send `string`: the microphone could not be opened, or stopped. */
  fail: 'call:fail',
  /** main → page `Uint8Array`: a WAV to play. */
  play: 'call:play',
  /** main → page: stop what is playing. */
  stop: 'call:stop',
  /** main → page `string`: the call is over (why). */
  ended: 'call:ended',
} as const;

export interface CallPageInfo {
  name: string;
  /** A data: URL, or absent. */
  picture?: string;
}
