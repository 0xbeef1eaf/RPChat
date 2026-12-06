package app.rpchat.companion

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.PixelFormat
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView

/**
 * The `flash` overlay: a window above other apps for a few seconds ("display over other apps").
 * It never takes focus or touches. The foreground service already keeps the process alive, so
 * no service of its own is needed. Above 0.8 opacity Android 12+ would block touches to the app
 * underneath, so the window stays at 0.8 or below.
 */
object OverlayWindow {
    private val main = Handler(Looper.getMainLooper())
    private var view: View? = null
    private var wm: WindowManager? = null
    private val hideNow = Runnable { hide() }

    fun show(context: Context, imagePath: String?, text: String?, durationMs: Long, opacity: Float) {
        main.post {
            hide()
            val app = context.applicationContext
            val windows = app.getSystemService(WindowManager::class.java)
            val root = FrameLayout(app)
            if (imagePath != null) {
                val metrics = app.resources.displayMetrics
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(imagePath, bounds)
                var sample = 1
                while (bounds.outWidth / (sample * 2) >= metrics.widthPixels && bounds.outHeight / (sample * 2) >= metrics.heightPixels) sample *= 2
                val bmp = BitmapFactory.decodeFile(imagePath, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return@post
                root.addView(ImageView(app).apply {
                    setImageBitmap(bmp)
                    scaleType = ImageView.ScaleType.CENTER_CROP
                }, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            } else {
                root.setBackgroundColor(Color.BLACK)
                root.addView(TextView(app).apply {
                    this.text = text ?: ""
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 34f)
                    gravity = Gravity.CENTER
                    setPadding(48, 48, 48, 48)
                }, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            }
            val lp = WindowManager.LayoutParams(
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.MATCH_PARENT,
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                    WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
                PixelFormat.TRANSLUCENT,
            ).apply { alpha = opacity.coerceIn(0.05f, 0.8f) }
            windows.addView(root, lp)
            view = root
            wm = windows
            main.postDelayed(hideNow, durationMs.coerceIn(50, 5000))
        }
    }

    fun hide() {
        val run = Runnable {
            main.removeCallbacks(hideNow)
            view?.let { v -> try { wm?.removeView(v) } catch (e: Exception) { } }
            view = null
            wm = null
        }
        if (Looper.myLooper() == Looper.getMainLooper()) run.run() else main.post(run)
    }
}
