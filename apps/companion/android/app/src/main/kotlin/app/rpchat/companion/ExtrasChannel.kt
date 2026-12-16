package app.rpchat.companion

import android.app.AppOpsManager
import android.app.NotificationManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.provider.MediaStore
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.util.concurrent.Executors

/**
 * The Dart `PlatformPhoneExtras`: app usage (UsageStatsManager), the torch, system settings
 * (brightness, the screen timeout, ringtone and notification sound), full-screen alerts
 * ([PhoneAlerts]), screenshots ([Screenshot]) and app blocking ([AppBlock]). Each needs its own
 * permission, granted on a system screen [open] shows. Slow work runs off the main thread.
 */
object ExtrasChannel {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var channel: MethodChannel? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        val ch = MethodChannel(messenger, "app.rpchat.companion/extras")
        channel = ch
        PhoneAlerts.onAction = { id, action -> emit("alertAction", mapOf("id" to id, "actionId" to action)) }
        AppBlock.onBlocked = { pkg -> emit("appBlocked", mapOf("package" to pkg, "app" to label(context, pkg))) }
        ch.setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "caps" -> result.success(caps(context))
                    "open" -> {
                        open(context, call.argument<String>("which") ?: "")
                        result.success(null)
                    }
                    "usageForeground" -> background(result) { foreground(context) }
                    "usageStats" -> background(result) { stats(context, call.argument<Number>("since")!!.toLong()) }
                    "torchPlay" -> {
                        val steps = call.argument<List<Map<String, Any?>>>("steps").orEmpty().map { (it["on"] == true) to ((it["ms"] as Number).toLong()) }
                        Torch.play(context, steps, call.argument<Number>("repeat")?.toInt() ?: 1)
                        result.success(null)
                    }
                    "torchStop" -> {
                        Torch.stop(context)
                        result.success(null)
                    }
                    "brightnessGet" -> result.success(
                        mapOf(
                            "value" to Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128),
                            "auto" to (Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_BRIGHTNESS_MODE, 0) == Settings.System.SCREEN_BRIGHTNESS_MODE_AUTOMATIC),
                        ),
                    )
                    "brightnessSet" -> {
                        val cr = context.contentResolver
                        val auto = call.argument<Boolean>("auto") == true
                        Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS_MODE, if (auto) Settings.System.SCREEN_BRIGHTNESS_MODE_AUTOMATIC else Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL)
                        call.argument<Number>("value")?.let { Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS, it.toInt().coerceIn(1, 255)) }
                        result.success(null)
                    }
                    "screenTimeoutGet" -> result.success(Settings.System.getInt(context.contentResolver, Settings.System.SCREEN_OFF_TIMEOUT, 60_000))
                    "screenTimeoutSet" -> {
                        Settings.System.putInt(context.contentResolver, Settings.System.SCREEN_OFF_TIMEOUT, call.argument<Number>("ms")!!.toInt())
                        result.success(null)
                    }
                    "soundSet" -> background(result) {
                        setSound(context, call.argument<String>("kind")!!, call.argument<String>("path")!!, call.argument<String>("title") ?: "RPChat")
                    }
                    "soundRestore" -> background(result) {
                        restoreSound(context, call.argument<String>("kind")!!, call.argument<String>("previous"), call.argument<String>("ours"))
                        null
                    }
                    "alertShow" -> {
                        @Suppress("UNCHECKED_CAST")
                        PhoneAlerts.show(
                            context,
                            call.argument<String>("id")!!,
                            call.argument<String>("title") ?: "",
                            call.argument<String>("text"),
                            call.argument<String>("imagePath"),
                            (call.argument<List<Map<String, Any?>>>("buttons").orEmpty()).map { (it["id"] as String) to (it["label"] as String) },
                            call.argument<Number>("timeoutMs")!!.toLong(),
                            call.argument<Boolean>("ring") == true,
                        )
                        result.success(null)
                    }
                    "alertDismiss" -> {
                        PhoneAlerts.dismiss(context, call.argument<String>("id"))
                        result.success(null)
                    }
                    "screenshot" -> Screenshot.take(context) { path, error ->
                        main.post { if (path != null) result.success(path) else result.error("FAILED", error ?: "no screenshot", null) }
                    }
                    "appBlockSet" -> {
                        AppBlock.set(context, call.argument<List<String>>("packages").orEmpty().toSet(), call.argument<Number>("until")!!.toLong(), call.argument<String>("message") ?: "")
                        result.success(null)
                    }
                    "appBlockClear" -> {
                        AppBlock.clear(context)
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    private fun emit(method: String, args: Map<String, Any?>) = main.post { channel?.invokeMethod(method, args) }

    private fun background(result: MethodChannel.Result, work: () -> Any?) {
        io.execute {
            try {
                val v = work()
                main.post { result.success(v) }
            } catch (e: Exception) {
                main.post { result.error("FAILED", e.message ?: e.javaClass.simpleName, null) }
            }
        }
    }

    fun caps(context: Context): Map<String, Any> = mapOf(
        "usageAccess" to usageAccess(context),
        "fullScreenIntent" to (Build.VERSION.SDK_INT < 34 || context.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()),
        "writeSettings" to Settings.System.canWrite(context),
        "torch" to (Torch.cameraId(context) != null),
        "appBlocker" to AppBlock.enabled(context),
    )

    private fun open(context: Context, which: String) {
        val pkg = Uri.parse("package:${context.packageName}")
        val intent = when (which) {
            "usage" -> Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply { if (Build.VERSION.SDK_INT >= 29) data = pkg }
            "full-screen" -> if (Build.VERSION.SDK_INT >= 34) Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, pkg) else Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            "write-settings" -> Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, pkg)
            "accessibility" -> Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
            "app-info" -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg)
            else -> throw IllegalArgumentException("unknown settings screen $which")
        }
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) {
            // Some phones lack the per-app screen: the general list.
            if (which == "usage") context.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) else throw IllegalStateException("the settings screen could not be opened")
        }
    }

    // ---- usage --------------------------------------------------------------------------

    private fun usageAccess(context: Context): Boolean {
        val ops = context.getSystemService(AppOpsManager::class.java)
        val mode = if (Build.VERSION.SDK_INT >= 29) {
            ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        } else {
            @Suppress("DEPRECATION")
            ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun label(context: Context, pkg: String): String = try {
        val pm = context.packageManager
        pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
    } catch (_: Exception) {
        pkg
    }

    /** The app in front now (the last one resumed in the past day), or null. */
    private fun foreground(context: Context): Map<String, Any?>? {
        if (!usageAccess(context)) throw SecurityException("usage access is not granted")
        val usm = context.getSystemService(UsageStatsManager::class.java)
        val now = System.currentTimeMillis()
        val events = usm.queryEvents(now - 24 * 3600_000L, now)
        val e = UsageEvents.Event()
        var pkg: String? = null
        var at = 0L
        while (events.hasNextEvent()) {
            events.getNextEvent(e)
            val resumed = if (Build.VERSION.SDK_INT >= 29) e.eventType == UsageEvents.Event.ACTIVITY_RESUMED else {
                @Suppress("DEPRECATION")
                e.eventType == UsageEvents.Event.MOVE_TO_FOREGROUND
            }
            if (resumed) {
                pkg = e.packageName
                at = e.timeStamp
            }
        }
        val p = pkg ?: return null
        return mapOf("package" to p, "app" to label(context, p), "since" to at)
    }

    /** Time in front per app since [since], most first (at most 30). */
    private fun stats(context: Context, since: Long): List<Map<String, Any?>> {
        if (!usageAccess(context)) throw SecurityException("usage access is not granted")
        val usm = context.getSystemService(UsageStatsManager::class.java)
        val now = System.currentTimeMillis()
        return usm.queryAndAggregateUsageStats(since, now).values
            .filter { it.totalTimeInForeground >= 60_000 && it.packageName != context.packageName }
            .sortedByDescending { it.totalTimeInForeground }
            .take(30)
            .map { mapOf("package" to it.packageName, "app" to label(context, it.packageName), "ms" to it.totalTimeInForeground, "lastUsed" to it.lastTimeUsed) }
    }

    // ---- ringtone / notification sound --------------------------------------------------

    private fun soundType(kind: String) = if (kind == "notification") RingtoneManager.TYPE_NOTIFICATION else RingtoneManager.TYPE_RINGTONE

    /** Puts [path] into the phone's sounds and makes it the default: the previous default and ours (URIs). */
    private fun setSound(context: Context, kind: String, path: String, title: String): Map<String, Any?> {
        val type = soundType(kind)
        val previous = RingtoneManager.getActualDefaultRingtoneUri(context, type)?.toString()
        val src = File(path)
        val ext = src.extension.ifEmpty { "ogg" }
        val mime = when (ext.lowercase()) {
            "mp3" -> "audio/mpeg"
            "wav" -> "audio/wav"
            "m4a", "aac" -> "audio/mp4"
            "flac" -> "audio/flac"
            "opus" -> "audio/opus"
            else -> "audio/ogg"
        }
        val values = ContentValues().apply {
            put(MediaStore.Audio.Media.DISPLAY_NAME, "rpchat-$kind-${System.currentTimeMillis()}.$ext")
            put(MediaStore.Audio.Media.TITLE, title)
            put(MediaStore.Audio.Media.MIME_TYPE, mime)
            put(MediaStore.Audio.Media.IS_RINGTONE, kind != "notification")
            put(MediaStore.Audio.Media.IS_NOTIFICATION, kind == "notification")
            put(MediaStore.Audio.Media.IS_MUSIC, false)
            if (Build.VERSION.SDK_INT >= 29) put(MediaStore.Audio.Media.RELATIVE_PATH, if (kind == "notification") "Notifications/" else "Ringtones/")
        }
        val collection = if (Build.VERSION.SDK_INT >= 29) MediaStore.Audio.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) else MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        val uri = context.contentResolver.insert(collection, values) ?: throw IllegalStateException("the sound could not be added")
        try {
            context.contentResolver.openOutputStream(uri)?.use { out -> src.inputStream().use { it.copyTo(out) } } ?: throw IllegalStateException("the sound could not be written")
            RingtoneManager.setActualDefaultRingtoneUri(context, type, uri)
        } catch (e: Exception) {
            context.contentResolver.delete(uri, null, null)
            throw e
        }
        return mapOf("previous" to previous, "ours" to uri.toString())
    }

    private fun restoreSound(context: Context, kind: String, previous: String?, ours: String?) {
        val type = soundType(kind)
        val current = RingtoneManager.getActualDefaultRingtoneUri(context, type)?.toString()
        // Only put it back while ours is still the default (the user may have picked another since).
        if (ours == null || current == ours) RingtoneManager.setActualDefaultRingtoneUri(context, type, previous?.let(Uri::parse))
        if (ours != null) {
            try {
                context.contentResolver.delete(Uri.parse(ours), null, null)
            } catch (_: Exception) {
            }
        }
    }
}

/** The camera's light, in on/off steps. */
object Torch {
    private val main = Handler(Looper.getMainLooper())
    private var run: Runnable? = null
    private var on = false

    fun cameraId(context: Context): String? = try {
        val cm = context.getSystemService(CameraManager::class.java)
        cm.cameraIdList.firstOrNull { cm.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true }
    } catch (_: Exception) {
        null
    }

    private fun set(context: Context, value: Boolean) {
        val id = cameraId(context) ?: throw IllegalStateException("this phone has no torch")
        context.getSystemService(CameraManager::class.java).setTorchMode(id, value)
        on = value
    }

    /** Plays [steps] [repeat] times (≤0: until [stop]); the light ends off. */
    fun play(context: Context, steps: List<Pair<Boolean, Long>>, repeat: Int) {
        stop(context)
        if (steps.isEmpty()) return
        cameraId(context) ?: throw IllegalStateException("this phone has no torch")
        var i = 0
        var round = 0
        val r = object : Runnable {
            override fun run() {
                if (run !== this) return
                if (i >= steps.size) {
                    i = 0
                    round++
                    if (repeat > 0 && round >= repeat) {
                        stop(context)
                        return
                    }
                }
                val (light, ms) = steps[i++]
                try {
                    set(context, light)
                } catch (_: Exception) {
                    stop(context)
                    return
                }
                main.postDelayed(this, ms.coerceAtLeast(20))
            }
        }
        run = r
        main.post(r)
    }

    fun stop(context: Context) {
        run?.let { main.removeCallbacks(it) }
        run = null
        if (on) {
            try {
                set(context, false)
            } catch (_: Exception) {
            }
        }
    }
}
