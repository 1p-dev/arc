import type { StreamFn } from "@earendil-works/pi-agent-core";
import { isLikelyContextOverflowError } from "../../pi-embedded-helpers.js";

/**
 * The attempt's guard against sending again a request the provider refused as
 * too long.
 *
 * Nothing in an attempt shrinks the history, so once a reply ends in a refusal
 * for size, every later call of the attempt would be refused too. Yet a message
 * queued during the call makes Pi (agent-session's post-run check) and
 * `continue-agent-run.ts` send the whole history again to deliver it: on the
 * dev host that second refusal held overflow recovery back by a full call.
 * Each later call is answered with a copy of the refusal and never reaches the
 * provider. The queued message still lands in the transcript, and the turn
 * resumed after compaction carries it to the model.
 *
 * The compaction call the attempt makes after a refusal sends less than the
 * refused request (`compaction-cache-call.ts`), so it passes while `passes()`
 * is true.
 *
 * Its own module so that the real-pi tests run a session behind the guard the
 * attempt installs (`queue-handle.real-pi.test.ts`).
 */
export function guardStreamAfterRefusalForSize(inner: StreamFn, params: { passes: () => boolean }): StreamFn {
  let refusal: RefusalMessage | undefined;
  return async (model, context, options) => {
    if (params.passes()) {
      return await inner(model, context, options);
    }
    if (refusal) {
      return createReplayedRefusal({ ...refusal, timestamp: Date.now() }) as unknown as Awaited<ReturnType<StreamFn>>;
    }
    const stream = await inner(model, context, options);
    const readResult = stream.result.bind(stream);
    stream.result = async () => {
      const message = await readResult();
      if (isRefusalForSize(message)) {
        refusal = message;
      }
      return message;
    };
    return stream;
  };
}

type RefusalMessage = Awaited<ReturnType<Awaited<ReturnType<StreamFn>>["result"]>>;

function isRefusalForSize(message: RefusalMessage): boolean {
  return (
    message.stopReason === "error" &&
    typeof message.errorMessage === "string" &&
    isLikelyContextOverflowError(message.errorMessage)
  );
}

// A stream with no events whose result is the refusal, so pi-agent-core ends the run as it did the first time.
function createReplayedRefusal(message: RefusalMessage): {
  [Symbol.asyncIterator]: () => AsyncGenerator<never, void, unknown>;
  result: () => Promise<RefusalMessage>;
} {
  return {
    async *[Symbol.asyncIterator]() {},
    result: async () => message,
  };
}
