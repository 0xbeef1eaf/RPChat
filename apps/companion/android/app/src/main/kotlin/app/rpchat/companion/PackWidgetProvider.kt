package app.rpchat.companion

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.SizeF
import android.view.View
import android.widget.RemoteViews
import java.io.File
import java.io.FileOutputStream
import org.json.JSONArray
import org.json.JSONObject

/**
 * "Character widgets": pack widgets (`sdk.widgets.show({ phone })`) drawn natively. The user can
 * place several; each shows one pack widget: the one picked for it ([PackWidgetConfigureActivity],
 * kept as a pin on its slot `characterRef#key`), else the newest. A picked one that the pack closed
 * leaves the widget empty until the pack shows it again; a tap on an empty widget opens the picker.
 *
 * Dart keeps the state and pushes all of it with the ids that changed ([save], [changed]); it is
 * kept in SharedPreferences, so the widgets draw after a reboot without the app or the server.
 * Only the placed widgets that show a changed one (or whose choice changed) redraw, at most once
 * per [MIN_REDRAW_MS] each; a redraw always reads the latest state, so the last change wins.
 *
 * Sizes: Android 12+ gets a size map (small: title, picture, first line; medium: every line, the
 * bars and two buttons; large: everything); older launchers get the layout for the size they report.
 * A button tap goes the simple widget's way ([WidgetChannel.tap]: a tap id, debounced) as
 * `notify-action { notificationId: id, actionId: buttonId }`. A tap elsewhere on a widget that has an
 * HTML page (`page`) opens the app on that page ([MainActivity] hands its id to Dart); else it opens the app.
 */
class PackWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
        for (id in appWidgetIds) request(context, id, now = true)
    }

    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, appWidgetId: Int, newOptions: Bundle) {
        // A resize: older Android needs the layout for the new size (12+ picks from the size map itself).
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) request(context, appWidgetId, now = true)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        val edit = prefs(context).edit()
        for (id in appWidgetIds) {
            edit.remove(pinKey(id))
            synchronized(lock) {
                lastDrawn.remove(id)
                lastShown.remove(id)
            }
        }
        edit.apply()
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION_TAP) {
            val id = intent.getStringExtra(EXTRA_ID)
            val button = intent.getStringExtra(EXTRA_BUTTON)
            if (id != null && button != null) WidgetChannel.tap(context, id, button)
            return
        }
        super.onReceive(context, intent)
    }

    /** One pack widget as Dart sent it (`PackWidget.toJson`). */
    data class Pack(
        val id: String,
        val slot: String,
        val rev: Long,
        val setAt: Long,
        val who: String?,
        val title: String?,
        val lines: List<String>,
        val progress: List<Pair<Int, String?>>,
        val buttons: List<Pair<String, String>>,
        val accent: Int?,
        val discreetTitle: String?,
        val discreetLines: List<String>,
        val imagePath: String?,
        val page: Boolean,
    )

    private enum class Size(val lines: Int, val bars: Int, val buttons: Int, val layout: Int) {
        SMALL(1, 0, 0, R.layout.widget_pack_small),
        MEDIUM(4, 3, 2, R.layout.widget_pack_medium),
        LARGE(4, 3, 4, R.layout.widget_pack_large),
    }

    companion object {
        private const val PREFS = "companion-pack-widgets"
        private const val KEY_STATE = "state"
        private const val ACTION_TAP = "app.rpchat.companion.PACK_WIDGET_TAP"
        private const val EXTRA_ID = "id"
        private const val EXTRA_BUTTON = "buttonId"

        /** At most one redraw per placed widget this often (battery); the last change still shows. */
        const val MIN_REDRAW_MS = 2000L

        /** Pictures are kept at this size (longest side, px): enough for the large layout. */
        private const val PICTURE_PX = 256

        private val LINE_IDS = intArrayOf(R.id.pack_line0, R.id.pack_line1, R.id.pack_line2, R.id.pack_line3)
        private val BAR_IDS = intArrayOf(R.id.pack_bar0, R.id.pack_bar1, R.id.pack_bar2)
        private val BAR_LABEL_IDS = intArrayOf(R.id.pack_bar_label0, R.id.pack_bar_label1, R.id.pack_bar_label2)
        private val BUTTON_IDS = intArrayOf(R.id.pack_button0, R.id.pack_button1, R.id.pack_button2, R.id.pack_button3)

        private val main = Handler(Looper.getMainLooper())
        private val lock = Any()

        /** When each placed widget was last drawn (elapsedRealtime), and which pack widget it showed. */
        private val lastDrawn = HashMap<Int, Long>()
        private val lastShown = HashMap<Int, String?>()
        private val scheduled = HashSet<Int>()

        private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

        private fun pinKey(appWidgetId: Int) = "pin.$appWidgetId"

        fun ids(context: Context): IntArray =
            AppWidgetManager.getInstance(context).getAppWidgetIds(ComponentName(context, PackWidgetProvider::class.java))

        /** The pack widget picked for a placed widget (a slot), or null: the newest. */
        fun pin(context: Context, appWidgetId: Int): String? = prefs(context).getString(pinKey(appWidgetId), null)

        fun setPin(context: Context, appWidgetId: Int, slot: String?) {
            val edit = prefs(context).edit()
            if (slot == null) edit.remove(pinKey(appWidgetId)) else edit.putString(pinKey(appWidgetId), slot)
            edit.commit()
            request(context, appWidgetId, now = true)
        }

        /** The placed widgets and their pins, for Dart (`packPlaced`). */
        fun placements(context: Context): List<Map<String, Any?>> =
            ids(context).map { mapOf("appWidgetId" to it, "pin" to pin(context, it)) }

        fun save(context: Context, widgets: List<Map<String, Any?>>, neutral: Boolean) {
            val list = JSONArray()
            for (w in widgets) list.put(JSONObject(w.filterValues { it != null }))
            prefs(context).edit().putString(KEY_STATE, JSONObject().put("widgets", list).put("neutral", neutral).toString()).commit()
        }

        /** The pack widgets and the neutral switch, as last pushed. */
        fun state(context: Context): Pair<List<Pack>, Boolean> {
            val raw = prefs(context).getString(KEY_STATE, null) ?: return emptyList<Pack>() to false
            return try {
                val j = JSONObject(raw)
                val arr = j.optJSONArray("widgets") ?: JSONArray()
                val out = mutableListOf<Pack>()
                for (i in 0 until arr.length()) parse(arr.optJSONObject(i))?.let { out.add(it) }
                out to j.optBoolean("neutral", false)
            } catch (_: Exception) {
                emptyList<Pack>() to false
            }
        }

        private fun parse(o: JSONObject?): Pack? {
            if (o == null) return null
            fun s(k: String): String? = if (o.has(k) && !o.isNull(k)) o.optString(k).takeIf { it.isNotEmpty() } else null
            fun strings(k: String): List<String> {
                val a = o.optJSONArray(k) ?: return emptyList()
                return (0 until a.length()).map { a.optString(it) }
            }
            val bars = o.optJSONArray("progress")
            val buttons = o.optJSONArray("buttons")
            return Pack(
                id = s("id") ?: return null,
                slot = s("slot") ?: return null,
                rev = o.optLong("rev"),
                setAt = o.optLong("setAt"),
                who = s("who"),
                title = s("title"),
                lines = strings("lines"),
                progress = if (bars == null) emptyList() else (0 until bars.length()).mapNotNull { i ->
                    bars.optJSONObject(i)?.let { b -> b.optInt("permille").coerceIn(0, 1000) to (if (b.has("label")) b.optString("label") else null) }
                },
                buttons = if (buttons == null) emptyList() else (0 until buttons.length()).mapNotNull { i ->
                    buttons.optJSONObject(i)?.let { b -> b.optString("id") to b.optString("label") }
                },
                accent = s("accent")?.let { runCatching { Color.parseColor(it) }.getOrNull() },
                discreetTitle = s("discreetTitle"),
                discreetLines = strings("discreetLines"),
                imagePath = s("imagePath"),
                page = o.optBoolean("page", false),
            )
        }

        /** What a placed widget shows (Dart's `choosePackWidget`): its pin, or the newest. */
        fun choose(widgets: List<Pack>, pin: String?): Pack? =
            if (pin != null) {
                widgets.firstOrNull { it.slot == pin }
            } else {
                widgets.maxWithOrNull(compareBy<Pack>({ it.setAt }, { it.rev }))
            }

        /** Dart changed [changedIds] (empty: everything, e.g. the neutral switch): redraw the placed widgets they touch. */
        fun changed(context: Context, changedIds: List<String>) {
            val widgets = state(context).first
            for (appWidgetId in ids(context)) {
                val shows = choose(widgets, pin(context, appWidgetId))?.id
                val before = synchronized(lock) { if (lastShown.containsKey(appWidgetId)) lastShown[appWidgetId] else "?" }
                if (changedIds.isEmpty() || shows != before || (shows != null && shows in changedIds)) request(context, appWidgetId, now = false)
            }
        }

        /**
         * Draw a placed widget: at once when [now] (the launcher asked) or when it was not drawn in
         * the last [MIN_REDRAW_MS]; else once, when that time is up. A redraw reads the state then.
         */
        private fun request(context: Context, appWidgetId: Int, now: Boolean) {
            val app = context.applicationContext
            val wait: Long
            synchronized(lock) {
                if (appWidgetId in scheduled) return
                val since = SystemClock.elapsedRealtime() - (lastDrawn[appWidgetId] ?: 0L)
                wait = if (now || since >= MIN_REDRAW_MS) 0L else MIN_REDRAW_MS - since
                if (wait > 0) scheduled.add(appWidgetId)
            }
            if (wait == 0L) {
                draw(app, appWidgetId)
            } else {
                main.postDelayed({
                    synchronized(lock) { scheduled.remove(appWidgetId) }
                    draw(app, appWidgetId)
                }, wait)
            }
        }

        private fun draw(context: Context, appWidgetId: Int) {
            val manager = AppWidgetManager.getInstance(context)
            val (widgets, neutral) = state(context)
            val pack = choose(widgets, pin(context, appWidgetId))
            synchronized(lock) {
                lastDrawn[appWidgetId] = SystemClock.elapsedRealtime()
                lastShown[appWidgetId] = pack?.id
            }
            val views = try {
                if (pack == null) empty(context, appWidgetId) else build(context, manager, appWidgetId, pack, neutral)
            } catch (_: Exception) {
                empty(context, appWidgetId)
            }
            manager.updateAppWidget(appWidgetId, views)
        }

        private fun empty(context: Context, appWidgetId: Int): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_pack_empty)
            views.setOnClickPendingIntent(R.id.pack_root, pickIntent(context, appWidgetId))
            return views
        }

        private fun build(context: Context, manager: AppWidgetManager, appWidgetId: Int, pack: Pack, neutral: Boolean): RemoteViews {
            // Decoded once; the same bitmap goes in every size (RemoteViews sends it once).
            val image = if (neutral) null else pack.imagePath?.let { decode(it) }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                return RemoteViews(
                    mapOf(
                        SizeF(110f, 40f) to fill(context, appWidgetId, pack, neutral, image, Size.SMALL),
                        SizeF(180f, 110f) to fill(context, appWidgetId, pack, neutral, image, Size.MEDIUM),
                        SizeF(250f, 220f) to fill(context, appWidgetId, pack, neutral, image, Size.LARGE),
                    ),
                )
            }
            return fill(context, appWidgetId, pack, neutral, image, sizeOf(manager.getAppWidgetOptions(appWidgetId)))
        }

        /** Before Android 12: the size the launcher reports (portrait: min width, max height). */
        private fun sizeOf(options: Bundle?): Size {
            val w = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH) ?: 0
            val h = options?.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT) ?: 0
            return when {
                w <= 0 || h <= 0 -> Size.MEDIUM
                h < 110 || w < 180 -> Size.SMALL
                h < 220 || w < 250 -> Size.MEDIUM
                else -> Size.LARGE
            }
        }

        private fun fill(context: Context, appWidgetId: Int, pack: Pack, neutral: Boolean, image: Bitmap?, size: Size): RemoteViews {
            val views = RemoteViews(context.packageName, size.layout)
            // Neutral: the discreet words only; no picture, bars, buttons or colour.
            val title = if (neutral) pack.discreetTitle ?: context.getString(R.string.app_name) else pack.title
            val lines = if (neutral) pack.discreetLines else pack.lines
            val bars = if (neutral) emptyList() else pack.progress
            val buttons = if (neutral) emptyList() else pack.buttons
            val accent = if (neutral) null else pack.accent

            views.setTextViewText(R.id.pack_title, title ?: "")
            views.setViewVisibility(R.id.pack_title, if (title.isNullOrEmpty()) View.GONE else View.VISIBLE)
            if (image != null) {
                views.setImageViewBitmap(R.id.pack_image, image)
                views.setViewVisibility(R.id.pack_image, View.VISIBLE)
            } else {
                views.setViewVisibility(R.id.pack_image, View.GONE)
            }
            views.setInt(R.id.pack_accent, "setBackgroundColor", accent ?: Color.TRANSPARENT)
            views.setViewVisibility(R.id.pack_accent, if (accent == null) View.GONE else View.VISIBLE)

            for ((i, id) in LINE_IDS.withIndex()) {
                if (i >= size.lines) continue
                val line = lines.getOrNull(i)
                views.setTextViewText(id, line ?: "")
                // A blank line in the middle keeps its place.
                views.setViewVisibility(id, if (line == null) View.GONE else View.VISIBLE)
            }
            for ((i, id) in BAR_IDS.withIndex()) {
                if (i >= size.bars) continue
                val bar = bars.getOrNull(i)
                if (bar == null) {
                    views.setViewVisibility(id, View.GONE)
                    views.setViewVisibility(BAR_LABEL_IDS[i], View.GONE)
                    continue
                }
                views.setProgressBar(id, 1000, bar.first, false)
                views.setViewVisibility(id, View.VISIBLE)
                if (accent != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    views.setColorStateList(id, "setProgressTintList", ColorStateList.valueOf(accent))
                }
                views.setTextViewText(BAR_LABEL_IDS[i], bar.second ?: "")
                views.setViewVisibility(BAR_LABEL_IDS[i], if (bar.second.isNullOrEmpty()) View.GONE else View.VISIBLE)
            }
            var anyButton = false
            var anyMore = false
            for ((i, id) in BUTTON_IDS.withIndex()) {
                if (i >= size.buttons) continue
                val button = buttons.getOrNull(i)
                if (button == null) {
                    views.setViewVisibility(id, View.INVISIBLE)
                    continue
                }
                views.setTextViewText(id, button.second)
                views.setViewVisibility(id, View.VISIBLE)
                views.setOnClickPendingIntent(id, tapIntent(context, appWidgetId, i, pack.id, button.first))
                if (i < 2) anyButton = true else anyMore = true
            }
            if (size.buttons > 0) views.setViewVisibility(R.id.pack_buttons, if (anyButton) View.VISIBLE else View.GONE)
            if (size.buttons > 2) views.setViewVisibility(R.id.pack_buttons_more, if (anyMore) View.VISIBLE else View.GONE)
            views.setOnClickPendingIntent(R.id.pack_root, if (pack.page) pageIntent(context, appWidgetId, pack.id) else openIntent(context))
            return views
        }

        /** Each button of each placed widget gets its own PendingIntent (the data URI tells them apart). */
        private fun tapIntent(context: Context, appWidgetId: Int, index: Int, id: String, buttonId: String): PendingIntent {
            val intent = Intent(context, PackWidgetProvider::class.java)
                .setAction(ACTION_TAP)
                .setData(Uri.parse("rpchat-pack-widget://$appWidgetId/$index"))
                .putExtra(EXTRA_ID, id)
                .putExtra(EXTRA_BUTTON, buttonId)
            return PendingIntent.getBroadcast(context, appWidgetId, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        private fun pickIntent(context: Context, appWidgetId: Int): PendingIntent {
            val intent = Intent(context, PackWidgetConfigureActivity::class.java)
                .setData(Uri.parse("rpchat-pack-widget://$appWidgetId/pick"))
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            return PendingIntent.getActivity(context, appWidgetId, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        private fun openIntent(context: Context): PendingIntent {
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(context, MainActivity::class.java)
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            return PendingIntent.getActivity(context, 4, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        /** Opens the app on the widget's page: one PendingIntent per placed widget (the data URI tells them apart). */
        private fun pageIntent(context: Context, appWidgetId: Int, id: String): PendingIntent {
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(context, MainActivity::class.java)
            open.setData(Uri.parse("rpchat-pack-widget://$appWidgetId/page"))
                .putExtra(MainActivity.EXTRA_OPEN_WIDGET_PAGE, id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            return PendingIntent.getActivity(context, appWidgetId, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        /** A kept picture (already at widget size); null when it cannot be read. */
        private fun decode(path: String): Bitmap? = try {
            BitmapFactory.decodeFile(path)
        } catch (_: Exception) {
            null
        }

        /**
         * Keeps [from] at [to], scaled down to [PICTURE_PX] on its longest side (written next to it
         * first, so a widget never reads half a file). False when it is not a picture.
         */
        fun storePicture(from: String, to: String): Boolean = try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(from, bounds)
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= PICTURE_PX && bounds.outHeight / (sample * 2) >= PICTURE_PX) sample *= 2
            val bmp = BitmapFactory.decodeFile(from, BitmapFactory.Options().apply { inSampleSize = sample })
            if (bmp == null) {
                false
            } else {
                val scale = minOf(1f, PICTURE_PX.toFloat() / maxOf(bmp.width, bmp.height))
                val out = if (scale < 1f) Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt().coerceAtLeast(1), (bmp.height * scale).toInt().coerceAtLeast(1), true) else bmp
                val tmp = File("$to.tmp")
                FileOutputStream(tmp).use { out.compress(Bitmap.CompressFormat.PNG, 100, it) }
                tmp.renameTo(File(to))
            }
        } catch (_: Exception) {
            false
        }
    }
}
