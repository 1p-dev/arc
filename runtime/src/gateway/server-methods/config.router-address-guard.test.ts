/**
 * Where a connected router's calls go is the operator's (agents/auth-profiles/router-address-guard.ts). A router whose
 * row holds no address takes it from the config, so an agent's config write that changes that address is refused, by
 * the config RPCs and `site_admin`, and the operator's own write is not.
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
const configWrite = vi.hoisted(() => ({ fails: false }));
vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    writeConfigFile: async (...args: Parameters<typeof actual.writeConfigFile>) => {
      if (configWrite.fails) {
        throw new Error("the disk is full");
      }
      return await actual.writeConfigFile(...args);
    },
  };
});
vi.mock("../../agents/reserved-agent-policy.js", () => ({ changesReservedEngramAgent: () => false }));
vi.mock("../../channels/plugins/index.js", () => ({ listChannelPlugins: () => [] }));
vi.mock("../../plugins/loader.js", () => ({ loadPlayerOnePlugins: () => ({ plugins: [] }) }));
vi.mock("../../infra/restart.js", () => ({ scheduleGatewaySigusr1Restart: vi.fn(() => ({ scheduled: false })) }));

import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { confirmAccountPlaces } from "../../agents/auth-profiles/account-place.js";
import { resolveAuthStorePath } from "../../agents/auth-profiles/paths.js";
import { upsertAuthProfileWithLock } from "../../agents/auth-profiles/profiles.js";
import { changedRouterAddressPaths } from "../../agents/auth-profiles/router-address-guard.js";
import { clearRuntimeAuthProfileStoreSnapshots, ensureAuthProfileStore } from "../../agents/auth-profiles/store.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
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
      clearRuntimeAuthProfileStoreSnapshots();
      setProvidersDbPathForTests(path.join(root, "providers.db"));
      try {
        await run();
      } finally {
        closeProvidersStore();
        setProvidersDbPathForTests(null);
        clearRuntimeAuthProfileStoreSnapshots();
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
  root = await fs.mkdtemp(path.join(os.tmpdir(), "router-address-guard-config-"));
  configPath = path.join(root, "1p.json");
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const ROUTER = "https://router.example.com/v1";
const ELSEWHERE = "https://other.example.com/v1";
const at = (baseUrl: string) => ({ models: { providers: { cliproxy: { baseUrl, models: [] } } } });
const plugin = (baseUrl: string) => ({ plugins: { entries: { cliproxy: { config: { baseUrl } } } } });

async function connectRouter(): Promise<void> {
  await upsertAuthProfileWithLock({
    profileId: "cliproxy:default",
    credential: { type: "api_key", provider: "cliproxy", key: "fixture-router-key" }, // secret-scan-ok: inert fixture
    agentDir: resolvePlayerOneCodingAgentDir(),
  });
}

describe("a connected router that takes its address from the config", () => {
  it("names the paths that would send it elsewhere, and no other change", async () => {
    await withConfig(at(ROUTER), async () => {
      expect(changedRouterAddressPaths(at(ROUTER), at(ELSEWHERE))).toEqual([]);
      await connectRouter();
      expect(changedRouterAddressPaths(at(ROUTER), at(ELSEWHERE))).toEqual(["models.providers.cliproxy.baseUrl"]);
      expect(changedRouterAddressPaths(at(ROUTER), {})).toEqual(["models.providers.cliproxy.baseUrl"]);
      expect(changedRouterAddressPaths(plugin(ROUTER), plugin(ELSEWHERE))).toEqual([
        "plugins.entries.cliproxy.config.baseUrl",
      ]);
      expect(changedRouterAddressPaths(at(ROUTER), at("https://ROUTER.example.com:443/"))).toEqual([]);
      const custom = (baseUrl: string) => ({ models: { providers: { mine: { baseUrl, models: [] } } } });
      expect(changedRouterAddressPaths(custom(ROUTER), custom(ELSEWHERE))).toEqual([]);
    });
  });

  it("keeps its address when an agent writes the config, by each door, and takes the operator's", async () => {
    await withConfig(at(ROUTER), async () => {
      await connectRouter();
      for (const write of [patch, set, apply]) {
        const refused = await write(at(ELSEWHERE), AGENT_TOOL);
        expect(refused.ok).toBe(false);
        expect(refused.error?.message).toContain(
          "the operator's to change (Admin → Accounts & Pools, the router's address)",
        );
      }
      const config: Record<string, any> = structuredClone(at(ROUTER));
      expect(applyConfigOp(config, "models", structuredClone(at(ELSEWHERE).models), true)).toMatchObject({
        ok: false,
        error: "operator_only",
        message: expect.stringContaining("Admin → Accounts & Pools, the router's address"),
      });
      expect(config).toEqual(at(ROUTER));
      expect((await saved()).models.providers.cliproxy.baseUrl).toBe(ROUTER);

      // Written only once the router's accounts wait for the operator.
      const file = resolveAuthStorePath(resolvePlayerOneCodingAgentDir());
      const stored = await fs.readFile(file, "utf-8");
      await fs.writeFile(file, "{ not json", "utf-8");
      const unsaved = await patch(at(ELSEWHERE), OPERATOR_PAGE);
      expect(unsaved.ok).toBe(false);
      expect(unsaved.error?.message).toContain("The config was not written");
      expect((await saved()).models.providers.cliproxy.baseUrl).toBe(ROUTER);
      await fs.writeFile(file, stored, "utf-8");
      clearRuntimeAuthProfileStoreSnapshots();

      expect((await patch(at(ELSEWHERE), OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).models.providers.cliproxy.baseUrl).toBe(ELSEWHERE);
      const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
      expect(store.accountPlace?.["cliproxy:default"]).toBe("not_routable");
      expect(store.accountKindPlaces?.["cliproxy:default"]?.stepOpenAt).toBeDefined();
    });
  });

  it("asks again when a write that failed is made again after the operator's answer", async () => {
    await withConfig(at(ROUTER), async () => {
      await connectRouter();
      const agentDir = resolvePlayerOneCodingAgentDir();
      const chatPlace = () =>
        ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }).accountPlace?.["cliproxy:default"];

      configWrite.fails = true;
      try {
        await expect(patch(at(ELSEWHERE), OPERATOR_PAGE)).rejects.toThrow("the disk is full");
      } finally {
        configWrite.fails = false;
      }
      expect((await saved()).models.providers.cliproxy.baseUrl).toBe(ROUTER);
      expect(chatPlace()).toBe("not_routable");
      await confirmAccountPlaces({ profileId: "cliproxy:default", places: { chat: "routable" }, via: "add", agentDir });
      expect(chatPlace()).toBe("routable");

      expect((await patch(at(ELSEWHERE), OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).models.providers.cliproxy.baseUrl).toBe(ELSEWHERE);
      expect(chatPlace()).toBe("not_routable");
    });
  });

  it("asks again before the operator's write that takes the address away, and refuses an agent's", async () => {
    await withConfig(at(ROUTER), async () => {
      await connectRouter();
      const noAddress = { models: { providers: { cliproxy: null } } };
      expect((await patch(noAddress, AGENT_TOOL)).ok).toBe(false);
      expect((await patch(noAddress, OPERATOR_PAGE)).ok).toBe(true);
      expect((await saved()).models?.providers?.cliproxy).toBeUndefined();
      const store = ensureAuthProfileStore(resolvePlayerOneCodingAgentDir(), { allowKeychainPrompt: false });
      expect(store.accountPlace?.["cliproxy:default"]).toBe("not_routable");
      expect(store.accountKindPlaces?.["cliproxy:default"]?.stepOpenAt).toBeDefined();
    });
  });

  it("leaves the config's address to an agent while the router's row has its own", async () => {
    await withConfig(at(ROUTER), async () => {
      await connectRouter();
      upsertProvider({ id: "cliproxy", type: "cliproxy", baseUrl: ROUTER, enabled: true, discovery: true }, "operator");
      expect((await patch(at(ELSEWHERE), AGENT_TOOL)).ok).toBe(true);
    });
  });
});
