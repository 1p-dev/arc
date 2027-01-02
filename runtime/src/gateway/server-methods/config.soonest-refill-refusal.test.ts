/**
 * Soonest refill first (`soonest-refill`) is set on account pools only, never install-wide
 * (`auth.placement.strategy`). Config file reads, the gateway config RPCs (used by the agent
 * `gateway` tool), and `site_admin` all refuse it with: "Soonest refill first is set on a pool."
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({
  changesReservedEngramAgent: () => false,
}));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({
  scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })),
}));

import { createSiteAdminTool } from "../../agents/tools/site-admin.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { validateConfigObjectRaw } from "../../config/validation.js";
import { configHandlers } from "./config.js";
import type { GatewayClient } from "./types.js";

const EXPECTED_REFUSAL = "Soonest refill first is set on a pool.";

type Captured = { ok: boolean; payload?: unknown; error?: { message?: string } };

const AGENT_TOOL = {
  connect: {
    client: {
      id: "gateway-client",
      displayName: "agent",
      version: "test",
      platform: "linux",
      mode: "backend",
    },
  },
} as unknown as GatewayClient;

const INITIAL = { auth: { placement: { strategy: "spread" } } };

let root: string;
let configPath: string;

async function withConfig(initial: Record<string, unknown>, run: () => Promise<void>): Promise<void> {
  await fs.writeFile(configPath, `${JSON.stringify(initial)}\n`, "utf-8");
  await withEnvAsync(
    {
      PLAYER_ONE_AGENT_FILES: "0",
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
        await run();
      } finally {
        clearRuntimeConfigSnapshot();
        clearConfigCache();
        clearConfigSnapshotCache();
      }
    },
  );
}

async function saved(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
}

async function callGatewayConfig(
  method: "config.patch" | "config.apply" | "config.set",
  raw: unknown,
): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  let captured: Captured | undefined;
  const handler = configHandlers[method];
  if (!handler) {
    throw new Error(`missing config handler: ${method}`);
  }
  await handler({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client: AGENT_TOOL,
    isWebchatConnect: () => false,
    respond: (ok, payload, error) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: {
      broadcast: vi.fn(),
      logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

function toolJson(result: unknown): Record<string, unknown> {
  const text =
    typeof result === "object" && result !== null && "content" in result && Array.isArray(result.content)
      ? (result.content[0] as { text?: unknown } | undefined)?.text
      : undefined;
  return JSON.parse(typeof text === "string" ? text : "{}") as Record<string, unknown>;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "soonest-refill-install-refusal-"));
  configPath = path.join(root, "1p.json");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("install-wide auth.placement.strategy refuses soonest-refill", () => {
  it("refuses soonest-refill in the config file while keeping spread/fill/reserve valid", async () => {
    await withConfig({ auth: { placement: { strategy: "soonest-refill" } } }, async () => {
      const snapshot = await readConfigFileSnapshot();
      expect(snapshot.valid).toBe(false);
      expect(snapshot.issues).toEqual([{ path: "auth.placement.strategy", message: EXPECTED_REFUSAL }]);
    });

    for (const allowed of ["spread", "fill", "reserve"] as const) {
      expect(validateConfigObjectRaw({ auth: { placement: { strategy: allowed } } }).ok).toBe(true);
    }

    const otherInvalid = validateConfigObjectRaw({ auth: { placement: { strategy: "bogus" } } });
    expect(otherInvalid.ok).toBe(false);
    if (!otherInvalid.ok) {
      expect(otherInvalid.issues[0]?.message).not.toContain(EXPECTED_REFUSAL);
    }
  });

  it("refuses soonest-refill through config.patch, config.apply, and config.set and leaves 1p.json untouched", async () => {
    await withConfig(INITIAL, async () => {
      for (const method of ["config.patch", "config.apply", "config.set"] as const) {
        const res = await callGatewayConfig(method, {
          auth: { placement: { strategy: "soonest-refill" } },
        });
        expect(res.ok, method).toBe(false);
        expect(res.error?.message, method).toContain(EXPECTED_REFUSAL);
        expect(await saved(), method).toEqual(INITIAL);
      }
    });
  });

  it("refuses soonest-refill through site_admin update_config and batch and leaves 1p.json untouched", async () => {
    await withConfig(INITIAL, async () => {
      const tool = createSiteAdminTool("agent:main:aa:1", "run-1");

      const update = toolJson(
        await tool.execute("u1", {
          action: "update_config",
          section: "auth",
          updates: { placement: { strategy: "soonest-refill" } },
        }),
      );
      expect(update.error).toBe("write_failed");
      expect(String(update.message)).toContain(EXPECTED_REFUSAL);
      expect(await saved()).toEqual(INITIAL);

      const batch = toolJson(
        await tool.execute("b1", {
          action: "batch",
          ops: [
            {
              action: "update_config",
              section: "auth",
              updates: { placement: { strategy: "soonest-refill" } },
            },
          ],
        }),
      );
      expect(batch.error).toBe("write_failed");
      expect(String(batch.message)).toContain(EXPECTED_REFUSAL);
      expect(await saved()).toEqual(INITIAL);
    });
  });
});
