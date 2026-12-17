import { describe, expect, it } from "vitest";
import {
  githubOwnerRepo,
  originUrlOfConfig,
  readHead,
  remoteOwnerRepo,
  sameRepository,
  shaInPackedRefs,
} from "./git-facts.js";
import { fakeCredential, scpOrigin } from "./records.test-helpers.js";
import { ownWorkspaceIds, repositoriesOfConnections } from "./sources.js";

const PLANTED_USERINFO_PART = fakeCredential("token");

describe("remoteOwnerRepo: an origin to its owner and repo, never more", () => {
  it.each([
    [scpOrigin("example-org/arc-records.git"), { owner: "example-org", repo: "arc-records" }],
    [`ssh://${scpOrigin("").slice(0, -1)}/example-org/arc-records.git`, { owner: "example-org", repo: "arc-records" }],
    ["https://github.com/example-org/arc-records", { owner: "example-org", repo: "arc-records" }],
    [
      `https://${["user", PLANTED_USERINFO_PART].join(":")}@github.com/example-org/arc-records.git`,
      { owner: "example-org", repo: "arc-records" },
    ],
    ["https://gitlab.com/group/sub/repo.git", { owner: "group/sub", repo: "repo" }],
    ["file:///srv/example-plan-repo", null],
    ["/srv/example-plan-repo", null],
    ["https://github.com/example-plan-repo", null],
    ["not a url", null],
  ])("%s", (url, expected) => {
    expect(remoteOwnerRepo(url)).toEqual(expected);
  });

  // What the plain-string reader answers is what the pattern it replaced answered, for every shape of remote.
  it.each([
    ["no .git", scpOrigin("example-org/arc-records"), { owner: "example-org", repo: "arc-records" }],
    ["an upper-case .GIT", scpOrigin("example-org/arc-records.GIT"), { owner: "example-org", repo: "arc-records" }],
    ["a nested owner", scpOrigin("example-org/sub/arc-records.git"), { owner: "example-org/sub", repo: "arc-records" }],
    ["a slash straight after the colon", scpOrigin("/example-org/arc-records.git"), null],
    ["an empty path", scpOrigin(""), null],
    ["an empty host", ["git", ":example-org/arc-records.git"].join("@"), null],
    ["a space in the path", scpOrigin("1p dev/example-plan-repo.git"), null],
    [
      "a trailing slash",
      "https://github.com/example-org/arc-records.git/",
      { owner: "example-org", repo: "arc-records" },
    ],
    ["an encoded slash", "https://github.com/example-org%2Farc-records", { owner: "example-org", repo: "arc-records" }],
    ["a port", "ssh://git@github.com:22/example-org/arc-records.git", { owner: "example-org", repo: "arc-records" }], // pii-ok -- a git remote URL in a fixture, not an address
    ["an upper-case host", "HTTPS://GITHUB.COM/example-org/arc-records", { owner: "example-org", repo: "arc-records" }],
    ["no user, so not scp", "github.com:example-org/arc-records", { owner: "example-org", repo: "arc-records" }],
    ["a dot-dot owner", "https://github.com/../example-plan-repo", null],
    ["a dot repo", "https://github.com/1p-dev/.", null],
  ])("%s", (_what, url, expected) => {
    expect(remoteOwnerRepo(url)).toEqual(expected);
  });

  it("names GitHub only for a GitHub host, whatever the user part holds", () => {
    expect(githubOwnerRepo(scpOrigin("example-org/arc-records.git"))).toEqual({
      owner: "example-org",
      repo: "arc-records",
    });
    expect(githubOwnerRepo(scpOrigin("example-org/arc-records.git", "a@b"))).toBeNull();
    expect(githubOwnerRepo(scpOrigin("example-org/arc-records.git", "git", "gitlab.com"))).toBeNull();
  });

  it("compares owner and repo without case", () => {
    expect(
      sameRepository({ owner: "Example-Org", repo: "Arc-Records" }, { owner: "example-org", repo: "arc-records" }),
    ).toBe(true);
    expect(sameRepository({ owner: "example-org", repo: "arc" }, { owner: "example-org", repo: "arc-records" })).toBe(
      false,
    );
  });
});

describe("the .git files", () => {
  it("reads only the origin remote's url", () => {
    const config = `[remote "upstream"]\n\turl = ${scpOrigin("evil/arc-records.git")}\n[remote "origin"]\n\turl = ${scpOrigin("example-org/arc-records.git")}\n`;
    expect(originUrlOfConfig(config)).toBe(scpOrigin("example-org/arc-records.git"));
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
      repo: { kind: "repository", repository: { owner: "example-org", repo: "arc-records", branch: null } },
      fold: { kind: "fold" },
    };
    expect(repositoriesOfConnections(["repo", "fold", "gone"], (id) => spaces[id])).toEqual([
      { owner: "example-org", repo: "arc-records", branch: null },
    ]);
  });
});
