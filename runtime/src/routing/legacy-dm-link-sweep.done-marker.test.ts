import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import type { SessionEntry } from "../config/sessions/types.js";

const mocks = vi.hoisted(() => ({
  mutateConfigFile: vi.fn(async () => true),
}));

vi.mock("../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/mutate.js")>()),
  mutateConfigFile: mocks.mutateConfigFile,
}));

const { runLegacyDeliveryLinkSweep } = await import("./legacy-dm-link-sweep.js");

describe("runLegacyDeliveryLinkSweep done-marker and key-only lookup", () => {
  let tempRoot = "";
  let storePath = "";
  let prevStateDir: string | undefined;

  beforeEach(async () => {
    mocks.mutateConfigFile.mockClear().mockResolvedValue(true);
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-sweep-marker-"));
    const stateDir = path.join(tempRoot, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));

    await SessionStore.upsert(storePath, "agent:main:main", {
      sessionId: "main-sid",
      updatedAt: 1,
      lastChannel: "telegram",
      lastTo: "telegram:12345",
      lastAccountId: "main",
    } as SessionEntry);
    await SessionStore.upsert(storePath, "agent:main:telegram:main:direct:other-user", {
      sessionId: "other-sid",
      updatedAt: 2,
    } as SessionEntry);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("avoids SessionStore.list() full JSON parsing on the first boot and skips all store reads on later boots", async () => {
    const cfg = {
      session: { store: storePath },
      agents: { list: [{ id: "main" }] },
    } as PlayerOneConfig;

    const listSpy = vi.spyOn(SessionStore, "list");
    const getSpy = vi.spyOn(SessionStore, "get");

    const first = await runLegacyDeliveryLinkSweep({ cfg });
    expect(first.written).toBe(0);
    expect(first.skipped[0]?.reason).toContain("per-sender");
    // Must use key-only prefix lookup, never SessionStore.list().
    expect(listSpy).not.toHaveBeenCalled();
    expect(getSpy).toHaveBeenCalled();

    // Second boot hits the done-marker: zero SessionStore reads.
    getSpy.mockClear();
    listSpy.mockClear();
    const second = await runLegacyDeliveryLinkSweep({ cfg });
    expect(second).toEqual({ written: 0, skipped: [] });
    expect(getSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  });
});
