import 'dart:convert';
import 'dart:math';

final _rand = Random.secure();

/// A random id: 16 bytes as base64url (22 characters), safe in every id field of the protocol.
String randomId([String prefix = '']) {
  final b = List<int>.generate(16, (_) => _rand.nextInt(256));
  return '$prefix${base64Url.encode(b).replaceAll('=', '')}';
}

/// FNV-1a, 32 bits: a stable small hash for notification ids and file names.
int fnv1a32(String s) {
  var h = 0x811c9dc5;
  for (final c in utf8.encode(s)) {
    h ^= c;
    h = (h * 0x01000193) & 0xffffffff;
  }
  return h;
}

/// A file-name-safe key for any string.
String fileKey(String s) => '${fnv1a32(s).toRadixString(16).padLeft(8, '0')}${fnv1a32('salt:$s').toRadixString(16).padLeft(8, '0')}';
