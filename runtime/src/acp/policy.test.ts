import { afterEach, describe, expect, it } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../agents/agent-harness/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import {
  acpPolicyHarnessOf,
  isAcpAgentAllowedByPolicy,
  isAcpDispatchEnabledByPolicy,
  isAcpEnabledByPolicy,
  resolveAcpAgentPolicyError,
  resolveAcpDispatchPolicyError,
  resolveAcpDispatchPolicyMessage,
  resolveAcpDispatchPolicyState,
} from "./policy.js";

describe("acp policy", () => {
  it("treats ACP + ACP dispatch as enabled by default", () => {
    const cfg = {} satisfies PlayerOneConfig;
    expect(isAcpEnabledByPolicy(cfg)).toBe(true);
    expect(isAcpDispatchEnabledByPolicy(cfg)).toBe(true);
    expect(resolveAcpDispatchPolicyState(cfg)).toBe("enabled");
  });

  it("reports ACP disabled state when acp.enabled is false", () => {
    const cfg = {
      acp: {
        enabled: false,
      },
    } satisfies PlayerOneConfig;
    expect(isAcpEnabledByPolicy(cfg)).toBe(false);
    expect(resolveAcpDispatchPolicyState(cfg)).toBe("acp_disabled");
    expect(resolveAcpDispatchPolicyMessage(cfg)).toContain("acp.enabled=false");
    expect(resolveAcpDispatchPolicyError(cfg)?.code).toBe("ACP_DISPATCH_DISABLED");
  });

  it("reports dispatch-disabled state when dispatch gate is false", () => {
    const cfg = {
      acp: {
        enabled: true,
        dispatch: {
          enabled: false,
        },
      },
    } satisfies PlayerOneConfig;
    expect(isAcpDispatchEnabledByPolicy(cfg)).toBe(false);
    expect(resolveAcpDispatchPolicyState(cfg)).toBe("dispatch_disabled");
    expect(resolveAcpDispatchPolicyMessage(cfg)).toContain("acp.dispatch.enabled=false");
  });

  it("applies allowlist filtering for ACP agents", () => {
    const cfg = {
      acp: {
        allowedAgents: ["Codex", "claude-code", "kimi"],
      },
    } satisfies PlayerOneConfig;
    expect(isAcpAgentAllowedByPolicy(cfg, "codex")).toBe(true);
    expect(isAcpAgentAllowedByPolicy(cfg, "claude-code")).toBe(true);
    expect(isAcpAgentAllowedByPolicy(cfg, "KIMI")).toBe(true);
    expect(isAcpAgentAllowedByPolicy(cfg, "gemini")).toBe(false);
    expect(resolveAcpAgentPolicyError(cfg, "gemini")?.code).toBe("ACP_SESSION_INIT_FAILED");
    expect(resolveAcpAgentPolicyError(cfg, "codex")).toBeNull();
  });
});

// Round contract 3: the list holds harness names, and a harness agent is
// checked by the harness it runs on, never by its own id.
describe("acp.allowedAgents for harness agents", () => {
  afterEach(() => {
    closePlayerOneDb();
  });

  it("allows a harness agent exactly when its harness is allowed", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("quill", "codex"));
    const cfg = { acp: { allowedAgents: ["claude"] } } satisfies PlayerOneConfig;
    expect(isAcpAgentAllowedByPolicy(cfg, "robin")).toBe(true);
    expect(isAcpAgentAllowedByPolicy(cfg, "quill")).toBe(false);
    expect(resolveAcpAgentPolicyError(cfg, "quill")?.message).toContain('"codex"');
  });

  it("does not allow a harness agent by naming its id in the list", async () => {
    await setAgentHarness(defaultAgentHarnessRow("quill", "codex"));
    const cfg = { acp: { allowedAgents: ["quill"] } } satisfies PlayerOneConfig;
    expect(isAcpAgentAllowedByPolicy(cfg, "quill")).toBe(false);
  });

  it("reads a harness's own name as that harness, whatever agent row its id has", async () => {
    // A row under a harness's own name names another harness: the name still means its own.
    await setAgentHarness(defaultAgentHarnessRow("kimi", "claude"));
    expect(acpPolicyHarnessOf("Kimi")).toBe("kimi");
    expect(acpPolicyHarnessOf("robin-without-a-row")).toBe("robin-without-a-row");
  });
});
