import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearConfigRecoveryAttempted } from "../config/io-recovery.js";
import { clearConfigCache, clearConfigSnapshotCache } from "../config/io.js";
import { withEnvAsync } from "../test-utils/env.js";

const runtime = vi.hoisted(() => ({
  startGatewayServer: vi.fn<(port: number) => Promise<never>>(),
  errors: [] as string[],
}));

vi.mock("../gateway/server.js", () => ({
  startGatewayServer: (port: number) => runtime.startGatewayServer(port),
}));

vi.mock("./gateway-cli/run-loop.js", () => ({
  runGatewayLoop: async (params: { start: () => Promise<unknown> }) => {
    await params.start();
  },
}));

vi.mock("../runtime.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../runtime.js")>();
  return {
    ...original,
    defaultRuntime: {
      ...original.defaultRuntime,
      error: (message: string) => runtime.errors.push(message),
      exit: (code: number): never => {
        throw new Error(`__exit__:${code}`);
      },
    },
  };
});

import { addGatewayRunCommand } from "./gateway-cli/run.js";

describe("gateway CLI config recovery", () => {
  beforeEach(() => {
    runtime.startGatewayServer.mockReset();
    runtime.errors.length = 0;
    clearConfigRecoveryAttempted();
    clearConfigCache();
    clearConfigSnapshotCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearConfigRecoveryAttempted();
    clearConfigCache();
    clearConfigSnapshotCache();
  });

  it("recovers a corrupt first-boot config before gateway startup reads it", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "gateway-cli-recovery-"));
    const configPath = path.join(root, "openclaw.json");
    const backup = {
      commands: { ownerDisplaySecret: "fixture-owner-display-secret-that-is-long-enough" },
      gateway: {
        auth: { mode: "none" as const },
        bind: "loopback" as const,
        mode: "local" as const,
        port: 18991,
      },
    };
    await fs.writeFile(configPath, "{ corrupt first boot\n", "utf-8");
    await fs.writeFile(`${configPath}.bak`, `${JSON.stringify(backup, null, 2)}\n`, "utf-8");

    try {
      await withEnvAsync(
        {
          OPENCLAW_CONFIG_PATH: configPath,
          OPENCLAW_CONFIG_RECOVERY: undefined,
          OPENCLAW_STATE_DIR: root,
          OPENCLAW_TEST_FAST: "1",
          VITEST: "true",
        },
        async () => {
          runtime.startGatewayServer.mockImplementationOnce(async (port) => {
            expect(port).toBe(18991);
            expect(JSON.parse(await fs.readFile(configPath, "utf-8"))).toMatchObject(backup);
            throw new Error("stop after config recovery fixture");
          });
          const command = new Command("gateway");
          command.exitOverride();
          addGatewayRunCommand(command);

          await expect(command.parseAsync([], { from: "user" })).rejects.toThrow("__exit__:1");

          expect(runtime.startGatewayServer).toHaveBeenCalledTimes(1);
          const siblings = await fs.readdir(root);
          expect(siblings.some((entry) => entry.includes("openclaw.json.broken."))).toBe(true);
          expect(runtime.errors.join("\n")).toContain("stop after config recovery fixture");
        },
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
