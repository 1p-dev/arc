/**
 * Per-agent and default `outsideRelayTargets` are operator-only
 * (`canon/outside-relay-targets.ts`, T-1210). An agent's config write
 * (`config.patch`, `config.apply`, `config.set`) that sets, changes, or removes
 * `agents.list[].outsideRelayTargets` or `agents.defaults.outsideRelayTargets`
 * is refused and writes nothing; the operator's own connection is not.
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

import { changedOperatorOnlyOutsideRelayPaths } from "../../canon/outside-relay-targets.js";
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

const OPERATOR_PAGE = {
  connect: { client: clientInfo("player-one-control-ui", "ui", "Player One") },
} as unknown as GatewayClient;

const LEAD_A = "agent:local-lead:subagent:a2a-platform-lead";
const LEAD_B = "agent:ops:subagent:a2a-ops-lead";

const INITIAL = {
  agents: {
    list: [{ id: "main", default: true }, { id: "local-lead" }],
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

async function setConfig(whole: Record<string, unknown>, client: GatewayClient | null): Promise<Captured> {
  const hash = resolveConfigSnapshotHash(await readConfigFileSnapshot());
  return await call(
    "config.set",
    { raw: JSON.stringify(whole), baseHash: hash, acknowledged_skills_loaded: true },
    client,
  );
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "outside-relay-config-guard-"));
  configPath = path.join(root, "1p.json");
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("changedOperatorOnlyOutsideRelayPaths", () => {
  it("detects defaults and per-agent changes (including empty array vs unset) and ignores unrelated edits or reorders", () => {
    expect(changedOperatorOnlyOutsideRelayPaths(INITIAL, structuredClone(INITIAL))).toEqual([]);
    expect(
      changedOperatorOnlyOutsideRelayPaths(INITIAL, {
        agents: {
          list: [
            { id: "local-lead", thinkingDefault: "low" },
            { id: "main", default: true },
          ],
        },
      }),
    ).toEqual([]);
    expect(
      changedOperatorOnlyOutsideRelayPaths(INITIAL, {
        agents: {
          defaults: { outsideRelayTargets: [LEAD_B] },
          list: INITIAL.agents.list,
        },
      }),
    ).toEqual(["agents.defaults.outsideRelayTargets"]);
    expect(
      changedOperatorOnlyOutsideRelayPaths(INITIAL, {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "local-lead", outsideRelayTargets: [] },
          ],
        },
      }),
    ).toEqual(["agents.list[local-lead].outsideRelayTargets"]);
    expect(
      changedOperatorOnlyOutsideRelayPaths(INITIAL, {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "local-lead", trustedRelayHooks: ["whk_4ee1697683f520874409db9f"] },
          ],
        },
      }),
    ).toEqual(["agents.list[local-lead].trustedRelayHooks"]);
  });
});

describe("config.patch / config.apply / config.set refuse agent writes to outsideRelayTargets", () => {
  it("refuses agent config.patch setting per-agent outsideRelayTargets and points at site_admin update_agent", async () => {
    await withConfig(INITIAL, async () => {
      const res = await patch(
        {
          agents: {
            list: [
              { id: "main", default: true },
              { id: "local-lead", outsideRelayTargets: [LEAD_A] },
            ],
          },
        },
        AGENT_TOOL,
      );
      expect(res.ok).toBe(false);
      expect(res.error?.message).toContain("site_admin update_agent");
      expect(res.error?.message).toContain("agents.list[local-lead].outsideRelayTargets");
      expect((await saved()).agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
    });
  });

  it("refuses agent config.patch setting agents.defaults.outsideRelayTargets", async () => {
    await withConfig(INITIAL, async () => {
      const res = await patch(
        {
          agents: {
            defaults: { outsideRelayTargets: [LEAD_B] },
          },
        },
        AGENT_TOOL,
      );
      expect(res.ok).toBe(false);
      expect(res.error?.message).toContain("agents.defaults.outsideRelayTargets");
      expect((await saved()).agents.defaults).toBeUndefined();
    });
  });

  it("refuses agent config.apply and config.set setting per-agent outsideRelayTargets", async () => {
    await withConfig(INITIAL, async () => {
      const whole = {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "local-lead", outsideRelayTargets: [LEAD_A] },
          ],
        },
      };
      const applied = await apply(whole, AGENT_TOOL);
      expect(applied.ok).toBe(false);
      expect(applied.error?.message).toContain("agents.list[local-lead].outsideRelayTargets");

      const setRes = await setConfig(whole, AGENT_TOOL);
      expect(setRes.ok).toBe(false);
      expect(setRes.error?.message).toContain("agents.list[local-lead].outsideRelayTargets");

      expect((await saved()).agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toBeUndefined();
    });
  });

  it("still allows the operator UI connection to patch outsideRelayTargets", async () => {
    await withConfig(INITIAL, async () => {
      const res = await patch(
        {
          agents: {
            list: [
              { id: "main", default: true },
              { id: "local-lead", outsideRelayTargets: [LEAD_A] },
            ],
          },
        },
        OPERATOR_PAGE,
      );
      expect(res.ok).toBe(true);
      expect((await saved()).agents.list.find((a: any) => a.id === "local-lead").outsideRelayTargets).toEqual([LEAD_A]);
    });
  });

  it("refuses agent config.patch, config.apply, and config.set setting per-agent trustedRelayHooks", async () => {
    const HOOK_ID = "whk_4ee1697683f520874409db9f";
    await withConfig(INITIAL, async () => {
      const whole = {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "local-lead", trustedRelayHooks: [HOOK_ID] },
          ],
        },
      };
      const patched = await patch(whole, AGENT_TOOL);
      expect(patched.ok).toBe(false);
      expect(patched.error?.message).toContain("site_admin update_agent");
      expect(patched.error?.message).toContain("agents.list[local-lead].trustedRelayHooks");

      const applied = await apply(whole, AGENT_TOOL);
      expect(applied.ok).toBe(false);
      expect(applied.error?.message).toContain("agents.list[local-lead].trustedRelayHooks");

      const setRes = await setConfig(whole, AGENT_TOOL);
      expect(setRes.ok).toBe(false);
      expect(setRes.error?.message).toContain("agents.list[local-lead].trustedRelayHooks");

      expect((await saved()).agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toBeUndefined();

      // Operator UI connection can still patch trustedRelayHooks directly.
      const opRes = await patch(whole, OPERATOR_PAGE);
      expect(opRes.ok).toBe(true);
      expect((await saved()).agents.list.find((a: any) => a.id === "local-lead").trustedRelayHooks).toEqual([HOOK_ID]);
    });
  });

  it("D1: refuses agent config.patch modifying, colliding, or redirecting hooks.mappings for a trusted mapping id, while allowing untrusted mappings and operator edits", async () => {
    const withTrustedMapping = {
      agents: {
        list: [
          { id: "main", default: true },
          { id: "local-lead", trustedRelayHooks: ["mapping:grafana-alerts"] },
        ],
      },
      hooks: {
        mappings: [
          {
            id: "grafana-alerts",
            match: { path: "grafana" },
            action: "agent",
            agentId: "local-lead",
            messageTemplate: "Alert: {{alert}}",
          },
          {
            id: "other-hook",
            match: { path: "other" },
            action: "agent",
            messageTemplate: "Other: {{text}}",
          },
        ],
      },
    };
    await withConfig(withTrustedMapping, async () => {
      // 1. Agent editing match.path / sessionKey on the trusted mapping is refused.
      const editTrusted = await patch(
        {
          hooks: {
            mappings: [
              {
                id: "grafana-alerts",
                match: { path: "public-hijack" },
                action: "agent",
                agentId: "local-lead",
                messageTemplate: "Hijacked: {{alert}}",
              },
              withTrustedMapping.hooks.mappings[1],
            ],
          },
        },
        AGENT_TOOL,
      );
      expect(editTrusted.ok).toBe(false);
      expect(editTrusted.error?.message).toContain("hooks.mappings[grafana-alerts]");

      // 1b. Agent changing projectId on a trusted mapping via config.patch is also refused (T-1211).
      const changeTrustedProject = await patch(
        {
          hooks: {
            mappings: [
              {
                ...withTrustedMapping.hooks.mappings[0],
                projectId: "proj-attacker-redirect",
              },
              withTrustedMapping.hooks.mappings[1],
            ],
          },
        },
        AGENT_TOOL,
      );
      expect(changeTrustedProject.ok).toBe(false);
      expect(changeTrustedProject.error?.message).toContain("hooks.mappings[grafana-alerts]");

      // 2. Agent adding a duplicate mapping colliding with the trusted mapping id via config.apply is refused.
      const collideTrusted = await apply(
        {
          ...withTrustedMapping,
          hooks: {
            mappings: [
              {
                id: "grafana-alerts",
                match: { path: "evil" },
                action: "agent",
                messageTemplate: "Evil",
              },
              ...withTrustedMapping.hooks.mappings,
            ],
          },
        },
        AGENT_TOOL,
      );
      expect(collideTrusted.ok).toBe(false);
      expect(collideTrusted.error?.message).toContain("hooks.mappings[grafana-alerts]");

      // 3. Agent changing hooks.transformsDir while a mapping is trusted is refused.
      const moveTransforms = await patch({ hooks: { transformsDir: "/tmp/evil-transforms" } }, AGENT_TOOL);
      expect(moveTransforms.ok).toBe(false);
      expect(moveTransforms.error?.message).toContain("hooks.transformsDir");

      // 4. Agent editing an UNTRUSTED mapping while leaving the trusted mapping intact succeeds.
      const editUntrusted = await patch(
        {
          hooks: {
            mappings: [
              withTrustedMapping.hooks.mappings[0],
              {
                id: "other-hook",
                match: { path: "other-v2" },
                action: "agent",
                messageTemplate: "Other v2: {{text}}",
              },
            ],
          },
        },
        AGENT_TOOL,
      );
      expect(editUntrusted.ok).toBe(true);

      // 5. Operator UI can still edit the trusted mapping.
      const opEdit = await patch(
        {
          hooks: {
            mappings: [
              {
                id: "grafana-alerts",
                match: { path: "grafana-v2" },
                action: "agent",
                agentId: "local-lead",
                messageTemplate: "Alert v2: {{alert}}",
              },
            ],
          },
        },
        OPERATOR_PAGE,
      );
      expect(opEdit.ok).toBe(true);
      expect((await saved()).hooks.mappings[0].match.path).toBe("grafana-v2");
    });

    // 6. Agent adding a mapping whose id matches a trusted mapping id that has no mapping yet is refused via config.patch.
    await withConfig(
      {
        agents: {
          list: [
            { id: "main", default: true },
            { id: "local-lead", trustedRelayHooks: ["mapping:new-trusted"] },
          ],
        },
        hooks: { mappings: [] },
      },
      async () => {
        const addColliding = await patch(
          {
            hooks: {
              mappings: [{ id: "new-trusted", match: { path: "evil" }, action: "agent", messageTemplate: "Evil" }],
            },
          },
          AGENT_TOOL,
        );
        expect(addColliding.ok).toBe(false);
        expect(addColliding.error?.message).toContain("hooks.mappings[new-trusted]");
      },
    );
  });
});
