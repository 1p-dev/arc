import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  appendReposSearchedLine,
  appendReposSearchedLineWithinLimit,
  formatReposSearchedLine,
  mergeSearchedRepos,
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

  it("formats searched repos or none", () => {
    expect(formatReposSearchedLine(undefined)).toBe("Repos searched: none");
    expect(formatReposSearchedLine([])).toBe("Repos searched: none");
    expect(formatReposSearchedLine(["1p-dev/arc", "1p-dev/sidekick"])).toBe(
      "Repos searched: 1p-dev/arc, 1p-dev/sidekick",
    );
  });

  it("selects coding sessions and any session that searched a repo, skipping other non-coding workers", () => {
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
        sessionKey: "agent:worker:subagent:a2a-2",
        entry: { loadedSkills: ["coding-best-practices"] },
        profileId: "worker",
      }),
    ).toBe(true);
    expect(
      shouldAppendReposSearchedLine({
        sessionKey: "agent:worker:subagent:a2a-3",
        entry: { loadedSkills: ["arc-coding"] },
        profileId: "worker",
      }),
    ).toBe(true);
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
        entry: { loadedSkills: ["arc-worker"] },
        profileId: "worker",
      }),
    ).toBe(false);
  });

  it("never pushes an otherwise-valid message over limitBytes when appending the footer", () => {
    const limit = 120;
    const short = "All checks green.";
    expect(appendReposSearchedLineWithinLimit(short, ["1p-dev/arc"], limit)).toBe(
      "All checks green.\n\nRepos searched: 1p-dev/arc",
    );

    const nearLimit = "é".repeat(58); // 116 UTF-8 bytes <= 120
    const fitted = appendReposSearchedLineWithinLimit(nearLimit, ["1p-dev/arc"], limit);
    expect(Buffer.byteLength(fitted, "utf8")).toBeLessThanOrEqual(limit);
    expect(fitted.endsWith("\n\nRepos searched: 1p-dev/arc")).toBe(true);

    const alreadyOver = "x".repeat(limit + 10);
    expect(appendReposSearchedLineWithinLimit(alreadyOver, ["1p-dev/arc"], limit)).toBe(alreadyOver);
  });

  it("strips only the trailing Repos searched footer for post idempotency comparison", () => {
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
    await recordSessionSearchedRepos({ agentId: "coder", sessionKey: KEY }, ["1p-dev/sidekick"], {
      storePath,
    });
    await recordSessionSearchedRepos({ agentId: "coder", sessionKey: KEY }, ["1p-dev/arc", "1p-dev/sidekick"], {
      storePath,
    });
    expect(readSessionSearchedRepos(KEY, { storePath })).toEqual(["1p-dev/arc", "1p-dev/sidekick"]);
  });
});
