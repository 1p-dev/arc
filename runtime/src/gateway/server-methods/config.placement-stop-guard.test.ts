/**
 * How full a paid account may get before it takes no new session (`auth.placement.stopPercentLeft`, D-1217) is the
 * operator's, never an agent's (agents/auth-profiles/placement-stop-guard.ts). An agent's write through the config RPCs
 * or `site_admin` that sets, changes or removes it is refused and writes nothing; the rest of `auth.placement` stays an
 * agent's to write as before, and the operator's own write is not refused.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";

// The real module beside the two answers this suite fixes, so whatever else the config handlers import from it
// still resolves.
vi.mock("../../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-scope.js")>()),
  resolveAgentWorkspaceDir: () => "/tmp/workspace",
  resolveDefaultAgentId: () => "main",
}));
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import { changedOperatorOnlyPlacementStopPaths } from "../../agents/auth-profiles/placement-stop-guard.js";
import { applyConfigOp, createSiteAdminTool } from "../../agents/tools/site-admin.js";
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

async function call(method: string, params: unknown, client: GatewayClient | null): Promise<Captured> {
  let captured: Captured | undefined;
  await (configHandlers as Record<string, (options: any) => unknown>)[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  });
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

async function patch(raw: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.patch",
    { raw: JSON.stringify(raw), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

async function set(whole: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.set",
    { raw: JSON.stringify(whole), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

async function apply(whole: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.apply",
    { raw: JSON.stringify(whole), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "placement-stop-guard-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const INITIAL = { auth: { placement: { strategy: "spread" as const, stopPercentLeft: 3 } } };

describe("which auth.placement changes only the operator may make", () => {
  it("names the stop when it is set, changed or removed, and nothing else", () => {
    expect(changedOperatorOnlyPlacementStopPaths(INITIAL, structuredClone(INITIAL))).toEqual([]);
    expect(
      changedOperatorOnlyPlacementStopPaths(INITIAL, { auth: { placement: { strategy: "fill", stopPercentLeft: 3 } } }),
    ).toEqual([]);
    expect(changedOperatorOnlyPlacementStopPaths(INITIAL, { auth: { placement: { stopPercentLeft: 0 } } })).toEqual([
      "auth.placement.stopPercentLeft",
    ]);
    expect(changedOperatorOnlyPlacementStopPaths(INITIAL, { auth: { placement: { strategy: "spread" } } })).toEqual([
      "auth.placement.stopPercentLeft",
    ]);
    expect(changedOperatorOnlyPlacementStopPaths(INITIAL, {})).toEqual(["auth.placement.stopPercentLeft"]);
    expect(changedOperatorOnlyPlacementStopPaths({}, { auth: { placement: { stopPercentLeft: 0 } } })).toEqual([
      "auth.placement.stopPercentLeft",
    ]);
    expect(changedOperatorOnlyPlacementStopPaths({}, { auth: { placement: {} } })).toEqual([]);
  });
});

describe("the config RPCs", () => {
  it("refuse an agent's config.patch that sets, changes or removes the stop, and write nothing", async () => {
    await withConfig(INITIAL, async () => {
      const zero = await patch({ auth: { placement: { stopPercentLeft: 0 } } }, AGENT_TOOL);
      expect(zero.ok).toBe(false);
      expect(zero.error?.message).toContain("config.patch refused");
      expect(zero.error?.message).toContain("auth.placement.stopPercentLeft");
      const removed = await patch({ auth: { placement: { stopPercentLeft: null } } }, AGENT_TOOL);
      expect(removed.ok).toBe(false);
      const wholeAuth = await patch({ auth: null }, AGENT_TOOL);
      expect(wholeAuth.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuse an agent's config.apply that changes the stop, and let one that keeps it through", async () => {
    await withConfig(INITIAL, async () => {
      const changed = await apply({ auth: { placement: { strategy: "spread", stopPercentLeft: 0 } } }, AGENT_TOOL);
      expect(changed.ok).toBe(false);
      expect(changed.error?.message).toContain("config.apply refused");
      expect(await saved()).toEqual(INITIAL);
      const kept = await apply({ auth: { placement: { strategy: "fill", stopPercentLeft: 3 } } }, AGENT_TOOL);
      expect(kept.ok).toBe(true);
      expect((await saved()).auth.placement).toEqual({ strategy: "fill", stopPercentLeft: 3 });
    });
  });

  it("refuse an agent's config.set that changes or drops the stop, and let the operator's page set it", async () => {
    await withConfig(INITIAL, async () => {
      const changed = await set({ auth: { placement: { strategy: "spread", stopPercentLeft: 0 } } }, AGENT_TOOL);
      expect(changed.ok).toBe(false);
      expect(changed.error?.message).toContain("config.set refused");
      expect(changed.error?.message).toContain("auth.placement.stopPercentLeft");
      const dropped = await set({ auth: { placement: { strategy: "spread" } } }, AGENT_TOOL);
      expect(dropped.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
      const operator = await set({ auth: { placement: { strategy: "spread", stopPercentLeft: 0 } } }, OPERATOR_PAGE);
      expect(operator.ok).toBe(true);
      expect((await saved()).auth.placement).toEqual({ strategy: "spread", stopPercentLeft: 0 });
    });
  });

  it("keep an agent from naming an account in a helper's default model, by either door, and not the operator", async () => {
    const named = { agents: { defaults: { subagents: { model: "anthropic/claude-opus-5-5@anthropic:work" } } } };
    await withConfig(INITIAL, async () => {
      const byAgent = await patch(named, AGENT_TOOL);
      expect(byAgent.ok).toBe(false);
      expect(byAgent.error?.message).toContain("agents.defaults.subagents.model");
      await createSiteAdminTool("agent:main:aa:1", "run-1").execute("a", {
        action: "update_config",
        section: "agents",
        updates: named.agents,
      });
      expect(await saved()).toEqual(INITIAL);
      expect((await patch(named, OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).agents.defaults.subagents.model).toBe(named.agents.defaults.subagents.model);
    });
  });

  it("let the operator's own page set the stop", async () => {
    await withConfig(INITIAL, async () => {
      const result = await patch({ auth: { placement: { stopPercentLeft: 0 } } }, OPERATOR_PAGE);
      expect(result.ok).toBe(true);
      expect((await saved()).auth.placement).toEqual({ strategy: "spread", stopPercentLeft: 0 });
    });
  });

  it("refuse a stop out of bounds even from the operator (the schema's 0-50)", async () => {
    await withConfig(INITIAL, async () => {
      const result = await patch({ auth: { placement: { stopPercentLeft: 60 } } }, OPERATOR_PAGE);
      expect(result.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
    });
  });
});

describe("site_admin update_config", () => {
  it("refuses an auth update that changes the stop, and leaves the config as it was", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const zero = applyConfigOp(config, "auth", { placement: { strategy: "spread", stopPercentLeft: 0 } });
    expect(zero).toMatchObject({ ok: false, error: "operator_only" });
    expect(zero.ok === false && zero.message).toContain("auth.placement.stopPercentLeft");
    expect(config).toEqual(INITIAL);
    const dropped = applyConfigOp(config, "auth", { placement: { strategy: "spread" } }, true);
    expect(dropped).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
  });

  it("refuses it in a section that does not exist yet too", () => {
    const config: Record<string, any> = {};
    const result = applyConfigOp(config, "auth", { placement: { stopPercentLeft: 0 } });
    expect(result).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual({});
  });

  it("still lets an agent change the strategy beside it", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const result = applyConfigOp(config, "auth", { placement: { strategy: "fill", stopPercentLeft: 3 } });
    expect(result.ok).toBe(true);
    expect(config.auth.placement).toEqual({ strategy: "fill", stopPercentLeft: 3 });
  });
});

describe("site_admin batch", () => {
  function json(result: unknown): Record<string, any> {
    const text =
      typeof result === "object" && result !== null && "content" in result && Array.isArray(result.content)
        ? result.content[0]?.text
        : undefined;
    return JSON.parse(typeof text === "string" ? text : "{}") as Record<string, any>;
  }

  it("refuses a batch op that changes the stop, writing nothing of the batch", async () => {
    await withConfig(INITIAL, async () => {
      const answer = json(
        await createSiteAdminTool("agent:main:aa:1", "run-1").execute("a", {
          action: "batch",
          ops: [
            {
              action: "update_config",
              section: "auth",
              updates: { placement: { strategy: "fill", stopPercentLeft: 0 } },
            },
          ],
        }),
      );
      expect(answer.error).toBe("operator_only");
      expect(String(answer.message)).toContain("auth.placement.stopPercentLeft");
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("lets a batch change the strategy beside it", async () => {
    await withConfig(INITIAL, async () => {
      const answer = json(
        await createSiteAdminTool("agent:main:aa:1", "run-1").execute("a", {
          action: "batch",
          ops: [
            {
              action: "update_config",
              section: "auth",
              updates: { placement: { strategy: "fill", stopPercentLeft: 3 } },
            },
          ],
        }),
      );
      expect(answer.error).toBeUndefined();
      expect((await saved()).auth.placement).toEqual({ strategy: "fill", stopPercentLeft: 3 });
    });
  });
});
