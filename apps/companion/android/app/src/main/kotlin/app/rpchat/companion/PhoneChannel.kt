package app.rpchat.companion

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.WallpaperManager
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileInputStream
import java.util.concurrent.Executors

/**
 * The Dart `PlatformPhoneActions`: the vibrator, alarms (`PhoneAlarms`), Do Not Disturb, the
 * wallpaper and the overlay (`OverlayWindow`). Slow work (wallpaper files) runs off the main
 * thread.
 */
object PhoneChannel {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    fun attach(context: Context, messenger: BinaryMessenger) {
        val channel = MethodChannel(messenger, "app.rpchat.companion/phone")
        OverlayWindow.onClosed = { id, reason -> main.post { channel.invokeMethod("overlayClosed", mapOf("id" to id, "reason" to reason)) } }
        channel.setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "caps" -> result.success(caps(context))
                    "vibrate" -> {
                        val timings = call.argument<List<Number>>("timings").orEmpty().map { it.toLong() }.toLongArray()
                        val amps = call.argument<List<Number>>("amplitudes").orEmpty().map { it.toInt().coerceIn(0, 255) }.toIntArray()
                        val v = vibrator(context)
                        v.cancel()
                        if (timings.isNotEmpty() && timings.size == amps.size) {
                            v.vibrate(VibrationEffect.createWaveform(timings, amps, -1))
                        }
                        result.success(null)
                    }
                    "cancelVibration" -> {
                        vibrator(context).cancel()
                        result.success(null)
                    }
                    "setAlarm" -> {
                        PhoneAlarms.set(
                            context,
                            call.argument<Number>("id")!!.toInt(),
                            call.argument<Number>("at")!!.toLong(),
                            call.argument<String>("label") ?: "Alarm",
                        )
                        result.success(null)
                    }
                    "cancelAlarm" -> {
                        PhoneAlarms.cancel(context, call.argument<Number>("id")!!.toInt())
                        result.success(null)
                    }
                    "silenceAlarm" -> {
                        PhoneAlarms.silence(context)
                        result.success(null)
                    }
                    "interruptionFilter" -> result.success(nm(context).currentInterruptionFilter)
                    "setInterruptionFilter" -> {
                        nm(context).setInterruptionFilter(call.argument<Number>("filter")!!.toInt())
                        result.success(null)
                    }
                    "openPolicySettings" -> {
                        context.startActivity(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                        result.success(null)
                    }
                    "openOverlaySettings" -> {
                        context.startActivity(
                            Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${context.packageName}"))
                                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                        )
                        result.success(null)
                    }
                    "saveWallpaper" -> background(result) { saveWallpaper(context, call.argument<String>("screen") ?: "home") }
                    "setWallpaper" -> background(result) {
                        val flags = flagsOf(call.argument<String>("screen") ?: "home")
                        FileInputStream(call.argument<String>("path")!!).use { WallpaperManager.getInstance(context).setStream(it, null, true, flags) }
                        null
                    }
                    "restoreWallpaper" -> background(result) { restoreWallpaper(context, call.argument<String>("screen") ?: "home") }
                    "wallpaperFileAccess" -> result.success(wallpaperFileAccess())
                    "openWallpaperFileAccess" -> {
                        if (Build.VERSION.SDK_INT >= 30) {
                            context.startActivity(
                                Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:${context.packageName}"))
                                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                            )
                        }
                        result.success(null)
                    }
                    "inCall" -> {
                        val mode = context.getSystemService(AudioManager::class.java).mode
                        result.success(mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_IN_COMMUNICATION || mode == AudioManager.MODE_RINGTONE)
                    }
                    "showOverlay" -> {
                        val evicted = OverlayWindow.show(
                            context,
                            call.argument<String>("id") ?: java.util.UUID.randomUUID().toString(),
                            call.argument<String>("characterRef"),
                            call.argument<String>("imagePath"),
                            call.argument<String>("videoPath"),
                            call.argument<String>("text"),
                            call.argument<Number>("durationMs")!!.toLong(),
                            call.argument<Number>("opacity")!!.toFloat(),
                            placementOf(call.argument<Map<String, Any?>>("placement")),
                            call.argument<Boolean>("tapToClose") == true,
                            call.argument<Boolean>("loop") != false,
                        )
                        result.success(evicted)
                    }
                    "showPip" -> {
                        OverlayWindow.showPip(
                            context,
                            call.argument<String>("id")!!,
                            call.argument<String>("characterRef"),
                            call.argument<String>("path")!!,
                            call.argument<Boolean>("muted") != false,
                            call.argument<Boolean>("loop") != false,
                            placementOf(call.argument<Map<String, Any?>>("placement")),
                        )
                        result.success(null)
                    }
                    "hideOverlay" -> {
                        OverlayWindow.hide(call.argument<String>("id"), call.argument<String>("characterRef"))
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    private fun placementOf(m: Map<String, Any?>?): OverlayWindow.Placement? {
        if (m == null) return null
        return OverlayWindow.Placement(m["position"] as? String, (m["x"] as? Number)?.toFloat(), (m["y"] as? Number)?.toFloat(), (m["width"] as? Number)?.toFloat())
    }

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

    private fun caps(context: Context): Map<String, Any> {
        val v = vibrator(context)
        val wm = WallpaperManager.getInstance(context)
        val exact = if (Build.VERSION.SDK_INT >= 31) context.getSystemService(AlarmManager::class.java).canScheduleExactAlarms() else true
        return mapOf(
            "hasVibrator" to v.hasVibrator(),
            "amplitudeControl" to v.hasAmplitudeControl(),
            "policyAccess" to nm(context).isNotificationPolicyAccessGranted,
            "canDrawOverlays" to Settings.canDrawOverlays(context),
            "exactAlarms" to exact,
            "wallpaper" to (wm.isWallpaperSupported && wm.isSetWallpaperAllowed),
            "wallpaperFileAccess" to wallpaperFileAccess(),
        ) + ExtrasChannel.caps(context)
    }

    private fun nm(context: Context) = context.getSystemService(NotificationManager::class.java)

    private fun vibrator(context: Context): Vibrator =
        if (Build.VERSION.SDK_INT >= 31) {
            context.getSystemService(VibratorManager::class.java).defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            context.getSystemService(Vibrator::class.java)
        }

    private fun flagsOf(screen: String): Int = when (screen) {
        "lock" -> WallpaperManager.FLAG_LOCK
        "both" -> WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK
        else -> WallpaperManager.FLAG_SYSTEM
    }

    /**
     * The app may read the current wallpaper (to put it back later): Android 13+ asks for "All
     * files access" (MANAGE_EXTERNAL_STORAGE) for that; on 11 and 12 it helps too; older versions
     * hand it over to any app that may set it.
     */
    private fun wallpaperFileAccess(): Boolean = Build.VERSION.SDK_INT < 30 || Environment.isExternalStorageManager()

    private fun backup(context: Context, screen: String) = File(File(context.filesDir, "wallpaper").apply { mkdirs() }, "$screen.img")

    /**
     * A copy of one screen's current wallpaper. Android may refuse to hand it over (13 and later
     * without "All files access"), and a live wallpaper has no file: false then, and an older copy
     * is dropped (it is not what the screen shows now).
     */
    private fun saveWallpaper(context: Context, screen: String): Boolean {
        val wm = WallpaperManager.getInstance(context)
        return try {
            val flag = if (screen == "lock") WallpaperManager.FLAG_LOCK else WallpaperManager.FLAG_SYSTEM
            // A lock screen that shows the home wallpaper has no file of its own.
            val pfd = wm.getWallpaperFile(flag) ?: if (screen == "lock") wm.getWallpaperFile(WallpaperManager.FLAG_SYSTEM) else null
            if (pfd == null) {
                backup(context, screen).delete()
                return false
            }
            pfd.use { p -> FileInputStream(p.fileDescriptor).use { input -> backup(context, screen).outputStream().use { input.copyTo(it) } } }
            true
        } catch (e: SecurityException) {
            backup(context, screen).delete()
            false
        }
    }

    /**
     * Puts one screen back: "saved" from the copy made before the change, else "unknown": the
     * wallpaper is left as it is, never cleared to the phone's stock one.
     */
    private fun restoreWallpaper(context: Context, screen: String): String {
        val wm = WallpaperManager.getInstance(context)
        val flag = if (screen == "lock") WallpaperManager.FLAG_LOCK else WallpaperManager.FLAG_SYSTEM
        val f = backup(context, screen)
        if (f.exists()) {
            FileInputStream(f).use { wm.setStream(it, null, true, flag) }
            f.delete()
            return "saved"
        }
        return "unknown"
    }
}
