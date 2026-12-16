/**
 * Phone abilities the driving guard covers (design §6.4). While a phone reports `driving: true`,
 * the desktop refuses calls to these without sending them, and the phone refuses them itself
 * (`apps/companion/lib/src/core/driving_guard.dart` keeps the same list). Both answer
 * `PERMISSION_DENIED` with `details.reason: "driving"`.
 */
export const DRIVING_BLOCKED_ABILITIES: readonly string[] = ['alert', 'app-block', 'audio', 'capture', 'overlay', 'pip', 'record', 'screenshot', 'system-settings', 'torch', 'toys', 'vibrate'];

/**
 * Methods that turn something off or only read its state. They stay allowed while driving, so a
 * vibration, overlay, sound or toy can always be stopped (`vibrate.stop`, `overlay.hide`,
 * `audio.stop`, `toys.stop`) and the toys listed (`toys.list`).
 */
export const DRIVING_ALLOWED_METHODS: readonly string[] = ['cancel', 'hide', 'list', 'restore', 'status', 'stop'];

/** Whether the driving guard refuses this call (an ability on the list, and not a method that stops or reads). */
export function drivingRefuses(ability: string, method: string): boolean {
  return DRIVING_BLOCKED_ABILITIES.includes(ability) && !DRIVING_ALLOWED_METHODS.includes(method);
}
