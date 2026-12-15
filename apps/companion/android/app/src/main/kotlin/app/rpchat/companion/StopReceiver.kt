package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast

/** The Stop action on the service notification. */
class StopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_STOP || !StopQueue.allowed(context)) return
        StopQueue.push(context, intent.getStringExtra(EXTRA_SOURCE) ?: "notification")
        Toast.makeText(context, "Stop sent", Toast.LENGTH_SHORT).show()
    }

    companion object {
        const val ACTION_STOP = "app.rpchat.companion.STOP"
        const val EXTRA_SOURCE = "source"
    }
}
