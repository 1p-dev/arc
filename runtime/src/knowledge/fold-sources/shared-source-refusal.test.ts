import { describe, expect, it } from "vitest";
import { sharedSourceRefusal } from "./shared-source-refusal.js";
import { repositoryOfSourceConfig } from "./source-repository.js";

// Frank, 2026-11-20: a refusal on a Fold source other projects use names who
// can make the change, and for a source that indexes a git repository, that
// linking it as a repository space gives it a description agents see.

describe("the refusal on a Fold source another project uses", () => {
  it("keeps its code, says what was tried, and names the operator's page and the main agent with the id", () => {
    const refusal = sharedSourceRefusal({ id: "manual-fold:1", displayName: "Handbook" }, "remove");
    expect(refusal.code).toBe("source_access_denied");
    expect(refusal.message).toBe(
      'This agent tried to remove the Fold Source "Handbook" (manual-fold:1), which a project it is not part of also uses, so nothing was changed. The operator can, on a project\'s Fold Sources page, or the main agent can, with fold_sources id=manual-fold:1.',
    );
  });

  it("adds, for a source that indexes a git repository, that a repository space carries a description", () => {
    const refusal = sharedSourceRefusal(
      { id: "manual-fold:2", displayName: "Arc", repository: { owner: "example-org", repo: "arc", branch: "main" } },
      "change",
    );
    expect(refusal.message).toContain("tried to change the Fold Source");
    expect(refusal.message).toContain(
      "It indexes the git repository example-org/arc: linked as a repository space instead, it has a description agents see.",
    );
    expect(refusal.message).toContain("memory_accounts");
    expect(refusal.message).toContain(
      "Memories page: remove this plain source, then connect the project from its Fold Community account.",
    );
  });

  it("quotes a source's name without what hides or reorders text", () => {
    const refusal = sharedSourceRefusal({ id: "manual-fold:3", displayName: "Hand\u202ebook" }, "change");
    expect(refusal.message).not.toContain("\u202e");
  });
});

describe("the repository a source's project indexes", () => {
  it("is read from what the catalogue sync recorded, or the copy discovery left, and strictly", () => {
    expect(repositoryOfSourceConfig({ remoteOwner: "example-org", remoteRepo: "arc", remoteBranch: "main" })).toEqual({
      owner: "example-org",
      repo: "arc",
      branch: "main",
    });
    expect(
      repositoryOfSourceConfig({
        discovered: { name: "Arc", config: { remoteOwner: "example-org", remoteRepo: "arc" } },
      }),
    ).toEqual({ owner: "example-org", repo: "arc", branch: null });
    expect(repositoryOfSourceConfig({ remoteOwner: "../etc", remoteRepo: "arc" })).toBeNull();
    expect(repositoryOfSourceConfig({ slug: "handbook" })).toBeNull();
  });
});
