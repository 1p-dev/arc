import { describe, expect, it } from "vitest";

import { syncPassRanAnyMount, type WorkspaceSyncSummary } from "../../plugin/src/tools/workspace-manager.js";

// A scheduled sync pass announces `workspace.updated` / `workspace.files.updated`
// only when it actually ran a mount. The search-indexer answers those events
// with a full workspace crawl and scope replace, so announcing an all-skipped
// pass rebuilt and shipped the tenant's entire document set -- 1,513 documents
// for zero upserts -- once a minute, forever.

const summary = (status: WorkspaceSyncSummary["status"], mountId = "m1"): WorkspaceSyncSummary => ({
  mountId,
  operationId: status === "skipped" ? "" : "op-1",
  status,
});

describe("syncPassRanAnyMount", () => {
  it("is false when every mount was skipped", () => {
    expect(syncPassRanAnyMount([summary("skipped"), summary("skipped", "m2")])).toBe(false);
  });

  it("is false for an empty result set", () => {
    // Defensive rather than reachable: workspaceSyncAll returns early when the
    // workspace has no mounts, so the gate never sees this. Pinned so the
    // helper stays safe if that early return is ever removed.
    expect(syncPassRanAnyMount([])).toBe(false);
  });

  it("is true when a mount completed", () => {
    expect(syncPassRanAnyMount([summary("done")])).toBe(true);
  });

  it("is true when a mount failed", () => {
    // A failure can land after part of the transfer already happened, so the
    // index still needs telling.
    expect(syncPassRanAnyMount([summary("failed")])).toBe(true);
  });

  it("is true when one mount ran alongside skipped ones", () => {
    expect(syncPassRanAnyMount([summary("skipped"), summary("done", "m2"), summary("skipped", "m3")])).toBe(true);
  });
});
