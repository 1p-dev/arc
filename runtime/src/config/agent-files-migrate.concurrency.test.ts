import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const migrationInterleave = vi.hoisted(() => ({
  armed: false,
  configPath: "",
  triggered: 0,
  winnerRaw: "",
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((...args: unknown[]) => {
    const result = Reflect.apply(actual.readFileSync, actual, args) as unknown;
    if (migrationInterleave.armed && String(args[0]) === migrationInterleave.configPath) {
      migrationInterleave.armed = false;
      migrationInterleave.triggered += 1;
      actual.writeFileSync(migrationInterleave.configPath, migrationInterleave.winnerRaw, "utf8");
    }
    return result;
  }) as typeof actual.readFileSync;
  const patched = { ...actual, readFileSync };
  return { ...patched, default: patched };
});

import fs from "node:fs";
import { migrateAgentsListToFiles } from "./agent-files-migrate.js";
import type { PlayerOneConfig } from "./types.js";

let root: string | undefined;

afterEach(() => {
  migrationInterleave.armed = false;
  migrationInterleave.configPath = "";
  migrationInterleave.triggered = 0;
  migrationInterleave.winnerRaw = "";
  if (root) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  root = undefined;
});

describe("agent-files boot migration concurrency", () => {
  it("does not overwrite an offline config mutation that lands after its raw read", async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-files-migrate-race-"));
    const configPath = path.join(root, "1p.json");
    const config = {
      agents: {
        defaults: { model: { primary: "fixture/model" } },
        list: [
          { id: "main", default: true, name: "Main" },
          { id: "helper", name: "Helper" },
        ],
      },
      logging: { level: "info" },
    } satisfies PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
    const winner = {
      ...config,
      agents: {
        ...config.agents,
        list: config.agents.list.map((agent) =>
          agent.id === "helper" ? { ...agent, name: "External Helper" } : agent,
        ),
      },
      env: { vars: { EXTERNAL_WINNER: "landed" } },
      logging: { level: "debug" },
    };
    migrationInterleave.configPath = configPath;
    migrationInterleave.winnerRaw = `${JSON.stringify(winner, null, 2)}\n`;
    migrationInterleave.armed = true;
    const logger = { info: vi.fn(), warn: vi.fn() };

    const result = await migrateAgentsListToFiles({
      config,
      configPath,
      env: { PLAYER_ONE_AGENT_FILES: "only", PLAYER_ONE_STATE_DIR: root },
      logger,
    });

    expect(migrationInterleave.triggered).toBe(1);
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8")) as {
      agents?: { list?: unknown[] };
      env?: { vars?: Record<string, string> };
      logging?: { level?: string };
    };
    expect(persisted).toMatchObject({
      agents: { list: expect.arrayContaining([{ id: "helper", name: "External Helper" }]) },
      env: { vars: { EXTERNAL_WINNER: "landed" } },
      logging: { level: "debug" },
    });
    expect(persisted.agents?.list).toHaveLength(2);
    expect(fs.existsSync(path.join(root, "agents"))).toBe(false);
    expect(fs.existsSync(path.join(root, "config-backups"))).toBe(false);
    expect(result?.prunedFromConfig).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/changed|conflict|retry/iu));
  });
});
