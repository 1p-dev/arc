// Public runtime-facing speech helpers for feature/channel plugins.

export { listSpeechVoices, textToSpeech, textToSpeechTelephony } from "../tts/runtime.js";
// A self-hosted phone line's callers and the voice accounts they may use (T-1207).
export {
  CALLER_TURN_CONTEXT,
  callerTurnContext,
  PHONE_LINE_LISTENING_USE,
  phoneLineVoiceRefusal,
  runInPhoneLineTurn,
} from "../voice/phone-line-voice.js";
// A reply running on a self-hosted phone line: what it starts is paid by the call's pool.
export { holdPhoneLineCall } from "../voice/phone-line-calls.js";
// The account pool a self-hosted phone line pays from.
export {
  PHONE_LINE_FAILURE_TEXT,
  phoneLinePoolNow,
  phoneLinePoolRefusalAfterNoAnswer,
  resolvePhoneLinePool,
  settlePhoneLinePool,
} from "../voice/phone-line-pool.js";
