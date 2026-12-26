import { describe, expect, it } from "vitest";
import { buildCronChatPost } from "./chat-delivery.js";

const JOB = { id: "1667be77-1111", name: "Morning  briefing", delivery: { mode: "chat" as const } };
const RUN_AT = 1_700_000_000_000;

describe("buildCronChatPost", () => {
  it("posts a run's whole answer, marked with the task", () => {
    const answer = `${"A long report. ".repeat(300)}The end.`;

    const post = buildCronChatPost({
      job: JOB,
      run: { status: "ok", outputText: answer, summary: "A long" },
      runAtMs: RUN_AT,
    });

    expect(post).toEqual({
      text: answer.trim(),
      marker: { jobId: JOB.id, jobName: "Morning briefing", runAtMs: RUN_AT, status: "ok" },
      idempotencyKey: `cron:${JOB.id}:chat:${RUN_AT}`,
    });
  });

  it("posts one short line for a failed run, naming the task and the reason", () => {
    const post = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "TASK FAILED: the inbox was unreachable\nstack and detail" },
      runAtMs: RUN_AT,
    });

    expect(post?.text).toBe('"Morning briefing" did not finish: TASK FAILED: the inbox was unreachable.');
    expect(post?.marker.status).toBe("error");
  });

  it("says a timed-out run ran out of time at its limit", () => {
    const post = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "cron: job execution timed out", errorKind: "timeout", timeoutMs: 600_000 },
      runAtMs: RUN_AT,
    });

    expect(post?.text).toBe('"Morning briefing" did not finish: it ran out of time at its 600s limit.');
  });

  it("says a run refused for its agent's unreadable settings did not run, and why", () => {
    const post = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "refused", errorKind: "agent-settings-unreadable" },
      runAtMs: RUN_AT,
    });

    expect(post?.text).toBe("\"Morning briefing\" did not run: Arc couldn't read its agent's settings.");
    expect(post?.marker.status).toBe("error");
  });

  it("marks ownerFailure structurally from errorReason or ownerFailure regardless of error wording", () => {
    const byReason = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "Work hit its weekly limit", errorReason: "rate_limit" },
      runAtMs: RUN_AT,
    });
    expect(byReason?.text).toBe('"Morning briefing" did not finish: Work hit its weekly limit.');
    expect(byReason?.marker.ownerFailure).toBe(true);

    const byFlag = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "Account refused by provider", ownerFailure: true },
      runAtMs: RUN_AT,
    });
    expect(byFlag?.text).toBe('"Morning briefing" did not finish: Account refused by provider.');
    expect(byFlag?.marker.ownerFailure).toBe(true);

    const ordinary = buildCronChatPost({
      job: JOB,
      run: { status: "error", error: "network timeout" },
      runAtMs: RUN_AT,
    });
    expect(ordinary?.marker.ownerFailure).toBeUndefined();
  });

  it("posts nothing for a skipped run, or when the agent chose to say nothing", () => {
    expect(buildCronChatPost({ job: JOB, run: { status: "skipped" }, runAtMs: RUN_AT })).toBeUndefined();
    const silent = buildCronChatPost({ job: JOB, run: { status: "ok", outputText: "NO_REPLY" }, runAtMs: RUN_AT });
    expect(silent).toBeUndefined();
  });

  it("posts a quiet run as nothing to report, unless the task asked to stay quiet", () => {
    const quiet = { status: "ok" as const, outputText: "SENTRY_OK" };

    expect(buildCronChatPost({ job: JOB, run: quiet, runAtMs: RUN_AT })?.text).toBe(
      "Nothing to report. (Morning briefing, job 1667be77)",
    );
    const staysQuiet = { ...JOB, delivery: { mode: "chat" as const, deliverWhenQuiet: false } };
    expect(buildCronChatPost({ job: staysQuiet, run: quiet, runAtMs: RUN_AT })).toBeUndefined();
  });
});
