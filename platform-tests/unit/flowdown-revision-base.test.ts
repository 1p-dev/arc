/**
 * Characterisation pins for in-place flow revision (chunk 17, series 17f), and
 * for the two build-registry exports the revision path leans on that nothing
 * named directly.
 *
 * A revision edits and re-accepts ONE existing accepted build rather than
 * compiling a fresh one. Two decisions make that safe, and neither had a test:
 *
 *   - `findFlowdownRevisionResumeTarget` picks WHICH completed compile job the
 *     revision resumes into. Pick the wrong one and the correction is appended
 *     to another flow's compile conversation.
 *   - `verifyFlowdownRevisionBase` decides whether the build the caller named
 *     may still be revised. Its four refusals are the difference between
 *     editing the accepted build and silently overwriting a newer one.
 *
 * Subjects: `runtime/src/flowdown/builds/revision.ts` and
 * `runtime/src/flowdown/builds/registry.ts`; plugin modules reach both
 * through the `player-one/plugin-sdk/player-one-flowdown` seam.
 */

import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import type { Job } from "../../runtime/src/orchestration/types.js";
import {
  computeFlowSourceHash,
  createFlowBuild,
  listFlowBuilds,
  type FlowBuild,
} from "../../runtime/src/flowdown/builds/registry.js";
import {
  findFlowdownRevisionResumeTarget,
  verifyFlowdownRevisionBase,
} from "../../runtime/src/flowdown/builds/revision.js";

let tmpDir: string;

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "flowdown-revision-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

const FLOW_PATH = "/flows/demo/FLOW.md";

function build(options: Partial<Parameters<typeof createFlowBuild>[0]> = {}): FlowBuild {
  const dir = nodeFs.mkdtempSync(nodePath.join(tmpDir, "artifact-"));
  nodeFs.writeFileSync(nodePath.join(dir, "artifact.mjs"), "export default 1;\n");
  return createFlowBuild({
    workspaceId: "main",
    flowName: "demo",
    flowPath: FLOW_PATH,
    sourceText: "# Flow: demo\n",
    artifact: { command: process.execPath, args: ["artifact.mjs"], cwd: dir },
    acceptedAt: new Date().toISOString(),
    ...options,
  } as Parameters<typeof createFlowBuild>[0]);
}

function job(overrides: {
  id: string;
  status?: Job["status"];
  runs?: string[];
  updatedAt?: string;
  sourceHash?: string;
  flowPath?: string;
  workspaceId?: string;
  kind?: string;
}): Job {
  return {
    id: overrides.id,
    title: overrides.id,
    description: "",
    status: overrides.status ?? "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00.000Z",
    workspaces: [],
    runs: overrides.runs ?? [`run-${overrides.id}`],
    team: {
      config: {
        workflow: {
          kind: overrides.kind ?? "flowdown-compile",
          verification: {
            workspaceId: overrides.workspaceId ?? "main",
            flowPath: overrides.flowPath ?? FLOW_PATH,
            sourceHash: overrides.sourceHash ?? "hash-a",
          },
        },
      },
    },
  } as unknown as Job;
}

describe("findFlowdownRevisionResumeTarget", () => {
  it("answers null when there is no accepted build to revise", () => {
    expect(
      findFlowdownRevisionResumeTarget({
        jobs: [job({ id: "j1" })],
        workspaceId: "main",
        flowName: "demo",
        flowPath: FLOW_PATH,
      }),
    ).toBeNull();
  });

  it("resumes the completed compile job that owns the latest accepted build", () => {
    const accepted = build();
    const target = findFlowdownRevisionResumeTarget({
      jobs: [job({ id: "j1", runs: ["run-a", "run-b"] })],
      workspaceId: "main",
      flowName: "demo",
      flowPath: FLOW_PATH,
    })!;
    expect(target).toEqual({ jobId: "j1", resumeRunId: "run-b", baseBuildId: accepted.id });
  });

  it("prefers the job whose recorded source hash IS the accepted build's", () => {
    // The ordering rule that matters: a hash match beats recency, so a newer
    // compile of a DIFFERENT revision cannot capture the resume.
    const accepted = build();
    const target = findFlowdownRevisionResumeTarget({
      jobs: [
        job({ id: "newer-other-source", updatedAt: "2030-01-01T00:00:00.000Z", sourceHash: "other" }),
        job({ id: "older-same-source", updatedAt: "2020-01-01T00:00:00.000Z", sourceHash: accepted.sourceHash! }),
      ],
      workspaceId: "main",
      flowName: "demo",
      flowPath: FLOW_PATH,
    })!;
    expect(target.jobId).toBe("older-same-source");
  });

  it("falls back to the most recently updated job when no hash matches", () => {
    build();
    const target = findFlowdownRevisionResumeTarget({
      jobs: [
        job({ id: "older", updatedAt: "2020-01-01T00:00:00.000Z", sourceHash: "x" }),
        job({ id: "newer", updatedAt: "2030-01-01T00:00:00.000Z", sourceHash: "y" }),
      ],
      workspaceId: "main",
      flowName: "demo",
      flowPath: FLOW_PATH,
    })!;
    expect(target.jobId).toBe("newer");
  });

  it("ignores jobs that are not a completed flowdown compile of THIS flow", () => {
    build();
    const rejected = [
      job({ id: "active", status: "active" }),
      job({ id: "no-runs", runs: [] }),
      job({ id: "other-kind", kind: "something-else" }),
      job({ id: "other-workspace", workspaceId: "other" }),
      job({ id: "other-path", flowPath: "/flows/elsewhere/FLOW.md" }),
    ];
    expect(
      findFlowdownRevisionResumeTarget({
        jobs: rejected,
        workspaceId: "main",
        flowName: "demo",
        flowPath: FLOW_PATH,
      }),
    ).toBeNull();
    // Control: one acceptable job among the same set IS found.
    expect(
      findFlowdownRevisionResumeTarget({
        jobs: [...rejected, job({ id: "good" })],
        workspaceId: "main",
        flowName: "demo",
        flowPath: FLOW_PATH,
      })?.jobId,
    ).toBe("good");
  });

  it("compares the flow path resolved, not as written", () => {
    build();
    expect(
      findFlowdownRevisionResumeTarget({
        jobs: [job({ id: "j1", flowPath: "/flows/demo/../demo/FLOW.md" })],
        workspaceId: "main",
        flowName: "demo",
        flowPath: FLOW_PATH,
      })?.jobId,
    ).toBe("j1");
  });
});

describe("verifyFlowdownRevisionBase", () => {
  const ask = (baseBuildId: string) =>
    verifyFlowdownRevisionBase({
      baseBuildId,
      workspaceId: "main",
      flowName: "demo",
      flowPath: FLOW_PATH,
    });

  it("accepts the current accepted build", () => {
    const accepted = build();
    const result = ask(accepted.id);
    expect(result.ok).toBe(true);
    expect(result.ok && result.build.id).toBe(accepted.id);
  });

  it("refuses a build that is not there", () => {
    expect(ask("nope")).toMatchObject({ ok: false, reason: "revision_base_not_found" });
  });

  it("refuses a build belonging to another flow, workspace or path", () => {
    const other = build({ flowName: "other" });
    expect(ask(other.id)).toMatchObject({ ok: false, reason: "revision_base_mismatch" });
  });

  it("refuses once a NEWER accepted build exists", () => {
    // The refusal that stops a revision silently overwriting someone else's
    // later acceptance.
    const first = build();
    build();
    expect(ask(first.id)).toMatchObject({ ok: false, reason: "revision_base_stale" });
  });

  it("names each refusal with a sentence an operator can act on", () => {
    const first = build();
    build();
    const stale = ask(first.id);
    expect(stale.ok).toBe(false);
    expect(!stale.ok && stale.message).toContain("newer accepted build");
    expect(!ask("nope").ok && (ask("nope") as { message: string }).message).toContain(
      "no longer exists",
    );
  });
});

describe("the two build-registry exports the revision path leans on", () => {
  it("listFlowBuilds filters, orders accepted-first and clamps its window", () => {
    const first = build();
    const second = build();
    const failed = build({ status: "failed", acceptedAt: null });

    // acceptedRevision DESC then createdAt DESC: the latest acceptance leads.
    expect(listFlowBuilds().map((b) => b.id)[0]).toBe(second.id);
    expect(listFlowBuilds({ status: "failed" }).map((b) => b.id)).toEqual([failed.id]);
    expect(listFlowBuilds({ flowName: "nothing" })).toEqual([]);
    expect(listFlowBuilds({ workspaceId: "main" }).length).toBe(3);
    expect(listFlowBuilds({ limit: 1 }).map((b) => b.id)).toEqual([second.id]);
    // 0 and negatives clamp UP to 1; a huge limit clamps down to 500.
    expect(listFlowBuilds({ limit: 0 })).toHaveLength(1);
    expect(listFlowBuilds({ limit: -3 })).toHaveLength(1);
    expect(listFlowBuilds({ limit: 10_000 })).toHaveLength(3);
    expect(listFlowBuilds({ offset: -5 })).toHaveLength(3);
    expect(listFlowBuilds({ limit: 1, offset: 1 }).map((b) => b.id)).toEqual([first.id]);
  });

  it("computeFlowSourceHash prefers supplied text and reads the file otherwise", () => {
    const file = nodePath.join(tmpDir, "FLOW.md");
    nodeFs.writeFileSync(file, "on disk\n");
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

    expect(computeFlowSourceHash(file, "supplied")).toBe(sha("supplied"));
    expect(computeFlowSourceHash(file)).toBe(sha("on disk\n"));
    // Supplied text wins even when the path is nonsense, which is what lets a
    // caller hash an in-memory edit before it is written.
    expect(computeFlowSourceHash("/no/such/path", "supplied")).toBe(sha("supplied"));
  });

  it("computeFlowSourceHash answers null rather than throwing for a missing file or a directory", () => {
    expect(computeFlowSourceHash(nodePath.join(tmpDir, "absent.md"))).toBeNull();
    expect(computeFlowSourceHash(tmpDir)).toBeNull();
  });
});
