import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  deriveIssuedFlowReadinessReportId,
  saveIssuedFlowReadinessReport,
  verifyIssuedFlowActivationReadinessReport,
} from "../../runtime/src/flowdown/builds/readiness-registry.js";

let dbRoot: string;

beforeEach(() => {
  dbRoot = mkdtempSync(nodePath.join(tmpdir(), "flow-activation-readiness-"));
  setDbPathForTests(nodePath.join(dbRoot, "orchestration.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(dbRoot, { recursive: true, force: true });
});

describe("issued Flowdown activation readiness", () => {
  it("accepts only the exact server-issued activation/build binding", () => {
    const fixture = issueReadyActivation();

    expect(verify(fixture)).toMatchObject({
      ok: true,
      readiness: {
        reportId: fixture.reportId,
        phase: "activation",
        readyForActivation: true,
        buildId: fixture.buildId,
      },
    });
  });

  it("rejects missing, fabricated, non-ready and stale activation bindings", () => {
    const fixture = issueReadyActivation();
    expect(verify(fixture, { reportId: undefined })).toMatchObject({
      ok: false,
      reason: "activation_readiness_required",
    });
    expect(verify(fixture, { reportId: "f".repeat(64) })).toMatchObject({
      ok: false,
      reason: "activation_readiness_not_issued",
    });

    const notReady = issueReadyActivation({
      reportDigest: "b".repeat(64),
      readyForActivation: false,
    });
    expect(verify(notReady)).toMatchObject({
      ok: false,
      reason: "activation_readiness_not_ready",
    });

    for (const overrides of [
      { sourceHash: "9".repeat(64) },
      { buildId: "flow_build_replacement" },
      { ingressContractDigest: "8".repeat(64) },
      { flowPath: nodePath.join(dbRoot, "other", "FLOW.md") },
      { workspaceId: "workspace-other" },
    ]) {
      expect(verify(fixture, overrides)).toMatchObject({
        ok: false,
        reason: "activation_readiness_stale",
      });
    }
  });

  it("rejects an expired issued activation report", () => {
    const fixture = issueReadyActivation();
    getDb().prepare("UPDATE flow_readiness_reports SET issuedAt = 0 WHERE reportId = ?")
      .run(fixture.reportId);

    expect(verify(fixture)).toMatchObject({
      ok: false,
      reason: "activation_readiness_expired",
    });
  });
});

type Fixture = ReturnType<typeof issueReadyActivation>;

function issueReadyActivation(overrides: {
  reportDigest?: string;
  readyForActivation?: boolean;
} = {}) {
  const generatedAt = "2026-07-30T12:00:00.000Z";
  const sourceHash = "1".repeat(64);
  const ingressContractDigest = "2".repeat(64);
  const flowPath = nodePath.join(dbRoot, "workspace", "flows", "mail", "FLOW.md");
  const workspaceId = "workspace-1";
  const buildId = "flow_build_current";
  const reportId = deriveIssuedFlowReadinessReportId({
    reportDigest: overrides.reportDigest ?? "a".repeat(64),
    sourceHash,
    ingressContractDigest,
    flowPath,
    workspaceId,
    generatedAt,
    buildId,
  });
  saveIssuedFlowReadinessReport({
    version: 1,
    reportId,
    phase: "activation",
    readyForBuild: true,
    readyForActivation: overrides.readyForActivation ?? true,
    buildId,
    sourceHash,
    ingressContractDigest,
    flowPath,
    workspaceId,
    generatedAt,
  });
  return {
    reportId,
    sourceHash,
    ingressContractDigest,
    flowPath,
    workspaceId,
    buildId,
  };
}

function verify(
  fixture: Fixture,
  overrides: Partial<{
    reportId: unknown;
    sourceHash: string;
    buildId: string;
    ingressContractDigest: string;
    flowPath: string;
    workspaceId: string;
  }> = {},
) {
  return verifyIssuedFlowActivationReadinessReport({
    reportId: overrides.reportId === undefined && "reportId" in overrides
      ? undefined
      : overrides.reportId ?? fixture.reportId,
    sourceHash: overrides.sourceHash ?? fixture.sourceHash,
    buildId: overrides.buildId ?? fixture.buildId,
    ingressContractDigest:
      overrides.ingressContractDigest ?? fixture.ingressContractDigest,
    flowPath: overrides.flowPath ?? fixture.flowPath,
    workspaceId: overrides.workspaceId ?? fixture.workspaceId,
    requireFresh: true,
  });
}
