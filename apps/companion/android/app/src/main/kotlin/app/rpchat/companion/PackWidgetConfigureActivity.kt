package app.rpchat.companion

import android.app.Activity
import android.app.AlertDialog
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle

/**
 * Picks the pack widget a "Character widgets" widget shows ([PackWidgetProvider]): "the newest"
 * (it follows whatever the characters show last) or one of the pack widgets on the phone now. It
 * opens when the widget is placed (before Android 12; optional from 12, where the launcher's
 * "reconfigure" reaches it again) and from a tap on an empty widget.
 *
 * Leaving it without a choice keeps the widget (on "the newest"): the result is OK from the start.
 */
class PackWidgetConfigureActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val appWidgetId = intent?.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
            ?: AppWidgetManager.INVALID_APPWIDGET_ID
        // Only a Character widget of this app: anything else (another app starting this) is ignored.
        val info = if (appWidgetId == AppWidgetManager.INVALID_APPWIDGET_ID) null else AppWidgetManager.getInstance(this).getAppWidgetInfo(appWidgetId)
        if (info?.provider != ComponentName(this, PackWidgetProvider::class.java)) {
            setResult(RESULT_CANCELED)
            finish()
            return
        }
        setResult(RESULT_OK, Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, appWidgetId))

        val widgets = PackWidgetProvider.state(this).first.sortedByDescending { it.setAt }
        val pin = PackWidgetProvider.pin(this, appWidgetId)
        val labels = mutableListOf(getString(R.string.pack_widget_newest))
        for (w in widgets) {
            val name = w.title ?: w.lines.firstOrNull { it.isNotEmpty() } ?: w.slot.substringAfterLast('#')
            labels.add(if (w.who != null) "$name · ${w.who}" else name)
        }
        val checked = if (pin == null) 0 else widgets.indexOfFirst { it.slot == pin }.let { if (it < 0) -1 else it + 1 }

        val dialog = AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
            .setTitle(R.string.pack_widget_pick)
            .setOnDismissListener {
                // Placed without a choice: draw it now (on the newest).
                if (pin == null && PackWidgetProvider.pin(this, appWidgetId) == null) PackWidgetProvider.setPin(this, appWidgetId, null)
                finish()
            }
        if (widgets.isEmpty()) {
            // Nothing to pick from: a list and a message cannot both show.
            dialog.setMessage(R.string.pack_widget_none).setPositiveButton(android.R.string.ok, null)
        } else {
            dialog.setSingleChoiceItems(labels.toTypedArray(), checked) { d, which ->
                PackWidgetProvider.setPin(this, appWidgetId, if (which == 0) null else widgets[which - 1].slot)
                d.dismiss()
            }
        }
        dialog.show()
    }
}
