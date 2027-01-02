import type { InputProvenance } from "../../sessions/input-provenance.js";
import { turnProvenanceStamp } from "../../sessions/message-origin.js";
import type { SessionInput } from "./types.js";

/**
 * Pure. The provenance the turn a queued system input starts runs with (`session-input/gateway.ts`): for one that
 * carries an origin (a timer's callback carries its setter's turn's; the operator's own answer to a question carries
 * the operator's, `channels/operator/request-entries.ts`) or the scheduled jobs it reports on, the runtime's own
 * entries' provenance with that stamp (`turnProvenanceStamp`), which `agents/turn-origin.ts` reads as the message's.
 * Nothing for any other input: a system entry with no stamp continues its session's last turn.
 */
export function systemInputProvenance(input: SessionInput): { inputProvenance?: InputProvenance } {
  if (input.kind !== "system" || (!input.origin && !input.scheduledJobs?.length && !input.ownerAuthorityWithheld)) {
    return {};
  }
  return {
    inputProvenance: {
      kind: "internal_system",
      sourceTool: input.type,
      ...turnProvenanceStamp({
        origin: input.origin,
        passedOn: true,
        scheduledJobs: input.scheduledJobs,
        scheduledJobMakers: input.scheduledJobMakers,
        ...(input.ownerAuthorityWithheld ? { ownerAuthorityWithheld: true as const } : {}),
      }),
    },
  };
}
