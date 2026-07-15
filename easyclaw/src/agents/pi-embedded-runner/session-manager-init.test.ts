import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CURRENT_EASY_SESSION_VERSION } from "../../config/sessions/types.js";
import { prepareSessionManagerForRun } from "./session-manager-init.js";

describe("prepareSessionManagerForRun session metadata", () => {
  it("stamps the Easy session version on a newly created transcript header", async () => {
    const header: Record<string, unknown> = { type: "session", id: "temporary", cwd: "/old" };
    const sessionManager = {
      sessionId: "temporary",
      flushed: false,
      fileEntries: [header],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: false,
      sessionId: "new-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });

    expect(header).toMatchObject({
      id: "new-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });
  });

  it("does not upgrade the header of an existing legacy transcript", async () => {
    const header: Record<string, unknown> = { type: "session", id: "legacy-session", cwd: "/old" };
    const sessionManager = {
      sessionId: "legacy-session",
      flushed: true,
      fileEntries: [header, { type: "message", message: { role: "assistant" } }],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: true,
      sessionId: "legacy-session",
      cwd: "/workspace",
    });

    expect(header.easySessionVersion).toBeUndefined();
  });

  it("does not upgrade a legacy row merely because its transcript is missing", async () => {
    const header: Record<string, unknown> = { type: "session", id: "temporary", cwd: "/old" };
    const sessionManager = {
      sessionId: "temporary",
      flushed: false,
      fileEntries: [header],
    };

    await prepareSessionManagerForRun({
      sessionManager,
      sessionFile: "unused.jsonl",
      hadSessionFile: false,
      sessionId: "legacy-session",
      cwd: "/workspace",
    });

    expect(header.easySessionVersion).toBeUndefined();
  });

  it("reconciles a zero-byte transcript header with authoritative session metadata", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "session-manager-version-"));
    const sessionFile = path.join(dir, "empty.jsonl");
    await fs.writeFile(sessionFile, "", "utf-8");
    const header: Record<string, unknown> = { type: "session", id: "random", cwd: "/old" };
    const sessionManager = {
      sessionId: "random",
      flushed: true,
      fileEntries: [header],
      byId: new Map([["stale", {}]]),
      labelsById: new Map([["stale", "label"]]),
      leafId: "stale",
    };

    try {
      await prepareSessionManagerForRun({
        sessionManager,
        sessionFile,
        hadSessionFile: true,
        sessionId: "authoritative-session",
        cwd: "/workspace",
        easySessionVersion: CURRENT_EASY_SESSION_VERSION,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }

    expect(header).toMatchObject({
      id: "authoritative-session",
      cwd: "/workspace",
      easySessionVersion: CURRENT_EASY_SESSION_VERSION,
    });
    expect(sessionManager.sessionId).toBe("authoritative-session");
    expect(sessionManager.flushed).toBe(false);
    expect(sessionManager.leafId).toBeNull();
    expect(sessionManager.byId.size).toBe(0);
    expect(sessionManager.labelsById.size).toBe(0);
  });
});
