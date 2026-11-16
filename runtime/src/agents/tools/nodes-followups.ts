/**
 * The check and the snapshot that follow a delivered action, or a list of them (`input_steps`), in one result
 * (private-repo/1p/plans/sidekick/sections/06-step-cost.md, step 1).
 *
 * The check runs first, then the snapshot WHATEVER the check said, because the state matters most when the
 * answer is unsatisfied or unknown. A follow-up that fails never fails the call: the window may have closed
 * because Save worked, and an error there invites a second press. What could not be run comes back as the
 * reason, for the result to say.
 */

import {
  parseSidekickVerifyPayload,
  parseUiSnapshotPayload,
  type SidekickLegTiming,
  type SidekickStepCheck,
  type SidekickStepLeg,
  type SidekickUiSnapshot,
  type SidekickVerifyPredicate,
  slowLegSentence,
  UI_SNAPSHOT_COMMAND,
  UI_VERIFY_COMMAND,
  uiSnapshotParams,
  verifyParams,
} from "./nodes-control.js";

/** One node call on the computer, with the gateway's clock around it and the companion's beside it. */
export type SidekickLegCall = (
  command: string,
  commandParams: Record<string, unknown>,
  leg: SidekickStepLeg,
) => Promise<{ payload: unknown; timing: SidekickLegTiming }>;

export type SidekickFollowUpAsk = {
  check?: { predicate: SidekickVerifyPredicate; timeoutMs?: number };
  snapshot?: { query?: string; maxElements?: number };
};

export type SidekickFollowUps = {
  check?: SidekickStepCheck;
  checkUnrun?: string;
  snapshot?: SidekickUiSnapshot;
  snapshotUnrun?: string;
  timings: SidekickLegTiming[];
  /** What a slow leg had to say, in the order the legs ran. */
  notes: string[];
};

export async function runSidekickFollowUps(
  input: SidekickFollowUpAsk & {
    call: SidekickLegCall;
    /** The sentence for a verb this computer never advertised, or null. */
    undeclared: (command: string) => string | null;
    refusalText: (err: unknown) => string;
    window: string | number;
  },
): Promise<SidekickFollowUps> {
  const { call, undeclared, refusalText, window } = input;
  const out: SidekickFollowUps = { timings: [], notes: [] };
  if (input.check) {
    const { predicate, timeoutMs } = input.check;
    try {
      const missing = undeclared(UI_VERIFY_COMMAND);
      if (missing) {
        throw new Error(missing);
      }
      const checked = await call(UI_VERIFY_COMMAND, { window, ...verifyParams({ predicate, timeoutMs }) }, "check");
      out.timings.push(checked.timing);
      const result = parseSidekickVerifyPayload(checked.payload);
      out.check = { result, predicate };
      const slow = slowLegSentence(checked.timing, { checkSatisfied: result.status === "satisfied" });
      if (slow) {
        out.notes.push(slow);
      }
    } catch (err) {
      out.checkUnrun = refusalText(err);
    }
  }
  if (input.snapshot) {
    const { query, maxElements } = input.snapshot;
    try {
      const missing = undeclared(UI_SNAPSHOT_COMMAND);
      if (missing) {
        throw new Error(missing);
      }
      const shot = await call(UI_SNAPSHOT_COMMAND, { window, ...uiSnapshotParams({ query, maxElements }) }, "snapshot");
      out.timings.push(shot.timing);
      out.snapshot = parseUiSnapshotPayload(shot.payload);
      const slow = slowLegSentence(shot.timing, { hadQuery: query !== undefined });
      if (slow) {
        out.notes.push(slow);
      }
    } catch (err) {
      out.snapshotUnrun = refusalText(err);
    }
  }
  return out;
}
