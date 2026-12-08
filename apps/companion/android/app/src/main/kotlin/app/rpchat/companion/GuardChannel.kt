package app.rpchat.companion

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.PermissionInfo
import android.os.Build
import android.os.UserManager
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * The Dart `PlatformDeviceOwner`: the desktop policy's `deviceOwner` switches
 * (docs/system-integration.md "Companion guard"). Everything here needs the app to be the device
 * owner (`CompanionAdminReceiver`); without that, `status`/`apply` report `owner: false` and touch
 * nothing.
 *
 * - `status`: what is engaged.
 * - `apply { blockUninstall, blockForceStop, lockPermissions, blockSafeBoot, blockFactoryReset,
 *   blockDebugging }`: engage exactly that, let go of the rest.
 * - `release`: let go of everything and stop being the device owner (only adb brings it back).
 */
object GuardChannel {
    private val RESTRICTIONS = listOf(
        "blockSafeBoot" to UserManager.DISALLOW_SAFE_BOOT,
        "blockFactoryReset" to UserManager.DISALLOW_FACTORY_RESET,
        "blockDebugging" to UserManager.DISALLOW_DEBUGGING_FEATURES,
    )

    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/guard").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "status" -> result.success(state(context, mutableListOf()))
                    "apply" -> {
                        val want = { k: String -> call.argument<Boolean>(k) == true }
                        result.success(apply(context, want))
                    }
                    "release" -> {
                        val problems = mutableListOf<String>()
                        apply(context) { false }
                        val dpm = dpm(context)
                        if (dpm.isDeviceOwnerApp(context.packageName)) {
                            try {
                                @Suppress("DEPRECATION")
                                dpm.clearDeviceOwnerApp(context.packageName)
                            } catch (e: Exception) {
                                problems.add("Could not stop being the device owner: ${e.message}")
                            }
                        }
                        result.success(state(context, problems))
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    private fun dpm(context: Context) = context.getSystemService(DevicePolicyManager::class.java)

    private fun admin(context: Context) = ComponentName(context, CompanionAdminReceiver::class.java)

    private fun apply(context: Context, want: (String) -> Boolean): Map<String, Any> {
        val problems = mutableListOf<String>()
        val dpm = dpm(context)
        val pkg = context.packageName
        if (!dpm.isDeviceOwnerApp(pkg)) return state(context, problems)
        val admin = admin(context)

        fun attempt(what: String, f: () -> Unit) {
            try {
                f()
            } catch (e: Exception) {
                problems.add("$what: ${e.message ?: e.javaClass.simpleName}")
            }
        }

        attempt("Blocking uninstall") { dpm.setUninstallBlocked(admin, pkg, want("blockUninstall")) }
        if (Build.VERSION.SDK_INT >= 30) {
            attempt("Blocking force stop") {
                dpm.setUserControlDisabledPackages(admin, if (want("blockForceStop")) listOf(pkg) else emptyList())
            }
        } else if (want("blockForceStop")) {
            problems.add("Blocking force stop and clearing data needs Android 11 or later.")
        }
        attempt("Locking permissions") { lockPermissions(context, dpm, admin, want("lockPermissions")) }
        for ((key, restriction) in RESTRICTIONS) {
            attempt("Setting $restriction") {
                if (want(key)) dpm.addUserRestriction(admin, restriction) else dpm.clearUserRestriction(admin, restriction)
            }
        }
        return state(context, problems)
    }

    /** Fixes every runtime permission the app holds as granted ([lock]), or hands them back to the user. */
    private fun lockPermissions(context: Context, dpm: DevicePolicyManager, admin: ComponentName, lock: Boolean) {
        val pkg = context.packageName
        for (perm in runtimePermissions(context)) {
            val state = dpm.getPermissionGrantState(admin, pkg, perm)
            if (lock) {
                val granted = context.checkSelfPermission(perm) == PackageManager.PERMISSION_GRANTED
                if (granted && state != DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED) {
                    dpm.setPermissionGrantState(admin, pkg, perm, DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED)
                }
            } else if (state != DevicePolicyManager.PERMISSION_GRANT_STATE_DEFAULT) {
                // DEFAULT keeps a granted permission granted; the user may revoke it again.
                dpm.setPermissionGrantState(admin, pkg, perm, DevicePolicyManager.PERMISSION_GRANT_STATE_DEFAULT)
            }
        }
    }

    private fun runtimePermissions(context: Context): List<String> {
        val pm = context.packageManager
        val requested = pm.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS).requestedPermissions ?: return emptyList()
        return requested.filter { perm ->
            try {
                val info = pm.getPermissionInfo(perm, 0)
                @Suppress("DEPRECATION")
                (info.protectionLevel and PermissionInfo.PROTECTION_MASK_BASE) == PermissionInfo.PROTECTION_DANGEROUS
            } catch (e: PackageManager.NameNotFoundException) {
                false
            }
        }
    }

    private fun state(context: Context, problems: List<String>): Map<String, Any> {
        val dpm = dpm(context)
        val pkg = context.packageName
        if (!dpm.isDeviceOwnerApp(pkg)) return mapOf("owner" to false, "problems" to problems)
        val admin = admin(context)
        val restrictions = dpm.getUserRestrictions(admin)
        val locked = try {
            runtimePermissions(context).count { dpm.getPermissionGrantState(admin, pkg, it) == DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED }
        } catch (e: Exception) {
            0
        }
        return mapOf(
            "owner" to true,
            "uninstallBlocked" to dpm.isUninstallBlocked(admin, pkg),
            "forceStopBlocked" to (Build.VERSION.SDK_INT >= 30 && dpm.getUserControlDisabledPackages(admin).contains(pkg)),
            "permissionsLocked" to locked,
            "safeBootBlocked" to restrictions.getBoolean(UserManager.DISALLOW_SAFE_BOOT),
            "factoryResetBlocked" to restrictions.getBoolean(UserManager.DISALLOW_FACTORY_RESET),
            "debuggingBlocked" to restrictions.getBoolean(UserManager.DISALLOW_DEBUGGING_FEATURES),
            "problems" to problems,
        )
    }
}
