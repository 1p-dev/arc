import { useEffect, useMemo, useRef, useState } from "react";
import { parseEligibleHarnessesPayload } from "@/components/chat/model-picker/useEligibleHarnesses";
import { useGateway } from "@/gateway/hooks";
import {
  failedCoderStart,
  readCoderStart,
  type CoderStart,
  type CoderStartAsk,
  type CoderStarts,
} from "./coder-start-model";

type Held = ReadonlyMap<string, { place: string; start: CoderStart }>;

const NO_ANSWERS: Held = new Map();

/** Questions out at once in a round: a coder in many projects has one for each. */
const AT_ONCE = 4;

/**
 * Asks the runtime, for each coder on a computer's own sign-in, whether a new chat with it would start
 * (`routing.eligibleHarnesses` with the coder named). Nothing the page reads tells it that such a sign-in changed, so
 * it asks again each time `asks` is a new list, which is each time the page's data loads. An answer stays until a later
 * question's; one that fails or runs out of time is answered with what couldn't be checked, never left as it was. So an
 * earlier question is not dropped when the page asks again: its running out of time may be the only answer there is.
 * What a round hasn't asked yet is left to the next one, which starts with what has waited longest.
 * Only answers about the computer and sign-in now asked about are given: after a coder moves, its old ones don't count.
 */
export function useCoderStarts(asks: readonly CoderStartAsk[]): CoderStarts {
  const gateway = useGateway();
  const [held, setHeld] = useState<Held>(NO_ANSWERS);
  const round = useRef(0);
  /** The round each question was last answered in. */
  const answeredIn = useRef(new Map<string, number>());

  useEffect(() => {
    if (asks.length === 0) return;
    const asked = ++round.current;
    const settle = ({ key, place }: CoderStartAsk, start: CoderStart) => {
      if ((answeredIn.current.get(key) ?? 0) > asked) return;
      answeredIn.current.set(key, asked);
      setHeld((before) => new Map(before).set(key, { place, start }));
    };
    const ask = async ({ agentId, harnessId, projectId }: CoderStartAsk): Promise<CoderStart> => {
      const res = await gateway.request("routing.eligibleHarnesses", { agentId, ...(projectId ? { projectId } : {}) });
      if (!res?.ok) {
        return failedCoderStart((res?.error as { message?: string } | undefined)?.message?.trim() || "Arc didn't answer.");
      }
      const parsed = parseEligibleHarnessesPayload(res.payload, false);
      return parsed.ok ? readCoderStart(parsed.data, harnessId) : failedCoderStart(parsed.error);
    };
    let current = true;
    const lastAnswered = ({ key }: CoderStartAsk) => answeredIn.current.get(key) ?? 0;
    const queue = [...asks].sort((a, b) => lastAnswered(a) - lastAnswered(b));
    const askInTurn = async () => {
      while (current && queue.length > 0) {
        const question = queue.shift();
        try {
          settle(question, await ask(question));
        } catch (error) {
          settle(question, failedCoderStart(error instanceof Error ? error.message : String(error)));
        }
      }
    };
    for (let i = 0; i < AT_ONCE; i += 1) void askInTurn();
    return () => {
      current = false;
    };
  }, [asks, gateway]);

  return useMemo(() => {
    const starts = new Map<string, CoderStart>();
    for (const { key, place } of asks) {
      const answer = held.get(key);
      if (answer?.place === place) starts.set(key, answer.start);
    }
    return starts;
  }, [asks, held]);
}
