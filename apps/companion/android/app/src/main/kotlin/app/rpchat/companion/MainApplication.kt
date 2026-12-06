package app.rpchat.companion

import android.app.Application

/**
 * Starts the Dart side with the process, not with the activity: a Stop press in the
 * notification or the Quick Settings tile, a restart of the foreground service, or a boot all
 * bring up the connection without opening the UI.
 */
class MainApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        CompanionEngine.ensure(this)
    }
}
