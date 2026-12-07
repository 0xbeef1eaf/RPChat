package app.rpchat.companion

import android.content.Context
import android.media.AudioAttributes
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

/**
 * The Dart `PlatformSpeech`: the phone's own text to speech, for the lock's "clear memory" step
 * (numbers read aloud). `speak` answers when the text has been read, or false when there is no
 * voice. The engine starts on first use and stays.
 */
object SpeechChannel {
    private val main = Handler(Looper.getMainLooper())
    private var tts: TextToSpeech? = null
    private var ready: Boolean? = null
    private val waitingForInit = mutableListOf<() -> Unit>()
    private val pending = mutableMapOf<String, MethodChannel.Result>()
    private var next = 0

    fun attach(context: Context, messenger: BinaryMessenger) {
        MethodChannel(messenger, "app.rpchat.companion/speech").setMethodCallHandler { call, result ->
            when (call.method) {
                "speak" -> speak(context, call.argument<String>("text") ?: "", result)
                "stop" -> {
                    tts?.stop()
                    finishAll(false)
                    result.success(null)
                }
                else -> result.notImplemented()
            }
        }
    }

    private fun speak(context: Context, text: String, result: MethodChannel.Result) {
        withEngine(context) { engine ->
            if (engine == null || text.isBlank()) {
                result.success(false)
                return@withEngine
            }
            val id = "u${next++}"
            pending[id] = result
            if (engine.speak(text, TextToSpeech.QUEUE_ADD, Bundle(), id) != TextToSpeech.SUCCESS) finish(id, false)
            // Never leave Dart waiting on an engine that went quiet.
            main.postDelayed({ finish(id, false) }, 15_000)
        }
    }

    private fun withEngine(context: Context, use: (TextToSpeech?) -> Unit) {
        when (ready) {
            true -> use(tts)
            false -> use(null)
            null -> {
                waitingForInit.add { use(if (ready == true) tts else null) }
                if (tts != null) return
                tts = TextToSpeech(context.applicationContext) { status ->
                    main.post {
                        ready = status == TextToSpeech.SUCCESS
                        tts?.setAudioAttributes(
                            AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_MEDIA)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build(),
                        )
                        tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                            override fun onStart(utteranceId: String?) {}
                            override fun onDone(utteranceId: String?) {
                                main.post { utteranceId?.let { finish(it, true) } }
                            }
                            @Deprecated("Deprecated in Java")
                            override fun onError(utteranceId: String?) {
                                main.post { utteranceId?.let { finish(it, false) } }
                            }
                            override fun onStop(utteranceId: String?, interrupted: Boolean) {
                                main.post { utteranceId?.let { finish(it, false) } }
                            }
                        })
                        val waiting = waitingForInit.toList()
                        waitingForInit.clear()
                        waiting.forEach { it() }
                    }
                }
            }
        }
    }

    private fun finish(id: String, ok: Boolean) {
        pending.remove(id)?.success(ok)
    }

    private fun finishAll(ok: Boolean) {
        val all = pending.values.toList()
        pending.clear()
        all.forEach { it.success(ok) }
    }
}
