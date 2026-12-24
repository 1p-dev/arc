/**
 * A chat's title pays from the chat's own pool.
 *
 * The titler reads the chat's row through `readAutoTitleSessionRow` and resolves
 * the pool from it. A child chat whose pool the operator picked for its parent
 * carries `poolInheritedFromOperator`, which keeps that pool even where the
 * chat's project doesn't list it. If the reader drops that mark, the title is
 * paid from the project's pool while the chat's own turns pay from the
 * operator's: the same chat, two payers.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadConfig = vi.hoisted(() => vi.fn());
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig,
}));

import { type ActivePoolResolutionDeps, resolveActivePoolForContext } from "../../agents/routing/active-pool.js";
import type { AccountPool } from "../../agents/routing/pools-store.js";
import { sessionRowPoolInput } from "../../agents/routing/session-pool-rule.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readAutoTitleSessionRow } from "./session-row.js";

const CHAT = "agent:main:subagent:operator-covered-child";
const PROJECT = "proj-studio";

const POOLS: Record<string, AccountPool> = {
  default: {
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["a:d"],
    strategy: { kind: "inherit" },
  },
  "client-b": {
    id: "client-b",
    name: "Client B",
    isDefault: false,
    accountOrder: ["a:b"],
    strategy: { kind: "inherit" },
  },
  studio: { id: "studio", name: "Studio", isDefault: false, accountOrder: ["a:s"], strategy: { kind: "inherit" } },
};

/** The chat's project lists only `studio`; the operator picked `client-b` for the chat's parent. */
const DEPS: ActivePoolResolutionDeps = {
  readPool: (id) => POOLS[id],
  readDefaultPool: () => POOLS.default,
  readAgentPoolStrict: () => ({ status: "absent" }),
  readProjectPoolPolicyStrict: (id) =>
    id === PROJECT ? { status: "present", defaultPoolId: "studio", allowedPools: ["studio"] } : { status: "absent" },
  isPoolFenceSeen: () => true,
};

function poolFor(row: Parameters<typeof sessionRowPoolInput>[0]): string {
  return resolveActivePoolForContext({ ...sessionRowPoolInput(row), agentId: "main", projectId: PROJECT }, DEPS).poolId;
}

describe("the chat title's pool", () => {
  let root = "";
  let storePath = "";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "auto-title-pool-"));
    setSessionsDbPathForTests(path.join(root, "sessions.db"));
    const dir = path.join(root, "agents", "main", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    storePath = path.join(dir, "sessions.json");
    loadConfig.mockReset().mockReturnValue({ session: { store: storePath } });
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is the chat's own pool for a child on a pool the operator picked for its parent", async () => {
    const entry = {
      sessionId: "s-child",
      updatedAt: 1,
      spawnedBy: "agent:main:aa:parent",
      poolId: "client-b",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
    } as SessionEntry;
    await SessionStore.upsert(storePath, CHAT, entry);

    const chatPays = poolFor(entry);
    const row = readAutoTitleSessionRow(CHAT);
    expect(row).toBeDefined();

    expect(chatPays).toBe("client-b");
    expect(poolFor(row)).toBe(chatPays);
    // The titler resolves from the row as stored, so whatever more of the row the pool rule reads
    // (who started the chat, for one) is the chat's own.
    expect(row?.poolRow).toMatchObject({ spawnedBy: "agent:main:aa:parent", poolInheritedFromOperator: true });
    expect(poolFor(row?.poolRow)).toBe(chatPays);
  });
});
