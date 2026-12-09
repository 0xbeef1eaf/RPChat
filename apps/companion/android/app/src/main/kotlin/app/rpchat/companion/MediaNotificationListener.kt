package app.rpchat.companion

import android.service.notification.NotificationListenerService

/**
 * Bound by Android solely so `MediaSessionManager.getActiveSessions` may read active media
 * sessions from other apps (when the user switches "Report media playback" on and grants
 * notification access). Notifications themselves are never read or stored.
 */
class MediaNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        SensorsChannel.onMediaAccessChanged()
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        SensorsChannel.onMediaAccessChanged()
    }
}
