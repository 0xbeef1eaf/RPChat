package app.rpchat.companion

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import io.flutter.embedding.android.FlutterFragmentActivity
import java.lang.ref.WeakReference

/**
 * The UI attaches to the engine [CompanionEngine] keeps for the whole process, so closing the
 * activity does not end the Dart isolate that holds the connection. A FragmentActivity because
 * local_auth needs one for the biometric prompt.
 */
class MainActivity : FlutterFragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        CompanionEngine.ensure(this)
        super.onCreate(savedInstanceState)
        SensorsChannel.activity = WeakReference(this)
        // Out of the app switcher while the app lock is on, from the first frame.
        PrivacyChannel.activity = WeakReference(this)
        PrivacyChannel.applySaved(this)
        // A recreated activity keeps its intent: the page was opened already.
        if (savedInstanceState == null) openWidgetPage(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openWidgetPage(intent)
    }

    /** A tap on a placed pack widget that has a page ([PackWidgetProvider]): Dart opens the page. */
    private fun openWidgetPage(intent: Intent?) {
        val id = intent?.getStringExtra(EXTRA_OPEN_WIDGET_PAGE) ?: return
        intent.removeExtra(EXTRA_OPEN_WIDGET_PAGE)
        WidgetChannel.openPage(applicationContext, id)
    }

    override fun onDestroy() {
        if (SensorsChannel.activity?.get() === this) SensorsChannel.activity = null
        if (PrivacyChannel.activity?.get() === this) PrivacyChannel.activity = null
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        CalendarChannel.activity = this
    }

    override fun onPause() {
        if (CalendarChannel.activity === this) CalendarChannel.activity = null
        super.onPause()
    }

    // One override for every channel that asks for a runtime permission; each ignores codes not its own.
    @Deprecated("Deprecated in Java")
    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        SensorsChannel.onPermissionResult(requestCode, grantResults)
        CalendarChannel.onPermissionResult(requestCode, grantResults)
    }

    /** While the camera screen is open the volume keys are its shutter ([VolumeKeysChannel]). */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (VolumeKeysChannel.handle(event)) return true
        return super.dispatchKeyEvent(event)
    }

    override fun getCachedEngineId(): String = CompanionEngine.ID

    override fun shouldDestroyEngineWithHost(): Boolean = false

    companion object {
        const val EXTRA_OPEN_WIDGET_PAGE = "app.rpchat.companion.OPEN_WIDGET_PAGE"
    }
}
