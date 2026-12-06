package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Brings the connection back after a reboot or an app update, if the service was on, and re-arms alarms. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> {
                if (CompanionService.wanted(context)) CompanionService.start(context)
                // Alarms do not survive a reboot: set the desktop's one-off alarms again.
                PhoneAlarms.rearm(context)
            }
        }
    }
}
