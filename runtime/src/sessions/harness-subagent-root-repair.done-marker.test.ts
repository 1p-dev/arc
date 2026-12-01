import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { repairHarnessSubagentRoots } from "./harness-subagent-root-repair.js";

describe("repairHarnessSubagentRoots done-marker", () => {
  let tempRoot = "";
  let previousStateDir: string | undefined;
  const storePath = () => path.join(tempRoot, "state", "agents", "main", "sessions", "sessions.json");

  beforeEach(async () => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "harness-root-repair-marker-"));
    const stateDir = path.join(tempRoot, "state");
    fs.mkdirSync(path.dirname(storePath()), { recursive: true });
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
    setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
    clearConfigCache();

    for (let i = 0; i < 20; i++) {
      await SessionStore.upsert(storePath(), `agent:main:chat:${i}`, {
        sessionId: `sid-${i}`,
        updatedAt: i + 1,
      } as SessionEntry);
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closeChatCatalogDbForTests();
    setChatCatalogDbPathForTests(null);
    if (previousStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    }
    clearConfigCache();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("writes a done-marker after the first full run so later boots skip SessionStore.forEach completely", async () => {
    const forEachSpy = vi.spyOn(SessionStore, "forEach");

    // dryRun scans without setting the marker.
    await repairHarnessSubagentRoots({ dryRun: true });
    expect(forEachSpy).toHaveBeenCalledTimes(1);

    // First real run scans once and stamps the done-marker.
    forEachSpy.mockClear();
    await repairHarnessSubagentRoots();
    expect(forEachSpy).toHaveBeenCalledTimes(1);

    // Subsequent boot run hits the done-marker: 0 SessionStore.forEach calls.
    forEachSpy.mockClear();
    expect(await repairHarnessSubagentRoots()).toEqual([]);
    expect(forEachSpy).not.toHaveBeenCalled();

    // Explicit force bypasses the marker when requested.
    await repairHarnessSubagentRoots({ force: true });
    expect(forEachSpy).toHaveBeenCalledTimes(1);
  });
});
