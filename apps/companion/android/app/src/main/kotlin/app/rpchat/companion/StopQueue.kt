package app.rpchat.companion

import android.content.Context

/**
 * Stop presses from outside the app UI (the service notification, the Quick Settings tile).
 * Handed straight to Dart when it listens; otherwise kept in SharedPreferences until Dart asks
 * for them on start. Dart then queues each as a `safe-stop` event in its persistent outbox.
 */
object StopQueue {
    private const val PREFS = "stop-queue"
    private const val KEY = "sources"

    private const val KEY_ALLOWED = "allowed"

    /**
     * Whether the phone has Stop: the policy's `allowStop`, as Dart last set it. Off, the service
     * notification has no Stop action, the tile shows unavailable and presses are dropped.
     */
    fun allowed(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ALLOWED, true)

    fun setAllowed(context: Context, on: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ALLOWED, on).apply()
        if (!on) drain(context)
    }

    /** Set while Dart listens on the device-events channel. Main thread only. */
    var listener: ((String) -> Unit)? = null

    fun push(context: Context, source: String) {
        if (!allowed(context)) return
        val l = listener
        if (l != null) {
            l(source)
            return
        }
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val list = prefs.getString(KEY, "")!!.split(',').filter { it.isNotEmpty() } + source
        prefs.edit().putString(KEY, list.takeLast(100).joinToString(",")).commit()
        // Make sure Dart starts, so the queue is read and the stop goes out.
        CompanionEngine.ensure(context)
    }

    fun drain(context: Context): List<String> {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val list = prefs.getString(KEY, "")!!.split(',').filter { it.isNotEmpty() }
        prefs.edit().remove(KEY).commit()
        return list
    }
}
