package app.rpchat.companion

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.lang.reflect.Method
import java.lang.reflect.Proxy
import java.net.NetworkInterface
import java.util.concurrent.Executors

/**
 * Bridges Flutter's `MobileTailnet` to the embedded userspace Tailnet (`rp_tsnet.aar`, built
 * from `native/rp-tsnet-mobile` via `gomobile bind`).
 *
 * Uses reflection so the Android app compiles cleanly both with and without `rp_tsnet.aar`
 * present in `android/app/libs/`. When the AAR is present, `available` returns `true` and
 * `start` spins up an isolated in-process `tsnet.Server` stored under `filesDir/tsnet` with
 * zero VpnService permission prompt.
 */
object TailnetChannel : EventChannel.StreamHandler {
    private const val TAG = "TailnetChannel"
    private const val METHOD_CHANNEL = "app.rpchat.companion/tailnet"
    private const val EVENT_CHANNEL = "app.rpchat.companion/tailnet-events"

    private val mainHandler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor { r ->
        Thread(r, "rpchat-tailnet").apply { isDaemon = true }
    }
    private var appContext: Context? = null
    private var eventSink: EventChannel.EventSink? = null
    @Volatile
    private var activeDialer: Any? = null

    fun attach(context: Context, messenger: BinaryMessenger) {
        appContext = context.applicationContext
        MethodChannel(messenger, METHOD_CHANNEL).setMethodCallHandler { call, result ->
            handle(call, result)
        }
        EventChannel(messenger, EVENT_CHANNEL).setStreamHandler(this)
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
        eventSink = events
    }

    override fun onCancel(arguments: Any?) {
        eventSink = null
    }

    private fun resolveBindings(): Pair<Class<*>, Class<*>>? {
        val prefixes = listOf("app.rpchat.rptsnet.rptsnet", "rptsnet")
        for (pkg in prefixes) {
            try {
                val cls = Class.forName("$pkg.Rptsnet")
                val listener = Class.forName("$pkg.EventListener")
                return cls to listener
            } catch (_: Throwable) {
                // try next
            }
        }
        return null
    }

    private fun emit(event: Map<String, Any?>) {
        mainHandler.post {
            eventSink?.success(event)
        }
    }

    private fun handle(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "available" -> result.success(resolveBindings() != null)
            "start" -> startDialer(call, result)
            "stop" -> {
                worker.execute {
                    stopActive()
                    mainHandler.post { result.success(null) }
                }
            }
            "openUrl" -> {
                val url = call.argument<String>("url") ?: ""
                val ctx = appContext
                if (url.isEmpty() || ctx == null) {
                    result.success(false)
                } else {
                    try {
                        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        ctx.startActivity(intent)
                        result.success(true)
                    } catch (_: Throwable) {
                        result.success(false)
                    }
                }
            }
            else -> result.notImplemented()
        }
    }

    private fun enumerateInterfacesSpec(): String {
        val sb = StringBuilder()
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return ""
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement() ?: continue
                try {
                    val addrs = nif.interfaceAddresses
                    if (addrs == null || addrs.isEmpty()) continue
                    val cidrs = mutableListOf<String>()
                    for (ia in addrs) {
                        val host = ia.address?.hostAddress ?: continue
                        val cleanHost = host.substringBefore('%')
                        val prefix = ia.networkPrefixLength.toInt()
                        if (prefix > 0) cidrs.add("$cleanHost/$prefix") else cidrs.add(cleanHost)
                    }
                    if (cidrs.isEmpty()) continue
                    val flags = mutableListOf<String>()
                    if (nif.isUp) flags.add("up")
                    if (nif.isLoopback) flags.add("loopback")
                    if (nif.supportsMulticast()) flags.add("multicast")
                    if (nif.isPointToPoint) flags.add("p2p")
                    val mtu = try { nif.mtu } catch (_: Throwable) { 1500 }
                    val index = try { nif.index } catch (_: Throwable) { 0 }
                    sb.append(nif.name)
                        .append('|').append(index)
                        .append('|').append(if (mtu > 0) mtu else 1500)
                        .append('|').append(flags.joinToString(","))
                        .append('|').append(cidrs.joinToString(","))
                        .append('\n')
                } catch (_: Throwable) {
                    // Skip interfaces Android restricts from app UIDs.
                }
            }
        } catch (_: Throwable) {
            // Fall back to Go's androidbin outbound-route synthetic interface.
        }
        return sb.toString()
    }

    private fun handleObjectMethod(proxy: Any, method: Method, args: Array<out Any?>?, label: String): Any? =
        when (method.name) {
            "hashCode" -> System.identityHashCode(proxy)
            "equals" -> proxy === args?.getOrNull(0)
            "toString" -> "$label@${Integer.toHexString(System.identityHashCode(proxy))}"
            else -> null
        }

    private fun setGoSeqContext(ctx: Context) {
        try {
            val seqClass = Class.forName("go.Seq")
            val setContext = seqClass.getMethod("setContext", Context::class.java)
            setContext.invoke(null, ctx)
        } catch (_: Throwable) {
            // Optional depending on gomobile version.
        }
    }

    private fun registerInterfaceProvider(rptsnetClass: Class<*>) {
        try {
            val pkg = rptsnetClass.`package`?.name
                ?: rptsnetClass.name.substringBeforeLast('.', "")
            if (pkg.isEmpty()) return
            val providerInterface = Class.forName("$pkg.InterfaceProvider")
            val proxy = Proxy.newProxyInstance(
                providerInterface.classLoader,
                arrayOf(providerInterface),
            ) { p, method, args ->
                if (method.declaringClass == Any::class.java) {
                    handleObjectMethod(p, method, args, "InterfaceProviderProxy")
                } else if (method.name == "getInterfaces") {
                    enumerateInterfacesSpec()
                } else {
                    null
                }
            }
            val setter = rptsnetClass.getMethod("setInterfacesProvider", providerInterface)
            setter.invoke(null, proxy)
        } catch (err: Throwable) {
            Log.w(TAG, "registerInterfaceProvider failed; falling back to androidbin", err)
        }
    }

    private fun startDialer(call: MethodCall, result: MethodChannel.Result) {
        val ctx = appContext
        val bindings = resolveBindings()
        if (ctx == null || bindings == null) {
            result.error("UNAVAILABLE", "Embedded rp_tsnet.aar is not bundled in this build", null)
            return
        }
        val remote = call.argument<String>("remote") ?: ""
        val hostname = call.argument<String>("hostname") ?: "rpchat-android"
        val controlUrl = call.argument<String>("controlUrl") ?: ""
        val authKey = call.argument<String>("authKey") ?: ""
        if (remote.isEmpty()) {
            result.error("INVALID_ARGUMENT", "remote host:port is required", null)
            return
        }

        val stateDir = File(ctx.filesDir, "tsnet").apply { mkdirs() }.absolutePath
        val (rptsnetClass, listenerInterface) = bindings
        worker.execute {
            stopActive()
            try {
                setGoSeqContext(ctx)
                registerInterfaceProvider(rptsnetClass)
                val proxy = Proxy.newProxyInstance(
                    listenerInterface.classLoader,
                    arrayOf(listenerInterface),
                ) { p, method, args ->
                    if (method.declaringClass == Any::class.java) {
                        handleObjectMethod(p, method, args, "EventListenerProxy")
                    } else {
                        when (method.name) {
                            "onAuthURL" -> {
                                val url = args?.getOrNull(0) as? String ?: ""
                                if (url.isNotEmpty()) emit(mapOf("type" to "auth-url", "url" to url))
                            }
                            "onReady" -> {
                                val localAddr = args?.getOrNull(0) as? String ?: ""
                                val dnsName = args?.getOrNull(1) as? String ?: ""
                                val ipsCsv = args?.getOrNull(2) as? String ?: ""
                                emit(
                                    mapOf(
                                        "type" to "ready",
                                        "localAddr" to localAddr,
                                        "dnsName" to dnsName,
                                        "ips" to if (ipsCsv.isEmpty()) emptyList<String>() else ipsCsv.split(","),
                                    ),
                                )
                            }
                            "onError" -> {
                                val msg = args?.getOrNull(0) as? String ?: "tailnet error"
                                emit(mapOf("type" to "error", "message" to msg))
                            }
                        }
                        null
                    }
                }

                val startMethod = rptsnetClass.getMethod(
                    "startDialer",
                    String::class.java,
                    String::class.java,
                    String::class.java,
                    String::class.java,
                    String::class.java,
                    listenerInterface,
                )
                activeDialer = startMethod.invoke(null, stateDir, hostname, remote, controlUrl, authKey, proxy)
                mainHandler.post { result.success(true) }
            } catch (err: Throwable) {
                val cause = err.cause ?: err
                Log.w(TAG, "Failed to start embedded tailnet", cause)
                mainHandler.post {
                    result.error("TSNET_FAILED", cause.message ?: "Failed to start embedded tailnet", null)
                }
            }
        }
    }

    private fun stopActive() {
        val d = activeDialer ?: return
        activeDialer = null
        try {
            d.javaClass.getMethod("stop").invoke(d)
        } catch (_: Throwable) {
            // best effort
        }
    }
}
