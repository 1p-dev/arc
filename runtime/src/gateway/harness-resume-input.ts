import type { HarnessResumeOf } from "../acp/harness-heartbeat.js";
import { buildHarnessResumeText } from "../acp/harness-resume-brief.js";
import type { SessionSystemInput } from "../agents/session-input/types.js";

/**
 * The input that sends a coding harness on again: the heartbeat's own
 * (`gateway/harness-heartbeat.ts`). It is boot recovery's entry and queue
 * (`gateway/active-runs.ts`): a typed `gateway-restart` entry, consumed on
 * claim, so a restart that comes after it never replays it, and the harness
 * takes it as a prompt the way it takes a restart's. What differs is the words
 * (the resume brief, which says why), the key, which names the cut-off
 * rather than a run, and `data.resumedBy`, which the card and the spawn's relay
 * read to say this was not a gateway restart.
 *
 * The key is what makes one orphaning one resume: it names the session and the
 * moment the cut-off turn began, or the wait and its reset, so the same cut-off
 * found on the next beat, or after a restart, finds its receipt in the queue.
 * `data.resumeOf` carries the same facts to the turn, which asks again whether
 * the session is still cut off when it takes it (`harnessResumeStillDue`).
 */
export function buildHarnessResumeInput(params: { sessionKey: string; of: HarnessResumeOf }): {
  idempotencyKey: string;
  input: SessionSystemInput;
  consumeOnClaim: true;
} {
  const { of } = params;
  const stamp = of.kind === "reset" ? `${of.until}:${of.since}` : String(of.since);
  return {
    idempotencyKey: `harness-heartbeat:${of.kind}:${params.sessionKey}:${stamp}`,
    consumeOnClaim: true,
    input: {
      kind: "system",
      type: "gateway-restart",
      severity: "warn",
      text: buildHarnessResumeText({ kind: of.kind, at: of.since }),
      rollupKey: "gateway-restart",
      data: { interruptedAt: of.since, resumedBy: of.kind, resumeOf: of },
    },
  };
}
