import type { JobSummary } from "@/gateway/jobsApi";
import { deriveJobState, jobStateChipClass, jobStateDotClass } from "@/lib/jobState";

/**
 * Single, consistent rendering of a job's current state. Used on the job
 * list cards and the job detail header so "Needs input" / "Working now" /
 * "Recovering" / "Needs attention" / "Paused" / "Completed" look identical
 * everywhere. See lib/jobState.ts for how the state is derived.
 *
 * `workerLastActiveAt` (detail page only -- the list has no session data)
 * feeds the worker-liveness override so the badge never says "Paused" while
 * the team panel shows a running worker (#114).
 */
export function JobStateBadge({
  job,
  workerLastActiveAt,
  className = "",
}: {
  job: JobSummary;
  workerLastActiveAt?: string | null;
  className?: string;
}) {
  const state = deriveJobState(job, { workerLastActiveAt });
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[11px] font-semibold px-2 py-0.5 rounded-full ${jobStateChipClass(state.tone)} ${className}`}
      title={state.title}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${jobStateDotClass(state.tone)}`} aria-hidden />
      {state.label}
    </span>
  );
}
