import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentProfilePath } from "../../agents/agent-registry.js";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { withEnvAsync } from "../../test-utils/env.js";

const loadConfigHook = vi.hoisted(() => ({ afterLoad: undefined as (() => void) | undefined }));
const movePathToTrashMock = vi.hoisted(() => vi.fn(async () => "/trashed"));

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

vi.mock("../../browser/trash.js", () => ({
  movePathToTrash: movePathToTrashMock,
}));

import {
  agentDeletionTombstonePath,
  agentFilePath,
  hasAgentDeletionTombstone,
  writeAgentEntryFileIfChanged,
  writeAgentDeletionTombstone,
} from "../../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../../config/config.js";
import {
  clearConfigSnapshotCache,
  setRuntimeConfigSnapshotRefreshHandler,
} from "../../config/io.js";
import { resolveSessionTranscriptsDirForAgent } from "../../config/sessions/paths.js";
import { agentsHandlers } from "./agents.js";

async function withTempAgentConfig(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-gateway-agent-transaction-"));
  const configPath = path.join(root, "openclaw.json");
  await fs.writeFile(configPath, "{}\n", "utf8");
  try {
    await withEnvAsync(
      {
        OPENCLAW_AGENT_FILES: "only",
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_DISABLE_CONFIG_CACHE: "1",
        OPENCLAW_STATE_DIR: root,
        OPENCLAW_TEST_FAST: "1",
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
    movePathToTrashMock.mockClear();
  });

  it("revives a tombstoned id only as part of a successful commit", async () => {
    await withTempAgentConfig(async ({ root }) => {
      writeAgentDeletionTombstone("work");
      const { promise, respond } = callCreate({
        name: "Work",
        workspace: path.join(root, "workspace-work"),
      });

      await promise;

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "work" }),
        undefined,
      );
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

      // Since #572 a lost race is absorbed once, by RE-DERIVING against the
      // config that won rather than by re-writing the one that lost. So the
      // create now completes, and the assertion that matters is stronger than
      // "nothing happened": the winning edit must still be there afterwards.
      const after = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;
      expect((after.logging as { level?: string } | undefined)?.level).toBe("debug");
      expect(after.agents).toBeDefined();
      // The tombstone is CLEARED here, and that is right: the create completed,
      // and reviving the id is what a completed create does. The old property --
      // a tombstone left byte-identical when the create does not complete -- is
      // still pinned, by `keeps a tombstoned id untouched when the create commit
      // conflicts` in agents-mutate.test.ts, which loses twice and so refuses.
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
    movePathToTrashMock.mockClear();
  });

  it("commits explicit agent-file deletion before trashing user data", async () => {
    await withTempAgentConfig(async ({ root }) => {
      await seedAgent(root);
      const { promise, respond } = callDelete({ agentId: "work" });

      await promise;

      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "work" }),
        undefined,
      );
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(movePathToTrashMock).toHaveBeenCalledTimes(3);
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
      expect(respond).toHaveBeenCalledWith(
        true,
        expect.objectContaining({ ok: true, agentId: "work" }),
        undefined,
      );
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      await expect(fs.readFile(agentProfilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(hasAgentDeletionTombstone("work")).toBe(true);
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(movePathToTrashMock).toHaveBeenCalledTimes(3);
    });
  });

  it("preserves agent sources and skips trash when a raw root edit wins the CAS", async () => {
    await withTempAgentConfig(async ({ root, configPath }) => {
      const seeded = await seedAgent(root);
      const winningRoot = '{"logging":{"level":"debug"}}\n';
      loadConfigHook.afterLoad = () => {
        fsSync.writeFileSync(configPath, winningRoot, "utf8");
      };
      const { promise, respond } = callDelete({ agentId: "work" });

      await Promise.resolve(promise).catch(() => undefined);

      expect(await fs.readFile(configPath, "utf8")).toBe(winningRoot);
      expect(await fs.readFile(agentFilePath("work"))).toEqual(seeded.agentBefore);
      expect(await fs.readFile(agentProfilePath("work"))).toEqual(seeded.profileBefore);
      expect(hasAgentDeletionTombstone("work")).toBe(false);
      expect(movePathToTrashMock).not.toHaveBeenCalled();
      // Delete does not retry -- #572 scoped that to create -- so this case is
      // unchanged apart from the shared refusal wording.
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          message: expect.stringMatching(/nothing was changed/iu),
        }),
      );
    });
  });
});
