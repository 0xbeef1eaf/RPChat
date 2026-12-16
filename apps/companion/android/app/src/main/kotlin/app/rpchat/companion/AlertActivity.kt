package app.rpchat.companion

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Typeface
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.lang.ref.WeakReference

/**
 * Full-screen alerts (`sdk.phone.alert`): a notification with a full-screen intent, so Android
 * opens [AlertActivity] over the lock screen and wakes the screen (or shows a heads-up while the
 * phone is in use). A picture, a title, a line and buttons; a button reports `alertAction`
 * (like a notification action) and closes it. It closes by itself after its timeout.
 */
object PhoneAlerts {
    private const val CHANNEL = "alerts"
    private const val CHANNEL_SILENT = "alerts-silent"
    private val main = Handler(Looper.getMainLooper())

    data class Alert(val id: String, val title: String, val text: String?, val imagePath: String?, val buttons: List<Pair<String, String>>)

    private val alerts = LinkedHashMap<String, Alert>()
    private val timeouts = HashMap<String, Runnable>()
    var activity: WeakReference<AlertActivity>? = null

    /** A button was tapped: the alert id and the button id ("timeout" is never sent). */
    var onAction: ((id: String, actionId: String) -> Unit)? = null

    fun current(): Alert? = alerts.values.lastOrNull()

    private fun nid(id: String) = 0x41000 + (id.hashCode() and 0xffff)

    private fun channel(context: Context, ring: Boolean): String {
        val nm = context.getSystemService(NotificationManager::class.java)
        if (ring) {
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(NotificationChannel(CHANNEL, "Full-screen alerts", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "A character's call or urgent alert, over the lock screen"
                    setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build())
                    enableVibration(true)
                })
            }
            return CHANNEL
        }
        if (nm.getNotificationChannel(CHANNEL_SILENT) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL_SILENT, "Full-screen alerts (silent)", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "A character's alert over the lock screen, without sound"
                setSound(null, null)
                enableVibration(true)
            })
        }
        return CHANNEL_SILENT
    }

    fun show(context: Context, id: String, title: String, text: String?, imagePath: String?, buttons: List<Pair<String, String>>, timeoutMs: Long, ring: Boolean) {
        val app = context.applicationContext
        alerts.remove(id)
        alerts[id] = Alert(id, title, text, imagePath, buttons)
        val open = PendingIntent.getActivity(
            app,
            nid(id),
            Intent(app, AlertActivity::class.java).putExtra(AlertActivity.EXTRA_ID, id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val b = Notification.Builder(app, channel(app, ring))
            .setSmallIcon(R.drawable.ic_stop)
            .setContentTitle(title)
            .setContentText(text ?: "")
            .setCategory(if (ring) Notification.CATEGORY_CALL else Notification.CATEGORY_ALARM)
            .setFullScreenIntent(open, true)
            .setContentIntent(open)
            .setOngoing(true)
            .setAutoCancel(false)
            .setTimeoutAfter(timeoutMs)
        for ((i, button) in buttons.withIndex()) {
            val pi = PendingIntent.getActivity(
                app,
                nid(id) * 8 + i + 1,
                Intent(app, AlertActivity::class.java).putExtra(AlertActivity.EXTRA_ID, id).putExtra(AlertActivity.EXTRA_ACTION, button.first).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            b.addAction(Notification.Action.Builder(null, button.second, pi).build())
        }
        app.getSystemService(NotificationManager::class.java).notify(nid(id), b.build())
        timeouts.remove(id)?.let { main.removeCallbacks(it) }
        val t = Runnable { dismiss(app, id) }
        timeouts[id] = t
        main.postDelayed(t, timeoutMs)
        // Already open (another alert): show this one.
        activity?.get()?.let { main.post { it.render() } }
    }

    fun action(context: Context, id: String, actionId: String) {
        if (!alerts.containsKey(id)) return
        onAction?.invoke(id, actionId)
        dismiss(context, id)
    }

    /** Closes [id], or every alert when null. */
    fun dismiss(context: Context, id: String?) {
        val ids = if (id == null) alerts.keys.toList() else listOf(id)
        val nm = context.applicationContext.getSystemService(NotificationManager::class.java)
        for (i in ids) {
            alerts.remove(i)
            timeouts.remove(i)?.let { main.removeCallbacks(it) }
            nm.cancel(nid(i))
        }
        main.post { activity?.get()?.render() }
    }
}

/** The alert over the lock screen: no Flutter, so it opens at once and shows nothing else of the app. */
class AlertActivity : Activity() {
    companion object {
        const val EXTRA_ID = "app.rpchat.companion.ALERT_ID"
        const val EXTRA_ACTION = "app.rpchat.companion.ALERT_ACTION"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (handleAction(intent)) return
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        PhoneAlerts.activity = WeakReference(this)
        render()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (!handleAction(intent)) render()
    }

    /** A notification button: report it and go (no screen of our own). */
    private fun handleAction(intent: Intent?): Boolean {
        val id = intent?.getStringExtra(EXTRA_ID) ?: return false
        val action = intent.getStringExtra(EXTRA_ACTION) ?: return false
        PhoneAlerts.action(applicationContext, id, action)
        if (PhoneAlerts.current() == null) finish()
        return true
    }

    fun render() {
        val a = PhoneAlerts.current()
        if (a == null) {
            finish()
            return
        }
        val density = resources.displayMetrics.density
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding((24 * density).toInt(), (48 * density).toInt(), (24 * density).toInt(), (32 * density).toInt())
        }
        a.imagePath?.let { path ->
            BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = 2 })?.let { bmp ->
                root.addView(ImageView(this).apply {
                    setImageBitmap(bmp)
                    scaleType = ImageView.ScaleType.CENTER_CROP
                }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
            }
        }
        root.addView(TextView(this).apply {
            text = a.title
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
            setTypeface(typeface, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(0, (24 * density).toInt(), 0, (8 * density).toInt())
        })
        a.text?.takeIf { it.isNotBlank() }?.let { line ->
            root.addView(TextView(this).apply {
                text = line
                setTextColor(Color.rgb(220, 220, 220))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                gravity = Gravity.CENTER
                setPadding(0, 0, 0, (24 * density).toInt())
            })
        }
        if (a.imagePath == null) root.addView(android.view.View(this), LinearLayout.LayoutParams(1, 0, 1f))
        val row = LinearLayout(this).apply { orientation = if (a.buttons.size > 2) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL }
        for ((id, label) in a.buttons) {
            row.addView(Button(this).apply {
                text = label
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                setOnClickListener { PhoneAlerts.action(applicationContext, a.id, id) }
            }, LinearLayout.LayoutParams(if (a.buttons.size > 2) ViewGroup.LayoutParams.MATCH_PARENT else 0, (64 * density).toInt(), 1f).apply { setMargins(8, 8, 8, 8) })
        }
        if (a.buttons.isEmpty()) {
            row.addView(Button(this).apply {
                text = "OK"
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                setOnClickListener { PhoneAlerts.dismiss(applicationContext, a.id) }
            }, LinearLayout.LayoutParams(0, (64 * density).toInt(), 1f))
        }
        root.addView(row, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        setContentView(root)
    }

    override fun onDestroy() {
        if (PhoneAlerts.activity?.get() === this) PhoneAlerts.activity = null
        super.onDestroy()
    }
}
