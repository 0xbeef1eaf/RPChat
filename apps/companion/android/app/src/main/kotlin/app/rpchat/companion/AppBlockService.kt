package app.rpchat.companion

import android.accessibilityservice.AccessibilityService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.view.accessibility.AccessibilityEvent
import android.widget.Toast

/**
 * App blocking (`sdk.phone.blockApps`): while a block is on, opening a listed app sends the user
 * to the home screen and shows the character's message. The block lives in preferences so the
 * accessibility service (bound by Android) sees it; it ends at its time, on [clear] (Stop, the
 * safeword, the pack), and never outlives `until`.
 */
object AppBlock {
    private const val PREFS = "app-block"
    private val main = Handler(Looper.getMainLooper())
    private var lastShown = 0L

    /** A blocked app was left: its package. */
    var onBlocked: ((pkg: String) -> Unit)? = null

    fun set(context: Context, packages: Set<String>, until: Long, message: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putStringSet("packages", packages)
            .putLong("until", until)
            .putString("message", message)
            .apply()
    }

    fun clear(context: Context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
    }

    /** The accessibility service is switched on for this app. */
    fun enabled(context: Context): Boolean {
        val want = ComponentName(context, AppBlockService::class.java)
        val list = Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        return list.split(':').any { ComponentName.unflattenFromString(it) == want }
    }

    fun check(service: AccessibilityService, pkg: String) {
        val prefs = service.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val until = prefs.getLong("until", 0)
        if (until == 0L) return
        if (System.currentTimeMillis() >= until) {
            clear(service)
            return
        }
        if (pkg == service.packageName || pkg !in prefs.getStringSet("packages", emptySet()).orEmpty()) return
        service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_HOME)
        val now = System.currentTimeMillis()
        // One message per escape attempt, not one per window event.
        if (now - lastShown > 1500) {
            lastShown = now
            val message = prefs.getString("message", "").orEmpty().ifBlank { "Not now." }
            main.post { Toast.makeText(service.applicationContext, message, Toast.LENGTH_LONG).show() }
            onBlocked?.invoke(pkg)
        }
    }
}

class AppBlockService : AccessibilityService() {
    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        AppBlock.check(this, pkg)
    }

    override fun onInterrupt() {}
}
