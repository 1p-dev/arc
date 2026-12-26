import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import { type PoolHarnessId, writeAccountPool } from "../../agents/routing/pools-store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { clearRuntimeConfigSnapshot, type PlayerOneConfig, setRuntimeConfigSnapshot } from "../../config/config.js";
import { clearSessionStoreCacheForTest, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resolveSessionStorePathForAcp } from "../runtime/session-meta.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";
import { DEFAULT_DEPS } from "./manager.types.js";

/**
 * A new harness chat whose first message picks an account pool: the start is checked on that pool by the manager's own
 * check (`checkHarnessSessionPoolAllowed`), and the chat's row carries it from the write that gives it its session.
 */

vi.mock("./harness-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-mcp.js")>()),
  connectHarnessSessionMcp: () => undefined,
  disconnectHarnessSessionMcp: () => undefined,
}));

const CFG: PlayerOneConfig = { acp: { enabled: true, backend: "acpx" }, session: { mainKey: "main" } };
/** A harness agent's chat, and an ordinary agent's. */
const CHATS = ["agent:robin:acp:picked-pool", "agent:planner:chat:picked-pool"];
const PICKED = { sessionPoolId: "picked", sessionPoolAssignedBy: "operator" };

let tempDir = "";
const routingAccount = vi.fn(async () => "routes" as const);
const servedModels = vi.fn(async () => ({ main: "claude-opus-5-5", served: [] }));
const ensureSession = vi.fn();

function start(sessionKey: string, pickedPool?: { poolId: string; coversChildren?: boolean }) {
  const runtime = {
    ensureSession,
    runTurn: async function* () {
      yield { type: "done" as const };
    },
    cancel: async () => {},
    close: async () => {},
    routesThroughEndpoint: () => true,
  } as unknown as AcpRuntime;
  const manager = new AcpSessionManager({
    ...DEFAULT_DEPS,
    requireRuntimeBackend: () => ({ id: "acpx", runtime }),
    harnessEndpoint: {
      ...DEFAULT_DEPS.harnessEndpoint,
      routingAccount,
      servedModels,
      wasRouted: async () => true,
      ensureKey: async () => true,
      endKey: async () => {},
    },
    harnessSessionStart: async ({ cwd }) => ({ cwd, additionalDirectories: [], readOnly: false }),
    harnessAgentRouting: async () => undefined,
  });
  return manager.initializeSession({
    cfg: CFG,
    sessionKey,
    agent: "claude",
    mode: "persistent",
    ...(pickedPool ? { pickedPool } : {}),
  });
}

function rowOf(sessionKey: string) {
  return SessionStore.get(resolveSessionStorePathForAcp({ sessionKey, cfg: CFG }).storePath, sessionKey);
}

function writePool(id: string, allowedHarnesses: PoolHarnessId[]): void {
  writeAccountPool({
    id,
    name: id,
    isDefault: id === "default",
    strategy: { kind: "inherit" },
    accountOrder: [],
    allowedHarnesses,
  });
}

beforeEach(async () => {
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  closePlayerOneDb();
  closeRoutingStore();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-start-picked-pool-"));
  setSessionsDbPathForTests(path.join(tempDir, "sessions.sqlite"));
  setPlayerOneDbPathForTests(path.join(tempDir, "1p.db"));
  setRoutingDbPathForTests(path.join(tempDir, "routing.db"));
  flushRouterCaches();
  setRuntimeConfigSnapshot(CFG);
  await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
  routingAccount.mockClear();
  servedModels.mockClear();
  ensureSession.mockReset();
  ensureSession.mockImplementation(async (input: { sessionKey: string }) => ({
    sessionKey: input.sessionKey,
    backend: "acpx",
    runtimeSessionName: `${input.sessionKey}:runtime`,
  }));
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  flushRouterCaches();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe.each(CHATS)("the start of %s", (sessionKey) => {
  it("is checked on the picked pool, and its row carries that pool with its session", async () => {
    writePool("default", ["arc"]);
    writePool("picked", ["claude"]);
    await start(sessionKey, { poolId: "picked", coversChildren: false });
    for (const read of [routingAccount, servedModels]) {
      expect(read).toHaveBeenCalledWith(expect.objectContaining({ poolScope: expect.objectContaining(PICKED) }));
    }
    expect(rowOf(sessionKey)).toMatchObject({
      acp: { agent: "claude" },
      poolId: "picked",
      poolAssignedBy: "operator",
      poolCoversChildren: false,
    });
  });

  it("is refused, with no row, when the picked pool does not allow the harness", async () => {
    writePool("default", ["claude"]);
    writePool("picked", ["arc"]);
    await expect(start(sessionKey, { poolId: "picked" })).rejects.toThrow('Account pool "picked" does not allow');
    expect(ensureSession).not.toHaveBeenCalled();
    expect(rowOf(sessionKey)).toBeUndefined();
  });

  it("reads the chat's own pool when none is picked, and writes none", async () => {
    writePool("default", ["claude"]);
    await start(sessionKey);
    expect(rowOf(sessionKey)?.acp).toBeDefined();
    expect(rowOf(sessionKey)?.poolId).toBeUndefined();
  });
});
