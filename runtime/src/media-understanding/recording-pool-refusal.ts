/**
 * What the sender of a voice recording is told when the chat's account pool is why nothing transcribed it: the pool has
 * transcription switched off, it holds no transcriber's account, or it can't be read. Asked in the recording's turn, whose pool it reads.
 * It names that pool to the turn's own person only, and never an account. Undefined for any other cause, which the
 * caller words as the generic failure.
 */
import { readAccountPool } from "../agents/routing/pools-store.js";
import { effectiveTurnUseContext, refusalMayNameAccounts } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import { isMediaUnderstandingSkipError } from "./errors.js";
import { transcriptionPoolLack, transcriptionStoppedPastSeam } from "./recording-transcriber.js";
import {
  recordingTranscriberPoolRefusal,
  recordingTranscriptionOffRefusal,
} from "./recording-transcription-messages.js";

/** For a recording no transcriber was tried on: the Transcription list had no candidate. */
export function emptyChainPoolRefusal(cfg: PlayerOneConfig): string | undefined {
  const lack = transcriptionPoolLack(cfg);
  if (!lack && !transcriptionStoppedPastSeam(cfg)) {
    // Nothing connected could serve in any case, so the pool is not why.
    return undefined;
  }
  // Said before the lack: in a pool with transcription off, adding an account would not transcribe anything.
  return transcriptionOffRefusal() ?? (lack ? recordingTranscriberPoolRefusal(lack) : undefined);
}

/**
 * For a recording whose transcription failed with `error`. Decided on the error and not on the pool alone: the included
 * transcriber can serve a pool that has transcription off, and its own failure is not the pool's.
 */
export function failedTranscriptionPoolRefusal(error: unknown): string | undefined {
  return isMediaUnderstandingSkipError(error) && error.connectionReason === "not-in-pool" && error.lacksKind
    ? transcriptionOffRefusal()
    : undefined;
}

/**
 * The words for the turn's pool when it has transcription switched off; undefined when it is on, cannot be read, or the
 * turn names none (a chat on Default Pool names it).
 */
function transcriptionOffRefusal(): string | undefined {
  const turn = effectiveTurnUseContext(undefined);
  if (!turn.poolId) {
    return undefined;
  }
  let pool: ReturnType<typeof readAccountPool>;
  try {
    pool = readAccountPool(turn.poolId);
  } catch {
    return undefined;
  }
  return pool?.disabledKinds?.transcription === true
    ? recordingTranscriptionOffRefusal(refusalMayNameAccounts(undefined) ? pool.name : undefined)
    : undefined;
}
