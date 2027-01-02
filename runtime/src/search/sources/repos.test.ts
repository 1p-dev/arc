import { describe, expect, it } from "vitest";
import {
  buildSearchStatusLines,
  formatRepoTarget,
  matchRepositorySpaces,
  parseRepoQuery,
  type RepoMatchCandidate,
} from "./repos.js";

const ARC_MAIN: RepoMatchCandidate = {
  sourceId: "manual-fold:arc-main",
  ref: "fold-community://fold.example.com/arc-main",
  repository: { owner: "1p-dev", repo: "arc", branch: "main" },
};

const ARC_DEV: RepoMatchCandidate = {
  sourceId: "manual-fold:arc-dev",
  ref: "fold-community://fold.example.com/arc-dev",
  repository: { owner: "1p-dev", repo: "arc", branch: "dev" },
};

const FOLD_MAIN: RepoMatchCandidate = {
  sourceId: "manual-fold:fold-main",
  ref: "fold-community://fold.example.com/fold-main",
  repository: { owner: "1p-dev", repo: "fold", branch: "main" },
};

const GITLAB_NESTED: RepoMatchCandidate = {
  sourceId: "manual-fold:gitlab-nested",
  ref: "fold-community://fold.example.com/gitlab-nested",
  repository: { owner: "acme/platform/core", repo: "billing", branch: "main" },
};

const OTHER_ORG_FOLD: RepoMatchCandidate = {
  sourceId: "manual-fold:other-fold",
  ref: "fold-community://fold.example.com/other-fold",
  repository: { owner: "other-org", repo: "fold", branch: null },
};

describe("parseRepoQuery", () => {
  it("parses bare names, owner/repo, optional @branch, GitLab nested groups, and git URLs", () => {
    expect(parseRepoQuery("arc")).toEqual({ kind: "bare", repo: "arc" });
    expect(parseRepoQuery("  1P-DEV/Arc  ")).toEqual({ kind: "full", full: "1p-dev/arc" });
    expect(parseRepoQuery("1p-dev/arc@main")).toEqual({ kind: "full", full: "1p-dev/arc", branch: "main" });
    expect(parseRepoQuery("arc@dev")).toEqual({ kind: "bare", repo: "arc", branch: "dev" });
    expect(parseRepoQuery("acme/platform/core/billing")).toEqual({
      kind: "full",
      full: "acme/platform/core/billing",
    });
    expect(parseRepoQuery("https://github.com/1p-dev/arc.git")).toEqual({ kind: "full", full: "1p-dev/arc" });
    expect(parseRepoQuery("https://github.com/1p-dev/arc/")).toEqual({ kind: "full", full: "1p-dev/arc" });
    expect(parseRepoQuery("https://github.com/1p-dev/arc.git@dev")).toEqual({
      kind: "full",
      full: "1p-dev/arc",
      branch: "dev",
    });
    const sshArc = "git@github.com:1p-dev/arc.git"; // pii-ok: SSH git URL fixture
    const sshArcMain = "git@github.com:1p-dev/arc.git@main"; // pii-ok: SSH git URL fixture
    const sshGitlab = "ssh://git@gitlab.com/acme/platform/core/billing.git"; // pii-ok: SSH git URL fixture
    expect(parseRepoQuery(sshArc)).toEqual({ kind: "full", full: "1p-dev/arc" });
    expect(parseRepoQuery(sshArcMain)).toEqual({
      kind: "full",
      full: "1p-dev/arc",
      branch: "main",
    });
    expect(parseRepoQuery(sshGitlab)).toEqual({
      kind: "full",
      full: "acme/platform/core/billing",
    });
    expect(parseRepoQuery("   ")).toBeNull();
  });
});

describe("matchRepositorySpaces", () => {
  it("matches bare, owner/repo, @branch, git URLs, and GitLab paths case-insensitively", () => {
    const reachable = [ARC_MAIN, FOLD_MAIN, GITLAB_NESTED];
    expect(matchRepositorySpaces(["ARC"], reachable)).toEqual([{ status: "matched", query: "ARC", ...ARC_MAIN }]);
    expect(matchRepositorySpaces(["1P-DEV/ARC"], reachable)).toEqual([
      { status: "matched", query: "1P-DEV/ARC", ...ARC_MAIN },
    ]);
    expect(matchRepositorySpaces(["https://github.com/1p-dev/fold.git"], reachable)).toEqual([
      { status: "matched", query: "https://github.com/1p-dev/fold.git", ...FOLD_MAIN },
    ]);
    const sshFoldMain = "git@github.com:1p-dev/fold.git@MAIN"; // pii-ok: SSH git URL fixture
    expect(matchRepositorySpaces([sshFoldMain], reachable)).toEqual([
      { status: "matched", query: sshFoldMain, ...FOLD_MAIN },
    ]);
    expect(matchRepositorySpaces(["acme/platform/core/billing"], reachable)).toEqual([
      { status: "matched", query: "acme/platform/core/billing", ...GITLAB_NESTED },
    ]);
  });

  it("reports none for an unknown repo or mismatched branch, and deduplicates repeated spellings", () => {
    expect(matchRepositorySpaces(["missing", "1p-dev/arc@release", "MISSING"], [ARC_MAIN])).toEqual([
      { status: "none", query: "missing" },
      { status: "none", query: "1p-dev/arc@release" },
    ]);
  });

  it("reports ambiguous when two branches exist for one repo, and disambiguates with @branch", () => {
    const reachable = [ARC_MAIN, ARC_DEV];
    expect(matchRepositorySpaces(["arc", "1p-dev/arc"], reachable)).toEqual([
      { status: "ambiguous", query: "arc", candidates: [ARC_MAIN, ARC_DEV] },
      { status: "ambiguous", query: "1p-dev/arc", candidates: [ARC_MAIN, ARC_DEV] },
    ]);
    expect(matchRepositorySpaces(["1p-dev/arc@dev"], reachable)).toEqual([
      { status: "matched", query: "1p-dev/arc@dev", ...ARC_DEV },
    ]);
  });

  it("reports ambiguous when two owners share a repo name, and disambiguates with owner/repo", () => {
    const reachable = [FOLD_MAIN, OTHER_ORG_FOLD];
    expect(matchRepositorySpaces(["fold"], reachable)).toEqual([
      { status: "ambiguous", query: "fold", candidates: [FOLD_MAIN, OTHER_ORG_FOLD] },
    ]);
    expect(matchRepositorySpaces(["other-org/fold"], reachable)).toEqual([
      { status: "matched", query: "other-org/fold", ...OTHER_ORG_FOLD },
    ]);
  });
});

describe("buildSearchStatusLines", () => {
  it("returns empty when no repos were named and nothing timed out", () => {
    expect(buildSearchStatusLines({ ranSourceIds: new Set(["fold:own"]) })).toEqual([]);
  });

  it("renders searched, missing, ambiguous, timed-out repo lines and separate non-repo timeout lines", () => {
    const lines = buildSearchStatusLines({
      repoMatches: [
        { status: "matched", query: "1p-dev/arc", ...ARC_MAIN },
        { status: "matched", query: "1p-dev/fold", ...FOLD_MAIN },
        { status: "none", query: "ghost" },
        { status: "ambiguous", query: "arc", candidates: [ARC_MAIN, ARC_DEV] },
      ],
      timedOutSources: [
        { sourceId: FOLD_MAIN.sourceId, shownAs: FOLD_MAIN.ref, reason: "timeout", deadlineMs: 3500 },
        { sourceId: "fold:team-notes", shownAs: "fold:team-notes", reason: "timeout", deadlineMs: 3500 },
        { sourceId: "fold:busy", shownAs: "fold:busy", reason: "backpressure", deadlineMs: 3500 },
      ],
      ranSourceIds: new Set([ARC_MAIN.sourceId]),
      countsBySourceId: new Map([[ARC_MAIN.sourceId, { shown: 2, candidates: 5 }]]),
    });
    expect(formatRepoTarget(OTHER_ORG_FOLD.repository)).toBe("other-org/fold");
    expect(lines).toEqual([
      "Repos:",
      "- 1p-dev/arc (1p-dev/arc@main): searched (2 hits)",
      '- 1p-dev/fold (1p-dev/fold@main): timed out (3500ms), not searched -- search again with repos: ["1p-dev/fold"]',
      "- ghost: no memory space for this repository",
      `- arc: ambiguous -- candidates: 1p-dev/arc@main (${ARC_MAIN.ref}), 1p-dev/arc@dev (${ARC_DEV.ref})`,
      "Timed out (not searched): fold:team-notes (3500ms) -- search again.",
      "Timed out (not searched): fold:busy (backend at capacity) -- search again.",
    ]);
  });

  it("marks a matched repo that failed without a timeout as not searched with its reason, never searched", () => {
    const lines = buildSearchStatusLines({
      repoMatches: [
        { status: "matched", query: "1p-dev/arc", ...ARC_MAIN },
        { status: "matched", query: "1p-dev/fold", ...FOLD_MAIN },
      ],
      ranSourceIds: new Set([ARC_MAIN.sourceId]),
      failedReasons: new Map([[FOLD_MAIN.sourceId, "error: 502 bad gateway"]]),
      countsBySourceId: new Map([[ARC_MAIN.sourceId, { shown: 1 }]]),
    });
    expect(lines).toEqual([
      "Repos:",
      "- 1p-dev/arc (1p-dev/arc@main): searched (1 hit)",
      "- 1p-dev/fold (1p-dev/fold@main): not searched (error: 502 bad gateway)",
    ]);
  });

  it("renders one plain 'not searched' line when a matched repo did not run and has no failure reason", () => {
    const lines = buildSearchStatusLines({
      repoMatches: [{ status: "matched", query: "1p-dev/arc", ...ARC_MAIN }],
      ranSourceIds: new Set(),
    });
    expect(lines).toEqual(["Repos:", "- 1p-dev/arc (1p-dev/arc@main): not searched"]);
  });

  it("renders plain top-of-answer partial notices for strict-pass partial hits and single-angle timeouts", () => {
    const lines = buildSearchStatusLines({
      repoMatches: [{ status: "matched", query: "1p-dev/fold", ...FOLD_MAIN }],
      timedOutSources: [
        {
          sourceId: FOLD_MAIN.sourceId,
          shownAs: FOLD_MAIN.ref,
          reason: "timeout",
          deadlineMs: 3500,
          partialAngle: true,
        },
        { sourceId: "fts5", shownAs: "fts5", reason: "partial", deadlineMs: 8500 },
        { sourceId: "skills", shownAs: "skills", reason: "timeout", deadlineMs: 5000, partialAngle: true },
      ],
      ranSourceIds: new Set([FOLD_MAIN.sourceId, "fts5", "skills"]),
      countsBySourceId: new Map([[FOLD_MAIN.sourceId, { shown: 1, candidates: 2 }]]),
    });
    expect(lines).toEqual([
      "Repos:",
      "- 1p-dev/fold (1p-dev/fold@main): searched (1 hit), partial -- one query angle did not finish (3500ms)",
      "Partial (fts5): only all-words matches returned because the wider search timed out; try fewer or rarer words if needed.",
      "Partial (skills): one query angle did not finish (5000ms) -- search again if needed.",
    ]);
  });
});
