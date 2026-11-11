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

import {
  agentFilePath,
  hasAgentDeletionTombstone,
  listAgentEntryFiles,
  writeAgentEntryFileIfChanged,
} from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, readConfigFileSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache, setRuntimeConfigSnapshotRefreshHandler } from "../config/io.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { agentsDeleteCommand } from "./agents.commands.delete.js";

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

  it("takes the agent's profile row with it, so an agent added under the id later starts with none", async () => {
    await withTempAgentConfig(async () => {
      // This command removes no other catalogue row, so before this the row,
      // and a profile somebody chose, outlived the agent.
      await recordChosenAgentProfile({ agentId: "work", profile: "coordinator" });
      await recordChosenAgentProfile({ agentId: "other", profile: "worker" });
      expect(readAgentProfileRow("work")?.provenance).toBe("chosen");
      const runtime = createTestRuntime();

      await agentsDeleteCommand({ id: "work", force: true }, runtime);

      expect(readAgentProfileRow("work")).toBeUndefined();
      expect(readAgentProfileRow("other")?.profile).toBe("worker");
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
