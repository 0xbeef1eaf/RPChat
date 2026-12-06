/**
 * Phone abilities the driving guard covers (design §6.4). While a phone reports `driving: true`,
 * the desktop refuses calls to these without sending them, and the phone refuses them itself
 * (`apps/companion/lib/src/core/driving_guard.dart` keeps the same list). Both answer
 * `PERMISSION_DENIED` with `details.reason: "driving"`.
 */
export const DRIVING_BLOCKED_ABILITIES: readonly string[] = ['audio', 'overlay', 'toys', 'vibrate'];
