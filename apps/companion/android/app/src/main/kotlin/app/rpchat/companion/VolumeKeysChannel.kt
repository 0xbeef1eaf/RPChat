package app.rpchat.companion

import android.view.KeyEvent
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * The volume keys as the camera screen's shutter. Dart turns it on while the camera screen is
 * open (`setEnabled { on }`); then [MainActivity.dispatchKeyEvent] hands volume up/down here, they
 * do not change the volume, and each press goes to Dart as `press { key: "up" | "down" }`.
 * Bluetooth selfie remotes send volume-up, so they work too.
 */
object VolumeKeysChannel {
    @Volatile
    private var enabled = false

    @Volatile
    private var channel: MethodChannel? = null

    fun attach(messenger: BinaryMessenger) {
        val ch = MethodChannel(messenger, "app.rpchat.companion/volume-keys")
        ch.setMethodCallHandler { call, result ->
            when (call.method) {
                "setEnabled" -> {
                    enabled = call.argument<Boolean>("on") == true
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
        channel = ch
    }

    /** True when the event was a volume key taken as the shutter (the activity then drops it). */
    fun handle(event: KeyEvent): Boolean {
        val key = when (event.keyCode) {
            KeyEvent.KEYCODE_VOLUME_UP -> "up"
            KeyEvent.KEYCODE_VOLUME_DOWN -> "down"
            else -> return false
        }
        val ch = channel
        if (!enabled || ch == null) return false
        // One press per key down; held keys repeat, and the key up only needs swallowing.
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) ch.invokeMethod("press", mapOf("key" to key))
        return true
    }
}
