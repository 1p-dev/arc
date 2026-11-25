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

  // What the plain-string reader answers is what the pattern it replaced answered, for every shape of remote.
  it.each([
    ["no .git", scpOrigin("example-org/private-repo"), { owner: "1p-dev", repo: "arc-arc" }],
    ["an upper-case .GIT", scpOrigin("example-org/private-repo.GIT"), { owner: "1p-dev", repo: "arc-arc" }],
    ["a nested owner", scpOrigin("1p-dev/sub/arc-arc.git"), { owner: "1p-dev/sub", repo: "arc-arc" }],
    ["a slash straight after the colon", scpOrigin("/example-org/private-repo.git"), null],
    ["an empty path", scpOrigin(""), null],
    ["an empty host", ["git", ":example-org/private-repo.git"].join("@"), null],
    ["a space in the path", scpOrigin("1p dev/arc-arc.git"), null],
    ["a trailing slash", "https://github.com/example-org/private-repo.git/", { owner: "1p-dev", repo: "arc-arc" }],
    ["an encoded slash", "https://github.com/1p-dev%2Farc-arc", { owner: "1p-dev", repo: "arc-arc" }],
    ["a port", "ssh://git@github.com:22/example-org/private-repo.git", { owner: "1p-dev", repo: "arc-arc" }], // pii-ok -- a git remote URL in a fixture, not an address
    ["an upper-case host", "HTTPS://GITHUB.COM/example-org/private-repo", { owner: "1p-dev", repo: "arc-arc" }],
    ["no user, so not scp", "github.com:example-org/private-repo", { owner: "1p-dev", repo: "arc-arc" }],
    ["a dot-dot owner", "https://github.com/../arc-arc", null],
    ["a dot repo", "https://github.com/1p-dev/.", null],
  ])("%s", (_what, url, expected) => {
    expect(remoteOwnerRepo(url)).toEqual(expected);
  });

  it("names GitHub only for a GitHub host, whatever the user part holds", () => {
    expect(githubOwnerRepo(scpOrigin("example-org/private-repo.git"))).toEqual({ owner: "1p-dev", repo: "arc-arc" });
    expect(githubOwnerRepo(scpOrigin("example-org/private-repo.git", "a@b"))).toBeNull();
    expect(githubOwnerRepo(scpOrigin("example-org/private-repo.git", "git", "gitlab.com"))).toBeNull();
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
