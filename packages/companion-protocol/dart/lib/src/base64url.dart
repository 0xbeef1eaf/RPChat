import 'dart:convert';
import 'dart:typed_data';

/// base64url without padding (RFC 4648 §5), as used for keys, codes and MACs.
String toBase64Url(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');

/// Strict: only the base64url alphabet, no padding, and the bytes must re-encode to the same text.
Uint8List fromBase64Url(String text) {
  if (!RegExp(r'^[A-Za-z0-9_-]*$').hasMatch(text) || text.length % 4 == 1) {
    throw const FormatException('not base64url');
  }
  final bytes = base64Url.decode(base64Url.normalize(text));
  if (toBase64Url(bytes) != text) throw const FormatException('not canonical base64url');
  return bytes;
}
