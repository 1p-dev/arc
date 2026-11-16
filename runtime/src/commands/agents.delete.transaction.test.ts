import fs from "node:fs/promises";
import net from "node:net";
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

vi.mock("../agents/registry/trash-agent-data.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
import { agentManagementHandlers } from "../agents/registry/management-rpc.js";
import {
  agentFilePath,
  hasAgentDeletionTombstone,
  listAgentEntryFiles,
  writeAgentEntryFileIfChanged,
} from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, readConfigFileSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache, setRuntimeConfigSnapshotRefreshHandler } from "../config/io.js";
import { resolveGatewayErrorShape } from "../gateway/protocol/schema/error-codes.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb } from "../player-one-db/orchestration-store.js";
import { ownerShareRow } from "../sharing/sharing.test-helpers.js";
import { getShareByLocalId, insertShare } from "../sharing/store.js";
import { type AgentsDeleteDeps, agentsDeleteCommand } from "./agents.commands.delete.js";

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/** A loopback port nothing listens on: where this test's instance would have its gateway. */
async function freePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** Something that accepts connections on the port and answers nothing, as a gateway that will not talk to the CLI does. */
async function listenOn(port: number): Promise<{ close: () => Promise<void> }> {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return { close: async () => await new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function withTempAgentConfig(
  run: (params: { root: string; configPath: string; workspace: string; gatewayPort: number }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-delete-transaction-"));
  const gatewayPort = await freePort();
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
        // The command looks for a listener where this instance's gateway
        // would be: a port of this test's own, never the machine's gateway.
        PLAYER_ONE_GATEWAY_LISTEN_URL: undefined,
        PLAYER_ONE_GATEWAY_PORT: String(gatewayPort),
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
          await run({ root, configPath, workspace, gatewayPort });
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

  it("with nothing listening where the gateway would, deletes by itself and leaves no place naming the agent: a project stops listing it", async () => {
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

      // It asked, nothing answered, and the connection to the port was refused.
      expect(gatewayCall.callGateway.mock.calls.map(([request]) => request.method)).toEqual(["health"]);
      expect(runtime.exit).not.toHaveBeenCalled();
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

  /**
   * A gateway of this instance: its real `agent.delete` handler, the one the
   * web interface calls, in place of the socket. A refusal reaches the caller
   * as the gateway client would hand it over.
   */
  function runningGateway(): Required<Pick<AgentsDeleteDeps, "askGateway">> & { asked: string[] } {
    const asked: string[] = [];
    return {
      asked,
      askGateway: async (request) => {
        asked.push(request.method);
        if (request.method === "health") {
          return { ok: true };
        }
        return await new Promise<unknown>((resolve, reject) => {
          void agentManagementHandlers[request.method]?.({
            req: { type: "req", id: "cli-delete", method: request.method },
            params: request.params as Record<string, unknown>,
            client: null,
            isWebchatConnect: () => false,
            respond: (ok, payload, error) =>
              ok ? resolve(payload) : reject(new Error(resolveGatewayErrorShape(error, payload).message)),
            context: {} as never,
          });
        });
      },
    };
  }

  it("asks a running gateway for the delete the web interface asks for, and no place names the agent afterwards", async () => {
    await withTempAgentConfig(async ({ workspace }) => {
      await seedStoredRecord("work");
      const gateway = runningGateway();
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true, json: true }, runtime, gateway);

      expect(gateway.asked).toEqual(["health", "agent.delete"]);
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(storedRecordLeftovers("work")).toEqual([]);
      // The gateway trashed the files; this command did not do it a second time.
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
      expect(trashAgentDataMock).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "work", workspaceDir: workspace }),
      );
      expect(runtime.exit).not.toHaveBeenCalled();
      const summary = JSON.parse(String(runtime.log.mock.calls.at(-1)?.[0]));
      expect(summary).toMatchObject({ agentId: "work", removedBindings: 0 });
    });
  });

  it("closes the shares that name the agent when a running gateway deletes it, and leaves another agent's", async () => {
    // The command asked for `agents.delete`, which prunes, removes what is
    // stored and trashes, and leaves the shares: a public link or a files
    // share then names whichever agent is created under the id next.
    await withTempAgentConfig(async () => {
      const mine = ownerShareRow({ agentId: "work", localSessionKey: "agent:work:main" });
      const another = ownerShareRow({ agentId: "other", localSessionKey: "agent:other:main" });
      await insertShare(mine);
      await insertShare(another);
      const gateway = runningGateway();
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime, gateway);

      expect(gateway.asked).toEqual(["health", "agent.delete"]);
      expect(getShareByLocalId(mine.localId)?.state).toBe("ended");
      expect(getShareByLocalId(another.localId)?.state).toBe("active");
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
      expect(runtime.log).not.toHaveBeenCalledWith(expect.stringMatching(/could not finish/u));
    });
  });

  it("says which steps a running gateway could not finish", async () => {
    await withTempAgentConfig(async () => {
      const runtime = createTestRuntime();
      const askGateway: AgentsDeleteDeps["askGateway"] = async (request) =>
        request.method === "health"
          ? { ok: true }
          : {
              deleted: true,
              agentId: "work",
              steps: [
                { step: "registration_prune", ok: true },
                { step: "stored_tags", ok: false, note: "the orchestration store is unavailable" },
                { step: "shares", ok: false },
                { step: "trash_data", ok: true },
              ],
            };

      await agentsDeleteCommand({ id: "work", force: true }, runtime, { askGateway });

      expect(runtime.log).toHaveBeenCalledWith(
        "The gateway deleted the agent and could not finish: stored_tags (the orchestration store is unavailable); shares",
      );
      expect(runtime.log).toHaveBeenCalledWith(expect.stringMatching(/^Moved to Trash: .*\.trash$/u));
      expect(runtime.log).toHaveBeenCalledWith("Deleted agent: work");
      expect(runtime.exit).not.toHaveBeenCalled();
    });
  });

  it.each([
    [
      "has no credential this command can read",
      "gateway url override requires explicit credentials\nConfig: /state/1p.json",
    ],
    ["does not answer in time", "gateway timeout after 5000ms\nGateway target: ws://127.0.0.1:18789"],
  ])("deletes nothing when a gateway is listening and %s, and says how to delete the agent", async (_name, failure) => {
    // Any failure of the probe was read as "no gateway", so the command
    // opened the orchestration store beside a live gateway and left its
    // caches holding the deleted agent.
    await withTempAgentConfig(async ({ root, gatewayPort }) => {
      await seedPluginStateRecord("work");
      const before = await captureAgentSources();
      const listener = await listenOn(gatewayPort);
      gatewayCall.callGateway.mockRejectedValueOnce(new Error(failure));
      const runtime = createTestRuntime();

      try {
        await agentsDeleteCommand({ id: "work", force: true }, runtime);
      } finally {
        await listener.close();
      }

      // It asked whether a gateway is there, and for nothing else.
      expect(gatewayCall.callGateway.mock.calls.map(([request]) => request.method)).toEqual(["health"]);
      const said = String(runtime.error.mock.calls.at(-1)?.[0]);
      expect(said).toContain(`"work" was not deleted: a gateway is listening at 127.0.0.1:${gatewayPort}`);
      expect(said).toContain(`(${failure.split("\n")[0]})`);
      expect(said).not.toContain("\n");
      expect(said).toMatch(/in the web interface .*Delete this agent.*or stop the gateway and run this again/u);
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

      expect(asked).toEqual(["health", "agent.delete"]);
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
