/// Limits and codes shared with src/codec.ts.
library;

import 'noise.dart';

/// The largest frame: one Noise transport message's plaintext.
const int maxFrameBytes = maxNoisePlaintext;

/// Raw bytes per blob.chunk.
const int blobChunkBytes = 32768;

/// The largest blob served.
const int maxBlobBytes = 64 * 1024 * 1024;

/// Send an ack frame this long after an unacked reliable frame, if nothing else went out.
const Duration ackDelay = Duration(milliseconds: 250);

/// WebSocket close codes (see the README).
abstract final class CloseCodes {
  static const int normal = 1000;
  static const int unknownDevice = 4001;
  static const int badPairing = 4002;
  static const int unsupportedVersion = 4003;
  static const int revoked = 4004;
  static const int protocolError = 4005;
}
