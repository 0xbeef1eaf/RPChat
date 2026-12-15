package app.rpchat.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log

/**
 * Keeps the process, and with it the Dart isolate holding the desktop connection, alive while
 * the app is in the background. Its notification is neutral ("Connected") and has a Stop action,
 * unless the policy takes Stop away (`StopQueue.allowed`).
 *
 * Foreground service type `remoteMessaging` (Android 14+): the service relays the user's chat
 * messages between their desktop and this phone, which is what that type is for. `dataSync`
 * would be wrong (this is not a bounded transfer) and Android 15 caps it at 6 hours a day.
 */
class CompanionService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STATUS) {
            notificationManager().notify(NOTIFICATION_ID, build(this))
            return START_STICKY
        }
        try {
            val n = build(this)
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
            } else {
                startForeground(NOTIFICATION_ID, n)
            }
        } catch (e: Exception) {
            // Android 12+ refuses to start a foreground service from the background in some
            // cases; the app starts it again the next time it is opened.
            Log.w(TAG, "could not start the foreground service", e)
            stopSelf()
            return START_NOT_STICKY
        }
        CompanionEngine.ensure(this)
        return START_STICKY
    }

    private fun notificationManager() = getSystemService(NotificationManager::class.java)

    companion object {
        private const val TAG = "CompanionService"
        private const val CHANNEL = "connection"
        private const val NOTIFICATION_ID = 1
        private const val PREFS = "service"
        private const val ACTION_STATUS = "app.rpchat.companion.STATUS"

        fun wanted(context: Context) = prefs(context).getBoolean("wanted", false)

        private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        fun setWanted(context: Context, on: Boolean) {
            prefs(context).edit().putBoolean("wanted", on).apply()
            if (on) start(context) else context.stopService(Intent(context, CompanionService::class.java))
        }

        fun start(context: Context) {
            try {
                context.startForegroundService(Intent(context, CompanionService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "could not start the foreground service", e)
            }
        }

        fun setStatus(context: Context, text: String) {
            prefs(context).edit().putString("status", text).apply()
            refresh(context)
        }

        /** Rebuilds the notification (its text, whether it has Stop) while the service runs. */
        fun refresh(context: Context) {
            if (!wanted(context)) return
            try {
                context.startService(Intent(context, CompanionService::class.java).setAction(ACTION_STATUS))
            } catch (e: Exception) {
                // Not allowed from the background; the text shows on the next start.
            }
        }

        private fun build(context: Context): Notification {
            val nm = context.getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL, "Connection", NotificationManager.IMPORTANCE_LOW).apply {
                        description = "The quiet notification that keeps the server connection open."
                        setShowBadge(false)
                    },
                )
            }
            val open = PendingIntent.getActivity(
                context, 0,
                Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val stop = PendingIntent.getBroadcast(
                context, 1,
                Intent(context, StopReceiver::class.java)
                    .setAction(StopReceiver.ACTION_STOP)
                    .putExtra(StopReceiver.EXTRA_SOURCE, "notification"),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val text = prefs(context).getString("status", null) ?: "Connecting…"
            return Notification.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_companion)
                .setContentTitle(context.getString(R.string.app_name))
                .setContentText(text)
                .setOngoing(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .apply { if (StopQueue.allowed(context)) addAction(Notification.Action.Builder(null, context.getString(R.string.stop), stop).build()) }
                .apply { if (Build.VERSION.SDK_INT >= 31) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE) }
                .build()
        }
    }
}
