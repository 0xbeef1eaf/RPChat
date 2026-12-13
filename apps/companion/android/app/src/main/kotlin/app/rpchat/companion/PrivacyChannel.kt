package app.rpchat.companion

import android.app.Activity
import android.content.Context
import android.os.Build
import android.view.WindowManager
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.lang.ref.WeakReference

/**
 * Keeps the app out of the app switcher while the app lock is on: Android 13+ shows a blank card
 * in place of a screenshot of the chat (`setRecentsScreenshotEnabled`); before 13 the window is
 * `FLAG_SECURE`, which also blocks screenshots. Remembered, so the activity applies it before its
 * first frame after a restart.
 */
object PrivacyChannel {
    private const val PREFS = "companion_privacy"
    private const val KEY_HIDDEN = "hideFromRecents"

    @Volatile
    var activity: WeakReference<Activity>? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/privacy").setMethodCallHandler { call, result ->
            when (call.method) {
                "setHidden" -> {
                    val hidden = call.argument<Boolean>("hidden") == true
                    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_HIDDEN, hidden).apply()
                    activity?.get()?.let { a -> a.runOnUiThread { apply(a, hidden) } }
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    /** Applies the remembered setting to [a] (call from onCreate). */
    fun applySaved(a: Activity) = apply(a, a.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_HIDDEN, false))

    private fun apply(a: Activity, hidden: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            a.setRecentsScreenshotEnabled(!hidden)
        } else if (hidden) {
            a.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            a.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}
