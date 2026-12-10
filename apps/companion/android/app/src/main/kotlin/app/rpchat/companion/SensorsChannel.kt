package app.rpchat.companion

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.service.notification.StatusBarNotification
import com.google.android.gms.location.ActivityRecognition
import com.google.android.gms.location.ActivityTransition
import com.google.android.gms.location.ActivityTransitionRequest
import com.google.android.gms.location.DetectedActivity
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel
import java.lang.ref.WeakReference

/**
 * The Dart `PlatformSensorBridge`: activity recognition transitions (driving), the audio mode (on a
 * call) and the audio outputs (headphones).
 *
 * On a call comes from the audio mode, not the telephony call state: `READ_PHONE_STATE` is a
 * dangerous permission, and the call state misses VoIP calls (Signal, WhatsApp, Meet), which the
 * audio mode (`MODE_IN_COMMUNICATION`) covers. The audio mode needs no permission at all.
 */
object SensorsChannel {
    private const val REQUEST_ACTIVITY = 0x5e5
    private const val ACTION_TRANSITION = "app.rpchat.companion.ACTIVITY_TRANSITION"
    private const val POLL_MS = 3000L

    @SuppressLint("InlinedApi")
    private val callModes = setOf(
        AudioManager.MODE_IN_CALL,
        AudioManager.MODE_IN_COMMUNICATION,
        AudioManager.MODE_CALL_SCREENING,
        AudioManager.MODE_CALL_REDIRECT,
        AudioManager.MODE_COMMUNICATION_REDIRECT,
    )

    @SuppressLint("InlinedApi")
    private val headphoneTypes = setOf(
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_HEARING_AID,
        AudioDeviceInfo.TYPE_BLE_HEADSET,
        AudioDeviceInfo.TYPE_BLE_BROADCAST,
    )

    /** The activity the UI runs in, for the permission prompt. Set by [MainActivity]. */
    var activity: WeakReference<Activity>? = null
    private var pendingPermission: MethodChannel.Result? = null

    /** The last activity transition seen since the process started ("vehicle", "bicycle", "other"). */
    private var lastActivity: String? = null
    private var activityListener: ((Map<String, Any>) -> Unit)? = null
    private var mediaMonitor: MediaPlaybackMonitor? = null
    private var notificationMonitor: PhoneNotificationMonitor? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        val audio = context.getSystemService(AudioManager::class.java)
        val media = MediaPlaybackMonitor(context).also { mediaMonitor = it }
        val notif = PhoneNotificationMonitor(context).also { notificationMonitor = it }
        MethodChannel(messenger, "app.rpchat.companion/sensors").setMethodCallHandler { call, result ->
            when (call.method) {
                "state" -> result.success(
                    mapOf(
                        "onCall" to onCall(audio),
                        "headphones" to headphones(audio),
                        "activity" to lastActivity,
                        "nowPlaying" to media.current(),
                    ),
                )
                "activityPermitted" -> result.success(activityPermitted(context))
                "requestActivityPermission" -> requestActivityPermission(context, result)
                "setActivityUpdates" -> setActivityUpdates(context, call.argument<Boolean>("on") == true, result)
                "mediaPermitted" -> result.success(media.permitted())
                "openMediaSettings" -> {
                    media.openSettings()
                    result.success(null)
                }
                "setMediaUpdates" -> result.success(media.setEnabled(call.argument<Boolean>("on") == true))
                "notificationsPermitted" -> result.success(notif.permitted())
                "openNotificationSettings" -> {
                    notif.openSettings()
                    result.success(null)
                }
                "setNotificationUpdates" -> result.success(notif.setEnabled(call.argument<Boolean>("on") == true))
                "activeNotifications" -> result.success(notif.active())
                else -> result.notImplemented()
            }
        }

        EventChannel(messenger, "app.rpchat.companion/sensor-events").setStreamHandler(object : EventChannel.StreamHandler {
            private val main = Handler(Looper.getMainLooper())
            private var lastCall: Boolean? = null
            private var lastHeadphones: Boolean? = null
            private var deviceCallback: AudioDeviceCallback? = null
            private var modeListener: AudioManager.OnModeChangedListener? = null
            private var poll: Runnable? = null

            override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
                activityListener = { events.success(it) }
                media.setListener { now -> events.success(mapOf("type" to "media", "nowPlaying" to now)) }
                notif.setListener { n -> events.success(mapOf("type" to "notification", "notification" to n)) }
                notif.setRemovedListener { n -> events.success(mapOf("type" to "notification-removed", "notification" to n)) }
                val checkCall = {
                    val now = onCall(audio)
                    if (now != lastCall) {
                        lastCall = now
                        events.success(mapOf("type" to "call", "on" to now))
                    }
                }
                val checkHeadphones = {
                    val now = headphones(audio)
                    if (now != lastHeadphones) {
                        lastHeadphones = now
                        events.success(mapOf("type" to "headphones", "on" to now))
                    }
                }
                lastCall = onCall(audio)
                lastHeadphones = headphones(audio)
                deviceCallback = object : AudioDeviceCallback() {
                    override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>?) = checkHeadphones()
                    override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>?) = checkHeadphones()
                }.also { audio.registerAudioDeviceCallback(it, main) }
                if (Build.VERSION.SDK_INT >= 31) {
                    modeListener = AudioManager.OnModeChangedListener { checkCall() }
                        .also { audio.addOnModeChangedListener(context.mainExecutor, it) }
                } else {
                    // No mode listener before Android 12: look every few seconds while Dart listens.
                    poll = object : Runnable {
                        override fun run() {
                            checkCall()
                            main.postDelayed(this, POLL_MS)
                        }
                    }.also { main.postDelayed(it, POLL_MS) }
                }
            }

            override fun onCancel(arguments: Any?) {
                activityListener = null
                media.setListener(null)
                notif.setListener(null)
                notif.setRemovedListener(null)
                deviceCallback?.let { audio.unregisterAudioDeviceCallback(it) }
                deviceCallback = null
                if (Build.VERSION.SDK_INT >= 31) modeListener?.let { audio.removeOnModeChangedListener(it) }
                modeListener = null
                poll?.let { main.removeCallbacks(it) }
                poll = null
            }
        })
    }

    private fun onCall(audio: AudioManager): Boolean = audio.mode in callModes

    private fun headphones(audio: AudioManager): Boolean =
        audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { it.type in headphoneTypes }

    /** Before Android 10 the permission is granted at install. */
    private fun activityPermitted(context: Context): Boolean =
        Build.VERSION.SDK_INT < 29 ||
            context.checkSelfPermission(Manifest.permission.ACTIVITY_RECOGNITION) == PackageManager.PERMISSION_GRANTED

    private fun requestActivityPermission(context: Context, result: MethodChannel.Result) {
        if (activityPermitted(context)) return result.success(true)
        val a = activity?.get()
        if (a == null || pendingPermission != null) return result.success(false)
        pendingPermission = result
        a.requestPermissions(arrayOf(Manifest.permission.ACTIVITY_RECOGNITION), REQUEST_ACTIVITY)
    }

    /** From [MainActivity.onRequestPermissionsResult]. */
    fun onPermissionResult(requestCode: Int, grantResults: IntArray) {
        if (requestCode != REQUEST_ACTIVITY) return
        val r = pendingPermission ?: return
        pendingPermission = null
        r.success(grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED)
    }

    private fun transitionIntent(context: Context): PendingIntent {
        val intent = Intent(context, ActivityTransitionReceiver::class.java).setAction(ACTION_TRANSITION)
        // Mutable: Play services fills in the result.
        return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
    }

    @SuppressLint("MissingPermission")
    private fun setActivityUpdates(context: Context, on: Boolean, result: MethodChannel.Result) {
        val client = ActivityRecognition.getClient(context)
        try {
            if (!on) {
                client.removeActivityTransitionUpdates(transitionIntent(context))
                    .addOnCompleteListener { result.success(false) }
                return
            }
            if (!activityPermitted(context)) return result.success(false)
            val types = listOf(
                DetectedActivity.IN_VEHICLE,
                DetectedActivity.ON_BICYCLE,
                DetectedActivity.WALKING,
                DetectedActivity.RUNNING,
                DetectedActivity.STILL,
            )
            val transitions = types.flatMap { type ->
                listOf(ActivityTransition.ACTIVITY_TRANSITION_ENTER, ActivityTransition.ACTIVITY_TRANSITION_EXIT).map { t ->
                    ActivityTransition.Builder().setActivityType(type).setActivityTransition(t).build()
                }
            }
            client.requestActivityTransitionUpdates(ActivityTransitionRequest(transitions), transitionIntent(context))
                .addOnSuccessListener { result.success(true) }
                .addOnFailureListener { result.success(false) }
        } catch (e: Exception) {
            // No Play services, or the permission went away.
            result.success(false)
        }
    }

    /** From [MediaNotificationListener], when notification access is granted or revoked. */
    fun onMediaAccessChanged() {
        mediaMonitor?.refreshAccess()
    }

    /** From [MediaNotificationListener], when another app posts a notification. */
    fun onNotificationPosted(sbn: StatusBarNotification) {
        notificationMonitor?.onPosted(sbn)
    }

    /** From [MediaNotificationListener], when a notification is dismissed or cleared. */
    fun onNotificationRemoved(sbn: StatusBarNotification, reason: Int) {
        notificationMonitor?.onRemoved(sbn, reason)
    }

    /** From [ActivityTransitionReceiver], on the main thread. */
    fun onTransition(activityType: Int, entering: Boolean) {
        val name = when (activityType) {
            DetectedActivity.IN_VEHICLE -> "vehicle"
            DetectedActivity.ON_BICYCLE -> "bicycle"
            else -> "other"
        }
        if (entering) lastActivity = name else if (lastActivity == name) lastActivity = "other"
        activityListener?.invoke(mapOf("type" to "activity", "activity" to name, "entering" to entering))
    }
}
