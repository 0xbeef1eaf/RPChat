package app.rpchat.companion

import android.content.Context
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import org.json.JSONArray
import org.json.JSONObject

/**
 * The Dart `PlatformHomeWidget`. Dart owns the widget's state (one entry per character) and pushes
 * all of it on every change; it is kept here in SharedPreferences so [CharacterWidgetProvider] can
 * draw the widget while the app is not running.
 *
 * Taps with a tap action go back to Dart, which queues them as `notify-action` events. While Dart
 * is not listening they wait in SharedPreferences (like [StopQueue]) until it drains them.
 */
object WidgetChannel {
    private const val PREFS = "companion-widget"
    private const val KEY_STATE = "state"
    private const val KEY_TAPS = "taps"
    private const val KEY_OPEN_PAGE = "openPage"

    private val main = Handler(Looper.getMainLooper())

    /** A click on the same button of the same widget this soon after the last is the same tap delivered again (launchers do). */
    private const val REPEAT_MS = 1000L
    private var lastTap: Pair<String, Long>? = null

    @Volatile
    private var channel: MethodChannel? = null

    /** One entry as Dart sent it. */
    data class Entry(
        val characterRef: String,
        val widgetId: String,
        val setAt: Long,
        val title: String?,
        val line: String?,
        val imagePath: String?,
        val buttonId: String?,
        val until: Long?,
        val discreetTitle: String?,
        val discreetLine: String?,
    )

    fun attach(context: Context, messenger: BinaryMessenger) {
        val ch = MethodChannel(messenger, "app.rpchat.companion/widget")
        channel = ch
        ch.setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "update" -> {
                        val entries = call.argument<List<Map<String, Any?>>>("entries").orEmpty()
                        save(context, entries, call.argument<Boolean>("neutral") == true)
                        CharacterWidgetProvider.refresh(context)
                        result.success(null)
                    }
                    "placed" -> result.success(CharacterWidgetProvider.ids(context).size)
                    "drainTaps" -> result.success(drainTaps(context))
                    "drainOpenPage" -> result.success(drainOpenPage(context))
                    // Pack widgets ("Character widgets", PackWidgetProvider).
                    "packUpdate" -> {
                        val widgets = call.argument<List<Map<String, Any?>>>("widgets").orEmpty()
                        val changed = call.argument<List<String>>("changed").orEmpty()
                        PackWidgetProvider.save(context, widgets, call.argument<Boolean>("neutral") == true)
                        PackWidgetProvider.changed(context, changed)
                        result.success(null)
                    }
                    "packPlaced" -> result.success(PackWidgetProvider.placements(context))
                    "storePicture" -> {
                        val from = call.argument<String>("from")
                        val to = call.argument<String>("to")
                        if (from == null || to == null) {
                            result.error("INVALID", "from and to are required", null)
                        } else {
                            // Decoding and scaling is slow: off the main thread.
                            Thread {
                                val ok = PackWidgetProvider.storePicture(from, to)
                                main.post { if (ok) result.success(null) else result.error("FAILED", "the picture could not be read", null) }
                            }.start()
                        }
                    }
                    else -> result.notImplemented()
                }
            } catch (e: Exception) {
                result.error("FAILED", e.message ?: e.javaClass.simpleName, null)
            }
        }
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun save(context: Context, entries: List<Map<String, Any?>>, neutral: Boolean) {
        val list = JSONArray()
        for (e in entries) list.put(JSONObject(e.filterValues { it != null }))
        val state = JSONObject().put("entries", list).put("neutral", neutral)
        prefs(context).edit().putString(KEY_STATE, state.toString()).commit()
    }

    /** The entries and the neutral switch, as last pushed. */
    fun state(context: Context): Pair<List<Entry>, Boolean> {
        val raw = prefs(context).getString(KEY_STATE, null) ?: return emptyList<Entry>() to false
        return try {
            val j = JSONObject(raw)
            val arr = j.optJSONArray("entries") ?: JSONArray()
            val out = mutableListOf<Entry>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                fun s(k: String): String? = if (o.has(k) && !o.isNull(k)) o.optString(k).takeIf { it.isNotEmpty() } else null
                fun l(k: String): Long? = if (o.has(k) && !o.isNull(k)) o.optLong(k) else null
                out.add(
                    Entry(
                        characterRef = s("characterRef") ?: continue,
                        widgetId = s("widgetId") ?: continue,
                        setAt = l("setAt") ?: 0L,
                        title = s("title"),
                        line = s("line"),
                        imagePath = s("imagePath"),
                        buttonId = s("buttonId"),
                        until = l("until"),
                        discreetTitle = s("discreetTitle"),
                        discreetLine = s("discreetLine"),
                    ),
                )
            }
            out to j.optBoolean("neutral", false)
        } catch (_: Exception) {
            emptyList<Entry>() to false
        }
    }

    /**
     * A tap on a widget with a tap action: to Dart now, or kept until Dart drains it. Each tap has
     * its own id, which becomes the event's id, so a tap sent twice is counted once.
     */
    fun tap(context: Context, widgetId: String, buttonId: String) {
        val now = android.os.SystemClock.elapsedRealtime()
        synchronized(this) {
            val last = lastTap
            val key = "$widgetId/$buttonId"
            lastTap = key to now
            // Measured from the last click, so a burst of repeats stays one tap however long it runs.
            if (last != null && last.first == key && now - last.second < REPEAT_MS) return
        }
        val tapId = java.util.UUID.randomUUID().toString()
        val ch = channel
        if (ch == null) {
            queue(context, widgetId, buttonId, tapId)
            CompanionEngine.ensure(context)
            return
        }
        main.post {
            ch.invokeMethod(
                "tap",
                mapOf("widgetId" to widgetId, "buttonId" to buttonId, "tapId" to tapId),
                object : MethodChannel.Result {
                    override fun success(result: Any?) {}
                    override fun error(code: String, message: String?, details: Any?) = queue(context, widgetId, buttonId, tapId)
                    override fun notImplemented() = queue(context, widgetId, buttonId, tapId)
                },
            )
        }
    }

    /**
     * The app was opened to show a pack widget's page (a tap on a placed widget that has one): to
     * Dart now, or kept (the newest only) until Dart drains it.
     */
    fun openPage(context: Context, id: String) {
        val ch = channel
        if (ch == null) {
            keepOpenPage(context, id)
            return
        }
        main.post {
            ch.invokeMethod(
                "openPage",
                mapOf("id" to id),
                object : MethodChannel.Result {
                    override fun success(result: Any?) {}
                    override fun error(code: String, message: String?, details: Any?) = keepOpenPage(context, id)
                    override fun notImplemented() = keepOpenPage(context, id)
                },
            )
        }
    }

    @Synchronized
    private fun keepOpenPage(context: Context, id: String) {
        prefs(context).edit().putString(KEY_OPEN_PAGE, id).commit()
    }

    @Synchronized
    private fun drainOpenPage(context: Context): String? {
        val p = prefs(context)
        val id = p.getString(KEY_OPEN_PAGE, null)
        p.edit().remove(KEY_OPEN_PAGE).commit()
        return id
    }

    @Synchronized
    private fun queue(context: Context, widgetId: String, buttonId: String, tapId: String) {
        val p = prefs(context)
        val arr = try {
            JSONArray(p.getString(KEY_TAPS, "[]"))
        } catch (_: Exception) {
            JSONArray()
        }
        arr.put(JSONObject().put("widgetId", widgetId).put("buttonId", buttonId).put("tapId", tapId))
        while (arr.length() > 50) arr.remove(0)
        p.edit().putString(KEY_TAPS, arr.toString()).commit()
    }

    @Synchronized
    private fun drainTaps(context: Context): List<Map<String, String>> {
        val p = prefs(context)
        val arr = try {
            JSONArray(p.getString(KEY_TAPS, "[]"))
        } catch (_: Exception) {
            JSONArray()
        }
        p.edit().remove(KEY_TAPS).commit()
        val out = mutableListOf<Map<String, String>>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            out.add(mapOf("widgetId" to o.optString("widgetId"), "buttonId" to o.optString("buttonId"), "tapId" to o.optString("tapId")))
        }
        return out
    }
}
