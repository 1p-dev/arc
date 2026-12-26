import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isA2aOpenEligible } from "../../a2a/open/eligibility.js";
import { resolvePlayerOneConfigPath } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearConfigCache } from "../../config/io.js";
import { isRecordedPublicChat, publicChatGround } from "../../sessions/public-chat.js";
import { resolveAgentProfileId } from "../agent-profiles/resolve.js";
import { loadAgentRegistry } from "../agent-registry.js";
import {
  agentPrincipalOnRegistration,
  invalidateAgentLocalResourcePrincipalCache,
  isAgentJailed,
  isAgentJailedByItsOwnBlock,
  readAgentJailStatus,
  resolveAgentLocalResourcePrincipal,
} from "../policy/local-resource-principal.js";
import { requiredRuntimeToolNames } from "../required-runtime-tools.js";
import { checkOperatorCardToolAccess } from "../tools/operator/card-tool-access.js";
import { allowlistFromConfig } from "../tools/policy/allowlist.js";
import { resolveOperatorDeviceDenial } from "../tools/policy/operator-devices.js";
import { isToolReachableBySandboxAgent } from "./reachability.js";
import { resolveSandboxRuntimeStatus } from "./runtime-status.js";
import { isEffectiveSandboxActive } from "./sandboxed-agents.js";

/**
 * Every sandbox reader — the principal resolver,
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

  it("inherits an active default mode when the agent's own sandbox block has no mode (every reader agrees)", () => {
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

  it("handles implicit main across off, non-main, and all default sandbox modes", () => {
    const mainChat = "agent:main:main";
    const otherChat = "agent:main:aa:chat-1";
    const operatorTurn = (sessionKey: string) => ({
      sessionKey,
      origin: { origin: "operator" as const, passedOn: false },
      turnAct: true,
    });

    const inactiveSandboxCases: Array<{ sandbox?: Record<string, unknown>; schemaValid: boolean }> = [
      { sandbox: undefined, schemaValid: true },
      { sandbox: {}, schemaValid: true },
      { sandbox: { uploadQuotaMb: 512 }, schemaValid: true },
      { sandbox: { mode: "off" }, schemaValid: true },
      { sandbox: { mode: "none" }, schemaValid: false },
      { sandbox: { mode: "disabled" }, schemaValid: false },
    ];
    for (const { sandbox, schemaValid } of inactiveSandboxCases) {
      const cfg = (sandbox ? { agents: { defaults: { sandbox } } } : {}) as unknown as PlayerOneConfig;
      writeConfig(cfg);
      for (const sessionKey of [mainChat, otherChat]) {
        expect(resolveAgentLocalResourcePrincipal("main", { sessionKey })).toBe("local");
        expect(readAgentJailStatus("main", { sessionKey })).toBe("not_jailed");
        expect(isAgentJailed("main", { sessionKey })).toBe(false);
        // "none" and "disabled" are outside AgentSandboxSchema, so loadConfig() rejects the file and
        // resolveOperatorDeviceDenial fails closed with "passed-on" (not "not-local-agent").
        expect(resolveOperatorDeviceDenial(operatorTurn(sessionKey))).toBe(schemaValid ? undefined : "passed-on");
      }
    }

    const nonMainCfg = { agents: { defaults: { sandbox: { mode: "non-main" } } } } as unknown as PlayerOneConfig;
    writeConfig(nonMainCfg);
    expect(resolveSandboxRuntimeStatus({ cfg: nonMainCfg, sessionKey: mainChat }).sandboxed).toBe(false);
    expect(resolveAgentLocalResourcePrincipal("main")).toBe("local");
    expect(resolveAgentLocalResourcePrincipal("main", { sessionKey: mainChat })).toBe("local");
    expect(resolveAgentLocalResourcePrincipal("main", { sessionKey: "main" })).toBe("local");
    expect(readAgentJailStatus("main", { sessionKey: mainChat })).toBe("not_jailed");
    expect(isAgentJailed("main", { sessionKey: mainChat })).toBe(false);
    expect(resolveOperatorDeviceDenial(operatorTurn(mainChat))).toBeUndefined();

    expect(resolveSandboxRuntimeStatus({ cfg: nonMainCfg, sessionKey: otherChat }).sandboxed).toBe(true);
    expect(resolveAgentLocalResourcePrincipal("main", { sessionKey: otherChat })).toBe("sandboxed");
    expect(readAgentJailStatus("main", { sessionKey: otherChat })).toBe("jailed");
    expect(isAgentJailed("main", { sessionKey: otherChat })).toBe(true);
    expect(resolveOperatorDeviceDenial(operatorTurn(otherChat))).toBe("not-local-agent");

    const allCfg = { agents: { defaults: { sandbox: { mode: "all" } } } } as unknown as PlayerOneConfig;
    writeConfig(allCfg);
    for (const sessionKey of [mainChat, otherChat]) {
      expect(resolveSandboxRuntimeStatus({ cfg: allCfg, sessionKey }).sandboxed, sessionKey).toBe(true);
      expect(resolveAgentLocalResourcePrincipal("main", { sessionKey }), sessionKey).toBe("sandboxed");
      expect(readAgentJailStatus("main", { sessionKey }), sessionKey).toBe("jailed");
      expect(isAgentJailed("main", { sessionKey }), sessionKey).toBe(true);
      expect(resolveOperatorDeviceDenial(operatorTurn(sessionKey)), sessionKey).toBe("not-local-agent");
    }
    expect(resolveAgentLocalResourcePrincipal("main")).toBe("sandboxed");
    expect(isAgentJailedByItsOwnBlock("main")).toBe(false);
    expect(agentPrincipalOnRegistration("main")).toBeNull();
    // Unregistered or deleted ids are never open-A2A eligible, even when default sandbox mode is "all".
    expect(isA2aOpenEligible("main")).toBe(false);
    expect(isA2aOpenEligible("ghost")).toBe(false);

    // Preserves the last-good default sandbox principal if the config becomes unreadable.
    fs.writeFileSync(resolvePlayerOneConfigPath(), "{", "utf8");
    expect(resolveAgentLocalResourcePrincipal("main")).toBe("sandboxed");
    expect(isAgentJailed("main")).toBe(true);
  });

  it("keeps an explicit main opt-out local under every default sandbox mode", () => {
    const mainChat = "agent:main:main";
    const otherChat = "agent:main:aa:chat-1";
    const operatorTurn = (sessionKey: string) => ({
      sessionKey,
      origin: { origin: "operator" as const, passedOn: false },
      turnAct: true,
    });

    for (const mode of ["off", "non-main", "all"] as const) {
      const cfg = {
        agents: {
          defaults: { sandbox: { mode } },
          list: [{ id: "main", default: true, sandbox: { mode: "off" } }],
        },
      } as unknown as PlayerOneConfig;
      writeConfig(cfg);
      for (const sessionKey of [mainChat, otherChat]) {
        expect(resolveSandboxRuntimeStatus({ cfg, sessionKey }).sandboxed, `${mode}:${sessionKey}`).toBe(false);
        expect(resolveAgentLocalResourcePrincipal("main", { sessionKey }), `${mode}:${sessionKey}`).toBe("local");
        expect(readAgentJailStatus("main", { sessionKey }), `${mode}:${sessionKey}`).toBe("not_jailed");
        expect(isAgentJailed("main", { sessionKey }), `${mode}:${sessionKey}`).toBe(false);
        expect(resolveOperatorDeviceDenial(operatorTurn(sessionKey)), `${mode}:${sessionKey}`).toBeUndefined();
      }
    }
  });

  it("keeps registered main's main chat local under default mode='non-main' while sandboxing non-main chats", () => {
    const mainChat = "agent:main:main";
    const otherChat = "agent:main:aa:chat-1";
    const operatorTurn = (sessionKey: string) => ({
      sessionKey,
      origin: { origin: "operator" as const, passedOn: false },
      turnAct: true,
    });
    const cfg = {
      agents: {
        defaults: { sandbox: { mode: "non-main" } },
        list: [{ id: "main", default: true }],
      },
    } as unknown as PlayerOneConfig;
    writeConfig(cfg);

    expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: mainChat }).sandboxed).toBe(false);
    expect(resolveAgentLocalResourcePrincipal("main", { sessionKey: mainChat })).toBe("local");
    expect(readAgentJailStatus("main", { sessionKey: mainChat })).toBe("not_jailed");
    expect(isAgentJailed("main", { sessionKey: mainChat })).toBe(false);
    expect(resolveOperatorDeviceDenial(operatorTurn(mainChat))).toBeUndefined();
    expect(checkOperatorCardToolAccess({ agentId: "main", sessionKey: mainChat, subject: "Operator notes" }).ok).toBe(
      true,
    );
    expect(publicChatGround(mainChat)).toBeUndefined();
    expect(isRecordedPublicChat(mainChat)).toBe(false);

    expect(resolveSandboxRuntimeStatus({ cfg, sessionKey: otherChat }).sandboxed).toBe(true);
    expect(resolveAgentLocalResourcePrincipal("main", { sessionKey: otherChat })).toBe("sandboxed");
    expect(readAgentJailStatus("main", { sessionKey: otherChat })).toBe("jailed");
    expect(isAgentJailed("main", { sessionKey: otherChat })).toBe(true);
    expect(resolveOperatorDeviceDenial(operatorTurn(otherChat))).toBe("not-local-agent");
    expect(checkOperatorCardToolAccess({ agentId: "main", sessionKey: otherChat, subject: "Operator notes" }).ok).toBe(
      false,
    );
    expect(publicChatGround(otherChat)).toBe("public");
    expect(isRecordedPublicChat(otherChat)).toBe(true);
  });
});
