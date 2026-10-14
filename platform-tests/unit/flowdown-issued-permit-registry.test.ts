/**
 * Characterisation pins for the ISSUED halves of the compile admission chain:
 * `verifyIssuedFlowReadinessReport` and `getIssuedFlowReadinessReport` from the
 * readiness registry, and `verifyIssuedFlowdownJobDispatchPermit` and
 * `consumeIssuedFlowdownJobDispatchPermit` from the dispatch permit registry.
 * None of the four was named by any test.
 *
 * Chunk 17, lane 17B, series 17B-g. Written green against the plugin modules
 * where they sit, then repointed with them at `runtime/src/flowdown/builds/`.
 *
 * 17B-a pinned the STRUCTURAL half of this chain -- is the permit well formed,
 * does it match the current pre-flight. These are the half that asks the harder
 * question: was it ISSUED BY THIS INSTANCE, is it still current, and has it
 * already been spent. A caller who could re-spend a permit could create a
 * second compile job from one operator approval, which is the whole point of
 * the permit being single-use.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  deriveIssuedFlowReadinessReportId,
  FLOWDOWN_READINESS_JOB_CREATE_MAX_AGE_MS,
  getIssuedFlowReadinessReport,
  saveIssuedFlowReadinessReport,
  verifyIssuedFlowReadinessReport,
} from "../../runtime/src/flowdown/builds/readiness-registry.js";
import {
  consumeIssuedFlowdownJobDispatchPermit,
  FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS,
  issueFlowdownJobDispatchPermit,
  verifyIssuedFlowdownJobDispatchPermit,
} from "../../runtime/src/flowdown/builds/dispatch-permit-registry.js";

const hex = (seed: string) => createHash("sha256").update(seed).digest("hex");

const SOURCE = hex("source");
const REVIEW = hex("review");
const INGRESS = hex("ingress");
const CAPABILITY = hex("capability");
const GENERATED_AT = "2026-08-30T00:00:00.000Z";

let directory: string;
let flowPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-issued-"));
  flowPath = join(directory, "flows", "acme", "FLOW.md");
  setDbPathForTests(join(directory, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const preflight = {
  version: 1 as const,
  status: "complete" as const,
  sourceHash: SOURCE,
  recordedSourceHash: SOURCE,
  reviewHash: REVIEW,
  recordedReviewHash: REVIEW,
  reviewFilePresent: true,
  token: hex("preflight-token"),
};

/** Issue a real prebuild readiness report and return the record a caller holds. */
function issueReadiness(overrides: { generatedAt?: string; readyForBuild?: boolean } = {}) {
  const generatedAt = overrides.generatedAt ?? GENERATED_AT;
  const reportId = deriveIssuedFlowReadinessReportId({
    reportDigest: hex("report"),
    sourceHash: SOURCE,
    ingressContractDigest: INGRESS,
    flowPath,
    workspaceId: "ws-1",
    generatedAt,
  });
  saveIssuedFlowReadinessReport({
    // Required by the type; the insert does not persist it and the read path
    // stamps `version: 1` back on. Omitting it type-checked as `any` while the
    // suite lived in the plugin tree, and vitest never type-checks.
    version: 1,
    reportId,
    phase: "prebuild",
    readyForBuild: overrides.readyForBuild ?? true,
    readyForActivation: false,
    buildId: null,
    sourceHash: SOURCE,
    ingressContractDigest: INGRESS,
    flowPath,
    workspaceId: "ws-1",
    generatedAt,
  });
  return {
    record: {
      version: 1 as const,
      reportId,
      sourceHash: SOURCE,
      ingressContractDigest: INGRESS,
      readyForBuild: true,
      generatedAt,
    },
    reportId,
  };
}

const verifyReadiness = (record: unknown, extra: Record<string, unknown> = {}) =>
  verifyIssuedFlowReadinessReport({
    readiness: record as never,
    sourceHash: SOURCE,
    flowPath,
    workspaceId: "ws-1",
    ingressContractDigest: INGRESS,
    requireFresh: true,
    ...extra,
  });

describe("the issued readiness report", () => {
  it("stores what was issued and reads it back by id", () => {
    const { reportId } = issueReadiness();
    expect(getIssuedFlowReadinessReport(reportId)).toMatchObject({
      reportId,
      phase: "prebuild",
      readyForBuild: true,
      readyForActivation: false,
      buildId: null,
      sourceHash: SOURCE,
      workspaceId: "ws-1",
      generatedAt: GENERATED_AT,
    });
    // The path is stored resolved, so a caller's relative spelling still matches.
    expect(getIssuedFlowReadinessReport(reportId)!.flowPath).toBe(resolve(flowPath));
  });

  it("answers null for an id it never issued", () => {
    expect(getIssuedFlowReadinessReport(hex("never"))).toBeNull();
  });

  it("accepts a report this instance issued", () => {
    const { record } = issueReadiness();
    expect(verifyReadiness(record)).toMatchObject({ ok: true });
  });

  /**
   * THE POINT OF THE ISSUED HALF. A structurally perfect record whose id this
   * instance never minted is refused -- otherwise a caller could fabricate a
   * plausible report and carry it into a dispatch permit.
   */
  it("refuses a fabricated id that is structurally perfect", () => {
    const { record } = issueReadiness();
    expect(verifyReadiness({ ...record, reportId: hex("fabricated") })).toMatchObject({
      ok: false,
      reason: "readiness_not_issued",
    });
  });

  it("refuses an issued report that was not ready for build", () => {
    const { record } = issueReadiness({ readyForBuild: false });
    expect(verifyReadiness(record)).toMatchObject({ ok: false, reason: "readiness_not_ready" });
  });

  it.each([
    ["another source", { sourceHash: hex("other") }],
    ["another ingress contract", { ingressContractDigest: hex("other") }],
    ["another Workspace", { workspaceId: "ws-2" }],
  ])("refuses a report bound to %s", (_label, extra) => {
    const { record } = issueReadiness();
    const result = verifyReadiness(
      { ...record, ...("sourceHash" in extra ? { sourceHash: extra.sourceHash } : {}) },
      extra,
    );
    expect(result.ok).toBe(false);
  });

  it("refuses a report whose generatedAt no longer matches the issued row", () => {
    const { record } = issueReadiness();
    expect(verifyReadiness({ ...record, generatedAt: "2026-08-30T09:00:00.000Z" })).toMatchObject({
      ok: false,
      reason: "readiness_stale",
    });
  });

  it("expires a report older than the job-creation window, but only when freshness is required", () => {
    const { record } = issueReadiness();
    const stale = Date.now() + FLOWDOWN_READINESS_JOB_CREATE_MAX_AGE_MS + 60_000;
    expect(verifyReadiness(record, { now: stale })).toMatchObject({
      ok: false,
      reason: "readiness_expired",
    });
    expect(verifyReadiness(record, { now: stale, requireFresh: false })).toMatchObject({
      ok: true,
    });
  });

  /** A clock that has jumped backwards must not resurrect an old report. */
  it("refuses a report issued implausibly far in the future", () => {
    const { record } = issueReadiness();
    expect(verifyReadiness(record, { now: Date.now() - 60 * 60_000 })).toMatchObject({
      ok: false,
      reason: "readiness_expired",
    });
  });
});

describe("the issued dispatch permit", () => {
  const issue = () =>
    issueFlowdownJobDispatchPermit({
      sourceHash: SOURCE,
      reviewHash: REVIEW,
      capabilityReportDigest: CAPABILITY,
      externalIngress: false,
      readinessReportId: null,
      flowPath,
      workspaceId: "ws-1",
    });

  const verify = (permit: unknown, extra: Record<string, unknown> = {}) =>
    verifyIssuedFlowdownJobDispatchPermit({
      permit: permit as never,
      current: preflight,
      readiness: undefined,
      externalIngress: false,
      readinessRequired: false,
      flowPath,
      workspaceId: "ws-1",
      ...extra,
    });

  it("mints a permit with a fresh 32-byte token and accepts it back", () => {
    const permit = issue();
    expect(permit.token).toMatch(/^[a-f0-9]{64}$/);
    expect(issue().token).not.toBe(permit.token);
    expect(verify(permit)).toMatchObject({ ok: true });
  });

  it("refuses a permit this instance never issued", () => {
    const permit = { ...issue(), token: hex("fabricated") };
    expect(verify(permit)).toMatchObject({ ok: false, reason: "dispatch_permit_not_issued" });
  });

  it.each([
    ["another flow path", { flowPath: "/srv/other/FLOW.md" }],
    ["another Workspace", { workspaceId: "ws-2" }],
  ])("refuses an issued permit presented for %s", (_label, extra) => {
    expect(verify(issue(), extra)).toMatchObject({ ok: false, reason: "dispatch_permit_stale" });
  });

  it("expires a permit older than the job-creation window", () => {
    const permit = issue();
    expect(
      verify(permit, { now: Date.now() + FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS + 60_000 }),
    ).toMatchObject({ ok: false, reason: "dispatch_permit_expired" });
  });

  it("refuses a permit issued implausibly far in the future", () => {
    expect(verify(issue(), { now: Date.now() - 60 * 60_000 })).toMatchObject({
      ok: false,
      reason: "dispatch_permit_expired",
    });
  });
});

describe("consuming a dispatch permit is single-use", () => {
  const issue = () =>
    issueFlowdownJobDispatchPermit({
      sourceHash: SOURCE,
      reviewHash: REVIEW,
      capabilityReportDigest: CAPABILITY,
      externalIngress: false,
      readinessReportId: null,
      flowPath,
      workspaceId: "ws-1",
    });

  it("consumes once and refuses the second job", () => {
    const permit = issue();
    const persistJob = vi.fn();
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-1",
        persistJob,
      }),
    ).toMatchObject({ ok: true });
    expect(persistJob).toHaveBeenCalledTimes(1);

    const second = vi.fn();
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-2",
        persistJob: second,
      }),
    ).toMatchObject({ ok: false, reason: "dispatch_permit_consumed" });
    // The second job was never persisted -- the refusal comes first.
    expect(second).not.toHaveBeenCalled();
  });

  /**
   * The retry path: the SAME job re-consuming its own permit is allowed, so a
   * crash between consumption and persistence does not strand the job.
   */
  it("lets the same job re-consume its own permit", () => {
    const permit = issue();
    consumeIssuedFlowdownJobDispatchPermit({
      token: permit.token,
      jobId: "job-1",
      persistJob: vi.fn(),
    });
    const again = vi.fn();
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-1",
        persistJob: again,
      }),
    ).toMatchObject({ ok: true });
    expect(again).toHaveBeenCalledTimes(1);
  });

  /**
   * THE TRANSACTION IS THE POINT. `persistJob` runs INSIDE the same
   * transaction as the consumption, so a durable-write failure rolls the
   * consumption back and the permit is still spendable -- otherwise an
   * operator's approval would be burnt by a job that never existed.
   */
  it("rolls the consumption back when persisting the job throws", () => {
    const permit = issue();
    expect(() =>
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-1",
        persistJob: () => {
          throw new Error("disk full");
        },
      }),
    ).toThrow("disk full");

    const row = getDb()
      .prepare("SELECT consumedAt, consumedByJobId FROM flow_dispatch_permits WHERE token = ?")
      .get(permit.token) as { consumedAt: number | null; consumedByJobId: string | null };
    expect(row.consumedAt).toBeNull();
    expect(row.consumedByJobId).toBeNull();

    // And the permit is still spendable, which is the point of rolling back.
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-2",
        persistJob: vi.fn(),
      }),
    ).toMatchObject({ ok: true });
  });

  it("refuses a token it never issued", () => {
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: hex("never"),
        jobId: "job-1",
        persistJob: vi.fn(),
      }),
    ).toMatchObject({ ok: false, reason: "dispatch_permit_not_issued" });
  });

  it("refuses a permit past the job-creation window", () => {
    const permit = issue();
    expect(
      consumeIssuedFlowdownJobDispatchPermit({
        token: permit.token,
        jobId: "job-1",
        persistJob: vi.fn(),
        now: Date.now() + FLOWDOWN_DISPATCH_JOB_CREATE_MAX_AGE_MS + 60_000,
      }),
    ).toMatchObject({ ok: false, reason: "dispatch_permit_expired" });
  });
});
