import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentProfilePath } from "../../agents/agent-registry.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { withEnvAsync } from "../../test-utils/env.js";

const loadConfigHook = vi.hoisted(() => ({ afterLoad: undefined as (() => void) | undefined }));
const trashAgentDataMock = vi.hoisted(() => vi.fn(async () => ({ trashBase: "/state/.trash", moved: [], failed: [] })));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: () => {
      const config = actual.loadConfig();
      const hook = loadConfigHook.afterLoad;
      loadConfigHook.afterLoad = undefined;
      hook?.();
      return config;
    },
  };
});

vi.mock("../../agents/workspace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/workspace.js")>()),
  ensureAgentWorkspace: vi.fn(async () => {}),
}));

vi.mock("../../agents/registry/trash-agent-data.js", () => ({
  trashAgentData: trashAgentDataMock,
}));

import {
  agentDeletionTombstonePath,
  agentFilePath,
  hasAgentDeletionTombstone,
  writeAgentEntryFileIfChanged,
  writeAgentDeletionTombstone,
} from "../../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../../config/config.js";
import * as io from "../../config/io.js";
import { clearConfigSnapshotCache, setRuntimeConfigSnapshotRefreshHandler } from "../../config/io.js";
import { resolveSessionTranscriptsDirForAgent } from "../../config/sessions/paths.js";
import { agentsHandlers } from "./agents.js";

async function withTempAgentConfig(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-gateway-agent-transaction-"));
  const configPath = path.join(root, "1p.json");
  await fs.writeFile(configPath, "{}\n", "utf8");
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
        try {
          await run({ root, configPath });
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

function callDelete(params: Record<string, unknown>) {
  const respond = vi.fn();
  const handler = agentsHandlers["agents.delete"];
  if (!handler) {
    throw new Error("agents.delete handler is unavailable");
  }
  const promise = handler({
    req: { type: "req", id: crypto.randomUUID(), method: "agents.delete" },
    params,
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return { promise, respond };
}

async function seedAgent(root: string) {
  const workspace = path.join(root, "workspace-work");
  const agentEntry = { id: "work", name: "Work", workspace };
  writeAgentEntryFileIfChanged(agentEntry);
  const profilePath = agentProfilePath("work");
  await fs.mkdir(path.dirname(profilePath), { recursive: true });
  await fs.writeFile(profilePath, '{"role":"operator"}\n', "utf8");
  await fs.mkdir(workspace, { recursive: true });
  await fs.writeFile(path.join(workspace, "ROLE.md"), "# Work\n", "utf8");
  const runtimeAgentDir = resolveAgentDir({ agents: { list: [agentEntry] } }, "work");
  await fs.mkdir(runtimeAgentDir, { recursive: true });
  await fs.writeFile(path.join(runtimeAgentDir, "runtime.json"), "{}\n", "utf8");
  const sessionsDir = resolveSessionTranscriptsDirForAgent("work");
  await fs.mkdir(sessionsDir, { recursive: true });
  await fs.writeFile(path.join(sessionsDir, "session.jsonl"), "{}\n", "utf8");
  return {
    workspace,
    sessionsDir,
    agentBefore: await fs.readFile(agentFilePath("work")),
    profileBefore: await fs.readFile(profilePath),
  };
}

describe("gateway agent create transaction", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshotRefreshHandler(null);
    loadConfigHook.afterLoad = undefined;
    trashAgentDataMock.mockClear();
  });

  it("revives a tombstoned id only as part of a successful commit", async () => {
    await withTempAgentConfig(async ({ root }) => {
      writeAgentDeletionTombstone("work");
      const { promise, respond } = callCreate({
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });

      await promise;

      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
      await expect(fs.readFile(agentDeletionTombstonePath("work"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const persistedAgent = JSON.parse(await fs.readFile(agentFilePath("work"), "utf8")) as {
        agent?: { id?: string };
      };
      expect(persistedAgent.agent?.id).toBe("work");
    });
  });

  it("leaves the agent directory count unchanged when the create's write fails", async () => {
    // The test that would have caught the live failure, and the reason it is
    // here rather than beside the mocked ones: a mocked fs can only say which
    // `rm` was called. It cannot see that `mkdir(recursive)` created a PARENT
    // that nothing removes. Four green unit tests missed exactly that, and mai
    // went 78 -> 79 on the first refused create (#572).
    await withTempAgentConfig(async ({ root, configPath }) => {
      const agentsDir = path.join(root, "agents");
      await fs.mkdir(agentsDir, { recursive: true });
      const before = (await fs.readdir(agentsDir)).length;
      // Make the config write fail for real: replace the file with a directory
      // after the handler has loaded it, so the atomic replace cannot land.
      loadConfigHook.afterLoad = () => {
        try {
          fsSync.rmSync(configPath, { force: true });
          fsSync.mkdirSync(configPath, { recursive: true });
        } catch {
          // already a directory from a previous load
        }
      };

      const { promise } = callCreate({
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });
      await Promise.resolve(promise).catch(() => undefined);

      // The assertion the box makes, not the one the mock makes.
      expect((await fs.readdir(agentsDir)).length).toBe(before);
    });
  });

  it("re-derives against the config that won the root CAS, losing neither", async () => {
    await withTempAgentConfig(async ({ root, configPath }) => {
      writeAgentDeletionTombstone("work");
      const tombstonePath = agentDeletionTombstonePath("work");
      const tombstoneBefore = await fs.readFile(tombstonePath);
      const winningRoot = '{"logging":{"level":"debug"}}\n';
      loadConfigHook.afterLoad = () => {
        fsSync.writeFileSync(configPath, winningRoot, "utf8");
      };
      const { promise, respond } = callCreate({
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });

      await Promise.resolve(promise).catch(() => undefined);

      // The create is a mutation of the fresh config under the lock, so the
      // edit that landed first is in the config it writes: the create
      // completes, and the assertion that matters is stronger than "nothing
      // happened": the winning edit must still be there afterwards.
      const after = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
      expect((after.logging as { level?: string } | undefined)?.level).toBe("debug");
      expect(after.agents).toBeDefined();
      // The tombstone is CLEARED here, and that is right: the create completed,
      // and reviving the id is what a completed create does. The old property --
      // a tombstone left byte-identical when the create does not complete -- is
      // still pinned, by `keeps a tombstoned id untouched when the create commit
      // conflicts` in agents-mutate.test.ts, which loses and so refuses.
      expect(tombstoneBefore.length).toBeGreaterThan(0);
      expect(hasAgentDeletionTombstone("work")).toBe(false);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
    });
  });
});

describe("gateway agent delete transaction", () => {
  beforeEach(() => {
    setRuntimeConfigSnapshotRefreshHandler(null);
    loadConfigHook.afterLoad = undefined;
    trashAgentDataMock.mockClear();
  });

  it("commits explicit agent-file deletion before trashing user data", async () => {
    await withTempAgentConfig(async ({ root }) => {
      await seedAgent(root);
      const { promise, respond } = callDelete({ agentId: "work" });

      await promise;

      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
    });
  });

  it("reports success and trashes once when runtime refresh fails after the delete commit", async () => {
    await withTempAgentConfig(async ({ root }) => {
      await seedAgent(root);
      const refresh = vi.fn(async () => {
        throw new Error("injected runtime refresh failure");
      });
      setRuntimeConfigSnapshotRefreshHandler({ refresh });
      const { promise, respond } = callDelete({ agentId: "work" });

      await promise;

      expect(respond).toHaveBeenCalledTimes(1);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps a raw root edit that lands before its locked read, and still deletes", async () => {
    // The delete is a mutation of the fresh config under the lock: an edit that
    // landed before it read is in the config it prunes, and survives the prune.
    await withTempAgentConfig(async ({ root, configPath }) => {
      await seedAgent(root);
      loadConfigHook.afterLoad = () => {
        fsSync.writeFileSync(configPath, '{"logging":{"level":"debug"}}\n', "utf8");
      };
      const { promise, respond } = callDelete({ agentId: "work" });

      await promise;

      const after = JSON.parse(await fs.readFile(configPath, "utf8")) as { logging?: { level?: string } };
      expect(after.logging?.level).toBe("debug");
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(trashAgentDataMock).toHaveBeenCalledTimes(1);
      expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, agentId: "work" }), undefined);
    });
  });

  it("preserves agent sources and skips trash when the same agent is edited in its write window", async () => {
    // Between the locked read and the write, a writer outside the lock renames
    // the very agent being deleted. That is a genuine conflict: nothing is
    // pruned, nothing is trashed, and the refusal says nothing was changed.
    await withTempAgentConfig(async ({ root }) => {
      const seeded = await seedAgent(root);
      const realRead = io.readConfigFileSnapshotForWrite;
      let fired = false;
      vi.spyOn(io, "readConfigFileSnapshotForWrite").mockImplementation(async (...args) => {
        const result = await realRead(...args);
        if (!fired) {
          fired = true;
          const parsed = JSON.parse(fsSync.readFileSync(agentFilePath("work"), "utf8")) as {
            agent: Record<string, unknown>;
          };
          parsed.agent.name = "Work Renamed Elsewhere";
          fsSync.writeFileSync(agentFilePath("work"), `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
        }
        return result;
      });
      try {
        const { promise, respond } = callDelete({ agentId: "work" });

        await Promise.resolve(promise).catch(() => undefined);

        expect(fired).toBe(true);
        const agentAfter = JSON.parse(await fs.readFile(agentFilePath("work"), "utf8")) as {
          agent?: { name?: string };
        };
        expect(agentAfter.agent?.name).toBe("Work Renamed Elsewhere");
        expect(await fs.readFile(agentProfilePath("work"))).toEqual(seeded.profileBefore);
        expect(hasAgentDeletionTombstone("work")).toBe(false);
        expect(trashAgentDataMock).not.toHaveBeenCalled();
        expect(respond).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: "UNAVAILABLE",
            message: expect.stringMatching(/nothing was changed/iu),
          }),
        );
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});
