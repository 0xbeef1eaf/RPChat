package app.rpchat.companion

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.view.View
import android.widget.RemoteViews

/**
 * The home-screen widget (`sdk.phone.widget`): the newest character entry that has not expired
 * ([WidgetChannel.state]), as a picture, a title and a line. The "Neutral widget" setting draws a
 * neutral card instead: no picture, the pack's discreet words or the app's name.
 *
 * A tap with a tap action goes to [WidgetChannel.tap]; without one it opens the app. An alarm
 * redraws the widget when the next entry expires, so `until` holds with the app closed.
 *
 * Lock-screen widgets are not offered: Android dropped them from phones after 4.4 (they came
 * back only for tablets' hub mode), so `widgetCategory` stays `home_screen`.
 */
class CharacterWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
        render(context, manager, appWidgetIds)
        scheduleExpiry(context)
    }

    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_TAP -> {
                val widgetId = intent.getStringExtra(EXTRA_WIDGET_ID)
                val buttonId = intent.getStringExtra(EXTRA_BUTTON_ID)
                if (widgetId != null && buttonId != null) WidgetChannel.tap(context, widgetId, buttonId)
            }
            ACTION_REFRESH -> refresh(context)
            else -> super.onReceive(context, intent)
        }
    }

    companion object {
        private const val ACTION_TAP = "app.rpchat.companion.WIDGET_TAP"
        private const val ACTION_REFRESH = "app.rpchat.companion.WIDGET_REFRESH"
        private const val EXTRA_WIDGET_ID = "widgetId"
        private const val EXTRA_BUTTON_ID = "buttonId"
        private const val MAX_IMAGE_PX = 320

        fun ids(context: Context): IntArray =
            AppWidgetManager.getInstance(context).getAppWidgetIds(ComponentName(context, CharacterWidgetProvider::class.java))

        /** Draws every placed widget again and sets the next expiry alarm. */
        fun refresh(context: Context) {
            val ids = ids(context)
            if (ids.isNotEmpty()) render(context, AppWidgetManager.getInstance(context), ids)
            scheduleExpiry(context)
        }

        private fun render(context: Context, manager: AppWidgetManager, ids: IntArray) {
            val (entries, neutral) = WidgetChannel.state(context)
            val now = System.currentTimeMillis()
            val e = entries.filter { it.until == null || it.until > now }.maxByOrNull { it.setAt }
            val views = RemoteViews(context.packageName, R.layout.widget_character)
            val appName = context.getString(R.string.app_name)
            val title: String
            val line: String?
            var image: Bitmap? = null
            when {
                e == null -> {
                    title = appName
                    line = null
                }
                neutral -> {
                    title = e.discreetTitle ?: appName
                    line = e.discreetLine
                }
                else -> {
                    title = e.title ?: ""
                    line = e.line
                    image = e.imagePath?.let { decode(it) }
                }
            }
            views.setTextViewText(R.id.widget_title, title)
            views.setViewVisibility(R.id.widget_title, if (title.isEmpty()) View.GONE else View.VISIBLE)
            views.setTextViewText(R.id.widget_line, line ?: "")
            views.setViewVisibility(R.id.widget_line, if (line.isNullOrEmpty()) View.GONE else View.VISIBLE)
            if (image != null) {
                views.setImageViewBitmap(R.id.widget_image, image)
                views.setViewVisibility(R.id.widget_image, View.VISIBLE)
            } else {
                views.setViewVisibility(R.id.widget_image, View.GONE)
            }
            views.setOnClickPendingIntent(R.id.widget_root, clickIntent(context, e))
            manager.updateAppWidget(ids, views)
        }

        private fun clickIntent(context: Context, e: WidgetChannel.Entry?): PendingIntent {
            val button = e?.buttonId
            if (e != null && button != null) {
                val intent = Intent(context, CharacterWidgetProvider::class.java)
                    .setAction(ACTION_TAP)
                    .putExtra(EXTRA_WIDGET_ID, e.widgetId)
                    .putExtra(EXTRA_BUTTON_ID, button)
                return PendingIntent.getBroadcast(context, 1, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            }
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)
                ?: Intent(context, MainActivity::class.java)
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            return PendingIntent.getActivity(context, 2, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        /** The picture, scaled down to fit RemoteViews' bitmap budget; null when it cannot be read. */
        private fun decode(path: String): Bitmap? = try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(path, bounds)
            var sample = 1
            while (bounds.outWidth / sample > MAX_IMAGE_PX * 2 || bounds.outHeight / sample > MAX_IMAGE_PX * 2) sample *= 2
            val bmp = BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
            if (bmp == null) {
                null
            } else {
                val scale = minOf(1f, MAX_IMAGE_PX.toFloat() / maxOf(bmp.width, bmp.height))
                if (scale < 1f) Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt().coerceAtLeast(1), (bmp.height * scale).toInt().coerceAtLeast(1), true) else bmp
            }
        } catch (_: Exception) {
            null
        }

        /** An inexact alarm at the next `until`, so an expired entry leaves the widget. */
        private fun scheduleExpiry(context: Context) {
            val am = context.getSystemService(AlarmManager::class.java) ?: return
            val pi = PendingIntent.getBroadcast(
                context,
                3,
                Intent(context, CharacterWidgetProvider::class.java).setAction(ACTION_REFRESH),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val now = System.currentTimeMillis()
            val next = WidgetChannel.state(context).first.mapNotNull { it.until }.filter { it > now }.minOrNull()
            if (next == null) am.cancel(pi) else am.set(AlarmManager.RTC, next + 500, pi)
        }
    }
}
