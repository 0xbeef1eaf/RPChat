package app.rpchat.companion

import android.content.Context
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.embedding.engine.FlutterEngineCache
import io.flutter.embedding.engine.dart.DartExecutor

/** The one Flutter engine of the process, running `main()` from lib/main.dart. */
object CompanionEngine {
    const val ID = "main"

    @Synchronized
    fun ensure(context: Context): FlutterEngine {
        FlutterEngineCache.getInstance().get(ID)?.let { return it }
        val app = context.applicationContext
        val engine = FlutterEngine(app)
        DeviceChannel.attach(app, engine.dartExecutor.binaryMessenger)
        GeofenceChannel.attach(app, engine.dartExecutor.binaryMessenger)
        SensorsChannel.attach(app, engine.dartExecutor.binaryMessenger)
        CalendarChannel.attach(app, engine.dartExecutor.binaryMessenger)
        PhoneChannel.attach(app, engine.dartExecutor.binaryMessenger)
        ExtrasChannel.attach(app, engine.dartExecutor.binaryMessenger)
        MediaRemoteChannel.attach(app, engine.dartExecutor.binaryMessenger)
        WidgetChannel.attach(app, engine.dartExecutor.binaryMessenger)
        SpeechChannel.attach(app, engine.dartExecutor.binaryMessenger)
        GuardChannel.attach(app, engine.dartExecutor.binaryMessenger)
        TailnetChannel.attach(app, engine.dartExecutor.binaryMessenger)
        UpdateChannel.attach(app, engine.dartExecutor.binaryMessenger)
        ConversationChannel.attach(app, engine.dartExecutor.binaryMessenger)
        PrivacyChannel.attach(app, engine.dartExecutor.binaryMessenger)
        VolumeKeysChannel.attach(engine.dartExecutor.binaryMessenger)
        HoldOrientationChannel.attach(app, engine.dartExecutor.binaryMessenger)
        engine.dartExecutor.executeDartEntrypoint(DartExecutor.DartEntrypoint.createDefault())
        FlutterEngineCache.getInstance().put(ID, engine)
        return engine
    }
}
