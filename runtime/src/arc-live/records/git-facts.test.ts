import { describe, expect, it } from "vitest";
import { originUrlOfConfig, readHead, remoteOwnerRepo, sameRepository, shaInPackedRefs } from "./git-facts.js";
import { fakeCredential, scpOrigin } from "./records.test-helpers.js";
import { ownWorkspaceIds, repositoriesOfConnections } from "./sources.js";

const PLANTED_USERINFO_PART = fakeCredential("token");

describe("remoteOwnerRepo: an origin to its owner and repo, never more", () => {
  it.each([
    [scpOrigin("example-org/private-repo.git"), { owner: "1p-dev", repo: "arc-arc" }],
    [`ssh://${scpOrigin("").slice(0, -1)}/example-org/private-repo.git`, { owner: "1p-dev", repo: "arc-arc" }],
    ["https://github.com/example-org/private-repo", { owner: "1p-dev", repo: "arc-arc" }],
    [
      `https://${["user", PLANTED_USERINFO_PART].join(":")}@github.com/example-org/private-repo.git`,
      { owner: "1p-dev", repo: "arc-arc" },
    ],
    ["https://gitlab.com/group/sub/repo.git", { owner: "group/sub", repo: "repo" }],
    ["file:///srv/arc-arc", null],
    ["/srv/arc-arc", null],
    ["https://github.com/arc-arc", null],
    ["not a url", null],
  ])("%s", (url, expected) => {
    expect(remoteOwnerRepo(url)).toEqual(expected);
  });

  it("compares owner and repo without case", () => {
    expect(sameRepository({ owner: "1P-Dev", repo: "Arc-Arc" }, { owner: "1p-dev", repo: "arc-arc" })).toBe(true);
    expect(sameRepository({ owner: "1p-dev", repo: "arc" }, { owner: "1p-dev", repo: "arc-arc" })).toBe(false);
  });
});

describe("the .git files", () => {
  it("reads only the origin remote's url", () => {
    const config = `[remote "upstream"]\n\turl = ${scpOrigin("evil/arc-arc.git")}\n[remote "origin"]\n\turl = ${scpOrigin("example-org/private-repo.git")}\n`;
    expect(originUrlOfConfig(config)).toBe(scpOrigin("example-org/private-repo.git"));
    expect(originUrlOfConfig('[remote "upstream"]\n\turl = x\n')).toBeNull();
  });

  it("reads HEAD as a sha or a branch ref, and nothing else", () => {
    expect(readHead(`${"a".repeat(40)}\n`)).toEqual({ sha: "a".repeat(40) });
    expect(readHead("ref: refs/heads/main\n")).toEqual({ ref: "refs/heads/main" });
    expect(readHead("ref: refs/heads/../../config\n")).toBeNull();
    expect(readHead("ref: refs/tags/v1\n")).toBeNull();
    expect(shaInPackedRefs(`${"b".repeat(40)} refs/heads/main\n`, "refs/heads/main")).toBe("b".repeat(40));
  });
});

describe("where the records are looked for", () => {
  it("takes the project's own workspaces only, each once", () => {
    expect(ownWorkspaceIds({ linkedIds: ["ws-a", "ws-b"], defaultWorkspaceId: "ws-a" })).toEqual(["ws-a", "ws-b"]);
    expect(ownWorkspaceIds({ linkedIds: [], defaultWorkspaceId: null })).toEqual([]);
  });

  it("takes the repositories of the connected repository spaces only", () => {
    const spaces: Record<string, { kind: string; repository?: { owner: string; repo: string; branch: null } }> = {
      repo: { kind: "repository", repository: { owner: "1p-dev", repo: "arc-arc", branch: null } },
      fold: { kind: "fold" },
    };
    expect(repositoriesOfConnections(["repo", "fold", "gone"], (id) => spaces[id])).toEqual([
      { owner: "1p-dev", repo: "arc-arc", branch: null },
    ]);
  });
});
