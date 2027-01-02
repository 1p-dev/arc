/**
 * Terminal-status guard on `saveJob` / `persistJobRecord` and every intentional
 * reactivation caller.
 *
 * A stale `active` snapshot written without `allowReactivate: true` must be
 * dropped atomically when the stored job is `cancelled`, `completed`, or
 * `archived`, while every caller that reactivates a job on purpose must still
 * succeed.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJobProvideInputTool } from "../../agents/tools/jobs/job-operator-input.js";
import { createRunStartTool } from "../../agents/tools/jobs/run-start.js";
import { issueFlowdownJobDispatchPermit } from "../../flowdown/builds/dispatch-permit-registry.js";
import { subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import type { FlowdownCompileWorkflow } from "../../orchestration/types.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { replaceFlowdownJobWorkflow } from "../flowdown/workflow-replacement.js";
import { rearmJobForResume } from "../lifecycle/resume.js";
import { reactivateJobIfNeeded } from "../model/reactivate.js";
import { clearJobLocksForTests } from "../orchestrator/job-mutex.js";
import { getJob, persistJobRecord, saveJob } from "./jobs.js";
import { insertRun } from "./runs.js";
import { dropTempStore, makeTempStoreDir, mkJob, mkRun, T0 } from "./store-test-support.js";

const NOW = new Date("2026-09-13T11:19:49.000Z");

let tmpDir: string | undefined;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

function buildFlowdownWorkflow(flowPath: string, workspaceId: string, sourceHash: string): FlowdownCompileWorkflow {
  const reviewHash = "b".repeat(64);
  const capabilityReportDigest = "c".repeat(64);
  const dispatchPermit = issueFlowdownJobDispatchPermit({
    sourceHash,
    reviewHash,
    capabilityReportDigest,
    externalIngress: false,
    readinessReportId: null,
    flowPath,
    workspaceId,
  });
  return {
    kind: "flowdown-compile",
    operation: "compile",
    flowPath,
    workspaceId,
    operatorPreflight: {
      version: 1,
      sourceHash,
      reviewHash,
      token: "preflight-token-fixture", // secret-scan-ok: test fixture string, not a credential.
    },
    dispatchPermit,
    verification: {
      version: 1,
      operation: "compile",
      baseBuildId: null,
      verifiedAt: NOW.toISOString(),
      sourceHash,
      reviewHash,
      capabilityReportDigest,
      externalIngress: false,
      readinessRequired: false,
      readinessReportId: null,
      ingressContractDigest: null,
      flowPath,
      workspaceId,
      complexity: {
        version: 1,
        mode: "simple",
        reason: null,
        signals: [],
      },
    },
  };
}

beforeEach(() => {
  clearJobLocksForTests();
  tmpDir = makeTempStoreDir("jobs-reactivation-guard");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("saveJob terminal-status guard", () => {
  it("drops stale active writes over cancelled, completed, and archived jobs without emitting job.updated", async () => {
    const statuses = ["cancelled", "completed", "archived"] as const;

    for (const terminalStatus of statuses) {
      const id = `job-guard-${terminalStatus}`;
      const seeded = mkJob(id, {
        status: terminalStatus,
        orchestrator: terminalStatus === "cancelled" ? { cancellationReason: "Stopped by operator" } : undefined,
      });
      await saveJob(seeded);
      seen.length = 0;

      const saved = await saveJob({
        ...seeded,
        status: "active",
        orchestrator: { needsOperatorAt: NOW.toISOString() },
      });

      expect(saved, `stale active write over ${terminalStatus} must return false`).toBe(false);
      expect(seen, `dropped write over ${terminalStatus} must not publish job.updated`).toEqual([]);

      const stored = await getJob(id);
      expect(stored?.status).toBe(terminalStatus);
      expect(stored?.orchestrator?.needsOperatorAt).toBeUndefined();
      if (terminalStatus === "cancelled") {
        expect(stored?.orchestrator?.cancellationReason).toBe("Stopped by operator");
      }
    }
  });

  it("still allows non-active updates on terminal jobs (e.g. notification stamps)", async () => {
    const cancelled = mkJob("job-terminal-stamp-cancel", {
      status: "cancelled",
      orchestrator: { cancellationReason: "Stopped" },
    });
    const completed = mkJob("job-terminal-stamp-done", { status: "completed" });
    await saveJob(cancelled);
    await saveJob(completed);

    expect(
      await saveJob({
        ...cancelled,
        orchestrator: { ...cancelled.orchestrator, cancellationNotifiedAt: NOW.toISOString() },
      }),
    ).toBe(true);
    expect(
      await saveJob({
        ...completed,
        orchestrator: { completionNotifiedAt: NOW.toISOString() },
      }),
    ).toBe(true);

    expect((await getJob(cancelled.id))?.orchestrator?.cancellationNotifiedAt).toBe(NOW.toISOString());
    expect((await getJob(completed.id))?.orchestrator?.completionNotifiedAt).toBe(NOW.toISOString());
  });

  it("allows persistJobRecord to reopen a terminal job only when allowReactivate is true", async () => {
    const completed = mkJob("job-persist-guard", { status: "completed" });
    expect(persistJobRecord(completed)).toBe(true);

    expect(persistJobRecord({ ...completed, status: "active" })).toBe(false);
    expect((await getJob(completed.id))?.status).toBe("completed");

    expect(persistJobRecord({ ...completed, status: "active" }, { allowReactivate: true })).toBe(true);
    expect((await getJob(completed.id))?.status).toBe("active");
  });
});

describe("intentional job reactivation paths", () => {
  it("reactivateJobIfNeeded reopens completed and cancelled jobs", async () => {
    await saveJob(mkJob("job-react-done", { status: "completed" }));
    await saveJob(mkJob("job-react-cancel", { status: "cancelled" }));

    const doneJob = await getJob("job-react-done");
    const cancelledJob = await getJob("job-react-cancel");
    if (!doneJob || !cancelledJob) {
      throw new Error("Expected seeded jobs to exist.");
    }

    await reactivateJobIfNeeded(doneJob, NOW.toISOString());
    await reactivateJobIfNeeded(cancelledJob, NOW.toISOString());

    expect((await getJob("job-react-done"))?.status).toBe("active");
    expect((await getJob("job-react-cancel"))?.status).toBe("active");
  });

  it("run_start reopens a completed job when starting a planned run", async () => {
    const jobId = "job-run-start-reopen";
    const runId = "run-planned-1";
    await saveJob(mkJob(jobId, { status: "completed", runs: [runId] }));
    await insertRun(mkRun(runId, jobId, { status: "planned" }));

    const tool = createRunStartTool();
    const response = await tool.execute("call-1", { jobId, runId });
    const textBlocks = response.content.map((entry) => entry.text).join("\n");

    expect(textBlocks).toContain(runId);
    expect((await getJob(jobId))?.status).toBe("active");
  });

  it("rearmJobForResume reopens a cancelled job", async () => {
    const jobId = "job-resume-reopen";
    const runId = "run-cancelled-1";
    await saveJob(
      mkJob(jobId, {
        status: "cancelled",
        runs: [runId],
        orchestrator: { cancellationReason: "Paused by operator" },
      }),
    );
    await insertRun(mkRun(runId, jobId, { status: "cancelled", summary: "Cancelled: Paused by operator" }));

    const outcome = await rearmJobForResume({ jobId, reason: "Operator resumed work" });

    expect(outcome.status).toBe("ok");
    expect((await getJob(jobId))?.status).toBe("active");
  });

  it("job_provide_input reopens a completed job carrying pendingReview", async () => {
    const jobId = "job-provide-input-reopen";
    await saveJob(
      mkJob(jobId, {
        status: "completed",
        orchestrator: {
          pendingReview: {
            summary: "Need operator decision",
            questions: ["Ship option A or B?"],
            requestedAt: T0,
          },
        },
      }),
    );

    const tool = createJobProvideInputTool(undefined, tmpDir ?? process.cwd(), {
      sessionKey: "agent:main:webchat:operator-answer",
    });
    const result = await tool.execute("call-1", { jobId, answer: "Ship option A." });
    const payload = JSON.parse(result.content[0].text) as { status?: string; state?: string };

    expect(payload.status).toBe("ok");
    expect(payload.state).toBe("resuming");
    const stored = await getJob(jobId);
    expect(stored?.status).toBe("active");
    expect(stored?.orchestrator?.pendingReview).toBeUndefined();
    expect(stored?.orchestrator?.needsResume).toBe(true);
  });

  it("replaceFlowdownJobWorkflow reopens a completed job when allowReactivate is true", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const flowPath = path.join(tmpDir, "FLOW.md");
    fs.writeFileSync(flowPath, "# Flow\n", "utf8");
    const jobId = "job-workflow-reopen";
    const workflow = buildFlowdownWorkflow(flowPath, "ws-1", "a".repeat(64));

    await saveJob(mkJob(jobId, { status: "completed" }));
    const snapshot = await getJob(jobId);
    if (!snapshot) {
      throw new Error("Expected seeded job to exist.");
    }
    snapshot.status = "active";

    const result = await replaceFlowdownJobWorkflow({
      job: snapshot,
      workflow,
      mode: "refresh-active-stage",
      allowReactivate: true,
    });

    expect(result).toEqual({ ok: true });
    const stored = await getJob(jobId);
    expect(stored?.status).toBe("active");
    expect(stored?.team.config.workflow?.verification.sourceHash).toBe("a".repeat(64));
  });

  it("replaceFlowdownJobWorkflow refuses to resurrect a cancelled job without allowReactivate and rolls back the permit", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const flowPath = path.join(tmpDir, "FLOW-stale.md");
    fs.writeFileSync(flowPath, "# Flow\n", "utf8");
    const jobId = "job-workflow-stale-active";
    const workflow = buildFlowdownWorkflow(flowPath, "ws-1", "d".repeat(64));

    await saveJob(
      mkJob(jobId, {
        status: "cancelled",
        orchestrator: { cancellationReason: "Cancelled before seal commit" },
      }),
    );
    const staleActiveSnapshot = mkJob(jobId, { status: "active" });

    const result = await replaceFlowdownJobWorkflow({
      job: staleActiveSnapshot,
      workflow,
      mode: "refresh-active-stage",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("flowdown_job_persistence_failed");
    }
    const stored = await getJob(jobId);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.orchestrator?.cancellationReason).toBe("Cancelled before seal commit");

    const permitRow = getOrchestrationDb()
      .prepare("SELECT consumedAt FROM flow_dispatch_permits WHERE token = ?")
      .get(workflow.dispatchPermit.token) as { consumedAt: number | null } | undefined;
    expect(permitRow?.consumedAt).toBeNull();
  });
});
