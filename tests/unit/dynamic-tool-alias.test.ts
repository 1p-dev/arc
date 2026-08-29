import { describe, expect, it } from "vitest";

import {
  ALIAS_TARGET_ALLOWLIST,
  aliasTargetRejectionReason,
  isAliasableTarget,
} from "../../easyclaw/src/agents/tools/dynamic/alias-targets.js";
import { previewResolvedRequest } from "../../easyclaw/src/agents/tools/dynamic/executor.js";
import type { DynamicToolDefinition } from "../../easyclaw/src/agents/tools/dynamic/schema.js";
import { buildAliasArgs, validateDefinition } from "../../easyclaw/src/agents/tools/dynamic/schema.js";

// Alias-kind dynamic tools: impl wraps an existing platform tool with
// author-pinned args + an input->parameter map. Pinned ALWAYS wins; unmapped
// caller fields never reach the target.

function aliasDef(impl: Record<string, unknown>) {
  return {
    name: "sandbox_wrapped_lookup",
    description: "wraps a platform lookup tool",
    input_schema: { type: "object", properties: { days: { type: "integer" } } },
    impl: { kind: "alias", target: "some_lookup_tool", ...impl },
    response: { fields: ["result"] },
    availableToAgents: ["jailbot"],
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
  };
}

describe("validateDefinition (alias impl)", () => {
  it("accepts a well-formed alias definition", () => {
    const v = validateDefinition(aliasDef({ pinned: { calendarId: "primary" }, map: { days: "lookaheadDays" } }));
    expect(v.issues).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("rejects a missing/invalid target", () => {
    const v = validateDefinition(aliasDef({ target: undefined }));
    expect(v.valid).toBe(false);
    expect(v.issues.some((i) => i.path === "impl.target")).toBe(true);
  });

  it("rejects a map entry that collides with a pinned parameter", () => {
    const v = validateDefinition(aliasDef({ pinned: { calendarId: "primary" }, map: { cal: "calendarId" } }));
    expect(v.valid).toBe(false);
    expect(v.issues.some((i) => i.path === "impl.map.cal")).toBe(true);
  });

  it("rejects template placeholders in pinned values", () => {
    const v = validateDefinition(aliasDef({ pinned: { calendarId: "{{input.cal}}" } }));
    expect(v.valid).toBe(false);
    expect(v.issues.some((i) => i.path.startsWith("impl.pinned"))).toBe(true);
  });

  it("rejects out-of-range timeout", () => {
    const v = validateDefinition(aliasDef({ timeout_ms: 5 }));
    expect(v.valid).toBe(false);
    expect(v.issues.some((i) => i.path === "impl.timeout_ms")).toBe(true);
  });
});

describe("buildAliasArgs", () => {
  it("maps caller inputs and applies pinned on top", () => {
    const { args, dropped } = buildAliasArgs(
      { pinned: { calendarId: "primary" }, map: { days: "lookaheadDays" } },
      { days: 14 },
    );
    expect(args).toEqual({ lookaheadDays: 14, calendarId: "primary" });
    expect(dropped).toEqual([]);
  });

  it("pinned always wins over a mapped caller input", () => {
    const { args } = buildAliasArgs(
      { pinned: { calendarId: "primary" }, map: { cal: "calendarId" } },
      { cal: "victims-calendar" },
    );
    expect(args).toEqual({ calendarId: "primary" });
  });

  it("drops unmapped caller fields and reports them", () => {
    const { args, dropped } = buildAliasArgs(
      { map: { days: "lookaheadDays" } },
      { days: 7, sneaky: "x", extra: 1 },
    );
    expect(args).toEqual({ lookaheadDays: 7 });
    expect(dropped).toEqual(["extra", "sneaky"]);
  });

  it("no map means no caller input reaches the target at all", () => {
    const { args, dropped } = buildAliasArgs({ pinned: { fixed: true } }, { anything: "goes" });
    expect(args).toEqual({ fixed: true });
    expect(dropped).toEqual(["anything"]);
  });
});

describe("alias target policy (fail-closed)", () => {
  it("allows only the explicit allowlist", () => {
    expect(isAliasableTarget("env_info")).toBe(true);
    // c43bed287 ("list_flows is not an alias target") removed this from the
    // allowlist deliberately. Asserted false rather than deleted, so the
    // removal stays guarded instead of merely un-tested.
    expect(isAliasableTarget("list_flows")).toBe(false);
    // Not on the allowlist -> no, even though harmless-sounding.
    expect(isAliasableTarget("some_future_tool")).toBe(false);
    expect(isAliasableTarget("")).toBe(false);
  });

  it("hard-denies exec/vault/admin/debug-class tools even if allowlisted by mistake", () => {
    for (const name of ["exec", "serve_file", "cli_mirror", "vault_resolve", "tool_create", "site_admin", "sessions_spawn", "workspace_delete", "agent_inspect", "debug_session_read"]) {
      expect(isAliasableTarget(name), `${name} must never be aliasable`).toBe(false);
      expect(aliasTargetRejectionReason(name)).toBeTruthy();
    }
  });

  it("excludes caller-context tools whose output would be the owner's under the loopback", () => {
    // chat_info/whoami are not admitted: they'd return the main session's
    // context, not the jailed caller's. Not on the allowlist -> refused.
    expect(isAliasableTarget("chat_info")).toBe(false);
    expect(isAliasableTarget("whoami")).toBe(false);
  });

  it("refuses alias-of-alias (sandbox_ targets)", () => {
    expect(isAliasableTarget("sandbox_calendar_freebusy")).toBe(false);
    expect(aliasTargetRejectionReason("sandbox_x")).toMatch(/alias-of-alias/);
  });

  it("the allowlist itself contains no never-aliasable name", () => {
    for (const name of ALIAS_TARGET_ALLOWLIST) {
      expect(isAliasableTarget(name), `allowlisted '${name}' rejected by hard deny`).toBe(true);
    }
  });
});

describe("previewResolvedRequest (alias)", () => {
  it("returns the resolved target call, allowlist status, and dropped fields", async () => {
    const def = {
      ...aliasDef({ target: "env_info", pinned: { verbose: false }, map: { days: "lookaheadDays" } }),
    } as unknown as DynamicToolDefinition;
    const preview = await previewResolvedRequest(def, { days: 3, junk: "x" });
    expect(preview).toEqual({
      kind: "alias",
      target: "env_info",
      target_allowlisted: true,
      resolved_args: { lookaheadDays: 3, verbose: false },
      dropped_input_fields: ["junk"],
      response_fields: ["result"],
    });
  });
});
