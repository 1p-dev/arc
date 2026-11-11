import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readAgentProfileRow, recordChosenAgentProfile } from "../agents/agent-profiles/store.js";
import { agentProfilePath } from "../agents/agent-registry.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const snapshotGate = vi.hoisted(() => vi.fn(async () => {}));
const rootReplaceFault = vi.hoisted(() => ({ configPath: undefined as string | undefined }));
const trashAgentDataMock = vi.hoisted(() => vi.fn(async () => ({ trashBase: "/state/.trash", moved: [], failed: [] })));
// No gateway answers unless a case hands the command one: the default asker
// must never reach a gateway that happens to be running on this machine.
const gatewayCall = vi.hoisted(() => ({
  callGateway: vi.fn(async (_request: { method: string }): Promise<unknown> => {
    throw new Error("gateway closed (1006 abnormal closure (no close frame)): no gateway in this test");
  }),
}));
const storeOpen = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const patchedPromises = {
    ...actual.promises,
    rename: async (source: import("node:fs").PathLike, destination: import("node:fs").PathLike) => {
      if (rootReplaceFault.configPath === String(destination)) {
        rootReplaceFault.configPath = undefined;
        throw Object.assign(new Error("injected root replace failure"), { code: "EIO" });
      }
      return await actual.promises.rename(source, destination);
    },
  };
  const patched = {
    ...actual,
    promises: patchedPromises,
  };
  return { ...patched, default: patched, promises: patchedPromises };
});

vi.mock("../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/config.js")>();
  return {
    ...actual,
    readConfigFileSnapshot: async () => {
      const snapshot = await actual.readConfigFileSnapshot();
      await snapshotGate();
      return snapshot;
    },
  };
});

vi.mock("../agents/registry/trash-agent-data.js", () => ({
  trashAgentData: trashAgentDataMock,
}));

vi.mock("../gateway/call.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  callGateway: gatewayCall.callGateway,
}));

vi.mock("../player-one-db/orchestration-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../player-one-db/orchestration-store.js")>();
  return {
    ...actual,
    getOrchestrationDb: (...args: Parameters<typeof actual.getOrchestrationDb>) => {
      if (storeOpen.error) {
        throw storeOpen.error;
      }
      return actual.getOrchestrationDb(...args);
    },
  };
});

import {
  pluginStateSectionsNaming,
  seedPluginStateRecord,
  seedStoredRecord,
  storedRecordLeftovers,
} from "../agents/agent-record/stored-record.test-helpers.js";
import {
  agentFilePath,
  hasAgentDeletionTombstone,
  listAgentEntryFiles,
  writeAgentEntryFileIfChanged,
} from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, readConfigFileSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache, setRuntimeConfigSnapshotRefreshHandler } from "../config/io.js";
import { agentsHandlers } from "../gateway/server-methods/agents.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { type AgentsDeleteDeps, agentsDeleteCommand } from "./agents.commands.delete.js";

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function withTempAgentConfig(
  run: (params: { root: string; configPath: string; workspace: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-delete-transaction-"));
  const configPath = path.join(root, "1p.json");
  const workspace = path.join(root, "workspace-work");
  const agentEntry = { id: "work", name: "Work", workspace };
  await fs.writeFile(configPath, `${JSON.stringify({ agents: { list: [agentEntry] } }, null, 2)}\n`, "utf8");
  try {
    await withEnvAsync(
      {
        PLAYER_ONE_AGENT_FILES: "only",
        PLAYER_ONE_CONFIG_PATH: configPath,
        PLAYER_ONE_DISABLE_CONFIG_CACHE: "1",
        PLAYER_ONE_STATE_DIR: root,
        PLAYER_ONE_TEST_FAST: "1",
      },
      async () => {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
        expect(writeAgentEntryFileIfChanged(agentEntry)).toBe(true);
        expect(listAgentEntryFiles()).toMatchObject({
          entries: [expect.objectContaining({ id: "work" })],
          issues: [],
        });
        const profilePath = agentProfilePath("work");
        await fs.mkdir(path.dirname(profilePath), { recursive: true });
        await fs.writeFile(profilePath, '{"role":"operator"}\n', "utf8");
        clearConfigSnapshotCache();
        const seeded = await readConfigFileSnapshot();
        expect(seeded.config.agents?.list?.some((entry) => entry.id === "work")).toBe(true);
        try {
          await run({ root, configPath, workspace });
        } finally {
          storeOpen.error = undefined;
          closeOrchestrationDb();
          setRuntimeConfigSnapshotRefreshHandler(null);
          clearRuntimeConfigSnapshot();
          clearConfigCache();
          clearConfigSnapshotCache();
        }
      },
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function captureAgentSources() {
  return {
    agent: await fs.readFile(agentFilePath("work")),
    profile: await fs.readFile(agentProfilePath("work")),
  };
}

describe("agents delete transaction", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshotRefreshHandler(null);
    snapshotGate.mockReset().mockResolvedValue(undefined);
    rootReplaceFault.configPath = undefined;
    trashAgentDataMock.mockClear();
    gatewayCall.callGateway.mockClear();
    storeOpen.error = undefined;
    closePlayerOneDb();
  });

  it("commits the explicit agent-file deletion before trashing user data", async () => {
    await withTempAgentConfig(async () => {
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime);

      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
    });
  });

  it("with no gateway running, leaves no place naming the agent: a project stops listing it", async () => {
    await withTempAgentConfig(async () => {
      // This command removed the registration, the profile row and the tool
      // override, and nothing else: the agent's project membership, tags,
      // contact card and the rest of plugin-state.json outlived it.
      await seedStoredRecord("work");
      await seedStoredRecord("other");
      const others = storedRecordLeftovers("other");
      expect(storedRecordLeftovers("work")).toEqual(
        expect.arrayContaining(["plugin_state.agentTitle", "profile_row", "tags", "project_links", "contact_card"]),
      );
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime);

      // It asked, and nothing answered.
      expect(gatewayCall.callGateway.mock.calls.map(([request]) => request.method)).toEqual(["health"]);
      expect(storedRecordLeftovers("work")).toEqual([]);
      expect(storedRecordLeftovers("other")).toEqual(others);
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringMatching(/not everything stored/iu));
    });
  });

  it("says what it could not remove when the orchestration store will not open, and still takes the rest", async () => {
    await withTempAgentConfig(async () => {
      await seedStoredRecord("work");
      storeOpen.error = new Error("injected store open failure");
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime);

      expect(runtime.log).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Not everything stored about the agent was removed: workspace_rows \(the orchestration store could not be opened: injected store open failure\); applied_updates/u,
        ),
      );
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
      storeOpen.error = undefined;
      // What is in 1p.db and in plugin-state.json went; what is in the store that would not open stayed.
      expect(storedRecordLeftovers("work")).toEqual(["tags", "applied_updates", "contact_card"]);
    });
  });

  /** A gateway of this instance: its real `agents.delete` handler, called in place of the socket. */
  function runningGateway(): Required<AgentsDeleteDeps> & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      askGateway: async (request) => {
        asked.push(request.method);
        if (request.method === "health") {
          return { ok: true };
        }
        return await new Promise<unknown>((resolve, reject) => {
          void agentsHandlers["agents.delete"]({
            req: { type: "req", id: "cli-delete", method: "agents.delete" },
            params: request.params as Record<string, unknown>,
            client: null,
            isWebchatConnect: () => false,
            respond: (ok, payload, error) =>
              ok
                ? resolve(payload)
                : reject(Object.assign(new Error(error?.message ?? "refused"), { gatewayCode: error?.code })),
            context: {} as never,
          });
        });
      },
    };
  }

  it("asks a running gateway to do the whole delete, and no place names the agent afterwards", async () => {
    await withTempAgentConfig(async () => {
      await seedStoredRecord("work");
      const gateway = runningGateway();
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true, json: true }, runtime, gateway);

      expect(gateway.asked).toEqual(["health", "agents.delete"]);
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(storedRecordLeftovers("work")).toEqual([]);
      // The gateway trashed the files; this command did not do it a second time.
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
      expect(runtime.exit).not.toHaveBeenCalled();
      const summary = JSON.parse(String(runtime.log.mock.calls.at(-1)?.[0]));
      expect(summary).toMatchObject({ agentId: "work", removedBindings: 0 });
    });
  });

  it("does nothing itself when a running gateway fails the delete: the stores are the gateway's while it runs", async () => {
    await withTempAgentConfig(async ({ root }) => {
      await seedPluginStateRecord("work");
      const before = await captureAgentSources();
      const asked: string[] = [];
      const askGateway: AgentsDeleteDeps["askGateway"] = async (request) => {
        asked.push(request.method);
        if (request.method === "health") {
          return { ok: true };
        }
        throw Object.assign(new Error("injected gateway failure"), { gatewayCode: "UNAVAILABLE" });
      };
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime, { askGateway });

      expect(asked).toEqual(["health", "agents.delete"]);
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringMatching(/running gateway did not delete "work": injected gateway failure/u),
      );
      expect(runtime.exit).toHaveBeenCalledWith(1);
      expect(await captureAgentSources()).toEqual(before);
      expect(hasAgentDeletionTombstone("work")).toBe(false);
      expect(pluginStateSectionsNaming("work")).toHaveLength(5);
      expect(trashAgentDataMock).not.toHaveBeenCalled();
      // The orchestration store was never opened beside the gateway.
      await expect(fs.stat(path.join(root, "jobs", "orchestration.db"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringMatching(/updated|deleted/iu));
    });
  });

  it("never asks the gateway a remote-mode config names: that one is not this instance's", async () => {
    await withTempAgentConfig(async ({ configPath }) => {
      const config = JSON.parse(await fs.readFile(configPath, "utf8"));
      config.gateway = { mode: "remote", remote: { url: "wss://gateway.example.invalid" } };
      await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
      clearConfigSnapshotCache();
      const askGateway = vi.fn<NonNullable<AgentsDeleteDeps["askGateway"]>>();
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime, { askGateway });

      expect(askGateway).not.toHaveBeenCalled();
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
    });
  });

  it("keeps the profile row when the delete does not commit", async () => {
    await withTempAgentConfig(async ({ configPath }) => {
      await recordChosenAgentProfile({ agentId: "work", profile: "coordinator" });
      rootReplaceFault.configPath = configPath;

      const failure = await agentsDeleteCommand({ id: "work", force: true }, createTestRuntime()).catch(
        (error: unknown) => error,
      );

      expect(failure).toMatchObject({ code: "EIO" });
      expect(readAgentProfileRow("work")?.profile).toBe("coordinator");
    });
  });

  it("finishes trash cleanup once when runtime refresh fails after the delete commit", async () => {
    await withTempAgentConfig(async () => {
      const refresh = vi.fn(async () => {
        throw new Error("injected runtime refresh failure");
      });
      setRuntimeConfigSnapshotRefreshHandler({ refresh });
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime);

      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
      expect(runtime.error).not.toHaveBeenCalled();
      expect(runtime.exit).not.toHaveBeenCalled();
    });
  });

  it("preserves agent sources and skips trash when a raw root edit wins the CAS", async () => {
    await withTempAgentConfig(async ({ configPath }) => {
      const before = await captureAgentSources();
      const captured = createDeferred();
      const release = createDeferred();
      snapshotGate.mockImplementationOnce(async () => {
        captured.resolve();
        await release.promise;
      });
      const runtime = createTestRuntime();

      const deleteResult = agentsDeleteCommand({ id: "work", force: true }, runtime).catch((error: unknown) => error);
      await captured.promise;
      const winningRoot = '{"logging":{"level":"debug"}}\n';
      await fs.writeFile(configPath, winningRoot, "utf8");
      release.resolve();
      const failure = await deleteResult;

      expect(failure).toMatchObject({ code: "CONFIG_WRITE_CONFLICT", persisted: false });
      expect(await fs.readFile(configPath, "utf8")).toBe(winningRoot);
      expect(await captureAgentSources()).toEqual(before);
      expect(hasAgentDeletionTombstone("work")).toBe(false);
      expect(trashAgentDataMock).not.toHaveBeenCalled();
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringMatching(/updated|deleted/iu));
    });
  });

  it("rolls back agent sources and skips trash when the root replace fails", async () => {
    await withTempAgentConfig(async ({ configPath }) => {
      const before = await captureAgentSources();
      rootReplaceFault.configPath = configPath;
      const runtime = createTestRuntime();

      const failure = await agentsDeleteCommand({ id: "work", force: true }, runtime).catch((error: unknown) => error);

      expect(failure).toMatchObject({ code: "EIO" });
      expect(await captureAgentSources()).toEqual(before);
      expect(hasAgentDeletionTombstone("work")).toBe(false);
      expect(trashAgentDataMock).not.toHaveBeenCalled();
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringMatching(/updated|deleted/iu));
    });
  });
});
