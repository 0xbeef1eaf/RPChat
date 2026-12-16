package app.rpchat.companion

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.SurfaceTexture
import android.media.AudioAttributes
import android.media.MediaMetadataRetriever
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.TextView
import kotlin.math.abs
import kotlin.random.Random

/**
 * Windows above other apps ("display over other apps"): the `flash` overlay, a flood of them
 * (several at once, each with its own id: a picture or a muted video, placed and sized), and one
 * picture-in-picture player (a clip, with sound or muted, the user can drag and close).
 *
 * - Flood windows never take focus. Click-through ones never take touches either, and stay at 0.8
 *   opacity or below (above that Android 12+ blocks touches to the app underneath); tap-to-close
 *   ones take a tap on themselves only and close.
 * - At most [MAX_WINDOWS] flood windows: a new one closes the oldest.
 * - The PiP window takes touches on itself only (drag it, ✕ closes it); one at a time.
 *
 * Everything runs on the main thread. The foreground service keeps the process alive, so no
 * service of its own is needed. [onClosed] hears every window that went away by itself (tap,
 * time, end of the clip, an error), not the ones [hide] closed.
 */
object OverlayWindow {
    const val MAX_WINDOWS = 10
    private const val MIN_SIDE_DP = 48f

    /** Where a window goes: a named position or x/y (its top-left corner: ≤1 a fraction of the screen, more dp), and its width (≤1: a fraction of the screen width; more: dp). */
    data class Placement(val position: String?, val x: Float?, val y: Float?, val width: Float?)

    private class Win(val id: String, val characterRef: String?, val root: View, val wm: WindowManager, val pip: Boolean) {
        var player: MediaPlayer? = null
        var timeout: Runnable? = null
    }

    private val main = Handler(Looper.getMainLooper())
    private val windows = LinkedHashMap<String, Win>()

    /** A window that closed by itself: its id and why ("click", "timeout", "ended", "error"). */
    var onClosed: ((id: String, reason: String) -> Unit)? = null

    private fun onMain(run: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) run() else main.post(run)
    }

    /**
     * Shows one flood window (or the full-screen flash when [placement] is null and it is not a
     * video). Returns the ids of the windows it closed to stay within [MAX_WINDOWS].
     */
    fun show(
        context: Context,
        id: String,
        characterRef: String?,
        imagePath: String?,
        videoPath: String?,
        text: String?,
        durationMs: Long,
        opacity: Float,
        placement: Placement?,
        tapToClose: Boolean,
        loop: Boolean,
    ): List<String> {
        check(Looper.myLooper() == Looper.getMainLooper())
        close(id, null)
        val evicted = mutableListOf<String>()
        while (windows.values.count { !it.pip } >= MAX_WINDOWS) {
            val oldest = windows.values.first { !it.pip }.id
            close(oldest, null)
            evicted += oldest
        }
        val app = context.applicationContext
        val wm = app.getSystemService(WindowManager::class.java)
        val root = FrameLayout(app)
        val full = placement == null && videoPath == null
        val lp = params(touchable = tapToClose)
        lp.alpha = opacity.coerceIn(0.05f, if (tapToClose) 1f else 0.8f)
        val win = Win(id, characterRef, root, wm, pip = false)
        when {
            videoPath != null -> {
                val (w, h) = size(app, placement ?: Placement("center", null, null, 1f), videoAspect(videoPath))
                place(app, lp, placement, w, h)
                root.addView(videoView(app, win, videoPath, muted = true, loop = loop), FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            }
            imagePath != null -> {
                val bmp = decode(app, imagePath) ?: throw IllegalArgumentException("the picture could not be read")
                if (full) {
                    lp.width = WindowManager.LayoutParams.MATCH_PARENT
                    lp.height = WindowManager.LayoutParams.MATCH_PARENT
                } else {
                    val (w, h) = size(app, placement!!, bmp.height.toFloat() / bmp.width.coerceAtLeast(1))
                    place(app, lp, placement, w, h)
                }
                root.addView(ImageView(app).apply {
                    setImageBitmap(bmp)
                    scaleType = if (full) ImageView.ScaleType.CENTER_CROP else ImageView.ScaleType.FIT_XY
                }, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            }
            else -> {
                lp.width = WindowManager.LayoutParams.MATCH_PARENT
                lp.height = WindowManager.LayoutParams.MATCH_PARENT
                root.setBackgroundColor(Color.BLACK)
                root.addView(TextView(app).apply {
                    this.text = text ?: ""
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 34f)
                    gravity = Gravity.CENTER
                    setPadding(48, 48, 48, 48)
                }, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
            }
        }
        if (tapToClose) root.setOnClickListener { close(id, "click") }
        wm.addView(root, lp)
        windows[id] = win
        val timeout = Runnable { close(id, "timeout") }
        win.timeout = timeout
        main.postDelayed(timeout, durationMs.coerceAtLeast(50))
        return evicted
    }

    /** The picture-in-picture player: replaces the one showing. [durationMs] 0: until closed (or the clip ends without [loop]). */
    @SuppressLint("ClickableViewAccessibility")
    fun showPip(context: Context, id: String, characterRef: String?, videoPath: String, muted: Boolean, loop: Boolean, placement: Placement?) {
        check(Looper.myLooper() == Looper.getMainLooper())
        windows.values.filter { it.pip }.forEach { close(it.id, null) }
        close(id, null)
        val app = context.applicationContext
        val wm = app.getSystemService(WindowManager::class.java)
        val root = FrameLayout(app).apply { setBackgroundColor(Color.BLACK) }
        val lp = params(touchable = true)
        val where = placement ?: Placement("bottom-right", null, null, null)
        val (w, h) = size(app, where.copy(width = where.width ?: 0.4f), videoAspect(videoPath))
        place(app, lp, where, w, h)
        val win = Win(id, characterRef, root, wm, pip = true)
        root.addView(videoView(app, win, videoPath, muted, loop), FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        val density = app.resources.displayMetrics.density
        root.addView(TextView(app).apply {
            this.text = "✕"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            gravity = Gravity.CENTER
            setBackgroundColor(Color.argb(140, 0, 0, 0))
            contentDescription = "Close"
            setOnClickListener { close(id, "click") }
        }, FrameLayout.LayoutParams((36 * density).toInt(), (36 * density).toInt(), Gravity.TOP or Gravity.END))
        // Drag anywhere but the ✕.
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        root.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX
                    downY = e.rawY
                    startX = lp.x
                    startY = lp.y
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val (sw, sh) = screen(app)
                    lp.x = (startX + (e.rawX - downX)).toInt().coerceIn(0, (sw - w).coerceAtLeast(0))
                    lp.y = (startY + (e.rawY - downY)).toInt().coerceIn(0, (sh - h).coerceAtLeast(0))
                    if (abs(e.rawX - downX) + abs(e.rawY - downY) > 0) {
                        try {
                            wm.updateViewLayout(root, lp)
                        } catch (_: Exception) {
                        }
                    }
                    true
                }
                else -> true
            }
        }
        wm.addView(root, lp)
        windows[id] = win
    }

    /** Closes the window [id], every window of [characterRef], or (both null) all of them. No [onClosed]. */
    fun hide(id: String? = null, characterRef: String? = null) = onMain {
        val ids = windows.values.filter { (id == null || it.id == id) && (characterRef == null || it.characterRef == characterRef) }.map { it.id }
        ids.forEach { close(it, null) }
    }

    private fun close(id: String, reason: String?) {
        val win = windows.remove(id) ?: return
        win.timeout?.let { main.removeCallbacks(it) }
        try {
            win.player?.release()
        } catch (_: Exception) {
        }
        win.player = null
        try {
            win.wm.removeView(win.root)
        } catch (_: Exception) {
        }
        if (reason != null) onClosed?.invoke(id, reason)
    }

    private fun params(touchable: Boolean): WindowManager.LayoutParams {
        var flags = WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
        flags = flags or if (touchable) WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL else WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        return WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            flags,
            PixelFormat.TRANSLUCENT,
        ).apply { gravity = Gravity.TOP or Gravity.START }
    }

    private fun screen(context: Context): Pair<Int, Int> {
        if (Build.VERSION.SDK_INT >= 30) {
            val b = context.getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
            return b.width() to b.height()
        }
        val m = context.resources.displayMetrics
        return m.widthPixels to m.heightPixels
    }

    /** Width and height in pixels for [aspect] (height / width), within the screen. */
    private fun size(context: Context, placement: Placement, aspect: Float): Pair<Int, Int> {
        val (sw, sh) = screen(context)
        val density = context.resources.displayMetrics.density
        val wanted = placement.width?.let { if (it <= 1f) it * sw else it * density } ?: (sw * 0.5f)
        val a = if (aspect.isFinite() && aspect > 0f) aspect else 1f
        var w = wanted.coerceIn(MIN_SIDE_DP * density, sw.toFloat())
        var h = w * a
        if (h > sh) {
            h = sh.toFloat()
            w = h / a
        }
        return w.toInt().coerceAtLeast(1) to h.toInt().coerceAtLeast(1)
    }

    private fun place(context: Context, lp: WindowManager.LayoutParams, placement: Placement?, w: Int, h: Int) {
        val (sw, sh) = screen(context)
        val maxX = (sw - w).coerceAtLeast(0)
        val maxY = (sh - h).coerceAtLeast(0)
        lp.width = w
        lp.height = h
        if (placement != null && (placement.x != null || placement.y != null)) {
            val density = context.resources.displayMetrics.density
            fun at(v: Float?, side: Int, max: Int) = when {
                v == null -> max / 2
                v <= 1f -> (v * side).toInt()
                else -> (v * density).toInt()
            }.coerceIn(0, max)
            lp.x = at(placement.x, sw, maxX)
            lp.y = at(placement.y, sh, maxY)
            return
        }
        val (x, y) = when (placement?.position) {
            "center" -> maxX / 2 to maxY / 2
            "top-left" -> 0 to 0
            "top-right" -> maxX to 0
            "bottom-left" -> 0 to maxY
            "bottom-right" -> maxX to maxY
            else -> (if (maxX > 0) Random.nextInt(maxX + 1) else 0) to (if (maxY > 0) Random.nextInt(maxY + 1) else 0)
        }
        lp.x = x
        lp.y = y
    }

    private fun decode(context: Context, path: String): android.graphics.Bitmap? {
        val metrics = context.resources.displayMetrics
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        var sample = 1
        while (bounds.outWidth / (sample * 2) >= metrics.widthPixels && bounds.outHeight / (sample * 2) >= metrics.heightPixels) sample *= 2
        return BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
    }

    /** A clip's height / width as shown (rotation applied); 9/16 when it cannot be read. */
    private fun videoAspect(path: String): Float {
        val r = MediaMetadataRetriever()
        return try {
            r.setDataSource(path)
            val w = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toFloatOrNull() ?: 0f
            val h = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toFloatOrNull() ?: 0f
            val rot = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
            if (w <= 0f || h <= 0f) 9f / 16f else if (rot == 90 || rot == 270) w / h else h / w
        } catch (_: Exception) {
            9f / 16f
        } finally {
            try {
                r.release()
            } catch (_: Exception) {
            }
        }
    }

    /** A TextureView (it takes the window's opacity, unlike a SurfaceView) playing [path]. */
    private fun videoView(context: Context, win: Win, path: String, muted: Boolean, loop: Boolean): TextureView =
        TextureView(context).apply {
            surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                override fun onSurfaceTextureAvailable(st: SurfaceTexture, width: Int, height: Int) {
                    if (windows[win.id] !== win) return
                    try {
                        win.player = MediaPlayer().apply {
                            setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
                            setDataSource(path)
                            setSurface(Surface(st))
                            isLooping = loop
                            if (muted) setVolume(0f, 0f)
                            setOnPreparedListener { it.start() }
                            setOnCompletionListener { if (!loop) close(win.id, "ended") }
                            setOnErrorListener { _, _, _ ->
                                close(win.id, "error")
                                true
                            }
                            prepareAsync()
                        }
                    } catch (_: Exception) {
                        main.post { close(win.id, "error") }
                    }
                }

                override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, width: Int, height: Int) {}

                override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean = true

                override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
            }
        }
}
