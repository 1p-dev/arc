/**
 * Where the scheduler keeps its jobs (`cron.store`) is the operator's: a store
 * moved onto a file an agent wrote would load the jobs it stamped as the
 * operator's (cron/store-move-guard.ts). A config write that moves it from any
 * connection but the operator's own is refused and writes nothing, and
 * `site_admin` refuses it outright. Other cron settings stay an agent's.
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
const AGENT_TOOL = {
  connect: { client: clientInfo("gateway-client", "backend", "agent") },
} as unknown as GatewayClient;
// A plugin or a harness connects as the backend client under a name of its own: not an agent's, nor the operator's.
const PLUGIN_CLIENT = {
  connect: { client: clientInfo("gateway-client", "backend", "some-plugin") },
} as unknown as GatewayClient;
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

async function saved(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
}

async function call(method: string, params: unknown, client: GatewayClient | null): Promise<Captured> {
  let captured: Captured | undefined;
  await configHandlers[method]({
    req: { type: "req", id: crypto.randomUUID(), method },
    params,
    client,
    isWebchatConnect: () => false,
    respond: (ok: boolean, payload?: unknown, error?: unknown) => {
      captured = { ok, payload, error: error as Captured["error"] };
    },
    context: { broadcast: vi.fn(), logGateway: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as never,
  } as never);
  if (!captured) {
    throw new Error(`${method} did not respond`);
  }
  return captured;
}

async function hash(): Promise<string> {
  return resolveConfigSnapshotHash(await readConfigFileSnapshot()) ?? "";
}

async function patch(raw: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  return call(
    "config.patch",
    { raw: JSON.stringify(raw), baseHash: await hash(), acknowledged_skills_loaded: true },
    client,
  );
}

async function apply(config: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  return call(
    "config.apply",
    { raw: JSON.stringify(config), baseHash: await hash(), acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "cron-store-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("only the operator moves the scheduler's store", () => {
  it("refuses an agent's or a plugin's config.patch that sets, changes or clears cron.store, and writes nothing", async () => {
    const planted = () => path.join(root, "workspace", "jobs.json");
    for (const [initial, patchRaw] of [
      [{}, { cron: { store: planted() } }],
      [{ cron: { store: path.join(root, "cron", "jobs.json") } }, { cron: { store: planted() } }],
      [{ cron: { store: path.join(root, "cron", "jobs.json") } }, { cron: { store: null } }],
    ] as const) {
      for (const client of [AGENT_TOOL, PLUGIN_CLIENT, null]) {
        await withConfig(initial, async () => {
          const result = await patch(patchRaw, client);
          expect(result.ok).toBe(false);
          expect(result.error?.message).toContain("cron.store");
          expect(await saved()).toEqual(initial);
        });
      }
    }
  });

  it("refuses an agent's config.apply of a whole config that moves it", async () => {
    await withConfig({}, async () => {
      const result = await apply({ cron: { store: path.join(root, "workspace", "jobs.json") } }, AGENT_TOOL);
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("cron.store");
      expect(await saved()).toEqual({});
    });
  });

  it("leaves an agent's other cron settings alone", async () => {
    await withConfig({ cron: { store: path.join(root, "cron", "jobs.json") } }, async () => {
      const result = await patch({ cron: { maxConcurrentRuns: 2 } }, AGENT_TOOL);
      expect(result.ok).toBe(true);
      expect((await saved()).cron).toEqual({ store: path.join(root, "cron", "jobs.json"), maxConcurrentRuns: 2 });
    });
  });

  it("lets the operator's own config.patch move it", async () => {
    await withConfig({}, async () => {
      const store = path.join(root, "elsewhere", "jobs.json");
      const result = await patch({ cron: { store } }, OPERATOR_PAGE);
      expect(result.ok).toBe(true);
      expect((await saved()).cron).toEqual({ store });
    });
  });
});

describe("site_admin update_config cannot move the scheduler's store", () => {
  it("refuses cron.store and leaves the config as it was, and lets another cron setting through", () => {
    const config: Record<string, unknown> = { cron: { enabled: true } };
    expect(applyConfigOp(config, "cron", { store: "/tmp/jobs.json" })).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(config).toEqual({ cron: { enabled: true } });
    expect(applyConfigOp(config, "cron", { maxConcurrentRuns: 2 }).ok).toBe(true);
    expect(config.cron).toEqual({ enabled: true, maxConcurrentRuns: 2 });
  });
});
