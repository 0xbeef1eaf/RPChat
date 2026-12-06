package app.rpchat.companion

import android.os.Bundle
import io.flutter.embedding.android.FlutterFragmentActivity

/**
 * The UI attaches to the engine [CompanionEngine] keeps for the whole process, so closing the
 * activity does not end the Dart isolate that holds the connection. A FragmentActivity because
 * local_auth needs one for the biometric prompt.
 */
class MainActivity : FlutterFragmentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        CompanionEngine.ensure(this)
        super.onCreate(savedInstanceState)
    }

    override fun getCachedEngineId(): String = CompanionEngine.ID

    override fun shouldDestroyEngineWithHost(): Boolean = false
}
