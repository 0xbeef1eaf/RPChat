package app.rpchat.companion

import android.content.Context
import android.view.OrientationEventListener
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * How the phone is held, from the accelerometer, for the camera screen. The camera plugin tags a
 * photo with the *screen's* rotation, so with auto-rotate off (or the screen not turning) a photo
 * taken with the phone held sideways was tagged as portrait: its pixels were upright and its EXIF
 * orientation said to turn it, and every viewer that honours the tag showed it on its side. Dart
 * turns this on while the camera screen is open (`setEnabled { on }`) and asks `angle` before each
 * shot: degrees clockwise from the natural position as [OrientationEventListener] reports them
 * (0, 90 = left side up, 180, 270 = right side up), or -1 when the phone lies flat or is unknown.
 */
object HoldOrientationChannel {
    @Volatile
    private var angle = -1
    private var listener: OrientationEventListener? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        val app = context.applicationContext
        MethodChannel(messenger, "app.rpchat.companion/hold-orientation").setMethodCallHandler { call, result ->
            when (call.method) {
                "setEnabled" -> {
                    setEnabled(app, call.argument<Boolean>("on") == true)
                    result.success(null)
                }
                "angle" -> result.success(angle)
                else -> result.notImplemented()
            }
        }
    }

    private fun setEnabled(context: Context, on: Boolean) {
        listener?.disable()
        listener = null
        angle = -1
        if (!on) return
        val l = object : OrientationEventListener(context) {
            override fun onOrientationChanged(orientation: Int) {
                angle = if (orientation == ORIENTATION_UNKNOWN) -1 else orientation
            }
        }
        if (l.canDetectOrientation()) {
            l.enable()
            listener = l
        }
    }
}
