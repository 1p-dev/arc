import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAgentCardStoreForTests } from "../../test/helpers/agent-cards.js";
import { readAgentCardName } from "../flowdown/runtime/agent-card-names.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const snapshotGate = vi.hoisted(() => vi.fn(async () => {}));
const wizardMocks = vi.hoisted(() => ({ createClackPrompter: vi.fn() }));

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

vi.mock("../wizard/clack-prompter.js", () => ({
  createClackPrompter: wizardMocks.createClackPrompter,
}));

vi.mock("./onboard-channels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-channels.js")>()),
  setupChannels: async (
    config: unknown,
    _runtime: unknown,
    _prompter: unknown,
    options?: { onSelection?: (value: unknown[]) => void },
  ) => {
    options?.onSelection?.([]);
    return config;
  },
}));

vi.mock("./auth-choice.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-choice.js")>()),
  warnIfModelConfigLooksOff: vi.fn(async () => {}),
}));

vi.mock("./onboard-helpers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./onboard-helpers.js")>()),
  ensureWorkspaceAndSessions: vi.fn(async () => {}),
}));

import { agentDeletionTombstonePath, agentFilePath, writeAgentDeletionTombstone } from "../config/agent-files.js";
import { clearConfigCache, clearRuntimeConfigSnapshot, loadConfig } from "../config/config.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { agentsAddCommand } from "./agents.commands.add.js";

type Deferred = { promise: Promise<void>; resolve: () => void };

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function withTempAgentConfig(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-agent-add-transaction-"));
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

describe("agents add transaction", () => {
  useAgentCardStoreForTests();

  beforeEach(() => {
    snapshotGate.mockReset().mockResolvedValue(undefined);
    wizardMocks.createClackPrompter.mockReset();
  });

  it("revives a tombstoned id only as part of a successful non-interactive commit", async () => {
    await withTempAgentConfig(async ({ root }) => {
      writeAgentDeletionTombstone("work");
      const runtime = createTestRuntime();

      await agentsAddCommand(
        {
          name: "Work",
          workspace: path.join(root, "workspace-work"),
          nonInteractive: true,
        },
        runtime,
      );

      await expect(fs.readFile(agentDeletionTombstonePath("work"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
      const persistedAgent = JSON.parse(await fs.readFile(agentFilePath("work"), "utf8")) as {
        agent?: { id?: string; name?: string };
      };
      expect(persistedAgent.agent).toEqual(expect.objectContaining({ id: "work" }));
      // The name is the agent's contact card's, never the registration's.
      expect(persistedAgent.agent).not.toHaveProperty("name");
      expect(readAgentCardName("work")?.name).toBe("Work");
      const composed = loadConfig();
      expect(composed.agents?.list?.some((agent) => agent.id === "work")).toBe(true);
    });
  });

  it("restores the exact tombstone when an interactive create loses the root CAS", async () => {
    await withTempAgentConfig(async ({ root, configPath }) => {
      writeAgentDeletionTombstone("work");
      const tombstonePath = agentDeletionTombstonePath("work");
      const tombstoneBefore = await fs.readFile(tombstonePath);
      const captured = createDeferred();
      const release = createDeferred();
      snapshotGate.mockImplementationOnce(async () => {
        captured.resolve();
        await release.promise;
      });
      const workspace = path.join(root, "workspace-work");
      const prompter = {
        intro: vi.fn(async () => {}),
        text: vi.fn(async () => workspace),
        confirm: vi.fn(async () => false),
        note: vi.fn(async () => {}),
        select: vi.fn(),
        outro: vi.fn(async () => {}),
      };
      wizardMocks.createClackPrompter.mockReturnValue(prompter);
      const runtime = createTestRuntime();

      const createResult = agentsAddCommand({ name: "Work" }, runtime).catch((error: unknown) => error);
      await captured.promise;
      const winningRoot = '{"logging":{"level":"debug"}}\n';
      await fs.writeFile(configPath, winningRoot, "utf8");
      release.resolve();
      const failure = await createResult;

      expect(failure).toMatchObject({ code: "CONFIG_WRITE_CONFLICT", persisted: false });
      expect(await fs.readFile(configPath, "utf8")).toBe(winningRoot);
      expect(await fs.readFile(tombstonePath)).toEqual(tombstoneBefore);
      await expect(fs.readFile(agentFilePath("work"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(prompter.outro).not.toHaveBeenCalled();
    });
  });
});
