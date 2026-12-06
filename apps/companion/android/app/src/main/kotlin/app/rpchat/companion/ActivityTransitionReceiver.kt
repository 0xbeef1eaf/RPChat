package app.rpchat.companion

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionResult

/** Activity Recognition transitions (driving detection), handed to [SensorsChannel]. */
class ActivityTransitionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!ActivityTransitionResult.hasResult(intent)) return
        val result = ActivityTransitionResult.extractResult(intent) ?: return
        for (e in result.transitionEvents) {
            SensorsChannel.onTransition(e.activityType, e.transitionType == ActivityTransition.ACTIVITY_TRANSITION_ENTER)
        }
    }
}
