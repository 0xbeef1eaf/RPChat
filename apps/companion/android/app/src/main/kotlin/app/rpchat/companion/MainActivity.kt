package app.rpchat.companion

import android.os.Bundle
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

    override fun getCachedEngineId(): String = CompanionEngine.ID

    override fun shouldDestroyEngineWithHost(): Boolean = false
}
