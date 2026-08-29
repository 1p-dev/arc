// v4 resume entry — re-spawn an artifact with a matched event.
//
// Delegates to flowArtifactRunner.resumeArtifactRun, which carries the
// EASY_INVOCATION_REASON=resume + EASY_RESUME_EVENT_JSON env vars and
// re-spawns the child process for the run. The dispatcher (dispatcher.ts)
// calls this when a flow_run_waits row matches an event.

import { resumeArtifactRun as runnerResume } from "../flowArtifactRunner.js";
import { type EventMatcher, type FlowEvent } from "easy/plugin-sdk/easy-flowdown";

export interface ResumeArtifactRunParams {
  runId: string;
  matchedAwait: { kind: EventMatcher["kind"]; id?: string };
  event: FlowEvent;
}

export async function resumeArtifactRun(params: ResumeArtifactRunParams): Promise<void> {
  await runnerResume({
    runId: params.runId,
    resumeEvent: {
      matchedAwait: { kind: params.matchedAwait.kind, ...(params.matchedAwait.id ? { id: params.matchedAwait.id } : {}) },
      event: params.event as unknown as Record<string, unknown>,
    },
  });
}
