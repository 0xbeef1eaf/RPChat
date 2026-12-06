package app.rpchat.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Geofence crossings from [GeofenceReceiver], written to SharedPreferences at once, so none is
 * lost while Dart is not running. Dart reads them (`queued`), puts each into its persistent
 * outbox as a `geofence` event, and only then removes them (`acknowledge`). Each entry has a
 * random key; the event id is derived from it, so the desktop drops a crossing read twice.
 */
object GeofenceQueue {
    private const val PREFS = "geofence-queue"
    private const val KEY = "crossings"
    private const val MAX = 500

    /** Set while Dart listens on the geofence-events channel: called after each push. Main thread only. */
    var listener: (() -> Unit)? = null

    @Synchronized
    fun push(context: Context, id: String, transition: String, at: Long) {
        val list = read(context)
        list.put(JSONObject().put("key", UUID.randomUUID().toString()).put("id", id).put("transition", transition).put("at", at))
        while (list.length() > MAX) list.remove(0)
        write(context, list)
        val l = listener
        if (l != null) l() else CompanionEngine.ensure(context)
    }

    @Synchronized
    fun queued(context: Context): List<Map<String, Any>> {
        val list = read(context)
        return (0 until list.length()).map { i ->
            val o = list.getJSONObject(i)
            mapOf("key" to o.getString("key"), "id" to o.getString("id"), "transition" to o.getString("transition"), "at" to o.getLong("at"))
        }
    }

    @Synchronized
    fun acknowledge(context: Context, keys: Collection<String>) {
        val drop = keys.toSet()
        val list = read(context)
        val keep = JSONArray()
        for (i in 0 until list.length()) {
            val o = list.getJSONObject(i)
            if (o.getString("key") !in drop) keep.put(o)
        }
        write(context, keep)
    }

    private fun read(context: Context): JSONArray = try {
        JSONArray(context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "[]"))
    } catch (e: Exception) {
        JSONArray()
    }

    private fun write(context: Context, list: JSONArray) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, list.toString()).commit()
    }
}
