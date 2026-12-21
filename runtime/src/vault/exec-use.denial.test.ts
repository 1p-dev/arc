import { describe, expect, it, vi } from "vitest";

vi.mock("../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/store.js")>()),
  getProject: () => null,
}));

import { buildVaultCommandDenialMessage } from "./exec-use.js";

/**
 * #530. The denial an agent sees must name both sides of the mismatch, because
 * the usual cause is not an absent grant but a run judged to be in one Project
 * asking for an item that lives in another. Project names and item ids only.
 */
describe("buildVaultCommandDenialMessage", () => {
  const resolveProjectName = (projectId: string) =>
    ({ proj_flow: "Daily Intake", proj_other: "Shared Credentials" })[projectId];

  it("names the Project the run was judged to be in and the Project the item lives in", () => {
    const message = buildVaultCommandDenialMessage({
      denied: [{ itemId: "item_1", projectId: "proj_other" }],
      callerProjectId: "proj_flow",
      deps: { resolveProjectName },
    });

    expect(message).toContain("item_1");
    expect(message).toContain("Daily Intake");
    expect(message).toContain("Shared Credentials");
  });

  it("says so plainly when the run carries no Project at all", () => {
    const message = buildVaultCommandDenialMessage({
      denied: [{ itemId: "item_1" }],
      callerProjectId: undefined,
      deps: { resolveProjectName },
    });

    expect(message).toContain("no Project");
  });

  it("falls back to the id when a Project has no resolvable name", () => {
    const message = buildVaultCommandDenialMessage({
      denied: [{ itemId: "item_1", projectId: "proj_deleted" }],
      callerProjectId: "proj_flow",
      deps: { resolveProjectName: () => undefined },
    });

    expect(message).toContain("proj_deleted");
  });

  it("keeps the remedy the agent is meant to act on", () => {
    const message = buildVaultCommandDenialMessage({
      denied: [{ itemId: "item_1", projectId: "proj_other" }],
      callerProjectId: "proj_flow",
      deps: { resolveProjectName },
    });

    expect(message).toContain("oc_vault action=access_request");
    expect(message).toContain("vault-router");
    // A key held back by a block is lent per job: a grant alone will not open it, and the refusal says what to ask.
    expect(message).toContain("If access_request answers use_held");
    expect(message).toContain("lend it to you for this job");
  });

  it("does not repeat the Project when the item already lives in the caller's", () => {
    // Same Project on both sides means the denial is a missing grant, not a
    // mismatch, and saying it twice would point the agent at the wrong remedy.
    const message = buildVaultCommandDenialMessage({
      denied: [{ itemId: "item_1", projectId: "proj_flow" }],
      callerProjectId: "proj_flow",
      deps: { resolveProjectName },
    });

    expect(message).toContain("Daily Intake");
    expect(message).not.toContain("item_1 is in Project");
  });
});
