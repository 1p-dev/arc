import { useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { useModelCatalogRevision } from "@/hooks/useModelEffortState";
import {
  eligibleHarnessesRequestParams,
  parseEligibleHarnessesPayload,
  type EligibleHarnessWireRow,
} from "./useEligibleHarnesses";

/** Asks where the chat can run whatever its model: a harness allowed here and refused with a model is refused for the model. */
export const NO_MODEL = "";

/** Requests out at once, so a long list never floods the gateway. */
const AT_ONCE = 4;

/** What the runtime said about one model, or that it could not be asked. */
export type HarnessAnswer = { ok: true; harnesses: readonly EligibleHarnessWireRow[] } | { ok: false; harnesses?: undefined };

type Held = { scope: string; answers: ReadonlyMap<string, HarnessAnswer> };

const NO_ANSWERS: ReadonlyMap<string, HarnessAnswer> = new Map();

/**
 * Asks `routing.eligibleHarnesses` about each model in `wanted` (`provider/model`, or NO_MODEL) and keeps the answers
 * while the picker is open. An answer names every harness, so picking another one asks nothing again. The answers are
 * dropped when the agent, project, pool, model catalogue or connection changes. A model that leaves `wanted` before its
 * turn is not asked about.
 */
export function useHarnessAnswers({
  wanted,
  agentId,
  projectId,
  poolId,
}: {
  wanted: readonly string[];
  agentId?: string;
  projectId?: string;
  poolId?: string;
}): (ref: string) => HarnessAnswer | undefined {
  const gateway = useGateway();
  const status = gateway?.status;
  const revision = useModelCatalogRevision();
  const scope = JSON.stringify([agentId, projectId, poolId, revision, status]);
  const [held, setHeld] = useState<Held>({ scope, answers: NO_ANSWERS });
  let answers = held.answers;
  if (held.scope !== scope) {
    answers = NO_ANSWERS;
    setHeld({ scope, answers });
  }
  const askingRef = useRef<{ scope: string; refs: Set<string> }>({ scope, refs: new Set() });
  const wantedKey = JSON.stringify(wanted);

  // Each answer changes `answers`, which runs this again and sends the next request.
  useEffect(() => {
    if (!gateway || status !== "connected") return;
    if (askingRef.current.scope !== scope) askingRef.current = { scope, refs: new Set() };
    const asking = askingRef.current.refs;
    const settle = (ref: string, answer: HarnessAnswer) => {
      asking.delete(ref);
      setHeld((cur) => (cur.scope === scope ? { scope, answers: new Map(cur.answers).set(ref, answer) } : cur));
    };
    for (const ref of JSON.parse(wantedKey) as string[]) {
      if (asking.size >= AT_ONCE) break;
      if (answers.has(ref) || asking.has(ref)) continue;
      asking.add(ref);
      gateway
        .request("routing.eligibleHarnesses", eligibleHarnessesRequestParams({ entry: ref, agentId, projectId, poolId }))
        .then((res) => {
          const parsed = res.ok ? parseEligibleHarnessesPayload(res.payload, false) : null;
          settle(ref, parsed?.ok ? { ok: true, harnesses: parsed.data.harnesses } : { ok: false });
        })
        .catch(() => settle(ref, { ok: false }));
    }
  }, [agentId, answers, gateway, poolId, projectId, scope, status, wantedKey]);

  return (ref) => answers.get(ref);
}
