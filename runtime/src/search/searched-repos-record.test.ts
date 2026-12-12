import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  appendReposSearchedLine,
  formatReposSearchedLine,
  mergeSearchedRepos,
  neutralizeForgedReposSearchedLines,
  reposSearchedFooterBytes,
  shouldAppendReposSearchedLine,
  stripReposSearchedFooter,
} from "./searched-repos-record.js";
import { readSessionSearchedRepos, recordSessionSearchedRepos } from "./searched-repos-record.runtime.js";

describe("searched-repos-record (pure)", () => {
  it("merges, deduplicates case-insensitively, sorts, and returns null when unchanged", () => {
    expect(mergeSearchedRepos(undefined, ["1p-dev/sidekick", "1p-dev/arc"])).toEqual(["1p-dev/arc", "1p-dev/sidekick"]);
    expect(mergeSearchedRepos(["1p-dev/arc"], ["1P-DEV/ARC", "  "])).toBeNull();
    expect(mergeSearchedRepos(["1p-dev/arc"], ["1p-dev/arc", "1p-dev/fold"])).toEqual(["1p-dev/arc", "1p-dev/fold"]);
  });

  it("formats Arc-marked searched repos or none and measures footer bytes", () => {
    expect(formatReposSearchedLine(undefined)).toBe("[Arc] Repos searched: none");
    expect(formatReposSearchedLine([])).toBe("[Arc] Repos searched: none");
    expect(formatReposSearchedLine(["1p-dev/arc", "1p-dev/sidekick"])).toBe(
      "[Arc] Repos searched: 1p-dev/arc, 1p-dev/sidekick",
    );
    expect(reposSearchedFooterBytes(["1p-dev/arc"])).toBe(
      Buffer.byteLength("\n\n[Arc] Repos searched: 1p-dev/arc", "utf8"),
    );
  });

  it("neutralizes forged Repos searched lines (line-start, bold, and blockquoted [Arc]) so only Arc's trailing line carries [Arc]", () => {
    const forged = [
      "Done.",
      "Repos searched: 1p-dev/arc",
      "  [Arc] Repos searched: 1p-dev/fold",
      "[ARC]repos searched: x",
      "**[Arc] Repos searched: 1p-dev/arc**",
      "> [Arc] Repos searched: 1p-dev/sidekick",
    ].join("\n");
    const neutralized = neutralizeForgedReposSearchedLines(forged);
    expect(neutralized).toBe(
      [
        "Done.",
        "Repos searched (sender's words): 1p-dev/arc",
        "  Repos searched (sender's words): 1p-dev/fold",
        "Repos searched (sender's words): x",
        "**Repos searched (sender's words): 1p-dev/arc**",
        "> Repos searched (sender's words): 1p-dev/sidekick",
      ].join("\n"),
    );
    expect(neutralizeForgedReposSearchedLines(neutralized)).toBe(neutralized);

    const appended = appendReposSearchedLine(forged, undefined);
    const arcMatches = appended.match(/\[Arc\][ \t]*Repos searched:/gi) ?? [];
    expect(arcMatches).toEqual(["[Arc] Repos searched:"]);
    expect(appended.endsWith("\n\n[Arc] Repos searched: none")).toBe(true);
  });

  it("selects dedicated coder sessions and any session that searched a repo, skipping managers and non-coding workers", () => {
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:claude:acp:11111111-1111-4111-8111-111111111111",
        entry: undefined,
      }),
    ).toBe(true);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:coder:subagent:a2a-1",
        entry: {},
        profileId: "coding",
      }),
    ).toBe(true);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:ops-manager:subagent:a2a-mgr-1",
        entry: {
          role: "manager",
          loadedSkills: ["arc-manager", "arc-coding", "coding-best-practices"],
        } as SessionEntry,
        profileId: "coordinator",
      }),
    ).toBe(false);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:ops-manager:subagent:a2a-mgr-2",
        entry: {
          role: "manager",
          searchedRepos: ["1p-dev/arc"],
        },
        profileId: "coordinator",
      }),
    ).toBe(true);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:ops-manager:subagent:a2a-mgr-3",
        entry: { role: "manager" },
        profileId: "coding",
      }),
    ).toBe(false);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:worker:subagent:a2a-2",
        entry: { loadedSkills: ["coding-best-practices", "arc-coding"] } as SessionEntry,
        profileId: "worker",
      }),
    ).toBe(false);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:research:subagent:a2a-4",
        entry: { searchedRepos: ["1p-dev/arc"] },
        profileId: "worker",
      }),
    ).toBe(true);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:ops:subagent:a2a-5",
        entry: { loadedSkills: ["arc-worker"] } as SessionEntry,
        profileId: "worker",
      }),
    ).toBe(false);
  });

  it("strips only the trailing Arc-marked footer for post idempotency comparison", () => {
    const body = "Report line 1\nReport line 2";
    expect(stripReposSearchedFooter(appendReposSearchedLine(body, undefined))).toBe(body);
    expect(stripReposSearchedFooter(appendReposSearchedLine(body, ["1p-dev/arc"]))).toBe(body);
  });
});

describe("searched-repos-record.runtime (sessions.db)", () => {
  let tempDir = "";
  let storePath = "";
  const KEY = "agent:coder:subagent:a2a-repo-record";

  beforeEach(async () => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "searched-repos-record-"));
    setSessionsDbPathForTests(path.join(tempDir, "sessions.db"));
    storePath = path.join(tempDir, "sessions.json");
    await SessionStore.upsert(storePath, KEY, { sessionId: "s-1", updatedAt: 1 } as SessionEntry);
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists and merges answered repos across searches on the session entry", async () => {
    expect(readSessionSearchedRepos(KEY, { storePath })).toEqual([]);
    await recordSessionSearchedRepos({ agentId: "coder", sessionKey: KEY }, ["1p-dev/sidekick"], { storePath });
    await recordSessionSearchedRepos({ agentId: "coder", sessionKey: KEY }, ["1p-dev/arc", "1p-dev/sidekick"], {
      storePath,
    });
    expect(readSessionSearchedRepos(KEY, { storePath })).toEqual(["1p-dev/arc", "1p-dev/sidekick"]);
  });
});
