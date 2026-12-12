package app.rpchat.companion

import android.app.ActivityManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.Uri
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import kotlin.math.roundToInt

/**
 * The Dart `PlatformMediaRemote` (`media-control`): the transport controls of the media session
 * that plays on the phone, and music links opened with `ACTION_VIEW`.
 *
 * Android lists other apps' media sessions only to an app with notification access
 * ([MediaNotificationListener]); without it `control` answers "no-access". Our own sessions
 * (audio the server plays here) are left alone.
 */
object MediaRemoteChannel {
    private var describer: MediaPlaybackMonitor? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        describer = MediaPlaybackMonitor(context)
        MethodChannel(messenger, "app.rpchat.companion/media-remote").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "control" -> result.success(
                        control(context, call.argument<String>("action") ?: "", call.argument<Number>("value")?.toDouble()),
                    )
                    "nowPlaying" -> result.success(target(context)?.let { describer?.extract(it) })
                    "open" -> result.success(open(context, call.argument<String>("uri") ?: ""))
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    /** Other apps' sessions, or null without notification access. */
    private fun sessions(context: Context): List<MediaController>? {
        val msm = context.getSystemService(MediaSessionManager::class.java) ?: return emptyList()
        return try {
            msm.getActiveSessions(ComponentName(context, MediaNotificationListener::class.java))
                .filter { it.packageName != context.packageName }
        } catch (_: SecurityException) {
            null
        }
    }

    /** The session that plays, else the first one that is paused, else the first at all. */
    private fun target(context: Context): MediaController? {
        val list = sessions(context) ?: return null
        fun state(c: MediaController) = c.playbackState?.state
        return list.firstOrNull { state(it) == PlaybackState.STATE_PLAYING || state(it) == PlaybackState.STATE_BUFFERING }
            ?: list.firstOrNull { state(it) == PlaybackState.STATE_PAUSED }
            ?: list.firstOrNull()
    }

    private fun control(context: Context, action: String, value: Double?): String {
        val list = sessions(context) ?: return "no-access"
        if (list.isEmpty()) return "no-session"
        val c = target(context) ?: return "no-session"
        val t = c.transportControls
        when (action) {
            "play" -> t.play()
            "pause" -> t.pause()
            "toggle" -> if (c.playbackState?.state == PlaybackState.STATE_PLAYING) t.pause() else t.play()
            "next" -> t.skipToNext()
            "previous" -> t.skipToPrevious()
            "volume" -> {
                val v = (value ?: 0.0).coerceIn(0.0, 1.0)
                val info = c.playbackInfo
                if (info != null && info.playbackType == MediaController.PlaybackInfo.PLAYBACK_TYPE_REMOTE) {
                    // A cast session: its own volume.
                    c.setVolumeTo((v * info.maxVolume).roundToInt(), 0)
                } else {
                    // Playing here: the phone's media volume.
                    val am = context.getSystemService(AudioManager::class.java)
                    val max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC)
                    am.setStreamVolume(AudioManager.STREAM_MUSIC, (v * max).roundToInt(), 0)
                }
            }
            else -> throw IllegalArgumentException("unknown action $action")
        }
        return "ok"
    }

    /**
     * Opens a music link. Android lets an app start another app's screen from the background only
     * in some cases; for this app that means being on screen or allowed to draw over other apps.
     */
    private fun open(context: Context, uri: String): String {
        if (!foreground() && !Settings.canDrawOverlays(context)) return "background"
        return try {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(uri)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            "ok"
        } catch (_: ActivityNotFoundException) {
            "no-app"
        }
    }

    private fun foreground(): Boolean {
        val info = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(info)
        return info.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }
}
