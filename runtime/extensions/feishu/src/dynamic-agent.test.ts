import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  loadConfig,
  writeConfigFile,
} from "../../../src/config/config.js";
import { clearConfigSnapshotCache } from "../../../src/config/io.js";
import { withEnvAsync } from "../../../test/helpers/extensions/env.js";
import { maybeCreateDynamicAgent } from "./dynamic-agent.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function withTempDynamicConfig(run: (root: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-dynamic-agent-"));
  temporaryRoots.push(root);
  const configPath = path.join(root, "1p.json");
  await fs.writeFile(configPath, '{"bindings":[]}\n', "utf8");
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
      await run(root);
    },
  );
}

describe("Feishu dynamic-agent config transaction", () => {
  it("threads explicit revive intent for a tombstoned missing sender agent", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-dynamic-intent-"));
    temporaryRoots.push(root);
    const writes: Array<{ config: unknown; options: unknown }> = [];
    const senderOpenId = "ou_deleted";
    const result = await maybeCreateDynamicAgent({
      cfg: { bindings: [] },
      runtime: {
        config: {
          writeConfigFile: async (config: unknown, options: unknown) => {
            writes.push({ config, options });
          },
        },
      } as never,
      senderOpenId,
      dynamicCfg: {
        workspaceTemplate: path.join(root, "workspaces", "{agentId}"),
        agentDirTemplate: path.join(root, "agents", "{agentId}"),
      },
      log: () => {},
    });

    expect(result).toMatchObject({ created: true, agentId: `feishu-${senderOpenId}` });
    expect(writes).toEqual([
      expect.objectContaining({
        options: {
          agentFileReviveIds: [`feishu-${senderOpenId}`],
          writerLabel: "extension/feishu.dynamic-agent-create",
        },
      }),
    ]);
  });

  it("lets concurrent different senders preserve one winner and explicitly conflict the stale sibling", async () => {
    await withTempDynamicConfig(async (root) => {
      const sourceConfig = loadConfig();
      const runtime = {
        config: {
          writeConfigFile: async (config: Parameters<typeof writeConfigFile>[0], options: object) => {
            await writeConfigFile(config, options);
          },
        },
      } as never;
      const dynamicCfg = {
        workspaceTemplate: path.join(root, "workspaces", "{agentId}"),
        agentDirTemplate: path.join(root, "agent-dirs", "{agentId}"),
      };

      const settled = await Promise.allSettled(
        ["ou_alpha", "ou_bravo"].map((senderOpenId) =>
          maybeCreateDynamicAgent({
            cfg: sourceConfig,
            runtime,
            senderOpenId,
            dynamicCfg,
            log: () => {},
          }),
        ),
      );

      expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejection = settled.find((result) => result.status === "rejected");
      expect(rejection).toMatchObject({
        status: "rejected",
        reason: { code: "CONFIG_WRITE_CONFLICT", persisted: false },
      });

      clearConfigCache();
      clearConfigSnapshotCache();
      const persisted = loadConfig();
      expect(persisted.agents?.list).toHaveLength(1);
      expect(persisted.bindings).toHaveLength(1);
      const [binding] = persisted.bindings ?? [];
      expect(binding && binding.type !== "delivery" ? binding.agentId : undefined).toBe(
        persisted.agents?.list?.[0]?.id,
      );
    });
  });

  it("settles the newly registered agent record, clearing stale predecessor tool overrides", async () => {
    await withTempDynamicConfig(async (root) => {
      const agentId = "feishu-ou_reused";
      const pluginStatePath = path.join(root, "plugin-state.json");
      await fs.writeFile(
        pluginStatePath,
        JSON.stringify({
          toolConfig: {
            [agentId]: { group: "worker", deny: ["exec"], alsoAllow: [] },
            other: { group: "worker", deny: [], alsoAllow: [] },
          },
        }),
        "utf8",
      );

      const sourceConfig = loadConfig();
      const result = await maybeCreateDynamicAgent({
        cfg: sourceConfig,
        runtime: {
          config: {
            writeConfigFile: async (config: Parameters<typeof writeConfigFile>[0], options: object) => {
              await writeConfigFile(config, options);
            },
          },
        } as never,
        senderOpenId: "ou_reused",
        dynamicCfg: {
          workspaceTemplate: path.join(root, "workspaces", "{agentId}"),
          agentDirTemplate: path.join(root, "agent-dirs", "{agentId}"),
        },
        log: () => {},
      });

      expect(result).toMatchObject({ created: true, agentId });
      const settledState = JSON.parse(await fs.readFile(pluginStatePath, "utf8")) as {
        toolConfig?: Record<string, unknown>;
      };
      expect(settledState.toolConfig?.[agentId]).toBeUndefined();
      expect(settledState.toolConfig?.other).toBeDefined();
    });
  });
});
