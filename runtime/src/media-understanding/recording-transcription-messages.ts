/**
 * What a voice recording's sender and the log are told about its
 * transcription, kept apart from the transcriber so the chat handlers can say
 * it without loading the media stack.
 */

/** What a recording that no provider can transcribe says, naming the setting. */
export const RECORDING_TRANSCRIBER_REFUSAL =
  "No provider can transcribe voice recordings: connect one that transcribes under Admin > Providers, " +
  "or choose one for files on Admin > Voice Models (tools.media.audio.models).";

/** What the sender is told when a recording could not be transcribed. */
export const RECORDING_TRANSCRIPTION_FAILED =
  "Voice transcription failed. Record the message again, then check which provider transcribes voice notes on Admin > Voice Models if it continues.";
