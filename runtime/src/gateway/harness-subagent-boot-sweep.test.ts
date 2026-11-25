import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearConfigCache, writeConfigFile, type PlayerOneConfig } from "../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { getManySessionEntries, listSessionKeysMatching, updateSessionStoreEntry } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { endHarnessSubagentsLeftRunning, type HarnessSubagentSweepDeps } from "./harness-subagent-boot-sweep.js";

/**
 * A-1125-65 (25 Nov 2026, mai): nine of a harness's own subagents sat "running" in Live arc's Chats, each last touched
 * at a morning restart. A gateway that stops mid-run ends none of them, so the next one does, at boot, as finished.
 * On a session store on disk, as the gateway reads it.
 */

const PARENT = "agent:arc-coder:acp:7f1f312c-0000-4000-8000-000000000001";
const LEFT_A = "agent:arc-coder:subagent:harness-aaaaaaaaaaaaaaaaaaaaaaaa";
const LEFT_B = "agent:arc-coder:subagent:harness-bbbbbbbbbbbbbbbbbbbbbbbb";
const LIVE = "agent:arc-coder:subagent:harness-cccccccccccccccccccccccc";
const FINISHED = "agent:arc-coder:subagent:harness-dddddddddddddddddddddddd";
/** A key of the shape with no harness subagent on its row: not this sweep's. */
const LOOKALIKE = "agent:arc-coder:subagent:harness-eeeeeeeeeeeeeeeeeeeeeeee";
const OTHER_RUNNING = "agent:arc-coder:subagent:a2a-ffffffff-0000-4000-8000-000000000002";
const BOOT = 1_764_090_000_000;

let tempRoot = "";
let storePath = "";
let previousStateDir: string | undefined;

const subagent = (status: string): Partial<SessionEntry> => ({
  sessionId: `s-${status}-${Math.random()}`,
  updatedAt: 1,
  startedAt: 1,
  status: status as SessionEntry["status"],
  spawnedBy: PARENT,
  harnessSubagent: { harness: "claude", parentSessionKey: PARENT },
});

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "subagent-sweep-")));
  const stateDir = path.join(tempRoot, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearConfigCache();
  await writeConfigFile({
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "arc-coder" }] },
  } as PlayerOneConfig);
  clearConfigCache();
  const dir = path.join(stateDir, "agents", "arc-coder", "sessions");
  fs.mkdirSync(dir, { recursive: true });
  storePath = path.join(dir, "sessions.json");
  fs.writeFileSync(
    storePath,
    JSON.stringify({
      [PARENT]: { sessionId: "s-parent", updatedAt: 1, status: "running" },
      [LEFT_A]: subagent("running"),
      [LEFT_B]: subagent("running"),
      [LIVE]: subagent("running"),
      [FINISHED]: { ...subagent("done"), endedAt: 5 },
      [LOOKALIKE]: { sessionId: "s-look", updatedAt: 1, status: "running" },
      [OTHER_RUNNING]: { sessionId: "s-other", updatedAt: 1, status: "running", spawnedBy: PARENT },
    }),
  );
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  clearConfigCache();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

/** The chats closed with why they ended, by key, with the row as it stood when ended. */
let noted: Array<{ sessionKey: string; status: string | undefined }> = [];

const deps = (live: readonly string[] = [], noteWorks = true): HarnessSubagentSweepDeps => ({
  listKeys: listSessionKeysMatching,
  readMany: getManySessionEntries,
  update: updateSessionStoreEntry,
  isLive: (key) => live.includes(key),
  endNote: async ({ sessionKey, entry }) => {
    if (!noteWorks) {
      throw new Error("transcript busy");
    }
    noted.push({ sessionKey, status: entry.status });
    return true;
  },
  now: () => BOOT,
});

const rows = () => getManySessionEntries(storePath, [PARENT, LEFT_A, LEFT_B, LIVE, FINISHED, LOOKALIKE, OTHER_RUNNING]);

describe("the boot sweep of harness subagents left running", () => {
  it("ends each, as finished at boot, and leaves a live one, a finished one and every other row alone", async () => {
    noted = [];
    const result = await endHarnessSubagentsLeftRunning({ storePaths: [storePath] }, deps([LIVE]));
    expect(result).toEqual({ ended: 2, live: 1, notesFailed: 0 });
    // Each ended chat is closed with why it ended; no other is touched.
    expect(noted).toEqual([
      { sessionKey: LEFT_A, status: "done" },
      { sessionKey: LEFT_B, status: "done" },
    ]);
    const after = rows();
    for (const key of [LEFT_A, LEFT_B]) {
      expect(after.get(key), key).toMatchObject({ status: "done", endedAt: BOOT });
    }
    expect(after.get(LIVE)?.status).toBe("running");
    expect(after.get(FINISHED)).toMatchObject({ status: "done", endedAt: 5 });
    expect(after.get(LOOKALIKE)?.status).toBe("running");
    expect(after.get(OTHER_RUNNING)?.status).toBe("running");
    expect(after.get(PARENT)?.status).toBe("running");
  });

  it("does nothing more on a second run", async () => {
    await endHarnessSubagentsLeftRunning({ storePaths: [storePath] }, deps([LIVE]));
    noted = [];
    expect(await endHarnessSubagentsLeftRunning({ storePaths: [storePath] }, deps([LIVE]))).toEqual({
      ended: 0,
      live: 1,
      notesFailed: 0,
    });
    expect(noted).toEqual([]);
  });

  it("leaves a row that went live between the read and its write", async () => {
    let checks = 0;
    // Not live when the rows are read, live by the time the row is written, under the store's lock.
    const late: HarnessSubagentSweepDeps = {
      ...deps(),
      isLive: (key) => key === LIVE || (key === LEFT_A && checks++ > 0),
    };
    const result = await endHarnessSubagentsLeftRunning({ storePaths: [storePath] }, late);
    expect(rows().get(LEFT_A)?.status).toBe("running");
    expect(result.ended).toBe(1);
  });

  it("still ends a row whose chat could not be closed, and counts it", async () => {
    const result = await endHarnessSubagentsLeftRunning({ storePaths: [storePath] }, deps([LIVE], false));
    expect(result).toEqual({ ended: 2, live: 1, notesFailed: 2 });
    expect(rows().get(LEFT_A)?.status).toBe("done");
  });

  it("stops when the gateway closes", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      endHarnessSubagentsLeftRunning({ storePaths: [storePath], signal: controller.signal }, deps()),
    ).rejects.toThrow();
    expect(rows().get(LEFT_A)?.status).toBe("running");
  });
});
