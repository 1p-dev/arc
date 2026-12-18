// Public runtime-facing speech helpers for feature/channel plugins.

export { listSpeechVoices, textToSpeech, textToSpeechTelephony } from "../tts/runtime.js";
// A self-hosted phone line's callers and the voice accounts they may use (T-1207).
export { CALLER_TURN_CONTEXT, phoneLineVoiceRefusal, resolvePhoneLinePool } from "../voice/phone-line-voice.js";
