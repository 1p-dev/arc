import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isA2aOpenEligible } from "../../a2a/open/eligibility.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearConfigCache } from "../../config/io.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import { loadAgentRegistry } from "../agent-registry.js";
import {
  invalidateAgentLocalResourcePrincipalCache,
  isAgentJailed,
  resolveAgentLocalResourcePrincipal,
} from "../policy/local-resource-principal.js";
import { requiredRuntimeToolNames } from "../required-runtime-tools.js";
import { allowlistFromConfig } from "../tools/policy/allowlist.js";
import { isToolReachableBySandboxAgent } from "./reachability.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { isEffectiveSandboxActive } from "./sandboxed-agents.js";

/**
 * T-a0fa6b88e2d2 & S1-14a: every sandbox reader — the principal resolver,
 * open-A2A eligibility, the runtime status resolver, the call-time tool gate
 * and the profile resolver — agrees on blocks without a `mode` and on
 * default/agent precedence.
 */
describe("sandbox mode classifier agrees with runtime across every reader", () => {
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let tempDir = "";

  function writeConfig(cfg: PlayerOneConfig): void {
    const configPath = resolvePlayerOneConfigPath();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
    clearConfigCache();
    invalidateAgentLocalResourcePrincipalCache();
  }

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-mode-agreement-"));
    process.env.PLAYER_ONE_STATE_DIR = tempDir;
    delete process.env.PLAYER_ONE_CONFIG_PATH;
    clearConfigCache();
    invalidateAgentLocalResourcePrincipalCache();
  });

  afterEach(() => {
    clearConfigCache();
    invalidateAgentLocalResourcePrincipalCache();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("does not jail an agent whose sandbox block omits mode (e.g. ssh target only)", () => {
    const cfg = {
      agents: {
        list: [
          {
            id: "ssh-no-mode",
            sandbox: { backend: "ssh", ssh: { target: "oc-test@localhost:22" } },
          },
        ],
      },
    } as unknown as PlayerOneConfig;
    writeConfig(cfg);

    expect(resolveAgentLocalResourcePrincipal("ssh-no-mode")).toBe("local");
    expect(isAgentJailed("ssh-no-mode")).toBe(false);
    expect(isA2aOpenEligible("ssh-no-mode")).toBe(false);
    expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: "agent:ssh-no-mode:main" }).sandboxed).toBe(false);
    expect(isToolReachableBySandboxAgent(cfg, "ssh-no-mode", "exec")).toBe(true);
    expect(resolveAgentProfileId("ssh-no-mode")).not.toBe("public");
  });

  it("does not jail agents when agents.defaults.sandbox only sets uploadQuotaMb (no mode)", () => {
    const cfg = {
      agents: {
        defaults: {
          sandbox: { uploadQuotaMb: 512 },
        },
        list: [{ id: "main", default: true }, { id: "worker" }],
      },
    } as unknown as PlayerOneConfig;
    writeConfig(cfg);

    for (const agentId of ["main", "worker"]) {
      expect(resolveAgentLocalResourcePrincipal(agentId), agentId).toBe("local");
      expect(isAgentJailed(agentId), agentId).toBe(false);
      expect(isA2aOpenEligible(agentId), agentId).toBe(false);
      expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: `agent:${agentId}:main` }).sandboxed, agentId).toBe(false);
      expect(isToolReachableBySandboxAgent(cfg, agentId, "exec"), agentId).toBe(true);
      expect(resolveAgentProfileId(agentId), agentId).not.toBe("public");
    }
  });

  it("inherits an active default mode when the agent's own sandbox block has no mode (every reader agrees, F3)", () => {
    const cfg = {
      agents: {
        defaults: {
          sandbox: { mode: "all" },
        },
        list: [
          { id: "helper", sandbox: { uploadQuotaMb: 128 }, tools: { allow: ["read"] } },
          { id: "empty-block", sandbox: {}, tools: { allow: ["read"] } },
          { id: "no-block", tools: { allow: ["read"] } },
        ],
      },
    } as unknown as PlayerOneConfig;
    writeConfig(cfg);

    const registry = loadAgentRegistry(cfg);
    for (const agentId of ["helper", "empty-block", "no-block"]) {
      const entry = cfg.agents?.list?.find((a) => a.id === agentId);
      expect(isEffectiveSandboxActive(entry, cfg.agents?.defaults?.sandbox), agentId).toBe(true);
      expect(registry.get(agentId)?.sandbox, agentId).toBe(true);
      expect(resolveAgentLocalResourcePrincipal(agentId), agentId).toBe("sandboxed");
      expect(isAgentJailed(agentId), agentId).toBe(true);
      expect(isA2aOpenEligible(agentId), agentId).toBe(true);
      expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: `agent:${agentId}:main` }).sandboxed, agentId).toBe(true);
      expect(isToolReachableBySandboxAgent(cfg, agentId, "exec"), agentId).toBe(false);
      expect(resolveAgentProfileId(agentId), agentId).toBe("public");
      // Sandboxed agents must not receive the ordinary runtime tool floor (`operator_notify` / `tools_load`):
      expect(requiredRuntimeToolNames(cfg, agentId, false), agentId).toEqual([]);
      expect([...(allowlistFromConfig(cfg, agentId) ?? [])], agentId).toEqual(["read"]);
    }
  });

  it("agrees that mode='none' and mode='disabled' are not sandboxed everywhere", () => {
    for (const mode of ["off", "none", "disabled"]) {
      const cfg = {
        agents: {
          list: [{ id: "optout", sandbox: { mode } }],
        },
      } as unknown as PlayerOneConfig;
      writeConfig(cfg);

      expect(resolveAgentLocalResourcePrincipal("optout"), mode).toBe("local");
      expect(isAgentJailed("optout"), mode).toBe(false);
      expect(isA2aOpenEligible("optout"), mode).toBe(false);
      expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: "agent:optout:main" }).sandboxed, mode).toBe(false);
      expect(isToolReachableBySandboxAgent(cfg, "optout", "exec"), mode).toBe(true);
    }
  });
});
