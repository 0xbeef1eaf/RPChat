package app.rpchat.companion

import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * Bound by Android when the user grants notification access, backing two opt-in switches:
 * - "Report media playback" (`MediaSessionManager.getActiveSessions`), and
 * - "Forward phone notifications" ([PhoneNotificationMonitor], off by default).
 *
 * Keeps the class name `MediaNotificationListener` so existing Android notification access grants
 * survive app updates.
 */
class MediaNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
        SensorsChannel.onMediaAccessChanged()
    }

    override fun onListenerDisconnected() {
        if (instance === this) instance = null
        super.onListenerDisconnected()
        SensorsChannel.onMediaAccessChanged()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        super.onNotificationPosted(sbn)
        if (sbn != null) SensorsChannel.onNotificationPosted(sbn)
    }

    override fun onNotificationRemoved(
        sbn: StatusBarNotification?,
        rankingMap: RankingMap?,
        reason: Int,
    ) {
        super.onNotificationRemoved(sbn, rankingMap, reason)
        if (sbn != null) SensorsChannel.onNotificationRemoved(sbn, reason)
    }

    companion object {
        @Volatile
        var instance: MediaNotificationListener? = null
    }
}
