package expo.modules.t3voicetranscription

internal class VoiceTranscriptionException(
  val code: String,
  message: String,
  cause: Throwable? = null
) : Exception(message, cause)

internal inline fun requireCompleteAudio(condition: Boolean, message: () -> String) {
  if (!condition) throw VoiceTranscriptionException("incomplete-audio", message())
}
