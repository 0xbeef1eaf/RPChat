/**
 * Re-exports the header-based audio/container duration parsers from `@rp/pack` (`media-meta.ts`),
 * which `sdk.media.analyze` and `sdk.media.playPlaylist` crossfade timing share with pack indexing.
 */
export {
  aacDurationMs,
  audioDurationMs,
  bufferSource,
  fileDurationMs,
  fileSource,
  flacDurationMs,
  mp3DurationMs,
  mp3FrameAt,
  mp4DurationMs,
  oggDurationMs,
  wavDurationMs,
} from '@rp/pack';
export type { ByteSource, Mp3Frame } from '@rp/pack';
