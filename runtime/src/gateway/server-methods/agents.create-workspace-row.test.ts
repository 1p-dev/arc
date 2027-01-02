// An agent created over RPC has a registered workspace AT ONCE.
//
// The `workspaces` row with `kind='agent'` is what `getAgentWorkspaceIdSync`
// reads, and that is what tool factories and the A2A file-transfer destination
// (`a2a/files/transfer-destination.ts`) ask for an agent's workspace. Boot
// registers a row for every configured agent (`player-one-boot.ts`, through
// `ensureAgentWorkspaces`), and the forge's create registers its own
// (`agents/registry/create.ts`). `agents.create` made the directory and wrote
// the config and registered nothing, so an agent created this way had no
// workspace as far as the database knew until the next gateway start: files
// sent to it answered `destination_unavailable`.
//
// REAL, EVERYWHERE: the handler, the config I/O against a real file on a
// booted-gateway fixture, `ensureAgentWorkspace`, the workspace manager and the
// orchestration store under the fixture's own state dir. The one spy, on the
// baseline read, passes the real result through and exists to let the
// lost-write case lose. The answer is read through `getAgentWorkspaceIdSync`,
// the door the callers use, never through a spy on the registration call.
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Fires immediately after a write baseline is read, which is how the lost-write
 * case makes that baseline genuinely stale: the same seam, for the same reason,
 * as `agents.create-write-baseline.test.ts`.
 */
const baselineReadHook = vi.hoisted(() => ({
  afterRead: undefined as (() => void) | undefined,
  calls: 0,
}));

import { readAgentProfileRow, recordChosenAgentProfile } from "../../agents/agent-profiles/store.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../../agents/tools/registry/agent-tool-config.js";
import * as io from "../../config/io.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import { closeOrchestrationDb, getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { respondRefusals, withBootedGateway } from "../../test-utils/booted-gateway-config.js";
import { getAgentWorkspaceIdSync, getAgentWorkspacePathSync, workspaceGet } from "../../workspaces/manager.js";
import { agentsHandlers } from "./agents.js";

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

// Stage the generated BOOTSTRAP.md template so agents.create exercises the real
// bootstrap seeding path (without the repair, this test would fail because
// ensureAgentWorkspace would seed BOOTSTRAP.md for the created agent).
beforeAll(() => {
  const runtimePackageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const src = path.join(runtimePackageRoot, "..", "deploy", "templates", "BOOTSTRAP.md");
  const dest = path.join(runtimePackageRoot, "src", "agents", "bootstrap-templates", "BOOTSTRAP.md");
  try {
    fsSync.mkdirSync(path.dirname(dest), { recursive: true });
    fsSync.copyFileSync(src, dest);
  } catch {
    // Canonical source not reachable in this context.
  }
});

// Wrapped rather than replaced: the config I/O is the real one against a real
// file, and the wrapper only gives the lost-write case its moment.
beforeEach(() => {
  baselineReadHook.afterRead = undefined;
  baselineReadHook.calls = 0;
  const realRead = io.readConfigFileSnapshotForWrite;
  vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
    const result = await realRead(...args);
    baselineReadHook.calls += 1;
    baselineReadHook.afterRead?.();
    return result;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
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
      expect(fsSync.existsSync(path.join(workspace, "AGENTS.md"))).toBe(true);
      expect(fsSync.existsSync(path.join(workspace, "BOOTSTRAP.md"))).toBe(false);
      const workspaceState = JSON.parse(
        fsSync.readFileSync(path.join(workspace, ".1p", "workspace-state.json"), "utf-8"),
      ) as { setupCompletedAt?: string; bootstrapSeededAt?: string };
      expect(workspaceState.setupCompletedAt).toMatch(/\d{4}-\d{2}-\d{2}T/);
      expect(workspaceState.bootstrapSeededAt).toBeUndefined();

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
      // Overtaken on every attempt, because `mutateConfigFile` re-reads and
      // re-applies after each loss.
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

// The same real handler and fixture, for what is stored about the new agent
// beside its workspace: every path that registers an agent settles it through
// one call (`agents/agent-record/settle.ts`), and this is the RPC's.
describe("agents.create settles what is stored about the new agent", () => {
  it("gives it its profile row at once, and no tool override, row or name an earlier agent of its id left", async () => {
    await withBootedGatewayAndStore(async ({ root }) => {
      closePlayerOneDb();
      loadToolConfigCache();
      try {
        // What a registration taken away by hand leaves under the id.
        await setAgentToolConfig("work", { group: "coordinator", deny: ["exec"] });
        await recordChosenAgentProfile({ agentId: "work", profile: "coordinator" });
        ensureAgentCard({ agentId: "work", name: "Old Work", emoji: "👻" });

        const { promise, respond } = callCreate({ name: "Work", workspace: path.join(root, "workspace-work") });
        await promise;

        expect(respondRefusals(respond)).toEqual([]);
        expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
        expect(getAgentToolConfig("work")).toBeNull();
        // Before any restart, and the guess: nobody chose a profile for it.
        expect(readAgentProfileRow("work")).toMatchObject({ profile: "worker", provenance: "guessed" });
        // Its contact card is made after the settling, so it is a new one.
        expect(readAgentCardName("work")?.name).toBe("Work");
        expect(readAgentCardName("work")?.emoji).toBeUndefined();
      } finally {
        closePlayerOneDb();
        loadToolConfigCache();
      }
    });
  });
});
