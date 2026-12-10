package app.rpchat.companion

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import java.security.MessageDigest

/**
 * Reads notifications posted by other apps on the phone via [MediaNotificationListener], gated by
 * the user's "Forward phone notifications" setting (off by default) and Android notification
 * access.
 *
 * Our own package, ongoing/foreground-service notifications, group summaries and notifications
 * with no title or text are skipped so rpchat never loops on its own notices or floods characters
 * with progress bars.
 */
class PhoneNotificationMonitor(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private val component = ComponentName(context, MediaNotificationListener::class.java)
    private val labelCache = mutableMapOf<String, String>()
    private val seenContent = LinkedHashMap<String, Pair<String?, String?>>()

    @Volatile
    private var enabled = false
    private var listener: ((Map<String, Any>) -> Unit)? = null
    private var removedListener: ((Map<String, Any>) -> Unit)? = null

    fun setListener(cb: ((Map<String, Any>) -> Unit)?) {
        listener = cb
    }

    fun setRemovedListener(cb: ((Map<String, Any>) -> Unit)?) {
        removedListener = cb
    }

    /** Whether notification access is granted to [MediaNotificationListener]. */
    fun permitted(): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= 27) {
                context.getSystemService(NotificationManager::class.java)
                    ?.isNotificationListenerAccessGranted(component) == true
            } else {
                val flat = Settings.Secure.getString(
                    context.contentResolver,
                    "enabled_notification_listeners",
                ) ?: return false
                flat.split(':').any { ComponentName.unflattenFromString(it) == component }
            }
        } catch (_: Exception) {
            false
        }
    }

    fun openSettings() {
        context.startActivity(
            Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    /** Starts or stops forwarding notifications. Returns true when enabled and permitted. */
    fun setEnabled(on: Boolean): Boolean {
        enabled = on
        if (!on) {
            synchronized(seenContent) { seenContent.clear() }
            return false
        }
        return permitted()
    }

    /** Called by [MediaNotificationListener.onNotificationPosted]. */
    fun onPosted(sbn: StatusBarNotification) {
        if (!enabled || !permitted()) return
        val data = extract(sbn) ?: return
        val key = sbn.key
        val signature = (data["title"] as? String) to (data["text"] as? String)
        val duplicate = synchronized(seenContent) {
            if (seenContent[key] == signature) {
                true
            } else {
                seenContent.remove(key)
                seenContent[key] = signature
                while (seenContent.size > MAX_SEEN) {
                    val oldest = seenContent.keys.iterator().next()
                    seenContent.remove(oldest)
                }
                false
            }
        }
        if (duplicate) return
        main.post {
            if (enabled) listener?.invoke(data)
        }
    }

    /** Called by [MediaNotificationListener.onNotificationRemoved]. */
    fun onRemoved(sbn: StatusBarNotification, reason: Int) {
        synchronized(seenContent) { seenContent.remove(sbn.key) }
        if (!enabled || !permitted()) return
        val extracted = extract(sbn) ?: return
        val id = extracted["id"] as? String ?: return
        val packageName = extracted["packageName"] as? String ?: return
        val out = mutableMapOf<String, Any>(
            "id" to id,
            "packageName" to packageName,
            "reason" to mapReason(reason),
            "removedAt" to System.currentTimeMillis(),
        )
        extracted["app"]?.let { out["app"] = it }
        extracted["title"]?.let { out["title"] = it }
        extracted["text"]?.let { out["text"] = it }
        extracted["category"]?.let { out["category"] = it }
        extracted["postedAt"]?.let { out["postedAt"] = it }
        main.post {
            if (enabled) removedListener?.invoke(out)
        }
    }

    /** Active notifications currently shown on the phone, newest first (at most [MAX_ACTIVE]). */
    fun active(): List<Map<String, Any>> {
        if (!enabled || !permitted()) return emptyList()
        val svc = MediaNotificationListener.instance ?: return emptyList()
        val raw = try {
            svc.activeNotifications
        } catch (_: SecurityException) {
            return emptyList()
        } catch (_: Exception) {
            return emptyList()
        } ?: return emptyList()
        return raw
            .mapNotNull { extract(it) }
            .sortedByDescending { (it["postedAt"] as? Long) ?: 0L }
            .take(MAX_ACTIVE)
    }

    private fun extract(sbn: StatusBarNotification): Map<String, Any>? {
        if (sbn.packageName == context.packageName) return null
        val n = sbn.notification ?: return null
        if ((n.flags and SKIP_FLAGS) != 0) return null
        val extras = n.extras ?: return null

        val title = nonBlank(extras.getCharSequence(Notification.EXTRA_TITLE)?.toString(), 500)
            ?: nonBlank(extras.getCharSequence(Notification.EXTRA_TITLE_BIG)?.toString(), 500)
            ?: nonBlank(extras.getCharSequence(Notification.EXTRA_CONVERSATION_TITLE)?.toString(), 500)

        val lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
            ?.mapNotNull { nonBlank(it?.toString(), 500) }
            ?.takeIf { it.isNotEmpty() }
            ?.joinToString("\n")
            ?.let { nonBlank(it, 2000) }

        val text = nonBlank(extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString(), 2000)
            ?: nonBlank(extras.getCharSequence(Notification.EXTRA_TEXT)?.toString(), 2000)
            ?: lines

        if (title == null && text == null) return null

        val packageName = nonBlank(sbn.packageName, 200) ?: return null
        val id = notificationId(sbn.key)
        val app = appLabel(packageName)
        val subText = nonBlank(extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString(), 500)
        val category = nonBlank(n.category, 64)
        val postedAt = if (sbn.postTime > 0L) sbn.postTime else System.currentTimeMillis()

        val out = mutableMapOf<String, Any>(
            "packageName" to packageName,
            "postedAt" to postedAt,
        )
        if (id != null) out["id"] = id
        if (app != null) out["app"] = app
        if (title != null) out["title"] = title
        if (text != null) out["text"] = text
        if (subText != null) out["subText"] = subText
        if (category != null) out["category"] = category
        return out
    }

    private fun nonBlank(s: String?, maxLen: Int): String? {
        val trimmed = s?.trim()
        if (trimmed.isNullOrEmpty()) return null
        return if (trimmed.length <= maxLen) trimmed else trimmed.substring(0, maxLen)
    }

    private fun notificationId(key: String?): String? {
        val k = key?.trim()
        if (k.isNullOrEmpty()) return null
        if (k.length <= 200) return k
        val digest = MessageDigest.getInstance("SHA-256").digest(k.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    private fun mapReason(reason: Int): String = when (reason) {
        NotificationListenerService.REASON_CLICK -> "click"
        NotificationListenerService.REASON_CANCEL,
        NotificationListenerService.REASON_CANCEL_ALL,
        NotificationListenerService.REASON_GROUP_SUMMARY_CANCELED -> "dismissed"
        NotificationListenerService.REASON_APP_CANCEL,
        NotificationListenerService.REASON_APP_CANCEL_ALL -> "app-cancel"
        NotificationListenerService.REASON_TIMEOUT -> "timeout"
        else -> "other"
    }

    private fun appLabel(pkg: String): String? {
        synchronized(labelCache) {
            labelCache[pkg]?.let { return it }
        }
        val resolved = try {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= 33) {
                pm.getApplicationInfo(pkg, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(pkg, 0)
            }
            nonBlank(pm.getApplicationLabel(info).toString(), 200) ?: pkg
        } catch (_: Exception) {
            pkg
        }
        synchronized(labelCache) {
            labelCache[pkg] = resolved
        }
        return resolved
    }

    companion object {
        private const val MAX_SEEN = 200
        private const val MAX_ACTIVE = 50
        private const val SKIP_FLAGS = Notification.FLAG_ONGOING_EVENT or
            Notification.FLAG_FOREGROUND_SERVICE or
            Notification.FLAG_GROUP_SUMMARY
    }
}
