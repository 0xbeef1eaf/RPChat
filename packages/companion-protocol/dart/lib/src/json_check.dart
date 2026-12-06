/// Runtime checks used by the generated classes. They follow the same rules as the TypeScript
/// validator (src/validator.ts), so both sides accept and reject the same frames.
library;

/// A JSON value that does not match the protocol schema.
class FrameFormatException extends FormatException {
  FrameFormatException(this.path, String message) : super('$path: $message');

  /// Where in the value, e.g. `$.messages[0].role`.
  final String path;
}

Never fail(String path, String message) => throw FrameFormatException(path, message);

final _patterns = <String, RegExp>{};
RegExp _regex(String p) => _patterns.putIfAbsent(p, () => RegExp(p));

Map<String, Object?> checkObject(Object? v, String path, Set<String> keys, Set<String> required) {
  if (v is! Map) fail(path, 'must be an object');
  for (final k in v.keys) {
    if (k is! String) fail(path, 'keys must be strings');
    if (!keys.contains(k)) fail('$path.$k', 'is not allowed');
  }
  for (final k in required) {
    if (!v.containsKey(k)) fail('$path.$k', 'is required');
  }
  return v.cast<String, Object?>();
}

void checkConst(Object? v, String path, Object expected) {
  // In Dart 1.0 == 1, matching JSON Schema's view of numbers.
  if (v != expected) fail(path, 'must be $expected');
}

String checkString(Object? v, String path, {int? minLength, int? maxLength, String? pattern}) {
  if (v is! String) fail(path, 'must be string');
  if (minLength != null && v.length < minLength) fail(path, 'shorter than $minLength');
  if (maxLength != null && v.length > maxLength) fail(path, 'longer than $maxLength');
  if (pattern != null && !_regex(pattern).hasMatch(v)) fail(path, 'does not match $pattern');
  return v;
}

int checkInt(Object? v, String path, {int? minimum, int? maximum}) {
  final int i;
  if (v is int) {
    i = v;
  } else if (v is double && v.isFinite && v == v.truncateToDouble()) {
    i = v.toInt();
  } else {
    fail(path, 'must be integer');
  }
  if (minimum != null && i < minimum) fail(path, 'below $minimum');
  if (maximum != null && i > maximum) fail(path, 'above $maximum');
  return i;
}

double checkNumber(Object? v, String path, {num? minimum, num? maximum}) {
  if (v is! num || !v.isFinite) fail(path, 'must be number');
  if (minimum != null && v < minimum) fail(path, 'below $minimum');
  if (maximum != null && v > maximum) fail(path, 'above $maximum');
  return v.toDouble();
}

bool checkBool(Object? v, String path) {
  if (v is! bool) fail(path, 'must be boolean');
  return v;
}

/// Any JSON value.
Object? checkJson(Object? v, String path, [int depth = 0]) {
  if (depth > 64) fail(path, 'nested too deeply');
  if (v == null || v is String || v is bool) return v;
  if (v is num) {
    if (!v.isFinite) fail(path, 'must be a finite number');
    return v;
  }
  if (v is List) {
    for (var i = 0; i < v.length; i++) {
      checkJson(v[i], '$path[$i]', depth + 1);
    }
    return v;
  }
  if (v is Map) {
    for (final e in v.entries) {
      if (e.key is! String) fail(path, 'keys must be strings');
      checkJson(e.value, '$path.${e.key}', depth + 1);
    }
    return v.cast<String, Object?>();
  }
  fail(path, 'must be a JSON value');
}

/// Any JSON object.
Map<String, Object?> checkMap(Object? v, String path) {
  if (v is! Map) fail(path, 'must be object');
  return checkJson(v, path)! as Map<String, Object?>;
}

List<T> checkList<T>(Object? v, String path, T Function(Object?, String) item, {int? minItems, int? maxItems}) {
  if (v is! List) fail(path, 'must be array');
  if (minItems != null && v.length < minItems) fail(path, 'fewer than $minItems items');
  if (maxItems != null && v.length > maxItems) fail(path, 'more than $maxItems items');
  return List<T>.unmodifiable([for (var i = 0; i < v.length; i++) item(v[i], '$path[$i]')]);
}
