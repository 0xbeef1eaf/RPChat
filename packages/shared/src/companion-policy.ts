/**
 * The policy's `companion` block (docs/system-integration.md "Companion guard"): what the policy
 * holds on the paired phones. The session guard confines the login sessions around the desktop
 * app; this is its counterpart for the phone app, in two halves:
 *
 * - **In the app**: phone settings pinned for every paired phone (shown as managed, refused when
 *   changed), the per-character permission overrides locked, and unpairing taken away.
 * - **On Android, as device owner**: the app cannot be uninstalled, force-stopped or have its data
 *   cleared, and the runtime permissions it holds cannot be revoked. That needs the app to be
 *   provisioned once with `adb shell dpm set-device-owner` (Android refuses it on a phone with
 *   accounts), and the phone reports what it could and could not engage.
 *
 * The desktop sends the block to each phone through the phone's `policy` ability on every
 * connection and whenever the policy changes; the phone keeps the last one it received, so it
 * holds while the desktop is out of reach. The `safe-stop` button is never taken away.
 */

/**
 * The phone setting keys a policy may pin, with the type and range each accepts and the phone's own
 * default. Every key is an exact pin, the safety caps included: the desktop's policy is trusted.
 */
export const COMPANION_POLICY_SETTINGS = [
  { key: 'serviceEnabled', kind: 'boolean', label: 'Stay connected in the background', fallback: true },
  { key: 'privateKeyboard', kind: 'boolean', label: 'Private keyboard', fallback: true },
  { key: 'desktopNotifications', kind: 'boolean', label: 'Notifications from the server', fallback: true },
  { key: 'todoReminders', kind: 'boolean', label: 'To-do reminders', fallback: true },
  { key: 'calendar', kind: 'boolean', label: 'Calendar', fallback: true },
  { key: 'location', kind: 'boolean', label: 'Location and geofences', fallback: false },
  { key: 'drivingDetection', kind: 'boolean', label: 'Driving detection', fallback: false },
  { key: 'mediaPlayback', kind: 'boolean', label: 'Report media playback', fallback: false },
  { key: 'phoneNotifications', kind: 'boolean', label: 'Forward phone notifications', fallback: false },
  { key: 'health', kind: 'boolean', label: 'Health data', fallback: false },
  { key: 'phoneAudio', kind: 'boolean', label: 'Audio and voice', fallback: true },
  { key: 'audioSpeaker', kind: 'boolean', label: 'Audio through the speaker', fallback: false },
  { key: 'audioVolumeCap', kind: 'number', label: 'Audio volume cap (0.1–1)', min: 0.1, max: 1, fallback: 0.8 },
  { key: 'cameraCaptures', kind: 'boolean', label: 'Photo and video requests', fallback: true },
  { key: 'voiceRequests', kind: 'boolean', label: 'Voice requests', fallback: true },
  { key: 'phoneAlarms', kind: 'boolean', label: 'Alarms', fallback: false },
  { key: 'phoneFocus', kind: 'boolean', label: 'Do Not Disturb', fallback: false },
  { key: 'phoneOverlay', kind: 'boolean', label: 'Screen overlays', fallback: false },
  { key: 'phoneVibrate', kind: 'boolean', label: 'Vibration patterns', fallback: false },
  { key: 'vibrateMaxMs', kind: 'number', label: 'Longest vibration, ms', min: 1000, max: 3_600_000, fallback: 60_000 },
  { key: 'phoneWallpaper', kind: 'boolean', label: 'Wallpaper', fallback: false },
  { key: 'wallpaperLockScreen', kind: 'boolean', label: 'Lock screen wallpaper', fallback: false },
  { key: 'phoneMediaControl', kind: 'boolean', label: 'Control music players', fallback: false },
  { key: 'phoneUsage', kind: 'boolean', label: 'App usage', fallback: false },
  { key: 'phoneAlerts', kind: 'boolean', label: 'Full-screen alerts', fallback: false },
  { key: 'phoneSystemSettings', kind: 'boolean', label: 'Brightness, screen timeout and ringtone', fallback: false },
  { key: 'phoneTorch', kind: 'boolean', label: 'Torch', fallback: false },
  { key: 'phoneScreenshot', kind: 'boolean', label: 'Screenshots', fallback: false },
  { key: 'phoneAppBlock', kind: 'boolean', label: 'App blocking', fallback: false },
  { key: 'appBlockMaxMs', kind: 'number', label: 'Longest app block, ms', min: 60_000, max: 8 * 3_600_000, fallback: 3_600_000 },
  { key: 'phoneWidget', kind: 'boolean', label: 'Home screen widget', fallback: true },
  { key: 'neutralWidget', kind: 'boolean', label: 'Neutral widget', fallback: false },
  { key: 'phoneToys', kind: 'boolean', label: 'Bluetooth toys', fallback: false },
  { key: 'toysMaxStrength', kind: 'number', label: 'Strongest toy output (0.05–1)', min: 0.05, max: 1, fallback: 1 },
  { key: 'toysMaxMs', kind: 'number', label: 'Longest toy run, ms', min: 1000, max: 3_600_000, fallback: 600_000 },
  { key: 'phoneLock', kind: 'boolean', label: 'Combination lock', fallback: false },
  { key: 'lockMaxMs', kind: 'number', label: 'Lock hard limit, ms', min: 3_600_000, max: 90 * 86_400_000, fallback: 7 * 86_400_000 },
  { key: 'memoryClearMs', kind: 'number', label: '"Clear memory" length, ms', min: 10_000, max: 60_000, fallback: 20_000 },
] as const satisfies ReadonlyArray<{ key: string; kind: 'boolean' | 'number'; label: string; min?: number; max?: number; fallback: boolean | number }>;

export type CompanionPolicySettingKey = (typeof COMPANION_POLICY_SETTINGS)[number]['key'];

/** `companion.settings`: each key pinned to its value on every paired phone; a key left out stays the user's. */
export type CompanionPinnedSettings = Partial<Record<CompanionPolicySettingKey, boolean | number>>;

/**
 * Which phone setting decides each phone ability. A pinned setting also pins every character's
 * permission for that ability, so a per-character override cannot undo it.
 */
export const COMPANION_ABILITY_SETTING: Readonly<Record<string, CompanionPolicySettingKey>> = {
  notifications: 'desktopNotifications',
  calendar: 'calendar',
  audio: 'phoneAudio',
  capture: 'cameraCaptures',
  record: 'voiceRequests',
  location: 'location',
  health: 'health',
  vibrate: 'phoneVibrate',
  alarm: 'phoneAlarms',
  focus: 'phoneFocus',
  wallpaper: 'phoneWallpaper',
  'media-control': 'phoneMediaControl',
  widget: 'phoneWidget',
  overlay: 'phoneOverlay',
  toys: 'phoneToys',
  lock: 'phoneLock',
  usage: 'phoneUsage',
  alert: 'phoneAlerts',
  'system-settings': 'phoneSystemSettings',
  torch: 'phoneTorch',
  screenshot: 'phoneScreenshot',
  'app-block': 'phoneAppBlock',
};

/** `companion.deviceOwner`: what the phone app does with Android's device-owner powers. */
export interface CompanionDeviceOwnerPolicy {
  /** The app cannot be uninstalled (`setUninstallBlocked`). Default true. */
  blockUninstall?: boolean;
  /** The app cannot be force-stopped or have its data cleared (`setUserControlDisabledPackages`, Android 11+). Default true. */
  blockForceStop?: boolean;
  /** Every runtime permission the app holds is fixed as granted, so it cannot be revoked. Default true. */
  lockPermissions?: boolean;
  /** No booting into safe mode (`DISALLOW_SAFE_BOOT`). Default false. */
  blockSafeBoot?: boolean;
  /** No factory reset from the system settings (`DISALLOW_FACTORY_RESET`). Default false: a phone that cannot be reset has one way back to the user, through the desktop. */
  blockFactoryReset?: boolean;
  /** No USB debugging (`DISALLOW_DEBUGGING_FEATURES`). Default false. */
  blockDebugging?: boolean;
}

export const COMPANION_DEVICE_OWNER_KEYS = ['blockUninstall', 'blockForceStop', 'lockPermissions', 'blockSafeBoot', 'blockFactoryReset', 'blockDebugging'] as const satisfies ReadonlyArray<keyof CompanionDeviceOwnerPolicy>;

/** What each `deviceOwner` switch is when the block is present but does not mention it. */
export const DEFAULT_COMPANION_DEVICE_OWNER: Required<CompanionDeviceOwnerPolicy> = {
  blockUninstall: true,
  blockForceStop: true,
  lockPermissions: true,
  blockSafeBoot: false,
  blockFactoryReset: false,
  blockDebugging: false,
};

/** `PolicyFile.companion`. */
export interface CompanionPolicy {
  /** Phone settings pinned on every paired phone. */
  settings?: CompanionPinnedSettings;
  /** `false` takes "Unpair" and pairing with another desktop away on the phone, and "Revoke" away in Settings → Companion. Default true. */
  allowUnpair?: boolean;
  /** `false` locks the per-character permission switches: every character follows the phone's own switches. Default true. */
  allowCharacterOverrides?: boolean;
  /**
   * `false` takes "Clear all" and removing single geofences away in the phone's location settings,
   * so only the characters remove their fences. Default true. (Pin `location` too, or turning
   * location off clears them; per-character switches and unpairing have their own keys.)
   */
  allowClearGeofences?: boolean;
  /**
   * `false` takes the phone's Stop away: no Stop button in the app, no Stop action on its
   * notification, and the Quick Settings tile does nothing. Pin `serviceEnabled` on too, or the
   * user can still end the background connection. Default true.
   */
  allowStop?: boolean;
  /**
   * Copied in by the server from `app.allowDeleteCalendarEvents` / `app.allowRemoveTodos` when off, so the phone app hides
   * Delete on calendar events and "Can't do it" on to-dos. Not a `companion` key in the policy file.
   */
  allowDeleteCalendarEvents?: boolean;
  /** See `allowDeleteCalendarEvents`. */
  allowRemoveTodos?: boolean;
  /** Present: harden the app with Android's device-owner powers, where the app is the device owner. */
  deviceOwner?: CompanionDeviceOwnerPolicy;
}

/** The phone ability the desktop sends the block through (`policy.apply`). */
export const COMPANION_POLICY_ABILITY = 'policy';

/** `policy.apply` arguments: the block (null: no policy, release everything) and who manages it. */
export interface CompanionPolicyApply {
  policy: CompanionPolicy | null;
  managedBy?: string;
}

/** What a phone engaged, as `policy.apply` answers it (Settings → Companion shows it per device). */
export interface CompanionGuardReport {
  /** The phone stored the block and pins its settings. */
  applied: boolean;
  /** `owner`: the app is the device owner; `none`: it is not, so the `deviceOwner` half is not in force. `unsupported` on iOS. */
  deviceOwner: 'owner' | 'none' | 'unsupported';
  uninstallBlocked?: boolean;
  forceStopBlocked?: boolean;
  /** How many runtime permissions are fixed as granted. */
  permissionsLocked?: number;
  safeBootBlocked?: boolean;
  factoryResetBlocked?: boolean;
  debuggingBlocked?: boolean;
  /** What the policy asked for that the phone could not do, one sentence each. */
  problems?: string[];
}

/** `CompanionDeviceInfo.guard`: the last report and when it came. */
export interface CompanionDeviceGuard extends CompanionGuardReport {
  at: string;
}

/** Pure: whether `policy` asks for anything on the phones at all. */
export function companionPolicyActive(policy: CompanionPolicy | null | undefined): boolean {
  if (!policy) return false;
  return Object.keys(policy.settings ?? {}).length > 0 || policy.allowUnpair === false || policy.allowCharacterOverrides === false || policy.allowClearGeofences === false || policy.allowStop === false || policy.deviceOwner !== undefined;
}
