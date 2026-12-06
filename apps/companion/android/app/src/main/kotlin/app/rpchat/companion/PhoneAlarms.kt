package app.rpchat.companion

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager

/**
 * One-off alarms the desktop set (`alarm.set`). `AlarmManager.setAlarmClock` wakes the phone
 * at the time even in Doze and shows the alarm icon; this app rings it with an insistent
 * notification on an alarm channel. Kept in preferences so a reboot sets them again.
 */
object PhoneAlarms {
    private const val PREFS = "alarms"
    private const val CHANNEL = "alarms"
    const val NOTIFICATION_ID = 7
    const val ACTION_RING = "app.rpchat.companion.ALARM_RING"
    const val ACTION_SILENCE = "app.rpchat.companion.ALARM_SILENCE"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun set(context: Context, id: Int, at: Long, label: String) {
        prefs(context).edit().putString(id.toString(), "$at|$label").apply()
        arm(context, id, at, label)
    }

    private fun arm(context: Context, id: Int, at: Long, label: String) {
        val am = context.getSystemService(AlarmManager::class.java)
        val show = PendingIntent.getActivity(
            context, id, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        am.setAlarmClock(AlarmManager.AlarmClockInfo(at, show), ring(context, id, label))
    }

    private fun ring(context: Context, id: Int, label: String): PendingIntent = PendingIntent.getBroadcast(
        context,
        id,
        Intent(context, AlarmReceiver::class.java).setAction(ACTION_RING).putExtra("id", id).putExtra("label", label),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )

    fun cancel(context: Context, id: Int) {
        val label = prefs(context).getString(id.toString(), null)?.substringAfter('|') ?: "Alarm"
        prefs(context).edit().remove(id.toString()).apply()
        context.getSystemService(AlarmManager::class.java).cancel(ring(context, id, label))
    }

    fun silence(context: Context) {
        context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }

    /** After a reboot or an update: set the ones still ahead again, drop the rest. */
    fun rearm(context: Context) {
        val now = System.currentTimeMillis()
        val p = prefs(context)
        for ((key, value) in p.all) {
            val s = value as? String ?: continue
            val at = s.substringBefore('|').toLongOrNull() ?: continue
            val id = key.toIntOrNull() ?: continue
            if (at <= now) p.edit().remove(key).apply() else arm(context, id, at, s.substringAfter('|'))
        }
    }

    fun onRing(context: Context, id: Int, label: String) {
        prefs(context).edit().remove(id.toString()).apply()
        val nm = context.getSystemService(NotificationManager::class.java)
        val alarmSound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
        val channel = NotificationChannel(CHANNEL, "Alarms", NotificationManager.IMPORTANCE_HIGH).apply {
            setSound(alarmSound, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
            enableVibration(true)
        }
        nm.createNotificationChannel(channel)
        val silence = PendingIntent.getBroadcast(
            context, 0, Intent(context, AlarmReceiver::class.java).setAction(ACTION_SILENCE), PendingIntent.FLAG_IMMUTABLE,
        )
        val open = PendingIntent.getActivity(context, id, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_companion)
            .setContentTitle(label)
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setDeleteIntent(silence)
            .addAction(Notification.Action.Builder(null, "Stop alarm", silence).build())
            .setTimeoutAfter(10 * 60_000L)
            .build()
        n.flags = n.flags or Notification.FLAG_INSISTENT
        nm.notify(NOTIFICATION_ID, n)
    }
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            PhoneAlarms.ACTION_RING -> PhoneAlarms.onRing(context, intent.getIntExtra("id", 0), intent.getStringExtra("label") ?: "Alarm")
            PhoneAlarms.ACTION_SILENCE -> PhoneAlarms.silence(context)
        }
    }
}
