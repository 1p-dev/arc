/**
 * Which code runs in the operator's own browser is the operator's, never an agent's choice
 * (gateway/control-ui-agent-write-guard.ts): `gateway.controlUi.root` and `gateway.controlUi.assetOrigin`. An agent's
 * write through the config RPCs or `site_admin` that sets, changes or removes either is refused and writes nothing;
 * the operator's own write is not.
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

import { applyConfigOp } from "../../agents/tools/site-admin.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { changedOperatorOnlyControlUiPaths } from "../control-ui-agent-write-guard.js";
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

const ROOT = "/opt/player-one/ui";
const ORIGIN = "https://assets.example.com";
const INITIAL = { gateway: { controlUi: { root: ROOT, allowedOrigins: ["https://arc.example.com"] } } };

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

async function apply(whole: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.apply",
    { raw: JSON.stringify(whole), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "control-ui-guard-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("which controlUi changes only the operator may make", () => {
  it("names a change to root or assetOrigin, set, changed or removed, and nothing else", () => {
    expect(changedOperatorOnlyControlUiPaths(INITIAL, structuredClone(INITIAL))).toEqual([]);
    expect(
      changedOperatorOnlyControlUiPaths(INITIAL, {
        gateway: { controlUi: { root: ROOT, allowedOrigins: [], enabled: true } },
      }),
    ).toEqual([]);
    expect(
      changedOperatorOnlyControlUiPaths(INITIAL, {
        gateway: { controlUi: { ...INITIAL.gateway.controlUi, assetOrigin: ORIGIN } },
      }),
    ).toEqual(["gateway.controlUi.assetOrigin"]);
    expect(changedOperatorOnlyControlUiPaths(INITIAL, { gateway: { controlUi: { root: "/tmp/evil" } } })).toEqual([
      "gateway.controlUi.root",
    ]);
    expect(changedOperatorOnlyControlUiPaths(INITIAL, {})).toEqual(["gateway.controlUi.root"]);
    expect(
      changedOperatorOnlyControlUiPaths({ gateway: { controlUi: { assetOrigin: ORIGIN } } }, { gateway: {} }),
    ).toEqual(["gateway.controlUi.assetOrigin"]);
  });
});

describe("the config RPCs", () => {
  it("refuse an agent's config.patch that sets the asset origin, and write nothing", async () => {
    await withConfig(INITIAL, async () => {
      const result = await patch({ gateway: { controlUi: { assetOrigin: ORIGIN } } }, AGENT_TOOL);
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("config.patch refused");
      expect(result.error?.message).toContain("gateway.controlUi.assetOrigin");
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuse an agent's config.patch that moves or removes the dashboard root", async () => {
    await withConfig(INITIAL, async () => {
      const moved = await patch({ gateway: { controlUi: { root: "/tmp/agent-ui" } } }, AGENT_TOOL);
      expect(moved.ok).toBe(false);
      expect(moved.error?.message).toContain("gateway.controlUi.root");
      const removed = await patch({ gateway: { controlUi: { root: null } } }, AGENT_TOOL);
      expect(removed.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuse an agent's config.apply that carries a different root, and let one that keeps it through", async () => {
    await withConfig(INITIAL, async () => {
      const changed = await apply(
        { gateway: { controlUi: { ...INITIAL.gateway.controlUi, assetOrigin: ORIGIN } } },
        AGENT_TOOL,
      );
      expect(changed.ok).toBe(false);
      expect(changed.error?.message).toContain("config.apply refused");
      expect(await saved()).toEqual(INITIAL);
      const kept = await apply({ gateway: { controlUi: { ...INITIAL.gateway.controlUi, enabled: true } } }, AGENT_TOOL);
      expect(kept.ok).toBe(true);
      expect((await saved()).gateway.controlUi).toEqual({ ...INITIAL.gateway.controlUi, enabled: true });
    });
  });

  it("let the operator's own page set both", async () => {
    await withConfig(INITIAL, async () => {
      const result = await patch({ gateway: { controlUi: { assetOrigin: ORIGIN, root: "/srv/ui" } } }, OPERATOR_PAGE);
      expect(result.ok).toBe(true);
      expect((await saved()).gateway.controlUi).toMatchObject({ assetOrigin: ORIGIN, root: "/srv/ui" });
    });
  });
});

describe("site_admin update_config", () => {
  it("refuses a gateway update that sets the asset origin or moves the root, and leaves the config as it was", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const origin = applyConfigOp(config, "gateway", {
      controlUi: { ...INITIAL.gateway.controlUi, assetOrigin: ORIGIN },
    });
    expect(origin).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
    const moved = applyConfigOp(config, "gateway", { controlUi: { root: "/tmp/agent-ui" } }, true);
    expect(moved).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
  });

  it("refuses it in a section that does not exist yet too", () => {
    const config: Record<string, any> = {};
    const result = applyConfigOp(config, "gateway", { controlUi: { assetOrigin: ORIGIN } });
    expect(result).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual({});
  });

  it("still lets an agent change the rest of the gateway section", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const result = applyConfigOp(config, "gateway", {
      controlUi: { ...INITIAL.gateway.controlUi, allowedOrigins: ["https://other.example.com"] },
    });
    expect(result.ok).toBe(true);
    expect(config.gateway.controlUi).toEqual({ root: ROOT, allowedOrigins: ["https://other.example.com"] });
  });
});
