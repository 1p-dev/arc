import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearConfigSnapshotCache } from "../config/io.js";
import { withEnvAsync } from "../test-utils/env.js";
import { setDefaultChannelPluginRegistryForTests } from "./channel-test-helpers.js";
import { channelsAddCommand } from "./channels.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const deleteTelegramUpdateOffset = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../extensions/telegram/src/update-offset-store.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../extensions/telegram/src/update-offset-store.js")
  >()),
  deleteTelegramUpdateOffset,
}));

async function withLegacyConfig(
  run: (params: { root: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-channel-add-transaction-"));
  const configPath = path.join(root, "openclaw.json");
  await fs.writeFile(configPath, "{}\n", "utf8");
  try {
    await withEnvAsync(
      {
        OPENCLAW_AGENT_FILES: "0",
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

describe("channels add transaction", () => {
  beforeEach(() => {
    setDefaultChannelPluginRegistryForTests();
    deleteTelegramUpdateOffset.mockClear();
  });

  it("commits a Telegram account derived from a legacy no-meta read", async () => {
    await withLegacyConfig(async ({ configPath }) => {
      const runtime = createTestRuntime();

      await channelsAddCommand(
        { channel: "telegram", account: "default", token: "new-token" },
        runtime,
        { hasFlags: true },
      );

      const persisted = JSON.parse(await fs.readFile(configPath, "utf8")) as {
        channels?: { telegram?: { botToken?: string } };
      };
      expect(persisted.channels?.telegram?.botToken).toBe("new-token");
      expect(runtime.error).not.toHaveBeenCalled();
      expect(runtime.log).toHaveBeenCalledWith('Added Telegram account "default".');
    });
  });
});
