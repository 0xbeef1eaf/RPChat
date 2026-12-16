package app.rpchat.companion

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.WindowManager
import java.io.File

/**
 * `sdk.phone.screenshot()`: one picture of the screen through MediaProjection. Android asks the
 * user every time ([ScreenshotActivity]); declining fails the call. The projection lives in a
 * foreground service of its own ([ScreenCaptureService], Android 14 wants one) and stops after
 * the one frame.
 */
object Screenshot {
    private val main = Handler(Looper.getMainLooper())
    private var pending: ((String?, String?) -> Unit)? = null
    private val giveUp = Runnable { finish(null, "the screen capture prompt could not be opened: open the app (or allow \"Display over other apps\") and try again") }

    fun take(context: Context, done: (path: String?, error: String?) -> Unit) {
        if (pending != null) {
            done(null, "a screenshot is being taken already")
            return
        }
        pending = done
        val app = context.applicationContext
        // From the background Android starts the prompt only with "Display over other apps".
        main.postDelayed(giveUp, 15_000)
        app.startActivity(Intent(app, ScreenshotActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }

    /** The prompt opened: give the user time to answer. */
    fun prompted() {
        main.removeCallbacks(giveUp)
        main.postDelayed(giveUp, 120_000)
    }

    fun finish(path: String?, error: String?) {
        main.removeCallbacks(giveUp)
        val p = pending ?: return
        pending = null
        p(path, error)
    }
}

/** Shows Android's "start recording or casting?" prompt, and hands its answer to the service. */
class ScreenshotActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) return
        Screenshot.prompted()
        val mpm = getSystemService(MediaProjectionManager::class.java)
        @Suppress("DEPRECATION")
        startActivityForResult(mpm.createScreenCaptureIntent(), 1)
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (resultCode != RESULT_OK || data == null) {
            Screenshot.finish(null, "declined")
        } else {
            val i = Intent(this, ScreenCaptureService::class.java).putExtra(ScreenCaptureService.EXTRA_CODE, resultCode).putExtra(ScreenCaptureService.EXTRA_DATA, data)
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i) else startService(i)
        }
        finish()
        @Suppress("DEPRECATION")
        overridePendingTransition(0, 0)
    }
}

class ScreenCaptureService : Service() {
    companion object {
        const val EXTRA_CODE = "code"
        const val EXTRA_DATA = "data"
        private const val CHANNEL = "screen-capture"
        private const val NOTIFICATION = 0x5c5c
    }

    private val main = Handler(Looper.getMainLooper())
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var done = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL) == null) nm.createNotificationChannel(NotificationChannel(CHANNEL, "Screenshots", NotificationManager.IMPORTANCE_LOW))
        val n = Notification.Builder(this, CHANNEL).setSmallIcon(R.drawable.ic_stop).setContentTitle("Taking a screenshot").build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION) else startForeground(NOTIFICATION, n)
        val data = if (Build.VERSION.SDK_INT >= 33) intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java) else {
            @Suppress("DEPRECATION")
            intent?.getParcelableExtra(EXTRA_DATA)
        }
        if (data == null) {
            end(null, "no permission to capture the screen")
            return START_NOT_STICKY
        }
        try {
            capture(intent!!.getIntExtra(EXTRA_CODE, 0), data)
        } catch (e: Exception) {
            end(null, "the screen could not be captured: ${e.message}")
        }
        return START_NOT_STICKY
    }

    private fun capture(code: Int, data: Intent) {
        val mpm = getSystemService(MediaProjectionManager::class.java)
        val p = mpm.getMediaProjection(code, data) ?: throw IllegalStateException("no projection")
        projection = p
        p.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                end(null, "the capture was stopped")
            }
        }, main)
        val wm = getSystemService(WindowManager::class.java)
        val (w, h) = if (Build.VERSION.SDK_INT >= 30) wm.maximumWindowMetrics.bounds.let { it.width() to it.height() } else resources.displayMetrics.let { it.widthPixels to it.heightPixels }
        val dpi = resources.displayMetrics.densityDpi
        val r = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 2)
        reader = r
        display = p.createVirtualDisplay("rpchat-screenshot", w, h, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, r.surface, null, main)
        // Let the prompt fade away before the frame that counts.
        main.postDelayed({ grab(w, h) }, 700)
        main.postDelayed({ end(null, "no frame came from the screen") }, 8000)
    }

    private fun grab(w: Int, h: Int) {
        if (done) return
        val image = reader?.acquireLatestImage()
        if (image == null) {
            main.postDelayed({ grab(w, h) }, 200)
            return
        }
        try {
            val plane = image.planes[0]
            val rowPadding = plane.rowStride - plane.pixelStride * w
            val bmp = Bitmap.createBitmap(w + rowPadding / plane.pixelStride, h, Bitmap.Config.ARGB_8888)
            bmp.copyPixelsFromBuffer(plane.buffer)
            val cropped = Bitmap.createBitmap(bmp, 0, 0, w, h)
            val file = File(cacheDir, "screenshot-${System.currentTimeMillis()}.png")
            file.outputStream().use { cropped.compress(Bitmap.CompressFormat.PNG, 100, it) }
            end(file.path, null)
        } catch (e: Exception) {
            end(null, "the screen could not be saved: ${e.message}")
        } finally {
            image.close()
        }
    }

    private fun end(path: String?, error: String?) {
        if (done) return
        done = true
        main.removeCallbacksAndMessages(null)
        try {
            display?.release()
        } catch (_: Exception) {
        }
        try {
            reader?.close()
        } catch (_: Exception) {
        }
        try {
            projection?.stop()
        } catch (_: Exception) {
        }
        Screenshot.finish(path, error)
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        stopSelf()
    }
}
