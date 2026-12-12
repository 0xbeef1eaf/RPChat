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

    private val main = Handler(Looper.getMainLooper())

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

    /** A tap on a widget with a tap action: to Dart now, or kept until Dart drains it. */
    fun tap(context: Context, widgetId: String, buttonId: String) {
        val ch = channel
        if (ch == null) {
            queue(context, widgetId, buttonId)
            CompanionEngine.ensure(context)
            return
        }
        main.post {
            ch.invokeMethod(
                "tap",
                mapOf("widgetId" to widgetId, "buttonId" to buttonId),
                object : MethodChannel.Result {
                    override fun success(result: Any?) {}
                    override fun error(code: String, message: String?, details: Any?) = queue(context, widgetId, buttonId)
                    override fun notImplemented() = queue(context, widgetId, buttonId)
                },
            )
        }
    }

    @Synchronized
    private fun queue(context: Context, widgetId: String, buttonId: String) {
        val p = prefs(context)
        val arr = try {
            JSONArray(p.getString(KEY_TAPS, "[]"))
        } catch (_: Exception) {
            JSONArray()
        }
        arr.put(JSONObject().put("widgetId", widgetId).put("buttonId", buttonId))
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
            out.add(mapOf("widgetId" to o.optString("widgetId"), "buttonId" to o.optString("buttonId")))
        }
        return out
    }
}
