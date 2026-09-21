// An agent created over RPC has a registered workspace AT ONCE.
//
// The `workspaces` row with `kind='agent'` is what `getAgentWorkspaceIdSync`
// reads, and that is what tool factories and the A2A file-transfer destination
// (`a2a/files/transfer-destination.ts`) ask for an agent's workspace. Boot
// registers a row for every configured agent (`easy-boot.ts`, through
// `ensureAgentWorkspaces`), and the forge's create registers its own
// (`agents/registry/create.ts`). `agents.create` made the directory and wrote
// the config and registered nothing, so an agent created this way had no
// workspace as far as the database knew until the next gateway start: files
// sent to it answered `destination_unavailable`.
//
// REAL, EVERYWHERE: the handler, the config I/O against a real file on a
// booted-gateway fixture, `ensureAgentWorkspace`, the workspace manager and the
// orchestration store under the fixture's own state dir. The one wrapper, on
// the baseline read, passes the real result through and exists to let the
// lost-write case lose. The answer is read through `getAgentWorkspaceIdSync`,
// the door the callers use, never through a spy on the registration call.
import fsSync from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fires immediately after the handler reads its write baseline, which is how
 * the lost-write case makes that baseline genuinely stale: the same seam, for
 * the same reason, as `agents.create-write-baseline.test.ts`.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
}));

// Wrapped rather than replaced: the config I/O below is the real one against a
// real file, and the wrapper only gives the lost-write case its moment.
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshotForWrite: async (...args: Parameters<typeof actual.readConfigFileSnapshotForWrite>) => {
      const result = await actual.readConfigFileSnapshotForWrite(...args);
      baselineReadHook.calls += 1;
      baselineReadHook.afterRead?.();
      return result;
    },
  };
});

import { closeOrchestrationDb, getOrchestrationDb } from "../../easy-db/orchestration-store.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { getAgentWorkspaceIdSync, getAgentWorkspacePathSync, workspaceGet } from "../../workspaces/manager.js";
import { __testing as agentsTesting, agentsHandlers } from "./agents.js";

// The bounded re-derive loop would keep the lost-write case re-reading for the
// config lock's whole timeout; 0 keeps the #572 shape (one re-derive, then the
// refusal).
agentsTesting.setCreateConflictDeadlineMsForTests(0);

function callCreate(params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = agentsHandlers["agents.create"];
  if (!handler) {
    throw new Error("agents.create handler is unavailable");
  }
  const promise = handler({
    req: { type: "req", id: crypto.randomUUID(), method: "agents.create" },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return { promise, respond };
}

/**
 * The store lives under the fixture's state dir and its connection is shared by
 * the whole fork, so it is closed before the fixture removes that directory.
 */
async function withBootedGatewayAndStore(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  await withBootedGateway(async ({ root, configPath }) => {
    try {
      await run({ root, configPath });
    } finally {
      closeOrchestrationDb();
    }
  });
}

/**
 * Every row that names this agent or this directory, whatever its kind. Asked
 * of the table itself, so an unreadable store throws here instead of reading as
 * "no row", which is what `getAgentWorkspaceIdSync` would make of it.
 */
function rowsFor(agentId: string, localPath: string): unknown[] {
  return getOrchestrationDb()
    .prepare("SELECT id FROM workspaces WHERE agentId = ? OR localPath = ?")
    .all(agentId, localPath);
}

beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
});

describe("agents.create registers the agent's workspace", () => {
  it("answers the new agent's workspace id as soon as the create has responded", async () => {
    await withBootedGatewayAndStore(async ({ root }) => {
      const workspace = path.join(root, "workspace-work");
      // The control: nothing knows this agent before the create, so a row found
      // afterwards is the create's doing and not the fixture's.
      expect(getAgentWorkspaceIdSync("work")).toBeNull();

      const { promise, respond } = callCreate({ name: "Work", workspace });
      await promise;

      expect(respondRefusals(respond)).toEqual([]);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
      expect(fsSync.existsSync(workspace)).toBe(true);

      const workspaceId = getAgentWorkspaceIdSync("work");
      expect(workspaceId).not.toBeNull();
      expect(getAgentWorkspacePathSync("work")).toBe(workspace);
      const row = await workspaceGet(String(workspaceId));
      expect(row).toMatchObject({ agentId: "work", kind: "agent", localPath: workspace, isDefault: false });
      expect(rowsFor("work", workspace)).toHaveLength(1);
    });
  });

  it("leaves no row behind when the create's config write loses", async () => {
    // #572's promise is that a refused create leaves things as it found them.
    // The directories are undone; a row registered before the write would be
    // the one thing left, naming an agent that does not exist and a directory
    // that has just been removed.
    await withBootedGatewayAndStore(async ({ root, configPath }) => {
      const workspace = path.join(root, "workspace-work");
      let round = 0;
      // Overtaken twice, because the first loss is absorbed by re-deriving.
      baselineReadHook.afterRead = () => {
        round += 1;
        fsSync.writeFileSync(
          configPath,
          `${JSON.stringify({ logging: { level: `debug-${round}` } }, null, 2)}\n`,
          "utf-8",
        );
      };

      const { promise, respond } = callCreate({ name: "Work", workspace });
      await Promise.resolve(promise).catch(() => undefined);

      // The control: the refusal has to have come from a lost write, or the
      // absence below proves nothing.
      expect(baselineReadHook.calls).toBeGreaterThanOrEqual(2);
      expect(respond).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: "UNAVAILABLE" }));
      expect(fsSync.existsSync(workspace)).toBe(false);

      expect(getAgentWorkspaceIdSync("work")).toBeNull();
      expect(rowsFor("work", workspace)).toEqual([]);
    });
  });
});
