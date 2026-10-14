/**
 * Characterisation pins for the Flowdown semantic-lint registry's storage
 * contract -- the parts `flowdown-semantic-lint.test.ts` exercises through the
 * lint tool but never asserts at the store's own boundary: the single-shot
 * completion guard, the key normalisation that decides whether a later inspect
 * finds the record at all, and the `stale` / `missing` distinction.
 *
 * Chunk 17, lane 17B. Written green against the module in `plugin/src`, then
 * repointed with it at `runtime/src/flowdown/builds/semantic-lint-registry.ts`.
 *
 * Why these three matter: the registry is compile AUTHORITY. `missing` means
 * "lint has not run", `stale` means "it ran against different bytes" -- and a
 * dispatch permit is only issued off a `pass`. A lookup that misses because a
 * caller passed an untrimmed workspace id or a relative path reads as "never
 * linted", which is the safe direction but silently costs a re-lint; a
 * completion that overwrote a finished row would be the unsafe direction.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { closeOrchestrationDb as closeDb, getOrchestrationDb as getDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  completeFlowdownSemanticLint,
  inspectCurrentFlowdownSemanticLint,
  startFlowdownSemanticLint,
} from "../../runtime/src/flowdown/builds/semantic-lint-registry.js";

const SOURCE_HASH = "a".repeat(64);
const REVIEW_HASH = "b".repeat(64);

let directory: string;
let flowPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "flowdown-semantic-lint-store-"));
  flowPath = join(directory, "flows", "pinned", "FLOW.md");
  setDbPathForTests(join(directory, "plugin.db"));
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

const key = () => ({
  sourceHash: SOURCE_HASH,
  reviewHash: REVIEW_HASH,
  flowPath,
  workspaceId: "ws-1",
});

const passing = [{ rule: "L1", status: "pass", message: "ok" }] as never;

describe("semantic lint registry: the completion guard", () => {
  it("completes a pending run once", () => {
    const started = startFlowdownSemanticLint(key());
    completeFlowdownSemanticLint({ id: started.id, status: "pass", results: passing });
    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({
      id: started.id,
      status: "pass",
    });
  });

  it("will not re-complete a finished run", () => {
    const started = startFlowdownSemanticLint(key());
    completeFlowdownSemanticLint({ id: started.id, status: "fail", error: "L13 error" });

    completeFlowdownSemanticLint({ id: started.id, status: "pass", results: passing });

    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({
      id: started.id,
      status: "fail",
      error: "L13 error",
    });
  });

  it("ignores a completion for an id that does not exist", () => {
    const started = startFlowdownSemanticLint(key());
    completeFlowdownSemanticLint({ id: "no-such-run", status: "pass", results: passing });
    // Control: the real row is untouched and still pending.
    const row = getDb()
      .prepare("SELECT status FROM flow_semantic_lint_results WHERE id = ?")
      .get(started.id) as { status: string };
    expect(row.status).toBe("pending");
    expect(
      getDb().prepare("SELECT COUNT(*) AS n FROM flow_semantic_lint_results").get(),
    ).toMatchObject({ n: 1 });
  });

  /**
   * A `pass` carrying no findings, or carrying a finding the linter itself
   * reported as unusable, is downgraded on the way IN as well as on the way
   * out -- so the stored row never says `pass` either.
   */
  it("stores an empty pass as incomplete rather than as a pass", () => {
    const started = startFlowdownSemanticLint(key());
    completeFlowdownSemanticLint({ id: started.id, status: "pass", results: [] });
    const row = getDb()
      .prepare("SELECT status FROM flow_semantic_lint_results WHERE id = ?")
      .get(started.id) as { status: string };
    expect(row.status).toBe("incomplete");
  });

  it("does not downgrade a fail carrying no results", () => {
    const started = startFlowdownSemanticLint(key());
    completeFlowdownSemanticLint({ id: started.id, status: "fail", results: [] });
    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({ status: "fail" });
  });
});

describe("semantic lint registry: the lookup key", () => {
  it("stores the key normalised: hashes lowercased, path resolved, workspace trimmed", () => {
    const started = startFlowdownSemanticLint({
      sourceHash: SOURCE_HASH.toUpperCase(),
      reviewHash: REVIEW_HASH.toUpperCase(),
      flowPath: join(directory, "flows", "pinned", ".", "FLOW.md"),
      workspaceId: "  ws-1  ",
    });
    expect(started.sourceHash).toBe(SOURCE_HASH);
    expect(started.reviewHash).toBe(REVIEW_HASH);
    expect(started.flowPath).toBe(resolve(flowPath));
    expect(started.workspaceId).toBe("ws-1");
  });

  it("finds a record started under an upper-cased, untrimmed, unresolved key", () => {
    const started = startFlowdownSemanticLint({
      sourceHash: SOURCE_HASH.toUpperCase(),
      reviewHash: REVIEW_HASH.toUpperCase(),
      flowPath: join(directory, "flows", "pinned", ".", "FLOW.md"),
      workspaceId: "  ws-1  ",
    });
    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({ id: started.id });
  });

  it("does not match a record from another Workspace", () => {
    startFlowdownSemanticLint(key());
    expect(inspectCurrentFlowdownSemanticLint({ ...key(), workspaceId: "ws-2" })).toMatchObject({
      status: "missing",
      id: null,
    });
  });

  it("returns the newest record when a flow is linted twice under one key", () => {
    const first = startFlowdownSemanticLint({ ...key(), now: 1_000 });
    const second = startFlowdownSemanticLint({ ...key(), now: 2_000 });
    expect(first.id).not.toBe(second.id);
    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({ id: second.id });
  });
});

describe("semantic lint registry: missing versus stale", () => {
  it("reports missing, with no error, when the flow has never been linted", () => {
    expect(inspectCurrentFlowdownSemanticLint(key())).toMatchObject({
      status: "missing",
      id: null,
      error: null,
      results: [],
      createdAt: null,
      completedAt: null,
    });
  });

  it("reports stale, with the reason, once the source has changed under it", () => {
    startFlowdownSemanticLint(key());
    const after = inspectCurrentFlowdownSemanticLint({
      ...key(),
      sourceHash: "c".repeat(64),
    });
    expect(after).toMatchObject({
      status: "stale",
      id: null,
      error: "The source or review changed after semantic lint completed.",
    });
  });

  it("reports stale when only the review changed", () => {
    startFlowdownSemanticLint(key());
    expect(
      inspectCurrentFlowdownSemanticLint({ ...key(), reviewHash: "d".repeat(64) }),
    ).toMatchObject({ status: "stale" });
  });

  /**
   * Control for the two above: staleness is scoped to the same flow path and
   * Workspace, so a record for a DIFFERENT flow cannot make this one stale --
   * it stays `missing`.
   */
  it("does not let another flow's record make this one stale", () => {
    startFlowdownSemanticLint({ ...key(), flowPath: join(directory, "flows", "other", "FLOW.md") });
    expect(
      inspectCurrentFlowdownSemanticLint({ ...key(), sourceHash: "c".repeat(64) }),
    ).toMatchObject({ status: "missing", error: null });
  });

  it("echoes the requested key back on a missing or stale answer", () => {
    const answer = inspectCurrentFlowdownSemanticLint({
      sourceHash: SOURCE_HASH.toUpperCase(),
      reviewHash: REVIEW_HASH.toUpperCase(),
      flowPath: join(directory, "flows", "pinned", ".", "FLOW.md"),
      workspaceId: "  ws-1  ",
    });
    expect(answer).toMatchObject({
      status: "missing",
      sourceHash: SOURCE_HASH,
      reviewHash: REVIEW_HASH,
      flowPath: resolve(flowPath),
      workspaceId: "ws-1",
    });
  });
});
