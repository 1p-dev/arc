// Stub for the resume runner.
//
// The real implementation re-spawns the artifact process with
// EASY_INVOCATION_REASON=resume and EASY_RESUME_EVENT_JSON set. That
// requires modifying flowArtifactRunner.ts. Until that's in place this
// is a no-op that logs the resume attempt; the dispatcher exercises
// awaits-and-matches but the artifact doesn't actually wake.
//
// Replaced in the next layer.

import type { EventMatcher, FlowEvent } from "./types.js";

export interface ResumeArtifactRunParams {
  runId: string;
  matchedAwait: { kind: EventMatcher["kind"]; id?: string };
  event: FlowEvent;
}

export async function resumeArtifactRun(params: ResumeArtifactRunParams): Promise<void> {
  // eslint-disable-next-line no-console
  console.log(
    `[runtime-v4 resume] run=${params.runId} matched=${params.matchedAwait.kind} event=${params.event.type}`,
  );
}
