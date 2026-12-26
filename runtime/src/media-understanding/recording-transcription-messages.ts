/**
 * What a voice recording's sender and the log are told about its
 * transcription, kept apart from the transcriber so the chat handlers can say
 * it without loading the media stack.
 */

/** What a recording that no provider can transcribe says, naming the page. */
export const RECORDING_TRANSCRIBER_REFUSAL =
  "No provider can transcribe voice recordings: connect one that transcribes under Accounts & Pools, " +
  "or put one in the routable Voice notes list on Admin > Voice > Services.";

/** What the sender is told when a recording could not be transcribed. */
export const RECORDING_TRANSCRIPTION_FAILED =
  "Voice transcription failed. Record the message again, then check which provider transcribes voice notes on Admin > Voice > Services if it continues.";

/** Why the chat's account pool is the reason nothing transcribes: its name, or its own sentence. */
export type TranscriptionPoolLack = { poolName?: string; message?: string };

/**
 * What a recording says when nothing transcribes it because the chat's account pool holds none of the transcribers'
 * accounts (the provider access seam's `not-in-pool`). `poolName` is the field the seam sets for the turn's own person
 * only, so it names the chat's own pool and nothing else: no account, no other pool. With none (an outsider's turn, or a
 * pool with no name) the reason only. A pool that can't be read, or has transcription switched off, says so instead
 * (`message`).
 */
export function recordingTranscriberPoolRefusal(lack: TranscriptionPoolLack | undefined): string {
  if (lack?.message) {
    return lack.message;
  }
  const name = lack?.poolName?.trim();
  return name
    ? `This chat's pool ${name} has no voice account that transcribes recordings. Switch the chat's pool, or add one to ${name}.`
    : "This chat's account pool has no voice account that transcribes recordings.";
}

/**
 * What a recording says when the chat's account pool has transcription switched off. `poolName` is given for the turn's
 * own person only: without it, the reason alone, with nothing to switch.
 */
export function recordingTranscriptionOffRefusal(poolName: string | undefined): string {
  const name = poolName?.trim();
  return name
    ? `This chat's pool ${name} has transcription switched off. Switch the chat's pool, or switch Transcription on for ${name} under Advanced on Admin > Accounts & Pools.`
    : "This chat's account pool has transcription switched off.";
}
