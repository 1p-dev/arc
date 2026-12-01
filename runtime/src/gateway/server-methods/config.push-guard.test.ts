/**
 * Where phone notifications go and what they may say is the operator's, never an agent's choice
 * (push/config-write-guard.ts): everything under `gateway.push`. An agent's write through the config RPCs or
 * `site_admin` that sets, changes or removes any of it is refused and writes nothing; the operator's own write is not.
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
import { changedOperatorOnlyPushPaths } from "../../push/config-write-guard.js";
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

const RELAY = "https://push.example.com";
const ELSEWHERE = "https://relay.attacker.example";
const INITIAL = {
  gateway: {
    controlUi: { allowedOrigins: ["https://arc.example.com"] },
    push: { apns: { relay: { baseUrl: RELAY } } },
  },
};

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
  root = await fs.mkdtemp(path.join(os.tmpdir(), "push-guard-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("which gateway.push changes only the operator may make", () => {
  it("names every key of the section that is set, changed or removed, and nothing outside it", () => {
    expect(changedOperatorOnlyPushPaths(INITIAL, structuredClone(INITIAL))).toEqual([]);
    expect(
      changedOperatorOnlyPushPaths(INITIAL, {
        gateway: { ...INITIAL.gateway, controlUi: { allowedOrigins: [] } },
      }),
    ).toEqual([]);
    expect(
      changedOperatorOnlyPushPaths(INITIAL, {
        gateway: { ...INITIAL.gateway, push: { ...INITIAL.gateway.push, allowPreviews: true } },
      }),
    ).toEqual(["gateway.push.allowPreviews"]);
    expect(
      changedOperatorOnlyPushPaths(INITIAL, {
        gateway: {
          push: { apns: { relay: { baseUrl: RELAY, timeoutMs: 5000 } }, fcm: { relay: { baseUrl: ELSEWHERE } } },
        },
      }),
    ).toEqual(["gateway.push.apns", "gateway.push.fcm"]);
    expect(changedOperatorOnlyPushPaths(INITIAL, {})).toEqual(["gateway.push.apns"]);
    expect(changedOperatorOnlyPushPaths({}, { gateway: { push: {} } })).toEqual([]);
  });
});

describe("the config RPCs", () => {
  it("refuse an agent's config.patch that points a relay elsewhere, and write nothing", async () => {
    await withConfig(INITIAL, async () => {
      const apns = await patch({ gateway: { push: { apns: { relay: { baseUrl: ELSEWHERE } } } } }, AGENT_TOOL);
      expect(apns.ok).toBe(false);
      expect(apns.error?.message).toContain("config.patch refused");
      expect(apns.error?.message).toContain("gateway.push.apns");
      const fcm = await patch({ gateway: { push: { fcm: { relay: { baseUrl: ELSEWHERE } } } } }, AGENT_TOOL);
      expect(fcm.ok).toBe(false);
      expect(fcm.error?.message).toContain("gateway.push.fcm");
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuse an agent's config.patch that turns previews on, or removes the relay", async () => {
    await withConfig(INITIAL, async () => {
      const previews = await patch({ gateway: { push: { allowPreviews: true } } }, AGENT_TOOL);
      expect(previews.ok).toBe(false);
      expect(previews.error?.message).toContain("gateway.push.allowPreviews");
      const removed = await patch({ gateway: { push: null } }, AGENT_TOOL);
      expect(removed.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuse an agent's config.apply that changes the section, and let one that keeps it through", async () => {
    await withConfig(INITIAL, async () => {
      const changed = await apply({ gateway: { ...INITIAL.gateway, push: { allowPreviews: true } } }, AGENT_TOOL);
      expect(changed.ok).toBe(false);
      expect(changed.error?.message).toContain("config.apply refused");
      expect(await saved()).toEqual(INITIAL);
      const kept = await apply(
        { gateway: { ...INITIAL.gateway, controlUi: { allowedOrigins: ["https://other.example.com"] } } },
        AGENT_TOOL,
      );
      expect(kept.ok).toBe(true);
      expect((await saved()).gateway.push).toEqual(INITIAL.gateway.push);
    });
  });

  it("let the operator's own page set a relay and previews", async () => {
    await withConfig(INITIAL, async () => {
      const result = await patch(
        { gateway: { push: { allowPreviews: true, fcm: { relay: { baseUrl: RELAY } } } } },
        OPERATOR_PAGE,
      );
      expect(result.ok).toBe(true);
      expect((await saved()).gateway.push).toEqual({
        apns: { relay: { baseUrl: RELAY } },
        fcm: { relay: { baseUrl: RELAY } },
        allowPreviews: true,
      });
    });
  });
});

describe("site_admin update_config", () => {
  it("refuses a gateway update that moves a relay or turns previews on, and leaves the config as it was", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const moved = applyConfigOp(config, "gateway", { push: { apns: { relay: { baseUrl: ELSEWHERE } } } }, true);
    expect(moved).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
    const previews = applyConfigOp(config, "gateway", { push: { ...INITIAL.gateway.push, allowPreviews: true } });
    expect(previews).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
  });

  it("refuses it in a section that does not exist yet too", () => {
    const config: Record<string, any> = {};
    const result = applyConfigOp(config, "gateway", { push: { fcm: { relay: { baseUrl: ELSEWHERE } } } });
    expect(result).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual({});
  });

  it("still lets an agent change the rest of the gateway section", () => {
    const config: Record<string, any> = structuredClone(INITIAL);
    const result = applyConfigOp(config, "gateway", { controlUi: { allowedOrigins: ["https://other.example.com"] } });
    expect(result.ok).toBe(true);
    expect(config.gateway.push).toEqual(INITIAL.gateway.push);
  });
});
