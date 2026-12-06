package app.rpchat.companion

import android.Manifest
import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.CalendarContract
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel
import java.util.TimeZone

/**
 * The Dart `PlatformPhoneCalendar`: one local calendar per character in the phone's own calendar
 * app (CalendarContract), holding copies of that character's events. Local calendars belong to
 * no account and are never synced off the phone.
 */
object CalendarChannel {
    private const val ACCOUNT = "Companion"
    private const val REQUEST_CODE = 4711
    private val PERMISSIONS = arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)

    /** The activity on screen, for the permission prompt (set by [MainActivity]). */
    var activity: Activity? = null
    private var pending: MethodChannel.Result? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/calendar").setMethodCallHandler { call, result ->
            try {
                when (call.method) {
                    "permitted" -> result.success(permitted(context))
                    "requestPermission" -> request(context, result)
                    "ensureCalendar" -> result.success(ensureCalendar(context, call.argument<String>("key")!!, call.argument<String>("name")!!))
                    "deleteCalendar" -> {
                        context.contentResolver.delete(asSyncAdapter(CalendarContract.Calendars.CONTENT_URI.buildUpon().appendPath(number(call.argument("calendarId")).toString()).build()), null, null)
                        result.success(null)
                    }
                    "putEvent" -> result.success(putEvent(context, call.arguments as Map<*, *>))
                    "deleteEvent" -> {
                        context.contentResolver.delete(CalendarContract.Events.CONTENT_URI.buildUpon().appendPath(number(call.argument("eventId")).toString()).build(), null, null)
                        result.success(null)
                    }
                    else -> result.notImplemented()
                }
            } catch (e: SecurityException) {
                result.error("PERMISSION_DENIED", "No calendar access", null)
            } catch (e: Exception) {
                result.error("CAPABILITY_FAILED", e.message ?: e.toString(), null)
            }
        }
    }

    private fun permitted(context: Context): Boolean =
        PERMISSIONS.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    private fun request(context: Context, result: MethodChannel.Result) {
        if (permitted(context)) return result.success(true)
        val a = activity ?: return result.success(false)
        pending?.success(false)
        pending = result
        a.requestPermissions(PERMISSIONS, REQUEST_CODE)
    }

    /** From [MainActivity.onRequestPermissionsResult]. */
    fun onPermissionResult(requestCode: Int, grantResults: IntArray) {
        if (requestCode != REQUEST_CODE) return
        val r = pending ?: return
        pending = null
        r.success(grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED })
    }

    private fun number(v: Any?): Long = (v as Number).toLong()

    private fun asSyncAdapter(uri: Uri): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, ACCOUNT)
        .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
        .build()

    private fun ensureCalendar(context: Context, key: String, name: String): Long {
        val resolver = context.contentResolver
        resolver.query(
            CalendarContract.Calendars.CONTENT_URI,
            arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.CALENDAR_DISPLAY_NAME),
            "${CalendarContract.Calendars.ACCOUNT_TYPE} = ? AND ${CalendarContract.Calendars.ACCOUNT_NAME} = ? AND ${CalendarContract.Calendars.NAME} = ?",
            arrayOf(CalendarContract.ACCOUNT_TYPE_LOCAL, ACCOUNT, key),
            null,
        )?.use { c ->
            if (c.moveToFirst()) {
                val id = c.getLong(0)
                if (c.getString(1) != name) {
                    val v = ContentValues().apply { put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, name) }
                    resolver.update(asSyncAdapter(CalendarContract.Calendars.CONTENT_URI.buildUpon().appendPath(id.toString()).build()), v, null, null)
                }
                return id
            }
        }
        val values = ContentValues().apply {
            put(CalendarContract.Calendars.ACCOUNT_NAME, ACCOUNT)
            put(CalendarContract.Calendars.ACCOUNT_TYPE, CalendarContract.ACCOUNT_TYPE_LOCAL)
            put(CalendarContract.Calendars.NAME, key)
            put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, name)
            put(CalendarContract.Calendars.CALENDAR_COLOR, 0xFF8E6BBF.toInt())
            put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
            put(CalendarContract.Calendars.OWNER_ACCOUNT, ACCOUNT)
            put(CalendarContract.Calendars.VISIBLE, 1)
            put(CalendarContract.Calendars.SYNC_EVENTS, 1)
            put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, TimeZone.getDefault().id)
        }
        val uri = resolver.insert(asSyncAdapter(CalendarContract.Calendars.CONTENT_URI), values) ?: throw IllegalStateException("could not create the calendar")
        return uri.lastPathSegment!!.toLong()
    }

    /** Updates the event when it still exists, else inserts it (with a 10-minute alert for timed events). */
    private fun putEvent(context: Context, args: Map<*, *>): Long {
        val resolver = context.contentResolver
        val allDay = args["allDay"] == true
        val values = ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, number(args["calendarId"]))
            put(CalendarContract.Events.TITLE, args["title"] as String)
            put(CalendarContract.Events.DESCRIPTION, args["description"] as String?)
            put(CalendarContract.Events.DTSTART, number(args["start"]))
            put(CalendarContract.Events.DTEND, number(args["end"]))
            put(CalendarContract.Events.ALL_DAY, if (allDay) 1 else 0)
            put(CalendarContract.Events.EVENT_TIMEZONE, if (allDay) "UTC" else TimeZone.getDefault().id)
        }
        val existing = args["eventId"]
        if (existing is Number) {
            val uri = CalendarContract.Events.CONTENT_URI.buildUpon().appendPath(existing.toLong().toString()).build()
            if (resolver.update(uri, values, null, null) > 0) return existing.toLong()
        }
        val uri = resolver.insert(CalendarContract.Events.CONTENT_URI, values) ?: throw IllegalStateException("could not add the event")
        val id = uri.lastPathSegment!!.toLong()
        if (!allDay) {
            val reminder = ContentValues().apply {
                put(CalendarContract.Reminders.EVENT_ID, id)
                put(CalendarContract.Reminders.MINUTES, 10)
                put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
            }
            resolver.insert(CalendarContract.Reminders.CONTENT_URI, reminder)
        }
        return id
    }
}
