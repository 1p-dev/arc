import type { AccountPoolRefusal, CallRecord } from "../types.js";
import type { CallManagerContext } from "./context.js";
import { endCall } from "./outbound.js";
import { addTranscriptEntry, isRefusedByPool, refusalRecord } from "./state.js";
import { persistCallRecord } from "./store.js";

/** Long enough for the sentence to be heard to its end. */
export const CLOSING_SENTENCE_MS = 8_000;

/** The line's pool can't answer: keep why on the call's record, tell the caller in one sentence, and end the call. */
export async function endCallRefusedByPool(
  ctx: CallManagerContext,
  call: CallRecord,
  refusal: AccountPoolRefusal,
  sentence: string,
): Promise<void> {
  if (isRefusedByPool(call)) {
    return;
  }
  call.metadata = { ...call.metadata, accountPoolRefusal: refusalRecord(refusal) };
  persistCallRecord(ctx.storePath, call);
  const { provider } = ctx;
  if (!provider || !call.providerCallId || !ctx.activeCalls.has(call.callId)) {
    return;
  }
  const input = {
    callId: call.callId,
    providerCallId: call.providerCallId,
    text: sentence,
    voice: ctx.config.tts?.openai?.voice,
  };
  try {
    await (provider.playClosingSentence ? provider.playClosingSentence(input) : provider.playTts(input));
    addTranscriptEntry(call, "bot", sentence);
    persistCallRecord(ctx.storePath, call);
  } catch (err) {
    console.warn(
      `[voice-call] Could not say the closing sentence on call ${call.callId}:`,
      err instanceof Error ? err.message : err,
    );
    await endCall(ctx, call.callId);
    return;
  }
  const timer = setTimeout(() => void endCall(ctx, call.callId), CLOSING_SENTENCE_MS);
  timer.unref?.();
}
