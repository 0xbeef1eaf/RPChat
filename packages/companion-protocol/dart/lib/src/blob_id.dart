import 'dart:convert';

import 'base64url.dart';

/// What every released phone app accepts as a `blob.request` / `blob.chunk` id.
final legacyBlobId = RegExp(r'^[A-Za-z0-9_.:/-]{1,128}$');
const _alias = 'b64:';

/// The id to request [id] by: itself when every app can read it, else `b64:<base64url>` (an
/// attachment's id may hold `%`, spaces or more than 128 characters).
String blobWireId(String id) => legacyBlobId.hasMatch(id) || id.startsWith(_alias) ? id : '$_alias${toBase64Url(utf8.encode(id))}';

/// The real id behind a wire id (a `b64:` alias decoded; anything else as is).
String blobIdFromWire(String wire) {
  if (!wire.startsWith(_alias)) return wire;
  try {
    return utf8.decode(fromBase64Url(wire.substring(_alias.length)));
  } on FormatException {
    return wire;
  }
}
