import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { detectToolFailure } from "./memory/turn-failures.js";
import { toToolDefinitions } from "./pi-tool-definition-adapter.js";
import { isToolResultError } from "./pi-tool-result-error.js";
import { isToolAllowed, resolveSandboxToolPolicyForAgent } from "./sandbox/tool-policy.js";
import type { SandboxToolPolicy } from "./sandbox/types.js";
import { isToolAllowedByPolicyName } from "./tool-policy-match.js";
import { applyToolPolicyPipeline } from "./tool-policy-pipeline.js";
import { TOOL_POLICY_CONFORMANCE } from "./tool-policy.conformance.js";
import {
  applyOwnerOnlyToolPolicy,
  expandToolGroups,
  isOwnerOnlyTool,
  isOwnerOnlyToolName,
  normalizeToolName,
  resolveToolProfilePolicy,
  TOOL_GROUPS,
  wrapOwnerOnlyToolRefusal,
} from "./tool-policy.js";
import type { AnyAgentTool } from "./tools/common.js";
import { isThrownPlatformRefusal, PlatformRefusalError } from "./tools/tool-refusal.js";

function createOwnerPolicyTools() {
  return [
    {
      name: "read",
      // oxlint-disable-next-line typescript/no-explicit-any
      execute: async () => ({ content: [], details: {} }) as any,
    },
    {
      name: "cron",
      ownerOnly: true,
      // oxlint-disable-next-line typescript/no-explicit-any
      execute: async () => ({ content: [], details: {} }) as any,
    },
    {
      name: "gateway",
      ownerOnly: true,
      // oxlint-disable-next-line typescript/no-explicit-any
      execute: async () => ({ content: [], details: {} }) as any,
    },
    {
      name: "whatsapp_login",
      // oxlint-disable-next-line typescript/no-explicit-any
      execute: async () => ({ content: [], details: {} }) as any,
    },
  ] as unknown as AnyAgentTool[];
}

describe("tool-policy", () => {
  it("expands groups and normalizes aliases", () => {
    const expanded = expandToolGroups(["group:runtime", "BASH", "apply-patch", "group:fs"]);
    const set = new Set(expanded);
    expect(set.has("exec")).toBe(true);
    expect(set.has("process")).toBe(true);
    expect(set.has("bash")).toBe(false);
    expect(set.has("apply_patch")).toBe(true);
    expect(set.has("read")).toBe(true);
    expect(set.has("write")).toBe(true);
    expect(set.has("edit")).toBe(true);
  });

  it("resolves known profiles and ignores unknown ones", () => {
    const coding = resolveToolProfilePolicy("coding");
    expect(coding?.allow).toContain("read");
    expect(coding?.allow).toContain("cron");
    expect(coding?.allow).not.toContain("gateway");
    expect(resolveToolProfilePolicy("nope")).toBeUndefined();
  });

  it("includes core tool groups in group:player-one", () => {
    const group = TOOL_GROUPS["group:player-one"];
    expect(group).toContain("browser");
    expect(group).toContain("message");
    expect(group).toContain("subagents");
    expect(group).toContain("session_status");
    expect(group).toContain("tts");
  });

  it("normalizes tool names and aliases", () => {
    expect(normalizeToolName(" BASH ")).toBe("exec");
    expect(normalizeToolName("apply-patch")).toBe("apply_patch");
    expect(normalizeToolName("READ")).toBe("read");
    expect(normalizeToolName("oc_agent_chat")).toBe("agent_chat");
    expect(normalizeToolName("oc_sessions_send")).toBe("sessions_send");
  });

  it("identifies owner-only tools", () => {
    expect(isOwnerOnlyToolName("whatsapp_login")).toBe(true);
    expect(isOwnerOnlyToolName("cron")).toBe(true);
    expect(isOwnerOnlyToolName("gateway")).toBe(true);
    expect(isOwnerOnlyToolName("nodes")).toBe(true);
    expect(isOwnerOnlyToolName("read")).toBe(false);
  });

  it("strips owner-only tools for non-owner senders", async () => {
    const tools = createOwnerPolicyTools();
    const filtered = applyOwnerOnlyToolPolicy(tools, false);
    expect(filtered.map((t) => t.name)).toEqual(["read"]);
  });

  it("keeps owner-only tools for the owner sender", async () => {
    const tools = createOwnerPolicyTools();
    const filtered = applyOwnerOnlyToolPolicy(tools, true);
    expect(filtered.map((t) => t.name)).toEqual(["read", "cron", "gateway", "whatsapp_login"]);
  });

  it("honors ownerOnly metadata for custom tool names", async () => {
    const tools = [
      {
        name: "custom_admin_tool",
        ownerOnly: true,
        // oxlint-disable-next-line typescript/no-explicit-any
        execute: async () => ({ content: [], details: {} }) as any,
      },
    ] as unknown as AnyAgentTool[];
    expect(applyOwnerOnlyToolPolicy(tools, false)).toEqual([]);
    expect(applyOwnerOnlyToolPolicy(tools, true)).toHaveLength(1);
  });

  it("strips nodes for non-owner senders via fallback policy", () => {
    const tools = [
      {
        name: "read",
        // oxlint-disable-next-line typescript/no-explicit-any
        execute: async () => ({ content: [], details: {} }) as any,
      },
      {
        name: "nodes",
        // oxlint-disable-next-line typescript/no-explicit-any
        execute: async () => ({ content: [], details: {} }) as any,
      },
    ] as unknown as AnyAgentTool[];

    expect(applyOwnerOnlyToolPolicy(tools, false).map((tool) => tool.name)).toEqual(["read"]);
    expect(applyOwnerOnlyToolPolicy(tools, true).map((tool) => tool.name)).toEqual(["read", "nodes"]);
  });

  it("wraps owner-only tools (flag, name-list, oc_ spelling, plugin) into coded owner_only refusing stubs without fault nudges", async () => {
    const cases: Array<{ name: string; ownerOnly?: boolean }> = [
      { name: "oc_cron", ownerOnly: true },
      { name: "whatsapp_login" },
      { name: "nodes" },
      { name: "oc_sessions_delete" },
      { name: "custom_plugin_owner_tool", ownerOnly: true },
    ];
    for (const entry of cases) {
      const realExecute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }));
      const realPrepare = vi.fn((args: unknown) => args);
      const parameters = Type.Object({ action: Type.Optional(Type.String()) });
      const tool: AnyAgentTool = {
        name: entry.name,
        label: entry.name,
        description: `${entry.name} desc`,
        parameters,
        prepareArguments: realPrepare,
        ...(entry.ownerOnly ? { ownerOnly: true } : {}),
        execute: realExecute,
      };

      expect(isOwnerOnlyTool(tool)).toBe(true);
      const stub = wrapOwnerOnlyToolRefusal(tool);
      expect(stub.name).toBe(tool.name);
      expect(stub.description).toBe(tool.description);
      expect(JSON.stringify(stub.parameters)).toBe(JSON.stringify(parameters));
      expect(stub.prepareArguments).toBeUndefined();

      let thrown: unknown;
      try {
        await stub.execute("call-direct", { action: "list" });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(PlatformRefusalError);
      expect(isThrownPlatformRefusal(thrown)).toBe(true);
      expect((thrown as PlatformRefusalError).code).toBe("owner_only");
      expect((thrown as Error).message).toBe("Tool restricted to owner senders.");
      expect(realExecute).not.toHaveBeenCalled();
      expect(realPrepare).not.toHaveBeenCalled();

      // Through the real tool-definition boundary: coded owner_only once, marked refusal, no fault nudge.
      const [definition] = toToolDefinitions([stub]);
      const result = await definition.execute("call-boundary", { action: "list" }, undefined, undefined, {} as never);
      const details = (result.details ?? {}) as Record<string, unknown>;
      const text = JSON.stringify(result.content ?? []);
      expect(details.code).toBe("owner_only");
      expect(details.error).toBe("Tool restricted to owner senders.");
      expect(details.refusal).toBe(true);
      expect(text.split("owner_only")).toHaveLength(2);
      expect(
        detectToolFailure({
          toolName: entry.name,
          isError: isToolResultError(result),
          result: result.content,
          details,
        })?.exploratory,
      ).toBe(true);
      expect(
        detectToolFailure({
          toolName: entry.name,
          error: typeof details.error === "string" ? details.error : undefined,
          result,
          details,
        })?.exploratory,
      ).toBe(true);
      expect(realExecute).not.toHaveBeenCalled();
    }

    // Policy pipeline parity for plugin owner-only stubs: denied plugin owner-only tool is dropped.
    const pluginTool: AnyAgentTool = {
      name: "plugin_admin_denied",
      label: "plugin_admin_denied",
      description: "plugin admin tool",
      ownerOnly: true,
      parameters: Type.Object({}),
      execute: vi.fn(async () => ({ content: [], details: {} })),
    };
    const kept = applyToolPolicyPipeline({
      tools: [wrapOwnerOnlyToolRefusal(pluginTool)],
      toolMeta: () => ({ pluginId: "test-plugin" }),
      warn: () => {},
      steps: [{ policy: { deny: ["plugin_admin_denied"] }, label: "agent tools.deny" }],
    });
    expect(kept).toEqual([]);
  });
});

describe("TOOL_POLICY_CONFORMANCE", () => {
  it("matches exported TOOL_GROUPS exactly", () => {
    expect(TOOL_POLICY_CONFORMANCE.toolGroups).toEqual(TOOL_GROUPS);
  });

  it("is JSON-serializable", () => {
    expect(() => JSON.stringify(TOOL_POLICY_CONFORMANCE)).not.toThrow();
  });
});

describe("sandbox tool policy", () => {
  it("allows all tools with * allow", () => {
    const policy: SandboxToolPolicy = { allow: ["*"], deny: [] };
    expect(isToolAllowed(policy, "browser")).toBe(true);
  });

  it("denies all tools with * deny", () => {
    const policy: SandboxToolPolicy = { allow: [], deny: ["*"] };
    expect(isToolAllowed(policy, "read")).toBe(false);
  });

  it("supports wildcard patterns", () => {
    const policy: SandboxToolPolicy = { allow: ["web_*"] };
    expect(isToolAllowed(policy, "web_fetch")).toBe(true);
    expect(isToolAllowed(policy, "read")).toBe(false);
  });

  it("applies deny before allow", () => {
    const policy: SandboxToolPolicy = { allow: ["*"], deny: ["web_*"] };
    expect(isToolAllowed(policy, "web_fetch")).toBe(false);
    expect(isToolAllowed(policy, "read")).toBe(true);
  });

  it("treats empty allowlist as allow-all (with deny exceptions)", () => {
    const policy: SandboxToolPolicy = { allow: [], deny: ["web_*"] };
    expect(isToolAllowed(policy, "web_fetch")).toBe(false);
    expect(isToolAllowed(policy, "read")).toBe(true);
  });

  it("expands tool groups + aliases in patterns", () => {
    const policy: SandboxToolPolicy = {
      allow: ["group:fs", "BASH"],
      deny: ["apply_*"],
    };
    expect(isToolAllowed(policy, "read")).toBe(true);
    expect(isToolAllowed(policy, "exec")).toBe(true);
    expect(isToolAllowed(policy, "apply_patch")).toBe(false);
  });

  it("normalizes whitespace + case", () => {
    const policy: SandboxToolPolicy = { allow: [" WEB_* "] };
    expect(isToolAllowed(policy, "WEB_FETCH")).toBe(true);
  });
});

describe("resolveSandboxToolPolicyForAgent", () => {
  it("keeps allow-all semantics when allow is []", () => {
    const cfg = {
      tools: { sandbox: { tools: { allow: [], deny: ["browser"] } } },
    } as unknown as PlayerOneConfig;

    const resolved = resolveSandboxToolPolicyForAgent(cfg, undefined);
    expect(resolved.sources.allow).toEqual({
      source: "global",
      key: "tools.sandbox.tools.allow",
    });
    expect(resolved.allow).toEqual([]);
    expect(resolved.deny).toEqual(["browser"]);

    const policy: SandboxToolPolicy = { allow: resolved.allow, deny: resolved.deny };
    expect(isToolAllowed(policy, "read")).toBe(true);
    expect(isToolAllowed(policy, "browser")).toBe(false);
  });

  it("auto-adds image to explicit allowlists unless denied", () => {
    const cfg = {
      tools: { sandbox: { tools: { allow: ["read"], deny: ["browser"] } } },
    } as unknown as PlayerOneConfig;

    const resolved = resolveSandboxToolPolicyForAgent(cfg, undefined);
    expect(resolved.allow).toEqual(["read", "image"]);
    expect(resolved.deny).toEqual(["browser"]);
  });

  it("does not auto-add image when explicitly denied", () => {
    const cfg = {
      tools: { sandbox: { tools: { allow: ["read"], deny: ["image"] } } },
    } as unknown as PlayerOneConfig;

    const resolved = resolveSandboxToolPolicyForAgent(cfg, undefined);
    expect(resolved.allow).toEqual(["read"]);
    expect(resolved.deny).toEqual(["image"]);
  });
});

describe("Object.prototype keys in TOOL_GROUPS (T-1213)", () => {
  const PROTO_NAMES = [
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
    "Constructor",
    "ToString",
    "CONSTRUCTOR",
    "oc_constructor",
    "oc___proto__",
  ];

  it("treats prototype property names as ordinary non-group names without throwing or widening", () => {
    for (const name of PROTO_NAMES) {
      expect(() => expandToolGroups([name])).not.toThrow();
      const expected = normalizeToolName(name);
      expect(expandToolGroups([name])).toEqual([expected]);
    }
    const withGroup = expandToolGroups(["group:fs", "constructor", "__proto__"]);
    expect(withGroup).toEqual([...TOOL_GROUPS["group:fs"], "constructor", "__proto__"]);
  });

  it("does not throw or widen allow/deny checks when prototype names appear in a policy", () => {
    const allowOnlyProto: SandboxToolPolicy = { allow: PROTO_NAMES };
    expect(isToolAllowed(allowOnlyProto, "exec")).toBe(false);
    expect(isToolAllowed(allowOnlyProto, "read")).toBe(false);
    expect(isToolAllowedByPolicyName("exec", allowOnlyProto)).toBe(false);
    expect(isToolAllowedByPolicyName("read", allowOnlyProto)).toBe(false);

    const denyProtoAndExec: SandboxToolPolicy = { allow: ["read", "exec"], deny: [...PROTO_NAMES, "exec"] };
    expect(isToolAllowed(denyProtoAndExec, "read")).toBe(true);
    expect(isToolAllowed(denyProtoAndExec, "exec")).toBe(false);
    expect(isToolAllowedByPolicyName("read", denyProtoAndExec)).toBe(true);
    expect(isToolAllowedByPolicyName("exec", denyProtoAndExec)).toBe(false);
  });
});
