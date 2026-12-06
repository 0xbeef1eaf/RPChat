package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent

/** The Geofencing API's PendingIntent target: one queue entry per crossed fence. No coordinates kept. */
class GeofenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val event = GeofencingEvent.fromIntent(intent) ?: return
        if (event.hasError()) return
        val transition = when (event.geofenceTransition) {
            Geofence.GEOFENCE_TRANSITION_ENTER -> "enter"
            Geofence.GEOFENCE_TRANSITION_EXIT -> "exit"
            Geofence.GEOFENCE_TRANSITION_DWELL -> "dwell"
            else -> return
        }
        // The fix that triggered it is the closest thing to when the crossing happened.
        val at = event.triggeringLocation?.time?.takeIf { it > 0 } ?: System.currentTimeMillis()
        for (g in event.triggeringGeofences.orEmpty()) GeofenceQueue.push(context, g.requestId, transition, at)
    }

    companion object {
        const val ACTION = "app.rpchat.companion.GEOFENCE"
    }
}
