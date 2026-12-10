package app.rpchat.companion

import android.app.PendingIntent
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.util.concurrent.Executors

/**
 * Native Android self-updater backing Dart's `AppUpdater`.
 *
 * Uses Android's `PackageInstaller.Session`:
 * - If the app is Device Owner (`DevicePolicyManager.isDeviceOwnerApp`), installation completes
 *   silently without user interaction and `BootReceiver` restarts `CompanionService` on
 *   `MY_PACKAGE_REPLACED`.
 * - Otherwise, if "Install unknown apps" (`canRequestPackageInstalls`) is granted, opens the
 *   Android system confirmation sheet via `UpdateInstallReceiver`.
 */
object UpdateChannel {
    private val ioPool = Executors.newSingleThreadExecutor()

    fun attach(context: Context, messenger: BinaryMessenger) {
        val app = context.applicationContext
        MethodChannel(messenger, "app.rpchat.companion/updater").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "capabilities" -> result.success(capabilities(app))
                    "openInstallSettings" -> {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                            val intent = Intent(
                                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                Uri.parse("package:${app.packageName}"),
                            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                            app.startActivity(intent)
                        }
                        result.success(true)
                    }
                    "installApk" -> {
                        val path = call.argument<String>("path")
                        if (path.isNullOrBlank()) {
                            result.error("INVALID_ARGUMENT", "path is required", null)
                            return@setMethodCallHandler
                        }
                        val owner = isDeviceOwner(app)
                        if (!owner && !canRequestInstalls(app)) {
                            result.success(mapOf("status" to "needs_permission", "silent" to false))
                            return@setMethodCallHandler
                        }
                        ioPool.execute {
                            try {
                                installSession(app, File(path))
                                android.os.Handler(android.os.Looper.getMainLooper()).post {
                                    result.success(mapOf("status" to "started", "silent" to owner))
                                }
                            } catch (e: Exception) {
                                android.os.Handler(android.os.Looper.getMainLooper()).post {
                                    result.error("INSTALL_FAILED", e.message ?: e.javaClass.simpleName, null)
                                }
                            }
                        }
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    private fun isDeviceOwner(context: Context): Boolean {
        val dpm = context.getSystemService(DevicePolicyManager::class.java)
        return dpm?.isDeviceOwnerApp(context.packageName) == true
    }

    private fun canRequestInstalls(context: Context): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            context.packageManager.canRequestPackageInstalls()
        } else {
            true
        }
    }

    private fun capabilities(context: Context): Map<String, Any> = mapOf(
        "supported" to true,
        "canRequestInstalls" to canRequestInstalls(context),
        "isDeviceOwner" to isDeviceOwner(context),
    )

    private fun installSession(context: Context, apkFile: File) {
        if (!apkFile.isFile || apkFile.length() <= 0L) {
            throw IllegalArgumentException("APK file missing or empty: ${apkFile.path}")
        }
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
        params.setAppPackageName(context.packageName)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val sessionId = installer.createSession(params)
        var session: PackageInstaller.Session? = null
        try {
            session = installer.openSession(sessionId)
            session.openWrite("base.apk", 0, apkFile.length()).use { out ->
                FileInputStream(apkFile).use { input ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n <= 0) break
                        out.write(buf, 0, n)
                    }
                }
                session.fsync(out)
            }
            val callbackIntent = Intent(context, UpdateInstallReceiver::class.java)
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            val pending = PendingIntent.getBroadcast(context, sessionId, callbackIntent, flags)
            session.commit(pending.intentSender)
        } catch (e: Exception) {
            try {
                session?.abandon()
            } catch (_: Exception) {
                // ignore
            }
            throw e
        } finally {
            try {
                session?.close()
            } catch (_: Exception) {
                // ignore
            }
        }
    }
}
