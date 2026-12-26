import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { NULLABLE_ARGUMENTS_PATCH, piAiPatchApplied } from "./pi-ai-patch-state.test-support.js";
import { createRoutingTool } from "./tools/routing.js";
import { createSiteAdminTool } from "./tools/site-admin.js";
import { prepareCheckedToolArguments } from "./tools/tool-arguments.js";

// Covers the postinstall patch "tool arguments that may be null"
// (scripts/patch-pi-ai-oauth-urls.mjs). The compiled validator pi-ai uses threw
// on null for a field typed as a list of types, so a call its schema allows was
// refused: null for a pool's allowed harnesses answered "Cannot read properties
// of null (reading 'every')". The cases that take null skip where this tree's
// pi-ai has not been patched yet (a lane worktree's shared node_modules); CI
// installs fresh, and pi-ai-patch-drift-gate.test.ts proves the patch lands.

const PATCHED = piAiPatchApplied(NULLABLE_ARGUMENTS_PATCH);

type Tool = { name: string; description?: string; parameters?: unknown };

/** The call as a tool meets it: Arc's check, then the runner's own on what Arc's returned. */
function checked(tool: Tool, args: Record<string, unknown>): unknown {
  const prepared = prepareCheckedToolArguments(tool, args);
  return validateToolArguments(
    { name: tool.name, description: tool.description ?? "", parameters: tool.parameters as never },
    { type: "toolCall", id: "c", name: tool.name, arguments: prepared as Record<string, unknown> },
  );
}

function toolWithField(field: unknown): Tool {
  return { name: "t", parameters: { type: "object", properties: { value: field } } };
}

const LIST = { type: ["array", "null"], items: { type: "string" } };
const OBJECT = {
  type: ["object", "null"],
  properties: { a: { type: "string" } },
  required: ["a"],
  additionalProperties: false,
};
const TEXT = { type: ["string", "null"], minLength: 1 };

describe("a field that may be null", () => {
  it.skipIf(!PATCHED).each([
    ["a list", LIST],
    ["an object with a required key", OBJECT],
    ["text with a shortest length", TEXT],
  ])("takes null for %s", (_case, field) => {
    expect(checked(toolWithField(field), { value: null })).toEqual({ value: null });
  });

  it.each([
    ["a list with an item of the wrong type", LIST, [{}], "value.0"],
    ["an object without its required key", OBJECT, {}, "value.a"],
    ["an object with a key it does not take", OBJECT, { a: "x", b: 1 }, "additional properties"],
    ["text that is too short", TEXT, "", "fewer than 1"],
    ["null for a list that may not be null", { type: "array", items: { type: "string" } }, null, "must be array"],
  ])("still refuses %s", (_case, field, value, says) => {
    expect(() => checked(toolWithField(field), { value })).toThrow(says);
  });

  it("keeps a refusal of the compiled check that typebox's uncompiled one would not give", () => {
    const field = {
      type: "object",
      not: { properties: { a: { type: "string" } }, minProperties: 2 },
      unevaluatedProperties: false,
    };
    expect(() => checked(toolWithField(field), { value: { a: "x" } })).toThrow("Validation failed");
  });
});

describe.skipIf(!PATCHED)("the tools that clear a list with null", () => {
  it.each([
    ["set_pool_allowed_harnesses", { poolId: "g1", allowedHarnesses: null }],
    ["set_pool_harness_sign_ins", { poolId: "g1", harnessSignInRefs: null }],
    ["assign_pool", { scope: "project", projectId: "p1", poolId: null, allowedPools: null }],
  ])("routing %s", (action, args) => {
    expect(checked(createRoutingTool(), { action, ...args })).toEqual({ action, ...args });
  });

  it.each(["outsideRelayTargets", "trustedRelayHooks"])("site_admin update_agent %s", (field) => {
    const call = { action: "update_agent", agentId: "worker", updates: { [field]: null } };
    expect(checked(createSiteAdminTool("agent:main:chat-1", "run-1"), call)).toEqual(call);
  });
});
