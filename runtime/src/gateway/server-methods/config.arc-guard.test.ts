/**
 * The `arc` config section names the projects whose Live arc is a pretend one (D-1127), so it is the operator's: an
 * agent's config RPC write that changes it is refused and writes nothing, whatever else the write carries. The
 * operator's own client is not refused, and a write that leaves the section as it was goes through. An agent that must
 * set it uses `site_admin update_config` and its confirm step (`site-admin.arc-confirm.test.ts`).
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
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import { applyConfigOp } from "../../agents/tools/site-admin.js";
import { changedOperatorOnlyArcPaths } from "../../arc-live/pretend-guard.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { configHandlers } from "./config.js";
import type { GatewayClient } from "./types.js";

type Captured = { ok: boolean; payload?: unknown; error?: { message?: string } };

const clientInfo = (id: string, mode: string, displayName?: string) => ({
  id,
  displayName,
  version: "test",
  platform: "linux",
  mode,
});

/** An agent's gateway tool, as `agents/tools/gateway.ts` connects. */
const AGENT_TOOL = {
  connect: { client: clientInfo("gateway-client", "backend", "agent") },
} as unknown as GatewayClient;
/** The operator's own page in the browser. */
const OPERATOR_PAGE = {
  connect: { client: clientInfo("player-one-control-ui", "ui", "Player One") },
} as unknown as GatewayClient;

const TEST_PROJECT = "8d8dba04-3d86-4c85-82cd-c29f776b8f51";
const ARC = { pretendProjectIds: [TEST_PROJECT] };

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

async function saved(): Promise<Record<string, any>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, any>;
}

async function patch(raw: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  let captured: Captured | undefined;
  await configHandlers["config.patch"]({
    req: { type: "req", id: crypto.randomUUID(), method: "config.patch" },
    params: { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  } as never);
  if (!captured) {
    throw new Error("config.patch did not respond");
  }
  return captured;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "arc-config-guard-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("which config changes are the arc section's", () => {
  it("names the section when it is added, changed or removed, and nothing else", () => {
    expect(changedOperatorOnlyArcPaths({}, {})).toEqual([]);
    expect(changedOperatorOnlyArcPaths({ arc: ARC }, { arc: { ...ARC } })).toEqual([]);
    expect(changedOperatorOnlyArcPaths({}, { arc: ARC })).toEqual(["arc"]);
    expect(changedOperatorOnlyArcPaths({ arc: ARC }, { arc: { pretendProjectIds: [] } })).toEqual(["arc"]);
    expect(changedOperatorOnlyArcPaths({ arc: ARC }, {})).toEqual(["arc"]);
    expect(changedOperatorOnlyArcPaths({ arc: ARC }, { mcp: { servers: {} }, arc: ARC })).toEqual([]);
  });

  it("reads an own field only: an inherited arc section is none", () => {
    const polluted = Object.create({ arc: ARC }) as Record<string, unknown>;
    expect(changedOperatorOnlyArcPaths(polluted, {})).toEqual([]);
    expect(changedOperatorOnlyArcPaths({}, polluted)).toEqual([]);
  });
});

describe("site_admin update_config without the confirm step", () => {
  it("refuses the arc section outright, and leaves the config as it was", () => {
    const config: Record<string, any> = {};
    expect(applyConfigOp(config, "arc", { pretendProjectIds: [TEST_PROJECT] })).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(config.arc).toBeUndefined();
  });
});

describe("an agent's config RPC write", () => {
  it("refuses adding the section, points at the confirm step, and writes nothing", async () => {
    await withConfig({}, async () => {
      const result = await patch({ arc: ARC }, AGENT_TOOL);
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("arc");
      expect(result.error?.message).toContain("site_admin update_config");
      expect((await saved()).arc).toBeUndefined();
    });
  });

  it("refuses emptying or changing the list, so a test agent cannot take its own project's fence off", async () => {
    await withConfig({ arc: ARC }, async () => {
      for (const arc of [{ pretendProjectIds: [] }, { pretendProjectIds: ["another"] }, null]) {
        const result = await patch({ arc }, AGENT_TOOL);
        expect(result.ok, JSON.stringify(arc)).toBe(false);
      }
      expect((await saved()).arc).toEqual(ARC);
    });
  });

  it("goes through when the write leaves the section as it was, and for any other key", async () => {
    await withConfig({ arc: ARC }, async () => {
      const result = await patch({ mcp: { servers: { tools: { command: "node" } } } }, AGENT_TOOL);
      expect(result.ok).toBe(true);
      const after = await saved();
      expect(after.arc).toEqual(ARC);
      expect(after.mcp.servers.tools).toEqual({ command: "node" });
    });
  });

  it("lets the operator's own client set and clear it", async () => {
    await withConfig({}, async () => {
      expect((await patch({ arc: ARC }, OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).arc).toEqual(ARC);
      expect((await patch({ arc: { pretendProjectIds: [] } }, OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).arc).toEqual({ pretendProjectIds: [] });
    });
  });
});
