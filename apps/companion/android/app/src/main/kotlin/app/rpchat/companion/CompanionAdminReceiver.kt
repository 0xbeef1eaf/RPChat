package app.rpchat.companion

import android.app.admin.DeviceAdminReceiver

/**
 * The device-admin component the app is provisioned as device owner with, once, by hand:
 *
 *     adb shell dpm set-device-owner app.rpchat.companion/.CompanionAdminReceiver
 *
 * (Android accepts that only on a phone with no accounts.) It does nothing itself; `GuardChannel`
 * uses it as the admin for the policy's `deviceOwner` switches.
 */
class CompanionAdminReceiver : DeviceAdminReceiver()
