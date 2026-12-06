/// Argument checks shared by the phone-action abilities.
library;

import 'ability.dart';

Never invalid(String message) => throw AbilityError(ErrorCodes.invalidArgument, message);

Never unknownMethod(String ability, String method) =>
    throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $ability');

Never switchedOff(String what) =>
    throw AbilityError(ErrorCodes.permissionDenied, '$what is switched off on the phone', details: const {'reason': 'ability-off'});

Never notPermitted(String message, String reason) =>
    throw AbilityError(ErrorCodes.permissionDenied, message, details: {'reason': reason});

/// A whole number from a JSON number, or null when absent.
int? intArg(Map<String, Object?> args, String key, {int? min, int? max}) {
  final v = args[key];
  if (v == null) return null;
  if (v is! num || !v.isFinite) invalid('$key must be a number');
  final i = v.round();
  if (min != null && i < min) invalid('$key must be at least $min');
  if (max != null && i > max) invalid('$key must be at most $max');
  return i;
}

double? numArg(Map<String, Object?> args, String key, {required double min, required double max}) {
  final v = args[key];
  if (v == null) return null;
  if (v is! num || !v.isFinite || v < min || v > max) invalid('$key must be a number from $min to $max');
  return v.toDouble();
}

String? stringArg(Map<String, Object?> args, String key, {int max = 200}) {
  final v = args[key];
  if (v == null) return null;
  if (v is! String) invalid('$key must be a string');
  final t = v.trim();
  if (t.length > max) invalid('$key must be at most $max characters');
  return t;
}
