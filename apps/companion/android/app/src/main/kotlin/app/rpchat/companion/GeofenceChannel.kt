package app.rpchat.companion

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofenceStatusCodes
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import com.google.android.gms.tasks.Task
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel

/**
 * The Dart `AndroidGeofencePlatform`: real OS geofences through `GeofencingClient`. The OS
 * watches them and wakes [GeofenceReceiver] on a crossing; nothing here polls.
 */
object GeofenceChannel {
    fun attach(context: Context, messenger: BinaryMessenger) {
        val client = LocationServices.getGeofencingClient(context)
        MethodChannel(messenger, "app.rpchat.companion/geofence").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "register" -> {
                        val fences = call.argument<List<Map<String, Any?>>>("fences").orEmpty().map(::geofence)
                        val initial = call.argument<Boolean>("initial") == true
                        if (fences.isEmpty()) return@setMethodCallHandler result.success(null)
                        // Dwell fences fire even when already inside, but only when first added.
                        val (dwell, rest) = fences.partition { it.transitionTypes and Geofence.GEOFENCE_TRANSITION_DWELL != 0 }
                        val tasks = mutableListOf<Task<Void>>()
                        if (rest.isNotEmpty()) tasks += add(client, context, rest, 0)
                        if (dwell.isNotEmpty()) tasks += add(client, context, dwell, if (initial) GeofencingRequest.INITIAL_TRIGGER_DWELL else 0)
                        com.google.android.gms.tasks.Tasks.whenAll(tasks)
                            .addOnSuccessListener { result.success(null) }
                            .addOnFailureListener { e -> fail(result, tasks.firstNotNullOfOrNull { it.exception } ?: e) }
                    }
                    "unregister" -> {
                        val ids = call.argument<List<String>>("ids").orEmpty()
                        if (ids.isEmpty()) return@setMethodCallHandler result.success(null)
                        client.removeGeofences(ids)
                            .addOnSuccessListener { result.success(null) }
                            .addOnFailureListener { e -> fail(result, e) }
                    }
                    "unregisterAll" -> client.removeGeofences(pendingIntent(context))
                        .addOnSuccessListener { result.success(null) }
                        .addOnFailureListener { e -> fail(result, e) }
                    "queued" -> result.success(GeofenceQueue.queued(context))
                    "acknowledge" -> {
                        GeofenceQueue.acknowledge(context, call.argument<List<String>>("keys").orEmpty())
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (e: SecurityException) {
                result.error("permission", "location permission is missing", null)
            } catch (e: Exception) {
                result.error("failed", e.message, null)
            }
        }

        EventChannel(messenger, "app.rpchat.companion/geofence-events").setStreamHandler(object : EventChannel.StreamHandler {
            override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
                GeofenceQueue.listener = { events.success(null) }
                // Anything queued before Dart listened.
                events.success(null)
            }

            override fun onCancel(arguments: Any?) {
                GeofenceQueue.listener = null
            }
        })
    }

    @SuppressLint("MissingPermission") // checked by Dart first; a SecurityException is reported as "permission"
    private fun add(client: com.google.android.gms.location.GeofencingClient, context: Context, fences: List<Geofence>, initial: Int): Task<Void> =
        client.addGeofences(GeofencingRequest.Builder().setInitialTrigger(initial).addGeofences(fences).build(), pendingIntent(context))

    private fun geofence(m: Map<String, Any?>): Geofence {
        var types = 0
        if (m["enter"] == true) types = types or Geofence.GEOFENCE_TRANSITION_ENTER
        if (m["exit"] == true) types = types or Geofence.GEOFENCE_TRANSITION_EXIT
        if (m["dwell"] == true) types = types or Geofence.GEOFENCE_TRANSITION_DWELL
        val expires = (m["expiresInMs"] as Number).toLong()
        return Geofence.Builder()
            .setRequestId(m["id"] as String)
            .setCircularRegion((m["lat"] as Number).toDouble(), (m["lon"] as Number).toDouble(), (m["radiusM"] as Number).toFloat())
            .setExpirationDuration(if (expires < 0) Geofence.NEVER_EXPIRE else expires)
            .setTransitionTypes(types)
            .setLoiteringDelay((m["dwellMs"] as Number).toInt())
            .build()
    }

    private fun pendingIntent(context: Context): PendingIntent {
        val intent = Intent(context, GeofenceReceiver::class.java).setAction(GeofenceReceiver.ACTION)
        // The Geofencing API fills in the event, so the intent must be mutable (Android 12+).
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
        return PendingIntent.getBroadcast(context, 0, intent, flags)
    }

    private fun fail(result: MethodChannel.Result, e: Exception) {
        val code = when ((e as? ApiException)?.statusCode) {
            GeofenceStatusCodes.GEOFENCE_NOT_AVAILABLE -> "location-off"
            GeofenceStatusCodes.GEOFENCE_TOO_MANY_GEOFENCES, GeofenceStatusCodes.GEOFENCE_TOO_MANY_PENDING_INTENTS -> "too-many"
            GeofenceStatusCodes.GEOFENCE_INSUFFICIENT_LOCATION_PERMISSION -> "permission"
            else -> if (e is SecurityException) "permission" else "failed"
        }
        result.error(code, e.message ?: code, null)
    }
}
