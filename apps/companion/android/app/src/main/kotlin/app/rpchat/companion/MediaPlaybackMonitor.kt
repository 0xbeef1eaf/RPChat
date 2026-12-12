package app.rpchat.companion

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings

/**
 * Watches active media sessions from other apps on the phone via [MediaSessionManager], gated by
 * the user's "Report media playback" setting and Android notification access
 * ([MediaNotificationListener]).
 *
 * Our own package is ignored so audio played by rpchat itself is never reported back. When several
 * sessions exist, a playing session wins over a paused one; stopped sessions are ignored.
 */
class MediaPlaybackMonitor(private val context: Context) {
    private val main = Handler(Looper.getMainLooper())
    private val component = ComponentName(context, MediaNotificationListener::class.java)
    private val labelCache = mutableMapOf<String, String>()
    private val controllers = mutableListOf<Pair<MediaController, MediaController.Callback>>()

    private var enabled = false
    private var registered = false
    private var lastReported: Map<String, Any>? = null
    private var listener: ((Map<String, Any>?) -> Unit)? = null

    private val sessionsListener = MediaSessionManager.OnActiveSessionsChangedListener { list ->
        attachControllers(list)
    }

    /** The last media state emitted (playing or paused), or null when nothing plays or off. */
    fun current(): Map<String, Any>? = lastReported

    fun setListener(cb: ((Map<String, Any>?) -> Unit)?) {
        listener = cb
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

    /** Starts or stops watching media sessions. Returns true when active and permitted. */
    fun setEnabled(on: Boolean): Boolean {
        enabled = on
        if (!on) {
            stopWatching()
            updateReported(null)
            return false
        }
        startWatching()
        return registered
    }

    /** Called when notification access is granted or revoked. */
    fun refreshAccess() {
        main.post {
            if (!enabled) return@post
            if (permitted()) {
                if (!registered) startWatching() else publishCurrent()
            } else {
                stopWatching()
                updateReported(null)
            }
        }
    }

    private fun startWatching() {
        stopWatching()
        if (!permitted()) return
        try {
            val msm = context.getSystemService(MediaSessionManager::class.java) ?: return
            msm.addOnActiveSessionsChangedListener(sessionsListener, component, main)
            registered = true
            attachControllers(msm.getActiveSessions(component))
        } catch (_: SecurityException) {
            stopWatching()
            updateReported(null)
        } catch (_: Exception) {
            stopWatching()
            updateReported(null)
        }
    }

    private fun stopWatching() {
        if (registered) {
            try {
                context.getSystemService(MediaSessionManager::class.java)
                    ?.removeOnActiveSessionsChangedListener(sessionsListener)
            } catch (_: Exception) {
                // Ignore if system service already dropped it.
            }
            registered = false
        }
        detachControllers()
    }

    private fun attachControllers(list: List<MediaController>?) {
        detachControllers()
        if (!enabled || !registered) {
            updateReported(null)
            return
        }
        for (controller in list.orEmpty()) {
            if (controller.packageName == context.packageName) continue
            val cb = object : MediaController.Callback() {
                override fun onPlaybackStateChanged(state: PlaybackState?) = publishCurrent()
                override fun onMetadataChanged(metadata: MediaMetadata?) = publishCurrent()
                override fun onSessionDestroyed() = publishCurrent()
            }
            try {
                controller.registerCallback(cb, main)
                controllers.add(controller to cb)
            } catch (_: Exception) {
                // Session destroyed before we could attach.
            }
        }
        publishCurrent()
    }

    private fun detachControllers() {
        for ((controller, cb) in controllers) {
            try {
                controller.unregisterCallback(cb)
            } catch (_: Exception) {
                // Ignore.
            }
        }
        controllers.clear()
    }

    private fun publishCurrent() {
        updateReported(readCurrent())
    }

    private fun updateReported(next: Map<String, Any>?) {
        if (next == lastReported) return
        lastReported = next
        listener?.invoke(next)
    }

    private fun readCurrent(): Map<String, Any>? {
        if (!enabled || !registered) return null
        var pausedCandidate: Map<String, Any>? = null
        for ((controller, _) in controllers) {
            val info = extract(controller) ?: continue
            if (info["status"] == "playing") return info
            if (pausedCandidate == null) pausedCandidate = info
        }
        return pausedCandidate
    }

    /** What [controller] plays (title, artist, album, app, status, durationMs), or null. Also used by [MediaRemoteChannel]. */
    internal fun extract(controller: MediaController): Map<String, Any>? {
        val state = controller.playbackState?.state ?: return null
        val status = when (state) {
            PlaybackState.STATE_PLAYING,
            PlaybackState.STATE_BUFFERING,
            PlaybackState.STATE_FAST_FORWARDING,
            PlaybackState.STATE_REWINDING -> "playing"
            PlaybackState.STATE_PAUSED -> "paused"
            else -> return null
        }
        val meta = controller.metadata ?: return null
        val title = nonBlank(meta.getString(MediaMetadata.METADATA_KEY_TITLE), 500)
            ?: nonBlank(meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE), 500)
            ?: return null
        val artist = nonBlank(meta.getString(MediaMetadata.METADATA_KEY_ARTIST), 500)
            ?: nonBlank(meta.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST), 500)
            ?: nonBlank(meta.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE), 500)
        val album = nonBlank(meta.getString(MediaMetadata.METADATA_KEY_ALBUM), 500)
        val app = appLabel(controller.packageName)
        val duration = meta.getLong(MediaMetadata.METADATA_KEY_DURATION)

        val out = mutableMapOf<String, Any>(
            "title" to title,
            "status" to status,
        )
        if (artist != null) out["artist"] = artist
        if (album != null) out["album"] = album
        if (app != null) out["app"] = app
        if (duration in 1L..86_400_000L) out["durationMs"] = duration
        return out
    }

    private fun nonBlank(s: String?, maxLen: Int): String? {
        val trimmed = s?.trim()
        if (trimmed.isNullOrEmpty()) return null
        return if (trimmed.length <= maxLen) trimmed else trimmed.substring(0, maxLen)
    }

    private fun appLabel(pkg: String?): String? {
        val p = nonBlank(pkg, 200) ?: return null
        labelCache[p]?.let { return it }
        val resolved = try {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= 33) {
                pm.getApplicationInfo(p, PackageManager.ApplicationInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getApplicationInfo(p, 0)
            }
            nonBlank(pm.getApplicationLabel(info).toString(), 200) ?: p
        } catch (_: Exception) {
            p
        }
        labelCache[p] = resolved
        return resolved
    }
}
