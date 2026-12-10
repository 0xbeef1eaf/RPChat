package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log

/**
 * Receives `PackageInstaller.Session.commit` status broadcasts for self-updates.
 *
 * - When the app is Device Owner, Android installs silently and sends `STATUS_SUCCESS`
 *   (followed by `MY_PACKAGE_REPLACED` which `BootReceiver` handles).
 * - Otherwise Android sends `STATUS_PENDING_USER_ACTION` carrying the system confirmation
 *   activity intent, which we launch immediately.
 */
class UpdateInstallReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: ""
        when (status) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                val confirm = if (Build.VERSION.SDK_INT >= 33) {
                    intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
                } else {
                    @Suppress("DEPRECATION")
                    intent.getParcelableExtra(Intent.EXTRA_INTENT)
                }
                if (confirm != null) {
                    confirm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    try {
                        context.startActivity(confirm)
                    } catch (e: Exception) {
                        Log.w("UpdateInstallReceiver", "Failed to open install prompt: ${e.message}")
                    }
                }
            }
            PackageInstaller.STATUS_SUCCESS -> {
                Log.i("UpdateInstallReceiver", "APK update installed successfully")
            }
            else -> {
                Log.w("UpdateInstallReceiver", "APK install failed (status=$status): $message")
            }
        }
    }
}
