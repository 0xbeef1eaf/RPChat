# rpchat_companion_protocol

The Dart side of the rpchat companion protocol, for the Flutter app (`apps/companion`). Depend on
it by path:

```yaml
dependencies:
  rpchat_companion_protocol:
    path: ../../packages/companion-protocol/dart
```

- `lib/src/generated/frames.dart` is generated from `../schema`. Do not edit it.
- `Frame.decode(text)` / `frame.encode()` parse and check frames. Bad input throws `FormatException`.
- `HandshakeState.initiator(...)` runs Noise IK as the phone. `split()` gives the transport ciphers.
- `pairingProof(...)` makes the message 1 payload when pairing.

The wire format and the delivery rules (seq, ack, replay, dedupe) are in `../README.md`. The tests
check this package against the official Noise vectors and the fixtures the TypeScript side writes.
