package app.rpchat.companion

import android.app.Person
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.os.Build
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * Long-lived sharing shortcuts, one per conversation, so Android treats a character's message
 * notifications as conversations (Android 11+): the notification shows the character's picture
 * where the app icon would be, with the app icon as a small badge, and the conversation gets its
 * place in the "Conversations" section. The notification names the shortcut by id
 * (`AndroidNotificationDetails.shortcutId`).
 *
 * `publish { id, name, iconPath? }` answers true when the shortcut is in place; false before
 * Android 11 or when it could not be pushed (the notification then shows as before).
 */
object ConversationChannel {
    /** The avatar is scaled down to this before it goes to the launcher. */
    private const val ICON_PX = 256

    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/conversations").setMethodCallHandler { call, result ->
            when (call.method) {
                "publish" -> {
                    val id = call.argument<String>("id")
                    val name = call.argument<String>("name")
                    if (id.isNullOrEmpty() || name.isNullOrEmpty()) {
                        result.error("INVALID_ARGS", "id and name are required", null)
                    } else {
                        result.success(publish(context.applicationContext, id, name, call.argument<String>("iconPath")))
                    }
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun publish(context: Context, id: String, name: String, iconPath: String?): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
        return try {
            val icon = iconPath?.let(::adaptiveIcon)
            val person = Person.Builder().setName(name).setKey(id).apply { if (icon != null) setIcon(icon) }.build()
            val open = Intent(context, MainActivity::class.java).setAction(Intent.ACTION_VIEW).putExtra("conversation", id)
            val shortcut = ShortcutInfo.Builder(context, id)
                .setShortLabel(name.take(25))
                .setLongLabel(name)
                .setLongLived(true)
                .setPerson(person)
                .setIntent(open)
                .apply { if (icon != null) setIcon(icon) }
                .build()
            context.getSystemService(ShortcutManager::class.java).pushDynamicShortcut(shortcut)
            true
        } catch (_: Exception) {
            false
        }
    }

    /**
     * The avatar, center-cropped to a square that fills the adaptive icon's visible circle (the
     * middle two thirds of the canvas), so the mask does not cut into the face.
     */
    private fun adaptiveIcon(path: String): Icon? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (minOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= ICON_PX) sample *= 2
        val src = BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
        val side = minOf(src.width, src.height)
        val crop = Rect((src.width - side) / 2, (src.height - side) / 2, (src.width + side) / 2, (src.height + side) / 2)
        val inner = ICON_PX * 2 / 3
        val pad = (ICON_PX - inner) / 2
        val out = Bitmap.createBitmap(ICON_PX, ICON_PX, Bitmap.Config.ARGB_8888)
        Canvas(out).drawBitmap(src, crop, Rect(pad, pad, pad + inner, pad + inner), null)
        src.recycle()
        return Icon.createWithAdaptiveBitmap(out)
    }
}
