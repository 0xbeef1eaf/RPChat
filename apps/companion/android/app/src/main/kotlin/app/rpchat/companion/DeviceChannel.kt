package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.service.quicksettings.TileService
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel

/** The Dart `PlatformDeviceBridge`: device info, screen and battery, the service, Stop presses. */
object DeviceChannel {
    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/device").setMethodCallHandler { call, result ->
            when (call.method) {
                "info" -> result.success(mapOf("model" to deviceName(context), "appVersion" to appVersion(context)))
                "state" -> result.success(
                    mapOf(
                        "screenOn" to context.getSystemService(PowerManager::class.java).isInteractive,
                        "battery" to battery(context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))),
                    ),
                )
                "takeQueuedStops" -> result.success(StopQueue.drain(context))
                "setServiceRunning" -> {
                    CompanionService.setWanted(context, call.argument<Boolean>("on") == true)
                    result.success(null)
                }
                "setStopAllowed" -> {
                    StopQueue.setAllowed(context, call.argument<Boolean>("allowed") != false)
                    CompanionService.refresh(context)
                    TileService.requestListeningState(context, ComponentName(context, StopTileService::class.java))
                    result.success(null)
                }
                "setServiceStatus" -> {
                    CompanionService.setStatus(context, call.argument<String>("text") ?: "")
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }

        EventChannel(messenger, "app.rpchat.companion/device-events").setStreamHandler(object : EventChannel.StreamHandler {
            private var receiver: BroadcastReceiver? = null

            override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
                StopQueue.listener = { source -> events.success(mapOf("type" to "stop", "source" to source)) }
                val r = object : BroadcastReceiver() {
                    override fun onReceive(c: Context, intent: Intent) {
                        when (intent.action) {
                            Intent.ACTION_SCREEN_ON -> events.success(mapOf("type" to "screen", "on" to true))
                            Intent.ACTION_SCREEN_OFF -> events.success(mapOf("type" to "screen", "on" to false))
                            Intent.ACTION_BATTERY_CHANGED -> battery(intent)?.let { events.success(it + ("type" to "battery")) }
                        }
                    }
                }
                val filter = IntentFilter().apply {
                    addAction(Intent.ACTION_SCREEN_ON)
                    addAction(Intent.ACTION_SCREEN_OFF)
                    addAction(Intent.ACTION_BATTERY_CHANGED)
                }
                if (Build.VERSION.SDK_INT >= 33) {
                    context.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    context.registerReceiver(r, filter)
                }
                receiver = r
            }

            override fun onCancel(arguments: Any?) {
                StopQueue.listener = null
                receiver?.let { context.unregisterReceiver(it) }
                receiver = null
            }
        })
    }

    private fun battery(intent: Intent?): Map<String, Any>? {
        if (intent == null) return null
        val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
        if (level < 0 || scale <= 0) return null
        val status = intent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
        return mapOf("level" to level.toDouble() / scale, "charging" to charging)
    }

    private fun deviceName(context: Context): String =
        Settings.Global.getString(context.contentResolver, Settings.Global.DEVICE_NAME)?.takeIf { it.isNotBlank() }
            ?: Build.MODEL

    private fun appVersion(context: Context): String = try {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: "0.0.0"
    } catch (e: Exception) {
        "0.0.0"
    }
}
