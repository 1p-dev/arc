/**
 * Update preferences (`update.arc`, `update.models`, `update.choiceSetAt`) are
 * the owner's alone to set: an agent write through `config.patch`, `config.apply`,
 * `config.set`, or `site_admin` `update_config` is refused and leaves `1p.json`
 * unchanged, while the owner's direct UI write succeeds without restarting.
 *
 * Also pins outbound-trust env protection for `PLAYER_ONE_UPDATES_URL` and
 * `PLAYER_ONE_MODEL_CATALOGUE_*`, backup census classification (`<state>/updates`
 * leave, `update` config key instance), and hot config reload (`kind: "none"`).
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
import { CENSUS, resolveCensusPathOwner } from "../../backup/census.js";
import { INSTANCE_BOUND_CONFIG_PATHS, isInstanceBoundConfigPath } from "../../canon/instance-bound-config.js";
import { applyConfigEnvVars, isBlockedConfigEnvVar } from "../../config/config-env-vars.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  readConfigFileSnapshot,
  resolveConfigSnapshotHash,
} from "../../config/config.js";
import { clearConfigSnapshotCache } from "../../config/io.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { findDirectPermissionFileWrite } from "../../infra/exec-permission-files.js";
import {
  isOutboundTrustEnvVarName,
  isStateDirDotEnvRefusedOutboundTrustVarName,
} from "../../infra/host-env-security.js";
import { createPlayerOneAdminClientFromEnv } from "../../platform/player-one-admin/client.js";
import {
  changedOperatorOnlyUpdatePaths,
  registerUpdatesConfigReloadListener,
} from "../../updates/config-write-guard.js";
import { detectUpdatesInstallKind } from "../../updates/update-coordinator.js";
import { buildGatewayReloadPlan } from "../config-reload-plan.js";
import { isDirectOwnerOperatorCaller } from "./agent-config-writer.js";
import { configHandlers } from "./config.js";
import type { GatewayClient, GatewayRequestHandler } from "./types.js";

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

const LOOPBACK_BACKEND_TOOL = {
  connect: { client: clientInfo("gateway-client", "backend", "runtime-tool") },
} as unknown as GatewayClient;

const OPERATOR_PAGE = {
  connect: { client: clientInfo("player-one-control-ui", "ui", "Player One") },
} as unknown as GatewayClient;

const INITIAL: Record<string, unknown> = {
  update: {
    arc: "off",
    models: "off",
    choiceSetAt: "2026-12-25T10:00:00.000Z",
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

async function saved(): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(configPath, "utf-8")) as Record<string, unknown>;
}

async function call(method: string, params: unknown, client: GatewayClient | null): Promise<Captured> {
  let captured: Captured | undefined;
  const handler = configHandlers[method] as GatewayRequestHandler | undefined;
  if (!handler) {
    throw new Error(`unknown config handler: ${method}`);
  }
  await handler({
    req: { type: "req", id: crypto.randomUUID(), method },
    params: params as Record<string, unknown>,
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

async function setWhole(whole: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.set",
    { raw: JSON.stringify(whole), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "updates-guard-config-"));
  configPath = path.join(root, "1p.json");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("changedOperatorOnlyUpdatePaths", () => {
  it("detects every set, changed, or removed key under update", () => {
    expect(changedOperatorOnlyUpdatePaths(INITIAL, structuredClone(INITIAL))).toEqual([]);
    expect(changedOperatorOnlyUpdatePaths({}, { update: {} })).toEqual([]);
    expect(changedOperatorOnlyUpdatePaths({}, { update: { models: "auto" } })).toEqual(["update.models"]);
    expect(
      changedOperatorOnlyUpdatePaths(INITIAL, {
        update: { arc: "notify", models: "auto", choiceSetAt: "2026-12-25T10:00:00.000Z" },
      }),
    ).toEqual(["update.arc", "update.models"]);
    expect(changedOperatorOnlyUpdatePaths(INITIAL, {})).toEqual(["update.arc", "update.choiceSetAt", "update.models"]);
  });
});

describe("config.patch / config.apply / config.set consent guard for update.*", () => {
  it("refuses agent and loopback tool writes across config.patch, config.apply, and config.set", async () => {
    await withConfig(INITIAL, async () => {
      for (const client of [AGENT_TOOL, LOOPBACK_BACKEND_TOOL, null]) {
        const p = await patch({ update: { models: "auto", arc: "notify" } }, client);
        expect(p.ok).toBe(false);
        expect(p.error?.message).toContain("config.patch refused");
        expect(p.error?.message).toContain("update.models");

        const a = await apply({ update: { arc: "notify", models: "auto" } }, client);
        expect(a.ok).toBe(false);
        expect(a.error?.message).toContain("config.apply refused");

        const s = await setWhole({ update: { arc: "notify", models: "auto" } }, client);
        expect(s.ok).toBe(false);
        expect(s.error?.message).toContain("config.set refused");
      }
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("refuses an agent removing update.* on an unasked or configured installation", async () => {
    await withConfig({}, async () => {
      const p = await patch({ update: { models: "auto" } }, AGENT_TOOL);
      expect(p.ok).toBe(false);
      expect(await saved()).toEqual({});
    });
    await withConfig(INITIAL, async () => {
      const p = await patch({ update: null }, AGENT_TOOL);
      expect(p.ok).toBe(false);
      expect(await saved()).toEqual(INITIAL);
    });
  });

  it("allows the operator's direct UI config.patch without restarting and notifies the reload listener", async () => {
    const onReload = vi.fn();
    const dispose = registerUpdatesConfigReloadListener(onReload);
    try {
      await withConfig(INITIAL, async () => {
        const res = await patch({ update: { arc: "notify", models: "auto" } }, OPERATOR_PAGE);
        expect(res.ok).toBe(true);
        expect((res.payload as { restart?: { scheduled?: boolean } })?.restart?.scheduled).toBe(false);
        expect(onReload).toHaveBeenCalledTimes(1);
        expect((await saved()).update).toEqual({
          arc: "notify",
          models: "auto",
          choiceSetAt: "2026-12-25T10:00:00.000Z",
        });
      });
    } finally {
      dispose();
    }
  });
});

describe("site_admin, env security, reload plan, and backup census", () => {
  it("refuses site_admin update_config on section='update'", () => {
    const config: Record<string, unknown> = structuredClone(INITIAL);
    const res = applyConfigOp(config, "update", { models: "auto", arc: "notify" });
    expect(res).toMatchObject({ ok: false, error: "operator_only" });
    expect(config).toEqual(INITIAL);
  });

  it("protects update feed, hosted admin identity, and deploy kind env overrides as host-only variables", () => {
    for (const key of [
      "PLAYER_ONE_UPDATES_URL",
      "player_one_updates_url",
      "PLAYER_ONE_MODEL_CATALOGUE_URL",
      "PLAYER_ONE_MODEL_CATALOGUE_REFRESH",
      "PLAYER_ONE_ADMIN_API_URL",
      "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
      "Sidecar__AdminApiUrl",
      "Sidecar__InstanceToken",
      "PLAYER_ONE_DEPLOY",
      "player_one_deploy",
    ]) {
      expect(isOutboundTrustEnvVarName(key), key).toBe(true);
      expect(isBlockedConfigEnvVar(key), key).toBe(true);
    }

    for (const key of [
      "PLAYER_ONE_UPDATES_URL",
      "PLAYER_ONE_MODEL_CATALOGUE_URL",
      "PLAYER_ONE_ADMIN_API_URL",
      "PLAYER_ONE_ADMIN_INSTANCE_TOKEN",
      "Sidecar__AdminApiUrl",
      "Sidecar__InstanceToken",
      "PLAYER_ONE_DEPLOY",
    ]) {
      expect(isStateDirDotEnvRefusedOutboundTrustVarName(key), key).toBe(true);
    }
    // Operators on bare-metal installs may still set PLAYER_ONE_MODEL_CATALOGUE_REFRESH=off in .env.
    expect(isStateDirDotEnvRefusedOutboundTrustVarName("PLAYER_ONE_MODEL_CATALOGUE_REFRESH")).toBe(false);

    // Config env.vars cannot inject hosted admin credentials or deploy mode into process.env.
    const targetEnv: NodeJS.ProcessEnv = {};
    applyConfigEnvVars(
      {
        env: {
          vars: {
            PLAYER_ONE_ADMIN_API_URL: "https://127.0.0.1:1",
            PLAYER_ONE_ADMIN_INSTANCE_TOKEN: "fixture-value", // secret-scan-ok: test fixture
            Sidecar__AdminApiUrl: "https://127.0.0.1:1",
            Sidecar__InstanceToken: "fixture-value", // secret-scan-ok: test fixture
            PLAYER_ONE_DEPLOY: "compose",
            PLAYER_ONE_UPDATES_URL: "http://127.0.0.1:9999/latest.json",
          },
        },
      },
      targetEnv,
    );
    expect(createPlayerOneAdminClientFromEnv(targetEnv)).toBeUndefined();
    expect(detectUpdatesInstallKind({ isHosted: false, env: targetEnv, packageRoot: root })).toBe("package");
    expect(targetEnv.PLAYER_ONE_UPDATES_URL).toBeUndefined();
    expect(targetEnv.PLAYER_ONE_DEPLOY).toBeUndefined();
  });

  it("treats update.* config changes as no-restart in buildGatewayReloadPlan", () => {
    const plan = buildGatewayReloadPlan(["update.arc", "update.models", "update.choiceSetAt"]);
    expect(plan.restartGateway).toBe(false);
  });

  it("classifies <state>/updates as leave and config update key as instance in backup census", () => {
    expect(resolveCensusPathOwner([{ root: "state", path: "updates" }])?.owner).toBe("leave");
    expect(resolveCensusPathOwner([{ root: "state", path: "updates/state.json" }])?.owner).toBe("leave");
    const updateEntry = CENSUS.find((entry) => entry.store.kind === "configKey" && entry.store.key === "update");
    expect(updateEntry?.owner).toBe("instance");
    expect(INSTANCE_BOUND_CONFIG_PATHS).not.toContain("update");
    expect(isInstanceBoundConfigPath("update")).toBe(false);
  });

  it("protects <state>/updates in both agent-protected-path and exec-permission-files, and blocks apiKeyCaller on isDirectOwnerOperatorCaller", async () => {
    const workspaceDir = path.join(root, "workspace");
    const updatesDir = path.join(root, "updates");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(updatesDir, { recursive: true });
    const stateFile = path.join(updatesDir, "state.json");
    const manifestFile = path.join(updatesDir, "latest.json");
    await fs.writeFile(stateFile, "{}\n", "utf-8");

    const env = { HOME: root, USERPROFILE: root, PLAYER_ONE_STATE_DIR: root, PLAYER_ONE_CONFIG_PATH: configPath };
    const policy = createAgentProtectedPathPolicy({ capabilityRoots: [workspaceDir], env, homedir: () => root });
    await expect(
      policy.writeFile({ path: stateFile, operation: "write", data: '{"choicePromptDismissedCount":2}' }),
    ).rejects.toBeInstanceOf(AgentProtectedPathError);
    await expect(policy.writeFile({ path: manifestFile, operation: "write", data: "{}" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );
    await expect(policy.remove({ path: stateFile, operation: "delete" })).rejects.toBeInstanceOf(
      AgentProtectedPathError,
    );

    expect(findDirectPermissionFileWrite(`echo '{}' > ${stateFile}`, { cwd: workspaceDir, env })).not.toBeNull();
    expect(findDirectPermissionFileWrite(`rm -rf ${updatesDir}`, { cwd: workspaceDir, env })).not.toBeNull();
    expect(
      findDirectPermissionFileWrite(`1p gateway call updates.setPolicy --params '{}'`, { cwd: workspaceDir, env }),
    ).not.toBeNull();

    // Direct owner guard rejects apiKeyCaller even if client.id is not gateway-client and scopes include mcp.owner.
    const apiKeySpoofingUi = {
      connect: {
        role: "operator",
        scopes: ["operator.admin"],
        client: clientInfo("player-one-control-ui", "ui", "Player One"),
      },
      internal: {
        apiKeyCaller: {
          keyId: "k1",
          scopes: ["mcp.owner", "operator.admin"],
        },
      },
    } as unknown as GatewayClient;
    expect(isDirectOwnerOperatorCaller(apiKeySpoofingUi)).toBe(false);
  });
});
